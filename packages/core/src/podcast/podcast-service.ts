import { isShallowEqual, noop } from '@ocavue/utils'
import { z } from 'zod'
import type { AiCredentialService } from '../ai/ai-credential-service.ts'
import type { AiProviderConfigService } from '../ai/ai-provider-config-service.ts'
import type { LanguageModelService } from '../ai/language-model-service.ts'
import type { OnDeviceHttpService } from '../ai/on-device-http-service.ts'
import type { OnDeviceModelService } from '../ai/on-device-model-service.ts'
import {
  listOllamaSpeechModels,
  ollamaSpeechModel,
  type OllamaSpeechModel,
} from '../ai/ollama-models.ts'
import type { AiProvidersState } from '../ai/provider-config.ts'
import { localSummaryTarget } from '../capture/note-summary-service.ts'
import { AppError, errorMessage, isAppError } from '../errors.ts'
import { requireGraphSession, type GraphSessionSource } from '../graph/graph-session.ts'
import type { LocalNoteRead, NoteFileService } from '../graph/note-file-service.ts'
import type { IpcBridgeService } from '../ipc/ipc-service.ts'
import { noteBodyHash, parseNote, splitFrontmatter } from '../markdown/index.ts'
import type { ClockService } from '../ports/clock-service.ts'
import type { LoggerService } from '../ports/logger-service.ts'
import type { PlatformFacts } from '../ports/platform-facts.ts'
import { resolveOnDeviceTarget, type VerifiedOnDeviceTarget } from '../privacy/on-device.ts'
import { isOllamaCloudModel } from '../privacy/on-device-verification.ts'
import type { OnDeviceTarget } from '../privacy/on-device-target.ts'
import type { AiSummariesModel, PodcastSpeechConsent } from '../settings/schema.ts'
import type { SettingsService } from '../settings/settings-service.ts'
import { WritableStore, type Store } from '../store.ts'
import { podcastSections, writePodcastScript, type PodcastTurn } from './podcast-script.ts'
import { speakLine } from './speech.ts'
import { pickHostVoices, spokenLanguage, type HostVoices } from './voices.ts'
import { joinWav, pcmSeconds, type PcmAudio } from './wav.ts'

/**
 * A note as a podcast: an on-device model rewrites it as a conversation
 * between two hosts, an on-device speech model reads each line aloud, and the
 * joined audio is cached under the graph's `.reflect/cache/podcasts/`.
 *
 * Nothing here leaves this Mac. The script model and the speech model are
 * each an attested on-device target, verified at the start of every job
 * before the note is read, so a private note is as eligible as any other; a
 * refusal fails the job and never falls back to a cloud model.
 *
 * Generation runs only when asked ({@link PodcastService.generate}), one job
 * at a time in each window. A note that changed since its audio was made keeps playing the
 * old audio until it is generated again. Audio expires
 * `podcastRetentionDays` after it was last played, unless its note carries
 * `podcast: true`.
 */

/**
 * The silence between two lines of an episode, in seconds.
 */
export const PODCAST_GAP_SECONDS = 0.25

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * A speech model the user is asked about, or has agreed to.
 */
type SpeechConsent = NonNullable<PodcastSpeechConsent>

/**
 * The provider id of the config a speech model's target is built on. It names
 * no `aiProviders` entry and no keychain item: the speech model is keyless.
 */
const SPEECH_CONFIG_ID = 'podcast-speech'

const NEEDS_OLLAMA =
  'Podcasts are voiced by Ollama. Choose an Ollama model to write the script in Settings → Podcast.'

const KEY_HEADER = 'x-podcast-key'
const GENERATION_HEADER = 'x-podcast-generation'

/**
 * The largest audio file the cache takes; the same limit as
 * `MAX_AUDIO_BYTES` in `apps/tauri/src/fs/podcast_cache.rs`.
 */
const MAX_AUDIO_BYTES = 64 * 1024 * 1024

const voidSchema = z.null()
const audioSchema = z.instanceof(ArrayBuffer)

const episodeMetaSchema = z.object({
  path: z.string().min(1),
  title: z.string(),
  turns: z.array(z.object({ speaker: z.enum(['A', 'B']), text: z.string() })),
  language: z.string(),
  voices: z.object({ a: z.string(), b: z.string() }),
  scriptModel: z.string(),
  speechModel: z.string(),
  seconds: z.number().nonnegative(),
  // Episodes made before sections were marked have none.
  sections: z
    .array(z.object({ heading: z.string(), start: z.number().nonnegative().nullable() }))
    .catch([])
    .default([]),
  bodyHash: z.string(),
  createdAt: z.number(),
  playedAt: z.number(),
})

