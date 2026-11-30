import { isShallowEqual } from '@ocavue/utils'
import type { MaybePromise } from '@reflect/utils'
import type {
  PodcastEpisode,
  PodcastService,
  PodcastStage,
  PodcastState,
} from '../podcast/podcast-service.ts'
import { joinWav } from '../podcast/wav.ts'
import { WritableStore } from '../store.ts'

/**
 * A call the scripted podcast service received.
 */
export interface TestPodcastCall {
  method: 'generate' | 'cancel' | 'allow' | 'audio' | 'remove' | 'move' | 'sweep'
  path?: string
  /**
   * Where a `move` took the episode.
   */
  to?: string
}

export interface TestPodcastServiceOptions {
  /**
   * The episodes cached at the start.
   */
  episodes?: readonly PodcastEpisode[]
  /**
   * Paths whose note changed since their episode was made.
   */
  stale?: readonly string[]
  /**
   * Paths whose note carries `podcast: true`.
   */
  kept?: readonly string[]
  /**
   * Runs inside every `generate`, before its episode is cached: a pending
   * promise holds the job, a rejection fails it.
   */
  onGenerate?: (path: string) => MaybePromise<void>
}

export interface TestPodcastService extends PodcastService {
  /**
   * Every `generate`, `cancel`, `audio`, `remove`, `move` and `sweep` call, in order.
   */
  calls(): readonly TestPodcastCall[]
  /**
   * Report a stage of the job `generate` is holding for `path`.
   */
  setStage(path: string, stage: PodcastStage): void
}

/**
 * Three seconds of silence, 8 kHz 16-bit mono: the audio every episode answers.
 */
function silence(): Uint8Array<ArrayBuffer> {
  return joinWav(
    [{ sampleRate: 8000, channels: 1, bitsPerSample: 16, data: new Uint8Array(48_000) }],
    0,
  )
}

/**
 * An episode of the note at `path`, for seeding and for `generate` answers.
 */
export function createTestPodcastEpisode(
  path: string,
  patch: Partial<PodcastEpisode> = {},
): PodcastEpisode {
  return {
    path,
    title: 'Test episode',
    turns: [
      { speaker: 'A', text: 'Hello.' },
      { speaker: 'B', text: 'Hi.' },
    ],
    language: 'en',
    voices: { a: 'default', b: 'default' },
    scriptModel: 'writer:latest',
    speechModel: 'speaker:latest',
    seconds: 3,
    sections: [],
    bodyHash: '0000000000000000',
    createdAt: 0,
    playedAt: 0,
    audioBytes: 48_044,
    ...patch,
  }
}

class TestPodcastServiceImpl implements TestPodcastService {
  readonly #options: TestPodcastServiceOptions
  readonly #episodes = new Map<string, PodcastEpisode>()
  readonly #log: TestPodcastCall[] = []
  readonly #store = new WritableStore<PodcastState>(
    { job: null, failure: null, revision: 0 },
    isShallowEqual,
  )
  #abort: AbortController | null = null
  #making: { path: string } | null = null

  constructor(options: TestPodcastServiceOptions) {
    this.#options = options
    for (const episode of options.episodes ?? []) {
      this.#episodes.set(episode.path, episode)
    }
  }

  readonly get = this.#store.get
  readonly subscribe = this.#store.subscribe

  episode(path: string): Promise<PodcastEpisode | null> {
    return Promise.resolve(this.#episodes.get(path) ?? null)
  }

  isStale(episode: PodcastEpisode): Promise<boolean> {
    return Promise.resolve(this.#options.stale?.includes(episode.path) === true)
  }

  audio(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
    this.#log.push({ method: 'audio', path })
    return Promise.resolve(this.#episodes.has(path) ? silence() : null)
  }

  async generate(path: string): Promise<PodcastEpisode> {
    this.#log.push({ method: 'generate', path })
    const controller = new AbortController()
    this.#abort = controller
    // Where the job's note is; `move` changes it, as in the real service.
    const at = { path }
    this.#making = at
    this.#setState({ job: { path, stage: { kind: 'preparing' } }, failure: null })
    try {
      await Promise.race([
        Promise.resolve(this.#options.onGenerate?.(path)),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(new DOMException('Podcast generation was cancelled.', 'AbortError'))
          })
        }),
      ])
    } catch (cause) {
      const failure = controller.signal.aborted
        ? null
        : { path, message: cause instanceof Error ? cause.message : String(cause) }
      this.#setState({ job: null, failure })
      throw cause
    } finally {
      this.#making = null
    }
    const episode = createTestPodcastEpisode(at.path)
    this.#episodes.delete(path)
    this.#episodes.set(at.path, episode)
    this.#setState({ job: null, revision: this.#store.get().revision + 1 })
    return episode
  }

  cancel(): void {
    this.#log.push({ method: 'cancel' })
    this.#abort?.abort()
  }

  remove(path: string): Promise<void> {
    this.#log.push({ method: 'remove', path })
    if (this.#episodes.delete(path)) {
      this.#setState({ revision: this.#store.get().revision + 1 })
    }
    return Promise.resolve()
  }

  allowSpeechModel(): void {
    this.#log.push({ method: 'allow' })
  }

  move(from: string, to: string): Promise<void> {
    this.#log.push({ method: 'move', path: from, to })
    if (this.#making?.path === from) {
      this.#making.path = to
    }
    const episode = this.#episodes.get(from)
    if (episode !== undefined) {
      this.#episodes.delete(from)
      this.#episodes.set(to, { ...episode, path: to })
      this.#setState({ revision: this.#store.get().revision + 1 })
    }
    return Promise.resolve()
  }

  isKept(path: string): Promise<boolean> {
    return Promise.resolve(this.#options.kept?.includes(path) === true)
  }

  sweep(): Promise<number> {
    this.#log.push({ method: 'sweep' })
    return Promise.resolve(0)
  }

  calls(): readonly TestPodcastCall[] {
    return [...this.#log]
  }

  setStage(path: string, stage: PodcastStage): void {
    this.#setState({ job: { path, stage } })
  }

  #setState(patch: Partial<PodcastState>): void {
    this.#store.set({ ...this.#store.get(), ...patch })
  }
}

/**
 * A scripted {@link PodcastService}: `generate` caches a fixed episode with
 * no model call, and every cached episode plays three seconds of silence.
 */
export function createTestPodcastService(
  options: TestPodcastServiceOptions = {},
): TestPodcastService {
  return new TestPodcastServiceImpl(options)
}