type EpisodeMeta = z.infer<typeof episodeMetaSchema>

const cacheListingSchema = z.array(
  z.object({
    key: z.string(),
    meta: z.string().nullable(),
    audioBytes: z.number().int().nonnegative().nullable(),
  }),
)

/**
 * One section of the note an episode was made from, and where the episode
 * starts talking about it.
 */
export interface PodcastSection {
  /**
   * The section's heading as the note had it when the script was written.
   */
  readonly heading: string
  /**
   * Seconds into the audio; `null` when the script did not mark the section.
   */
  readonly start: number | null
}

/**
 * One note's cached episode.
 */
export interface PodcastEpisode {
  /**
   * The note the episode was made from, graph-relative.
   */
  readonly path: string
  /**
   * The episode title the script model gave, or empty.
   */
  readonly title: string
  readonly turns: readonly PodcastTurn[]
  /**
   * The spoken language, as an ISO 639-1 code.
   */
  readonly language: string
  readonly voices: HostVoices
  readonly scriptModel: string
  readonly speechModel: string
  /**
   * How long the audio plays.
   */
  readonly seconds: number
  /**
   * The note's sections in order, each with where the audio reaches it; empty
   * when the note had no headings or the script marked none.
   */
  readonly sections: readonly PodcastSection[]
  /**
   * `noteBodyHash` of the note body the script was written from.
   */
  readonly bodyHash: string
  /**
   * When the audio was made, in epoch milliseconds.
   */
  readonly createdAt: number
  /**
   * When the audio was last played (or made), in epoch milliseconds.
   */
  readonly playedAt: number
  readonly audioBytes: number
}

/**
 * Where the running job is.
 */
export type PodcastStage =
  | { readonly kind: 'preparing' }
  /**
   * Waiting for the user to agree that `model` at `baseUrl` may read notes
   * aloud ({@link PodcastService.allowSpeechModel}).
   */
  | { readonly kind: 'consent'; readonly model: string; readonly baseUrl: string }
  | { readonly kind: 'script' }
  | { readonly kind: 'speech'; readonly line: number; readonly lines: number }
  | { readonly kind: 'saving' }

/**
 * What the UI shows about podcast generation.
 */
export interface PodcastState {
  /**
   * The one job running, or `null`.
   */
  readonly job: { readonly path: string; readonly stage: PodcastStage } | null
  /**
   * Why the last job failed, until another job starts.
   */
  readonly failure: { readonly path: string; readonly message: string } | null
  /**
   * Counts cache changes (an episode written or removed), so a reader knows
   * to ask {@link PodcastService.episode} again.
   */
  readonly revision: number
}

/**
 * The on-device target a podcast script is written with: `choice` while its
 * entry is still attested for that model, or, with nothing chosen, the
 * default entry, then the first, that runs on this Mac. The same rule as
 * note summaries in `local` mode; the Settings picker reads it too.
 */
export function podcastScriptTarget(
  providers: AiProvidersState,
  choice: AiSummariesModel | null,
): OnDeviceTarget | null {
  return localSummaryTarget(providers, choice)
}

/**
 * The on-device target of the speech model `model`, in the Ollama server that
 * runs the script model; `null` when that server is not one the user
 * confirmed as Ollama on this Mac.
 *
 * The user agrees to a speech model by endpoint and name before a job first
 * voices with it (`podcastSpeechConsent`); a job that would use another asks
 * again. That go-ahead is what this target stands on. On every job
 * `OnDeviceModelService.verify` also asks Ollama about the speech model
 * itself and refuses a cloud model or a remote alias. A generic
 * OpenAI-compatible server has no such check, so it never gets a speech
 * target.
 */
export function podcastSpeechTarget(
  script: VerifiedOnDeviceTarget,
  model: string,
): OnDeviceTarget | null {
  if (script.config.onDevice?.server !== 'ollama') {
    return null
  }
  const { baseUrl } = script.config
  return resolveOnDeviceTarget({
    id: SPEECH_CONFIG_ID,
    provider: 'openai-compatible',
    model,
    baseUrl,
    keyHint: '',
    onDevice: { baseUrl, model, server: 'ollama' },
  })
}

/**
 * How headings are compared: without inline Markdown marks, with whitespace
 * collapsed and in lower case. An episode stores each heading as it reads and
 * the editor's outline shows it that way too, but the two are rendered by
 * different code, so a mark one of them kept must not break the match.
 */
function headingKey(heading: string): string {
  return heading
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replaceAll(/[*_~`]/gu, '')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Where an episode starts talking about `outline[index]`, one of the note's
 * headings as it is now, in seconds; `null` when the episode has no start for
 * it. Headings are matched by text, the n-th of a repeated text to the n-th,
 * so headings added or removed since the audio was made do not shift the
 * others.
 */
export function podcastSectionStart(
  sections: readonly PodcastSection[],
  outline: readonly string[],
  index: number,
): number | null {
  const heading = outline[index]
  if (heading === undefined) {
    return null
  }
  const key = headingKey(heading)
  const earlier = outline.slice(0, index).filter((other) => headingKey(other) === key).length
  const matching = sections.filter((section) => headingKey(section.heading) === key)
  return matching[earlier]?.start ?? null
}

/**
 * Whether `episode` is past its keep time: not played for `retentionDays`.
 */
export function podcastExpired(
  episode: Pick<PodcastEpisode, 'playedAt'>,
  now: number,
  retentionDays: number,
): boolean {
  return now - episode.playedAt > retentionDays * DAY_MS
}

/**
 * The cache key of a note's episode: 16 hex characters from its path.
 */
function cacheKey(path: string): string {
  return noteBodyHash(path)
}

/**
 * The note podcasts of the open graph. Its value is the generation state.
 * Off the macOS desktop app it has no episodes, deletes nothing and refuses
 * to generate.
 */
export interface PodcastService extends Store<PodcastState> {
  /**
   * The cached episode of the note at `path`, or `null`.
   */
  episode(path: string): Promise<PodcastEpisode | null>
  /**
   * Whether the note changed since `episode` was made from it. A note that
   * cannot be read counts as unchanged.
   */
  isStale(episode: PodcastEpisode): Promise<boolean>
  /**
   * The audio of the note's cached episode as a WAV file, or `null` when
   * there is none. Reading it counts as playing: the expiry clock restarts.
   */
  audio(path: string): Promise<Uint8Array<ArrayBuffer> | null>
  /**
   * Make (or remake) the note's episode and cache it. One job runs at a
   * time in this window: a second call for the same note joins the running job, and a call
   * for another note rejects with an `invalid` {@link AppError}. Rejects with
   * an {@link AppError} when a model is not chosen, not verified to run on
   * this Mac (`auth`) or fails, and with an `AbortError` after
   * {@link PodcastService.cancel}. A job that would voice with a speech
   * model the user has not agreed to waits at the `consent` stage, before the
   * note is read, for {@link PodcastService.allowSpeechModel}. Progress and
   * failures show in the service's value.
   */
  generate(path: string): Promise<PodcastEpisode>
  /**
   * Stop the running job, if any; its `generate` rejects with an `AbortError`.
   */
  cancel(): void
  /**
   * Agree to the speech model the running job is asking about (its stage is
   * `consent`). The go-ahead is stored, by endpoint and model, and the job
   * goes on. Nothing happens when no job is asking.
   */
  allowSpeechModel(): void
  /**
   * Delete the note's cached episode; nothing cached is not an error. A
   * caller that began before a possible graph switch passes the `generation`
   * it began with, so the delete can only reach the graph the note was in.
   */
  remove(path: string, generation?: number): Promise<void>
  /**
   * The note at `from` now lives at `to`: its episode follows it, and so
   * does a job that is still making its audio. Moves run one at a time, in
   * the order asked. Nothing happens while a note is still at `from`, when
   * `to` already has audio, or when nothing is cached for `from`.
   */
  move(from: string, to: string): Promise<void>
  /**
   * Whether the note carries `podcast: true`, which exempts its audio from
   * expiry. A note that cannot be read counts as not kept.
   */
  isKept(path: string): Promise<boolean>
  /**
   * Delete the episodes whose note no longer exists (deleted, or moved
   * without {@link PodcastService.move} hearing of it), the episodes past
   * their keep time whose note is not marked `podcast: true`, and what an
   * interrupted write left behind. Nothing expires while the keep time or the
   * note's flag cannot be read: before the stored settings load, and for a
   * note offloaded to iCloud. Resolves with how many entries were deleted.
   */
  sweep(): Promise<number>
}

export interface PodcastServiceDeps {
  readonly ipc: IpcBridgeService
  readonly graphSession: GraphSessionSource
  readonly settings: SettingsService
  readonly aiProviderConfig: AiProviderConfigService
  readonly aiCredentials: AiCredentialService
  readonly onDeviceModels: OnDeviceModelService
  readonly onDeviceHttp: OnDeviceHttpService
  readonly languageModel: LanguageModelService
  readonly noteFile: NoteFileService
  readonly clock: ClockService
  readonly logger: LoggerService
  /**
   * Only the macOS desktop app has the cache commands and the models, so the
   * service does nothing anywhere else.
   */
  readonly platform: PlatformFacts
}

interface CacheSnapshot {
  readonly generation: number
  readonly episodes: Map<string, PodcastEpisode>
  /**
   * Keys of entries that are incomplete or whose metadata does not parse.
   */
  readonly broken: Set<string>
}

interface RunningJob {
  /**
   * Where the job's note is. A rename during the job changes it
   * ({@link PodcastService.move}), and the audio is saved under the new path.
   */
  readonly at: { path: string }
  readonly generation: number
  readonly controller: AbortController
  readonly done: Promise<PodcastEpisode>
}

const INITIAL_STATE: PodcastState = { job: null, failure: null, revision: 0 }

class PodcastServiceImpl implements PodcastService {
  readonly #deps: PodcastServiceDeps
  readonly #store = new WritableStore<PodcastState>(INITIAL_STATE, isShallowEqual)
  #job: RunningJob | null = null
  /**
   * The question the running job waits on, and how to let it go on.
   */
  #asking: { readonly consent: SpeechConsent; readonly proceed: () => void } | null = null
  /**
   * The moves in flight: each starts when the one before it has finished.
   */
  #moves: Promise<void> = Promise.resolve()
  #cache: Promise<CacheSnapshot> | null = null
  #cacheGeneration: number | null = null

  constructor(deps: PodcastServiceDeps) {
    this.#deps = deps
  }

  readonly get = this.#store.get
  readonly subscribe = this.#store.subscribe

  async episode(path: string): Promise<PodcastEpisode | null> {
    if (!this.#deps.platform.isMacosDesktop) {
      return null
    }
    const { generation } = requireGraphSession(this.#deps.graphSession)
    return await this.#cached(path, generation)
  }

  async isStale(episode: PodcastEpisode): Promise<boolean> {
    const { generation } = requireGraphSession(this.#deps.graphSession)
    const source = await this.#source(episode.path, generation)
    return source !== null && noteBodyHash(splitFrontmatter(source).body) !== episode.bodyHash
  }

  async audio(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const { clock, logger, platform } = this.#deps
    if (!platform.isMacosDesktop) {
      return null
    }
    const { generation } = requireGraphSession(this.#deps.graphSession)
    // Another window may have made, replaced or deleted this note's audio
    // since this one listed the cache. A play starts from a fresh listing, so
    // it never plays one episode's audio under another's script, and the play
    // time it records goes into the metadata that is on disk now.
    const known = await this.#cached(path, generation)
    let episode = await this.#relisted(path, generation)
    const key = cacheKey(path)
    let bytes = episode === null ? null : await this.#readAudio(key, generation)
    if (episode !== null && bytes !== null) {
      // The audio was read between two listings. When they name different
      // episodes, another window replaced it meanwhile: the newer one is
      // read instead, so the audio and the metadata belong together.
      const current = await this.#relisted(path, generation)
      if (current?.createdAt !== episode.createdAt) {
        episode = current
        bytes = current === null ? null : await this.#readAudio(key, generation)
      }
    }
    if (known?.createdAt !== episode?.createdAt) {
      this.#setState({ revision: this.#store.get().revision + 1 })
    }
    if (episode === null || bytes === null) {
      return null
    }
    const played: PodcastEpisode = { ...episode, playedAt: clock.now() }
    try {
      await this.#writeMeta(key, played, generation)
      ;(await this.#snapshot(generation)).episodes.set(key, played)
    } catch (cause) {
      // The audio still plays; only the expiry clock did not restart.
      logger.warn('podcast: could not record a play:', errorMessage(cause))
    }
    return new Uint8Array(bytes)
  }

  async generate(path: string): Promise<PodcastEpisode> {
    if (!this.#deps.platform.isMacosDesktop) {
      throw new AppError('unsupported', 'Note audio is made in the Mac app.')
    }
    const session = requireGraphSession(this.#deps.graphSession)
    const { generation } = session
    const running = this.#job
    // A job of a graph that has since closed is already stopping.
    if (running !== null && running.generation === generation) {
      if (running.at.path === path) {
        return await running.done
      }
      throw new AppError(
        'invalid',
        'Another note is being turned into audio. Wait for it to finish, or cancel it.',
      )
    }
    const controller = new AbortController()
    // The job dies with its graph, so a switch never leaves it running
    // against the next one.
    const stopWithGraph = (): void => {
      controller.abort(session.signal.reason)
    }
    if (session.signal.aborted) {
      stopWithGraph()
    } else {
      session.signal.addEventListener('abort', stopWithGraph, { once: true })
    }
    const at = { path }
    const done = this.#run(at, generation, controller.signal)
    const job: RunningJob = { at, generation, controller, done }
    this.#job = job
    this.#setState({ job: { path, stage: { kind: 'preparing' } }, failure: null })
    // A job that a newer one replaced no longer owns the state.
    const settle = (patch: Partial<PodcastState>): void => {
      const revision = this.#store.get().revision + 1
      this.#setState(this.#job === job ? { ...patch, job: null, revision } : { revision })
    }
    try {
      const episode = await done
      settle({})
      return episode
    } catch (cause) {
      // The cache may have changed before the job failed, so readers look again.
      settle({
        failure: controller.signal.aborted ? null : { path: at.path, message: errorMessage(cause) },
      })
      throw cause
    } finally {
      session.signal.removeEventListener('abort', stopWithGraph)
      if (this.#job === job) {
        this.#job = null
      }
    }
  }

  cancel(): void {
    this.#job?.controller.abort(new DOMException('Podcast generation was cancelled.', 'AbortError'))
  }

  allowSpeechModel(): void {
    const asking = this.#asking
    if (asking === null) {
      return
    }
    this.#deps.settings.update({ podcastSpeechConsent: asking.consent })
    asking.proceed()
  }

  async remove(path: string, pinned?: number): Promise<void> {
    if (!this.#deps.platform.isMacosDesktop) {
      return
    }
    const generation = pinned ?? requireGraphSession(this.#deps.graphSession).generation
    const key = cacheKey(path)
    await this.#deps.ipc.call('podcast_cache_delete', { key, generation }, voidSchema)
    await this.#forget(key, generation)
  }

  async move(from: string, to: string): Promise<void> {
    const session = this.#deps.graphSession.get().session
    if (!this.#deps.platform.isMacosDesktop || session === null) {
      return
    }
    // One at a time, in the order the notes moved: A to B and then B to C
    // ends at C. A move that failed does not hold up the next.
    const moved = this.#moves.then(() => this.#move(from, to, session.generation))
    this.#moves = moved.catch(noop)
    await moved
  }

  async #move(from: string, to: string, generation: number): Promise<void> {
    const { ipc } = this.#deps
    // Proof first. A notice can arrive late, after a graph switch, and then
    // says nothing about this graph: here the note must be gone from `from`.
    if ((await this.#read(from, generation)) !== null) {
      return
    }
    // Every window hears of a move; a fresh listing shows whether another
    // one already carried the episode over.
    const episode = await this.#relisted(from, generation)
    // Audio that the new path already has is never replaced, neither by the
    // old path's episode nor by a job that is still making one.
    if ((await this.#cached(to, generation)) === null) {
      // A job still making the note's audio saves it under the new path.
      const job = this.#job
      if (job?.generation === generation && job.at.path === from) {
        job.at.path = to
        const shown = this.#store.get().job
        if (shown !== null) {
          this.#setState({ job: { path: to, stage: shown.stage } })
        }
      }
      if (episode !== null && (await this.#renamed(cacheKey(from), cacheKey(to), generation))) {
        const [fromKey, toKey] = [cacheKey(from), cacheKey(to)]
        await this.#writeMeta(toKey, { ...episode, path: to }, generation)
        await ipc.call('podcast_cache_delete', { key: fromKey, generation }, voidSchema)
      }
      this.#cache = null
    }
    this.#setState({ revision: this.#store.get().revision + 1 })
  }

  /**
   * Rename the audio under `from` to `to`; `false` when this window is not
   * the one to do it. The rename never replaces a file, so it alone decides
   * between two windows that both heard of the move: the second finds no
   * audio under `from` (`notFound`) or audio already under `to` (`invalid`),
   * and must then touch neither entry.
   */
  async #renamed(from: string, to: string, generation: number): Promise<boolean> {
    try {
      await this.#deps.ipc.call('podcast_cache_move_audio', { from, to, generation }, voidSchema)
      return true
    } catch (cause) {
      if (isAppError(cause) && (cause.kind === 'notFound' || cause.kind === 'invalid')) {
        return false
      }
      throw cause
    }
  }

  async isKept(path: string): Promise<boolean> {
    const { generation } = requireGraphSession(this.#deps.graphSession)
    return await this.#kept(path, generation)
  }

  async sweep(): Promise<number> {
    const { ipc, clock, settings, platform } = this.#deps
    if (!platform.isMacosDesktop) {
      return 0
    }
    const { generation } = requireGraphSession(this.#deps.graphSession)
    // Deleting needs proof. Until the stored settings load, the keep time is
    // only the default; and a note offloaded to iCloud cannot say whether its
    // audio is kept. In both cases nothing expires.
    const retentionDays =
      (await settings.whenLoaded()) === 'loaded' ? settings.get().podcastRetentionDays : null
    const snapshot = await this.#snapshot(generation)
    const now = clock.now()
    const expired: string[] = [...snapshot.broken]
    for (const [key, episode] of snapshot.episodes) {
      if (this.#job?.at.path === episode.path) {
        continue
      }
      const note = await this.#read(episode.path, generation)
      if (note === null) {
        expired.push(key)
        continue
      }
      if (note.kind !== 'content' || retentionDays === null) {
        continue
      }
      const kept =
        parseNote({ path: episode.path, source: note.content }).frontmatter.podcast === true
      if (!kept && podcastExpired(episode, now, retentionDays)) {
        expired.push(key)
      }
    }
    for (const key of expired) {
      await ipc.call('podcast_cache_delete', { key, generation }, voidSchema)
      snapshot.episodes.delete(key)
      snapshot.broken.delete(key)
    }
    if (expired.length > 0) {
      this.#setState({ revision: this.#store.get().revision + 1 })
    }
    return expired.length
  }

  #setState(patch: Partial<PodcastState>): void {
    this.#store.set({ ...this.#store.get(), ...patch })
  }

  #setStage(path: string, stage: PodcastStage): void {
    this.#setState({ job: { path, stage } })
  }

  /**
   * The open graph's cache listing, read once per graph session and kept in
   * step by this service's own writes.
   */
  #snapshot(generation: number): Promise<CacheSnapshot> {
    const current = this.#cache
    if (current !== null && this.#cacheGeneration === generation) {
      return current
    }
    const loading = this.#load(generation)
    this.#cache = loading
    this.#cacheGeneration = generation
    // A failed listing is asked again by the next reader.
    loading.catch(() => {
      if (this.#cache === loading) {
        this.#cache = null
      }
    })
    return loading
  }

  async #load(generation: number): Promise<CacheSnapshot> {
    const listing = await this.#deps.ipc.call(
      'podcast_cache_list',
      { generation },
      cacheListingSchema,
    )
    const episodes = new Map<string, PodcastEpisode>()
    const broken = new Set<string>()
    for (const entry of listing) {
      if (entry.meta === null || entry.audioBytes === null) {
        // Half of a pair: what an interrupted write left behind.
        broken.add(entry.key)
        continue
      }
      // Metadata this build cannot read may be a newer build's. It is not an
      // episode here, and it is not deleted either.
      const meta = parseMeta(entry.meta)
      if (meta !== null) {
        episodes.set(entry.key, { ...meta, audioBytes: entry.audioBytes })
      }
    }
    return { generation, episodes, broken }
  }

  /**
   * The note's episode in a fresh listing of the cache: what is on disk now,
   * whichever window wrote it.
   */
  async #relisted(path: string, generation: number): Promise<PodcastEpisode | null> {
    this.#cache = null
    return await this.#cached(path, generation)
  }

  /**
   * The audio under `key`, or `null` when it was deleted behind the
   * service's back (the cache folder was cleared).
   */
  async #readAudio(key: string, generation: number): Promise<ArrayBuffer | null> {
    try {
      return await this.#deps.ipc.call('podcast_cache_read_audio', { key, generation }, audioSchema)
    } catch (cause) {
      if (isAppError(cause) && cause.kind === 'notFound') {
        await this.#forget(key, generation)
        return null
      }
      throw cause
    }
  }

  async #cached(path: string, generation: number): Promise<PodcastEpisode | null> {
    const episode = (await this.#snapshot(generation)).episodes.get(cacheKey(path))
    // Two paths can share a key; the episode belongs to the path it names.
    return episode?.path === path ? episode : null
  }

  async #forget(key: string, generation: number): Promise<void> {
    const snapshot = await this.#snapshot(generation)
    if (snapshot.episodes.delete(key) || snapshot.broken.delete(key)) {
      this.#setState({ revision: this.#store.get().revision + 1 })
    }
  }

  async #writeMeta(key: string, episode: PodcastEpisode, generation: number): Promise<void> {
    const { audioBytes: _audioBytes, ...meta } = episode
    const stored: EpisodeMeta = { ...meta, turns: [...meta.turns], sections: [...meta.sections] }
    await this.#deps.ipc.call(
      'podcast_cache_write_meta',
      { key, contents: JSON.stringify(stored), generation },
      voidSchema,
    )
  }

  /**
   * The note as it is on disk, or `null` when no file is there.
   */
  async #read(path: string, generation: number): Promise<LocalNoteRead | null> {
    try {
      return await this.#deps.noteFile.readLocal(path, generation)
    } catch (cause) {
      if (isAppError(cause) && cause.kind === 'notFound') {
        return null
      }
      throw cause
    }
  }

  /**
   * The note's source as it is on disk, or `null` when it is missing or
   * offloaded.
   */
  async #source(path: string, generation: number): Promise<string | null> {
    const read = await this.#read(path, generation)
    return read?.kind === 'content' ? read.content : null
  }

  async #kept(path: string, generation: number): Promise<boolean> {
    const source = await this.#source(path, generation)
    return source !== null && parseNote({ path, source }).frontmatter.podcast === true
  }

  /**
   * Verify `target` for this job; a refusal rejects with `AppError('auth', reason)`.
   */
  async #verify(
    target: OnDeviceTarget,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<VerifiedOnDeviceTarget> {
    const verified = await this.#deps.onDeviceModels.verify(target, apiKey, signal)
    if (verified.kind !== 'on-device') {
      throw new AppError('auth', 'The model could not be verified to run on this Mac.')
    }
    return verified
  }

  /**
   * The speech model of a job and its voices: `choice`, or with nothing
   * chosen the first speech model installed in the script model's Ollama.
   * These lookups name models only; no note content is read yet.
   */
  async #speaker(
    script: OnDeviceTarget,
    choice: string | null,
    signal: AbortSignal,
  ): Promise<OllamaSpeechModel> {
    const { onDeviceHttp } = this.#deps
    if (script.config.onDevice?.server !== 'ollama') {
      throw new AppError('invalid', NEEDS_OLLAMA)
    }
    const { baseUrl } = script.config
    if (choice !== null) {
      // Before the lookup: asking Ollama about a cloud model can itself leave the Mac.
      if (isOllamaCloudModel(choice)) {
        throw new AppError(
          'auth',
          `${choice} does not run on this Mac. Choose another speech model in Settings → Podcast.`,
        )
      }
      const chosen = await ollamaSpeechModel(onDeviceHttp, baseUrl, choice, { signal })
      if (chosen === null) {
        throw new AppError(
          'invalid',
          `${choice} cannot read text aloud. Choose another speech model in Settings → Podcast.`,
        )
      }
      return chosen
    }
    const installed = await listOllamaSpeechModels(onDeviceHttp, { baseUrl, signal })
    if (installed.kind !== 'ok') {
      throw new AppError('network', 'Could not reach Ollama. Check that it is running.')
    }
    const first = installed.models[0]
    if (first === undefined) {
      throw new AppError(
        'invalid',
        'Ollama has no speech model yet. Pull one in Terminal, for example: ollama pull lfm3-audio',
      )
    }
    return first
  }

  /**
   * Resolves once the user has agreed to voice with `consent`: at once when
   * the stored go-ahead names the same endpoint and model, else when
   * {@link PodcastService.allowSpeechModel} is called. Rejects when the job
   * is cancelled first.
   */
  async #agreed(at: { path: string }, consent: SpeechConsent, signal: AbortSignal): Promise<void> {
    const given = this.#deps.settings.get().podcastSpeechConsent
    if (given?.baseUrl === consent.baseUrl && given.model === consent.model) {
      return
    }
    signal.throwIfAborted()
    // The answer can come while the stage is still being published (a store
    // notifies at once), so both ways out are in place before it shows.
    const answered = new Promise<void>((resolve, reject) => {
      this.#asking = { consent, proceed: resolve }
      signal.addEventListener(
        'abort',
        () => {
          reject(signal.reason as Error)
        },
        { once: true },
      )
    })
    try {
      this.#setStage(at.path, { kind: 'consent', ...consent })
      await answered
    } finally {
      this.#asking = null
    }
    this.#setStage(at.path, { kind: 'preparing' })
  }

  async #run(
    at: { path: string },
    generation: number,
    signal: AbortSignal,
  ): Promise<PodcastEpisode> {
    const { ipc, settings, aiProviderConfig, aiCredentials, onDeviceHttp, languageModel, clock } =
      this.#deps
    await settings.whenLoaded()
    const chosen = settings.get()
    const scriptTarget = podcastScriptTarget(aiProviderConfig.get(), chosen.podcastScriptModel)
    if (scriptTarget === null) {
      throw new AppError(
        'invalid',
        'Choose a model that runs on this Mac to write the script, in Settings → Podcast.',
      )
    }
    const apiKey = await aiCredentials.read(scriptTarget.config)
    if (apiKey === null) {
      throw new AppError('auth', 'The model that writes the script is missing its API key.')
    }
    // The speech model is found and agreed to first: these steps name models
    // only, and the question can stay open for any length of time. Both
    // destinations are verified after it, right before the note is read.
    const speaker = await this.#speaker(scriptTarget, chosen.podcastSpeechModel, signal)
    await this.#agreed(at, { baseUrl: scriptTarget.config.baseUrl, model: speaker.name }, signal)
    const script = await this.#verify(scriptTarget, apiKey, signal)
    const speechTarget = podcastSpeechTarget(script, speaker.name)
    if (speechTarget === null) {
      throw new AppError('invalid', NEEDS_OLLAMA)
    }
    const speech = await this.#verify(speechTarget, '', signal)

    const source = await this.#source(at.path, generation)
    signal.throwIfAborted()
    if (source === null) {
      throw new AppError('notFound', 'This note is not on this Mac.')
    }
    const note = parseNote({ path: at.path, source })
    const body = splitFrontmatter(source).body
    if (body.trim() === '') {
      throw new AppError('invalid', 'This note is empty.')
    }

    this.#setStage(at.path, { kind: 'script' })
    const headings = podcastSections(note.headings, body)
    const written = await writePodcastScript({
      model: await languageModel.createFor(script, apiKey),
      note: {
        title: note.title,
        content: body,
        language: note.frontmatter.lang,
        sections: headings,
      },
      signal,
    })
    const spoken = written.turns.map((turn) => turn.text).join('\n')
    const language = spokenLanguage(spoken, note.frontmatter.lang)
    const voices = pickHostVoices(speaker.voices, language)

    const clips: PcmAudio[] = []
    // When each line starts in the joined audio, in seconds.
    const starts: number[] = []
    let seconds = 0
    for (const [index, turn] of written.turns.entries()) {
      signal.throwIfAborted()
      this.#setStage(at.path, { kind: 'speech', line: index + 1, lines: written.turns.length })
      const clip = await speakLine(
        onDeviceHttp,
        speech,
        { text: turn.text, voice: turn.speaker === 'A' ? voices.a : voices.b },
        signal,
      )
      seconds += index === 0 ? 0 : PODCAST_GAP_SECONDS
      starts.push(seconds)
      seconds += pcmSeconds(clip)
      clips.push(clip)
    }
    signal.throwIfAborted()

    this.#setStage(at.path, { kind: 'saving' })
    const file = joinWav(clips, PODCAST_GAP_SECONDS)
    // Checked here, while the note's earlier audio is still in the cache.
    if (file.byteLength > MAX_AUDIO_BYTES) {
      throw new AppError('unsupported', 'This audio is too long to keep. Try a shorter note.')
    }
    const now = clock.now()
    // The note's path as it is now: a rename during the job moved it.
    const episode: PodcastEpisode = {
      path: at.path,
      title: written.title,
      turns: written.turns.map(({ speaker, text }) => ({ speaker, text })),
      language,
      voices,
      scriptModel: script.config.model,
      speechModel: speech.config.model,
      seconds,
      sections: headings.map((heading, section) => {
        const first = written.turns.findIndex((turn) => turn.section === section)
        return { heading, start: starts[first] ?? null }
      }),
      bodyHash: noteBodyHash(body),
      createdAt: now,
      playedAt: now,
      audioBytes: file.byteLength,
    }
    const key = cacheKey(at.path)
    // The metadata is the commit marker: it goes first on the way out and
    // last on the way in, so a crash leaves no entry rather than a mixed one.
    await ipc.call('podcast_cache_delete', { key, generation }, voidSchema)
    ;(await this.#snapshot(generation)).episodes.delete(key)
    await ipc.callBinary('podcast_cache_write_audio', file, {
      [KEY_HEADER]: key,
      [GENERATION_HEADER]: String(generation),
    })
    await this.#writeMeta(key, episode, generation)
    // Asked for again: a play during the save lists the cache anew, and the
    // episode belongs in the listing that readers have now.
    const snapshot = await this.#snapshot(generation)
    snapshot.broken.delete(key)
    snapshot.episodes.set(key, episode)
    return episode
  }
}

function parseMeta(contents: string): EpisodeMeta | null {
  let raw: unknown
  try {
    raw = JSON.parse(contents)
  } catch {
    return null
  }
  const parsed = episodeMetaSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function createPodcastService(deps: PodcastServiceDeps): PodcastService {
  return new PodcastServiceImpl(deps)
}
