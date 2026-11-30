import { noop } from '@ocavue/utils'
import { describe, expect, it, vi } from 'vitest'
import type { MaybePromise } from '@reflect/utils'
import { MockLanguageModelV4 } from '@reflect/modules/ai/test'
import type { LanguageModelV4CallOptions, LanguageModelV4Usage } from '@ai-sdk/provider'
import { createAiCredentialService } from '../ai/ai-credential-service.ts'
import { createAiProviderConfigService } from '../ai/ai-provider-config-service.ts'
import { AppError } from '../errors.ts'
import { noteBodyHash } from '../markdown/index.ts'
import type { OpenAiCompatibleProviderConfig, Settings } from '../settings/schema.ts'
import {
  createTestAiKeyValidationService,
  createTestClockService,
  createTestGraphSessionService,
  createTestHttpService,
  createTestIdService,
  createTestIpcBridgeService,
  createTestLanguageModelService,
  createTestLoggerService,
  createTestNoteFileService,
  createTestOnDeviceModelService,
  createTestPlatformService,
  createTestSecretStoreService,
  createTestSettingsService,
} from '../testing/index.ts'
import {
  createPodcastService,
  PODCAST_GAP_SECONDS,
  podcastSectionStart,
  type PodcastState,
} from './podcast-service.ts'
import { joinWav, parseWav, pcmSeconds } from './wav.ts'

const USAGE: LanguageModelV4Usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}

const OLLAMA = 'http://localhost:11434/v1'

const WRITER: OpenAiCompatibleProviderConfig = {
  id: 'writer',
  provider: 'openai-compatible',
  model: 'qwen:latest',
  baseUrl: OLLAMA,
  keyHint: '',
  onDevice: { model: 'qwen:latest', baseUrl: OLLAMA, server: 'ollama' },
}

const VOICES = ['default', 'female-american-english', 'male-american-english', 'female-chinese']

const GENERATION = 3
const NOW = 2_000_000_000_000
const DAY_MS = 24 * 60 * 60 * 1000

const NOTE = 'notes/recording.md'
const OTHER = 'notes/other.md'
const MOVED = 'notes/recording-on-the-mac.md'
const FINAL = 'notes/recording-meetings.md'
const BODY = '# Recording\n\nThe recorder captures the microphone and the system audio.\n'
const SCRIPT = ['TITLE: How recording works', 'A: Ever lost a meeting?', 'B: All the time.'].join(
  '\n',
)

/**
 * One second of 16-bit mono audio at 8 Hz, as a WAV file.
 */
function lineAudio(): Uint8Array<ArrayBuffer> {
  return joinWav([{ sampleRate: 8, channels: 1, bitsPerSample: 16, data: new Uint8Array(16) }], 0)
}

interface SpeechRequest {
  model: string
  input: string
  voice: string
  response_format: string
}

interface SetupOptions {
  settings?: Partial<Settings>
  /**
   * The speech models installed in Ollama, beside the script model;
   * `speaker:latest` alone by default.
   */
  speakers?: string[]
  /**
   * Runs before each line is voiced; a pending promise holds the job there.
   */
  beforeLine?: (request: SpeechRequest) => MaybePromise<void>
  /**
   * Whether the app is the macOS desktop app; it is by default.
   */
  isMacosDesktop?: boolean
  /**
   * The stored settings cannot be read, so the service has only the defaults.
   */
  settingsLoadFails?: boolean
}

/**
 * The podcast service over an in-memory graph, cache and Ollama server. The
 * script model answers {@link SCRIPT}; every line answers one second of audio.
 */
async function setup(options: SetupOptions = {}) {
  const cache = new Map<string, { audio?: Uint8Array; meta?: string }>()
  const entry = (key: unknown) => {
    const name = String(key)
    const existing = cache.get(name) ?? {}
    cache.set(name, existing)
    return existing
  }
  const ipc = createTestIpcBridgeService({
    commands: {
      podcast_cache_list: () => {
        return [...cache].map(([key, value]) => ({
          key,
          meta: value.meta ?? null,
          audioBytes: value.audio?.byteLength ?? null,
        }))
      },
      podcast_cache_write_meta: (args) => {
        entry(args['key']).meta = String(args['contents'])
        return null
      },
      podcast_cache_read_audio: (args) => {
        const audio = cache.get(String(args['key']))?.audio
        if (audio === undefined) {
          throw new AppError('notFound', 'no cached podcast')
        }
        return audio.slice().buffer
      },
      podcast_cache_move_audio: (args) => {
        const from = cache.get(String(args['from']))
        if (from?.audio === undefined) {
          throw new AppError('notFound', 'no cached podcast audio')
        }
        if (cache.get(String(args['to']))?.audio !== undefined) {
          throw new AppError('invalid', 'audio is already under the new key')
        }
        entry(args['to']).audio = from.audio
        delete from.audio
        return null
      },
      podcast_cache_delete: (args) => {
        cache.delete(String(args['key']))
        return null
      },
    },
  })
  ipc.onBinaryCommand('podcast_cache_write_audio', (body, headers) => {
    expect(headers['x-podcast-generation']).toBe(String(GENERATION))
    entry(headers['x-podcast-key']).audio = body.slice()
    return null
  })

  const spoken: SpeechRequest[] = []
  const speakers = options.speakers ?? ['speaker:latest']
  const onDeviceHttp = createTestHttpService([
    {
      method: 'GET',
      url: 'http://localhost:11434/api/tags',
      reply: {
        status: 200,
        json: { models: [WRITER.model, ...speakers].map((name) => ({ name })) },
      },
    },
    {
      method: 'POST',
      url: 'http://localhost:11434/api/show',
      reply: async (request) => {
        const { model } = (await request.json()) as { model: string }
        return Response.json(
          speakers.includes(model)
            ? { capabilities: ['completion', 'speech'], voices: VOICES }
            : { capabilities: ['completion', 'tools'] },
        )
      },
    },
    {
      method: 'POST',
      url: `${OLLAMA}/audio/speech`,
      reply: async (request) => {
        const line = (await request.json()) as SpeechRequest
        await options.beforeLine?.(line)
        request.signal.throwIfAborted()
        spoken.push(line)
        return new Response(lineAudio(), { headers: { 'content-type': 'audio/wav' } })
      },
    },
  ])

  const prompts: LanguageModelV4CallOptions[] = []
  let script = SCRIPT
  const languageModel = createTestLanguageModelService(() => {
    return new MockLanguageModelV4({
      doGenerate: (callOptions) => {
        prompts.push(callOptions)
        return Promise.resolve({
          content: [{ type: 'text', text: script }],
          finishReason: { unified: 'stop' as const, raw: undefined },
          usage: USAGE,
          warnings: [],
        })
      },
    })
  })

  const noteFile = createTestNoteFileService({ generation: GENERATION })
  noteFile.set(NOTE, BODY)
  noteFile.set(OTHER, '# Other\n\nAnother note.\n')
  const settings = createTestSettingsService({
    aiProviders: [WRITER],
    defaultAiProviderId: WRITER.id,
    // The user has agreed to the speech model the job will use, unless a test says otherwise.
    podcastSpeechConsent: {
      baseUrl: OLLAMA,
      model: options.settings?.podcastSpeechModel ?? speakers[0] ?? 'speaker:latest',
    },
    ...options.settings,
  })
  if (options.settingsLoadFails === true) {
    settings.failLoad()
  }
  await settings.whenLoaded()
  const aiCredentials = createAiCredentialService({ secretStore: createTestSecretStoreService() })
  const onDeviceModels = createTestOnDeviceModelService()
  const clock = createTestClockService({ now: NOW })
  const logger = createTestLoggerService()
  const graphSession = createTestGraphSessionService({
    graph: { generation: GENERATION, indexGeneration: 9, localOnlyFolders: [] },
  })
  const service = createPodcastService({
    ipc,
    graphSession,
    settings,
    aiProviderConfig: createAiProviderConfigService({
      settings,
      credentials: aiCredentials,
      keyValidation: createTestAiKeyValidationService(),
      id: createTestIdService(),
    }),
    aiCredentials,
    onDeviceModels,
    onDeviceHttp,
    languageModel,
    noteFile,
    clock,
    logger,
    platform: createTestPlatformService({ isMacosDesktop: options.isMacosDesktop ?? true }),
  })
  const states: PodcastState[] = []
  service.subscribe(() => {
    states.push(service.get())
  })
  return {
    service,
    cache,
    ipc,
    graphSession,
    settings,
    spoken,
    prompts,
    noteFile,
    onDeviceModels,
    onDeviceHttp,
    clock,
    states,
    /** What the script model answers from now on. */
    setScript: (answer: string): void => {
      script = answer
    },
  }
}

describe('PodcastService.generate', () => {
  it('writes a script, voices each line and caches the joined audio', async () => {
    const { service, cache, spoken, prompts, states } = await setup()

    const episode = await service.generate(NOTE)

    expect(prompts).toHaveLength(1)
    expect(spoken).toEqual([
      {
        model: 'speaker:latest',
        input: 'Ever lost a meeting?',
        voice: 'female-american-english',
        response_format: 'wav',
      },
      {
        model: 'speaker:latest',
        input: 'All the time.',
        voice: 'male-american-english',
        response_format: 'wav',
      },
    ])
    expect(episode).toMatchObject({
      path: NOTE,
      title: 'How recording works',
      language: 'en',
      scriptModel: 'qwen:latest',
      speechModel: 'speaker:latest',
      seconds: 2 + PODCAST_GAP_SECONDS,
      createdAt: NOW,
      playedAt: NOW,
    })
    expect(cache.size).toBe(1)
    await expect(service.episode(NOTE)).resolves.toEqual(episode)
    await expect(service.episode(OTHER)).resolves.toBeNull()

    expect(states.map((state) => state.job?.stage.kind ?? 'idle')).toEqual([
      'preparing',
      'script',
      'speech',
      'speech',
      'saving',
      'idle',
    ])
    expect(service.get()).toEqual({ job: null, failure: null, revision: 1 })
  })

  it('records where the audio reaches each of the note’s sections', async () => {
    const { service, noteFile, prompts, setScript } = await setup()
    // The sections are the outline's rows: a heading as it reads, and not one
    // nested in a quote.
    noteFile.set(
      NOTE,
      [
        '# Recording\n\nIntro.',
        '## [[Setup guide|Setup]]\n\nA.',
        '> ## Quoted',
        '## **Use**\n\nB.',
        '## Limits\n\nC.\n',
      ].join('\n\n'),
    )
    setScript(
      [
        'TITLE: Recording',
        'A: A hook.',
        'SECTION: 1',
        'A: About setup.',
        'B: I see.',
        'SECTION: 3',
        'A: About limits.',
      ].join('\n'),
    )

    const episode = await service.generate(NOTE)

    // Every line is one second long, with the gap between lines.
    expect(episode.sections).toEqual([
      { heading: 'Setup', start: 1 + PODCAST_GAP_SECONDS },
      { heading: 'Use', start: null },
      { heading: 'Limits', start: 3 + 3 * PODCAST_GAP_SECONDS },
    ])
    expect(episode.turns[1]).toEqual({ speaker: 'A', text: 'About setup.' })
    expect(JSON.stringify(prompts[0]?.prompt)).toContain(String.raw`1. Setup\n2. Use\n3. Limits`)
    await expect(service.episode(NOTE)).resolves.toMatchObject({ sections: episode.sections })
  })

  it('verifies both models before it reads the note', async () => {
    const { service, onDeviceModels, noteFile, ipc } = await setup()
    onDeviceModels.setVerdict({ kind: 'refused', reason: 'This model routes off this Mac.' })
    noteFile.set(NOTE, `---\nprivate: true\n---\n${BODY}`)

    await expect(service.generate(NOTE)).rejects.toMatchObject({
      kind: 'auth',
      message: 'This model routes off this Mac.',
    })

    expect(ipc.calls()).toEqual([])
    expect(service.get().failure).toEqual({
      path: NOTE,
      message: 'This model routes off this Mac.',
    })
  })

  it('voices a private note, since both models run on this Mac', async () => {
    const { service, onDeviceModels, onDeviceHttp, noteFile } = await setup()
    noteFile.set(NOTE, `---\nprivate: true\n---\n${BODY}`)

    await service.generate(NOTE)

    expect(onDeviceModels.verifyCalls().map((call) => call.target.config.model)).toEqual([
      'qwen:latest',
      'speaker:latest',
    ])
    expect(
      onDeviceHttp.requests().every((request) => request.url.startsWith('http://localhost:')),
    ).toBe(true)
  })

  it('needs no speech model chosen: it takes the first one installed in Ollama', async () => {
    const { service } = await setup({
      speakers: ['speaker:latest', 'alto:latest'],
      settings: { podcastSpeechConsent: { baseUrl: OLLAMA, model: 'alto:latest' } },
    })

    await expect(service.generate(NOTE)).resolves.toMatchObject({ speechModel: 'alto:latest' })
  })

  it('voices with the chosen speech model', async () => {
    const { service, spoken } = await setup({
      speakers: ['speaker:latest', 'alto:latest'],
      settings: { podcastSpeechModel: 'speaker:latest' },
    })

    await expect(service.generate(NOTE)).resolves.toMatchObject({ speechModel: 'speaker:latest' })
    expect(spoken.every((line) => line.model === 'speaker:latest')).toBe(true)
  })

  it('asks for a script model when none runs on this Mac', async () => {
    const { service } = await setup({ settings: { aiProviders: [] } })

    await expect(service.generate(NOTE)).rejects.toThrow('to write the script')
  })

  it('says how to get a speech model when Ollama has none', async () => {
    const { service, prompts } = await setup({ speakers: [] })

    await expect(service.generate(NOTE)).rejects.toThrow('ollama pull lfm3-audio')
    expect(prompts).toEqual([])
  })

  it('refuses a chosen cloud model before asking Ollama about it', async () => {
    const { service, onDeviceHttp, prompts } = await setup({
      settings: { podcastSpeechModel: 'voice:cloud' },
    })

    await expect(service.generate(NOTE)).rejects.toMatchObject({ kind: 'auth' })

    const asked = onDeviceHttp
      .requests()
      .filter((request) => request.url.endsWith('/api/show'))
      .map((request) => request.body ?? '')
    expect(asked.some((body) => body.includes('voice:cloud'))).toBe(false)
    expect(prompts).toEqual([])
  })

  it('refuses a chosen model that cannot read aloud', async () => {
    const { service, prompts } = await setup({ settings: { podcastSpeechModel: 'qwen:latest' } })

    await expect(service.generate(NOTE)).rejects.toThrow('qwen:latest cannot read text aloud')
    expect(prompts).toEqual([])
  })

  it('refuses a script model whose server was not confirmed as Ollama', async () => {
    // The speech model borrows the script model's confirmation, and only an
    // Ollama server can be asked whether a model really runs on this Mac.
    const generic: OpenAiCompatibleProviderConfig = {
      ...WRITER,
      onDevice: { model: WRITER.model, baseUrl: OLLAMA, server: 'openai-compatible' },
    }
    const { service, spoken, prompts } = await setup({ settings: { aiProviders: [generic] } })

    await expect(service.generate(NOTE)).rejects.toThrow('Podcasts are voiced by Ollama')
    expect(spoken).toEqual([])
    expect(prompts).toEqual([])
  })

  it('runs one job at a time and lets a second ask for the same note join it', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { service, spoken } = await setup({ beforeLine: () => held })

    const first = service.generate(NOTE)
    const joined = service.generate(NOTE)
    await expect(service.generate(OTHER)).rejects.toThrow('Another note is being turned into audio')
    release()

    await expect(joined).resolves.toEqual(await first)
    expect(spoken).toHaveLength(2)
    expect(service.get().revision).toBe(1)
  })

  it('stops with its graph, and does not hold up the next graph’s first job', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { service, graphSession, cache } = await setup({ beforeLine: () => held })
    const stale = service.generate(NOTE)
    const stopped = expect(stale).rejects.toMatchObject({ name: 'AbortError' })

    graphSession.setGraph({ generation: GENERATION + 1, indexGeneration: 9, localOnlyFolders: [] })
    const next = service.generate(NOTE)
    release()

    await stopped
    // The old job's end must not clear the new job's state.
    expect(service.get().job).toMatchObject({ path: NOTE })
    await next.catch(noop)
    expect(cache.size).toBe(0)
  })

  it('stops when cancelled, with nothing cached and no failure to show', async () => {
    let cancelOnce: () => void = noop
    const context = await setup({ beforeLine: () => cancelOnce() })
    const { service } = context
    cancelOnce = () => {
      cancelOnce = noop
      service.cancel()
    }

    await expect(service.generate(NOTE)).rejects.toMatchObject({ name: 'AbortError' })

    expect(context.cache.size).toBe(0)
    // Every finished job says the cache may have changed, saved or not.
    expect(service.get()).toEqual({ job: null, failure: null, revision: 1 })
    await expect(service.generate(NOTE)).resolves.toMatchObject({ path: NOTE })
  })
})

describe('PodcastService cache', () => {
  it('returns the audio and restarts the expiry clock on a play', async () => {
    const { service, clock } = await setup()
    await service.generate(NOTE)
    clock.setNow(NOW + 3 * DAY_MS)

    const audio = await service.audio(NOTE)

    expect(audio).not.toBeNull()
    expect(pcmSeconds(parseWav(audio ?? new Uint8Array()))).toBe(2 + PODCAST_GAP_SECONDS)
    await expect(service.episode(NOTE)).resolves.toMatchObject({
      createdAt: NOW,
      playedAt: NOW + 3 * DAY_MS,
    })
    await expect(service.audio(OTHER)).resolves.toBeNull()
  })

  it('knows when the note changed since its audio was made', async () => {
    const { service, noteFile } = await setup()
    const episode = await service.generate(NOTE)
    await expect(service.isStale(episode)).resolves.toBe(false)

    noteFile.set(NOTE, `---\npodcast: true\n---\n${BODY}`)
    await expect(service.isStale(episode)).resolves.toBe(false)

    noteFile.set(NOTE, `${BODY}\nOne more paragraph.\n`)
    await expect(service.isStale(episode)).resolves.toBe(true)
  })

  it('finds audio that another window cached after this one listed the cache', async () => {
    const first = await setup()
    await expect(first.service.episode(NOTE)).resolves.toBeNull()
    const other = await setup()
    await other.service.generate(NOTE)
    for (const [key, entry] of other.cache) {
      first.cache.set(key, entry)
    }

    await expect(first.service.audio(NOTE)).resolves.not.toBeNull()
    await expect(first.service.episode(NOTE)).resolves.toMatchObject({ path: NOTE })
    expect(first.service.get().revision).toBe(1)
    expect(first.prompts).toEqual([])
  })

  it('plays what another window made since, and leaves its metadata as it is', async () => {
    const first = await setup()
    await first.service.generate(NOTE)
    const other = await setup()
    other.clock.setNow(NOW + DAY_MS)
    other.setScript('TITLE: Second take\nA: A new line.\nB: And another.\nA: A third.')
    await other.service.generate(NOTE)
    for (const [key, entry] of other.cache) {
      first.cache.set(key, entry)
    }

    const audio = await first.service.audio(NOTE)

    // Three lines, not the two this window made.
    expect(pcmSeconds(parseWav(audio ?? new Uint8Array()))).toBe(3 + 2 * PODCAST_GAP_SECONDS)
    await expect(first.service.episode(NOTE)).resolves.toMatchObject({
      title: 'Second take',
      createdAt: NOW + DAY_MS,
    })
    const [stored] = [...first.cache.values()]
    expect(JSON.parse(stored?.meta ?? '{}')).toMatchObject({ title: 'Second take' })
    expect(first.service.get().revision).toBe(2)
  })

  it('shows the new episode when another note was played while it was being saved', async () => {
    const { service, ipc, cache } = await setup()
    await service.generate(OTHER)
    ipc.onBinaryCommand('podcast_cache_write_audio', async (body, headers) => {
      cache.set(headers['x-podcast-key'] ?? '', { audio: body.slice() })
      // A play lists the cache again, between the audio and its metadata.
      await service.audio(OTHER)
      return null
    })

    await service.generate(NOTE)

    await expect(service.episode(NOTE)).resolves.toMatchObject({ path: NOTE })
  })

  it('is inert off macOS even with no graph open', async () => {
    const { service, graphSession, ipc } = await setup({ isMacosDesktop: false })
    graphSession.setGraph(null)

    await expect(service.remove(NOTE)).resolves.toBeUndefined()
    expect(ipc.calls()).toEqual([])
  })

  it('has no episode left for a note whose new audio could not be saved', async () => {
    const { service, ipc } = await setup()
    await service.generate(NOTE)
    ipc.onBinaryCommand('podcast_cache_write_audio', () => {
      throw new AppError('io', 'disk full')
    })

    await expect(service.generate(NOTE)).rejects.toMatchObject({ kind: 'io' })

    // The earlier audio went before the write, and this window knows it.
    await expect(service.episode(NOTE)).resolves.toBeNull()
    expect(service.get()).toMatchObject({ failure: { path: NOTE }, revision: 2 })
  })

  it('keeps the audio and its metadata together when another window replaces them mid-read', async () => {
    const first = await setup()
    await first.service.generate(NOTE)
    const other = await setup()
    other.clock.setNow(NOW + DAY_MS)
    other.setScript('TITLE: Second take\nA: A new line.\nB: And another.\nA: A third.')
    await other.service.generate(NOTE)
    // The other window's episode lands after this one listed the cache and
    // before it reads the audio.
    let replaced = false
    first.ipc.onCommand('podcast_cache_read_audio', (args) => {
      if (!replaced) {
        replaced = true
        for (const [key, entry] of other.cache) {
          first.cache.set(key, { ...entry })
        }
      }
      const audio = first.cache.get(String(args['key']))?.audio
      if (audio === undefined) {
        throw new AppError('notFound', 'no cached podcast')
      }
      return audio.slice().buffer
    })

    const audio = await first.service.audio(NOTE)

    expect(pcmSeconds(parseWav(audio ?? new Uint8Array()))).toBe(3 + 2 * PODCAST_GAP_SECONDS)
    const [stored] = [...first.cache.values()]
    expect(JSON.parse(stored?.meta ?? '{}')).toMatchObject({
      title: 'Second take',
      createdAt: NOW + DAY_MS,
    })
  })

  it('forgets an episode whose audio was deleted behind its back', async () => {
    const { service, cache } = await setup()
    await service.generate(NOTE)
    cache.clear()

    await expect(service.audio(NOTE)).resolves.toBeNull()
    await expect(service.episode(NOTE)).resolves.toBeNull()
    expect(service.get().revision).toBe(2)
  })
})

describe('PodcastService off the macOS desktop app', () => {
  it('has no episodes, deletes nothing and refuses to generate, without a native call', async () => {
    const { service, ipc } = await setup({ isMacosDesktop: false })

    await expect(service.episode(NOTE)).resolves.toBeNull()
    await expect(service.audio(NOTE)).resolves.toBeNull()
    await expect(service.remove(NOTE)).resolves.toBeUndefined()
    await expect(service.sweep()).resolves.toBe(0)
    await expect(service.generate(NOTE)).rejects.toMatchObject({ kind: 'unsupported' })
    expect(ipc.calls()).toEqual([])
  })
})

describe('PodcastService.remove', () => {
  it('deletes the episode and says the cache changed', async () => {
    const { service, cache } = await setup()
    await service.generate(NOTE)

    await service.remove(NOTE)

    expect(cache.size).toBe(0)
    await expect(service.episode(NOTE)).resolves.toBeNull()
    expect(service.get().revision).toBe(2)
    await expect(service.remove(NOTE)).resolves.toBeUndefined()
  })
})

describe('PodcastService.remove for a caller that outlived its graph', () => {
  it('asks for the graph the caller began in, not the one that is open', async () => {
    const { service, ipc } = await setup()

    await service.remove(NOTE, GENERATION - 1)

    expect(ipc.calls()).toContainEqual({
      command: 'podcast_cache_delete',
      args: { key: expect.any(String) as string, generation: GENERATION - 1 },
    })
  })
})

describe('PodcastService.move', () => {
  it('carries the episode to the note’s new path, without a second copy of the audio', async () => {
    const { service, cache, noteFile, ipc } = await setup()
    await service.generate(NOTE)
    noteFile.set(MOVED, BODY)
    await noteFile.delete(NOTE, GENERATION)
    const calls = ipc.calls().length

    await service.move(NOTE, MOVED)

    expect(cache.size).toBe(1)
    await expect(service.episode(NOTE)).resolves.toBeNull()
    await expect(service.episode(MOVED)).resolves.toMatchObject({ path: MOVED, createdAt: NOW })
    await expect(service.audio(MOVED)).resolves.not.toBeNull()
    // A rename, not a read and a write of the audio.
    const commands = ipc
      .calls()
      .slice(calls)
      .map((call) => call.command)
    expect(commands).toContain('podcast_cache_move_audio')
    // The renamed note still has a file, so the next expiry pass keeps its audio.
    await expect(service.sweep()).resolves.toBe(0)
  })

  it('does nothing twice: every window hears of the same move', async () => {
    const { service, cache, noteFile, ipc } = await setup()
    await service.generate(NOTE)
    noteFile.set(MOVED, BODY)
    await noteFile.delete(NOTE, GENERATION)
    await service.move(NOTE, MOVED)
    const calls = ipc.calls().length

    await service.move(NOTE, MOVED)

    expect(cache.size).toBe(1)
    await expect(service.episode(MOVED)).resolves.toMatchObject({ path: MOVED })
    // One fresh listing, and no write.
    expect(
      ipc
        .calls()
        .slice(calls)
        .map((call) => call.command),
    ).toEqual(['podcast_cache_list'])
  })

  it('does nothing while a note is still at the old path', async () => {
    // A notice that arrives after a graph switch is about another graph.
    const { service, ipc } = await setup()
    await service.generate(NOTE)
    const calls = ipc.calls().length

    await service.move(NOTE, MOVED)

    await expect(service.episode(NOTE)).resolves.toMatchObject({ path: NOTE })
    expect(ipc.calls().slice(calls)).toEqual([])
  })

  it('never replaces audio the new path already has', async () => {
    const { service, clock, noteFile } = await setup()
    await service.generate(NOTE)
    clock.setNow(NOW + DAY_MS)
    await service.generate(OTHER)
    await noteFile.delete(NOTE, GENERATION)

    await service.move(NOTE, OTHER)

    await expect(service.episode(OTHER)).resolves.toMatchObject({ createdAt: NOW + DAY_MS })
  })

  it('carries the episode through two renames asked back to back', async () => {
    const { service, cache, noteFile } = await setup()
    await service.generate(NOTE)
    // Both renames have landed by the time the first notice is handled.
    noteFile.set(FINAL, BODY)
    await noteFile.delete(NOTE, GENERATION)

    await Promise.all([service.move(NOTE, MOVED), service.move(MOVED, FINAL)])

    expect(cache.size).toBe(1)
    await expect(service.episode(FINAL)).resolves.toMatchObject({ path: FINAL, createdAt: NOW })
    await expect(service.sweep()).resolves.toBe(0)
  })

  it('saves under the new path when the note is renamed while its audio is being made', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { service, noteFile } = await setup({ beforeLine: () => held })
    const job = service.generate(NOTE)
    await vi.waitFor(() => {
      expect(service.get().job?.stage.kind).toBe('speech')
    })
    noteFile.set(MOVED, BODY)
    await noteFile.delete(NOTE, GENERATION)

    await service.move(NOTE, MOVED)
    expect(service.get().job).toMatchObject({ path: MOVED })
    release()

    await expect(job).resolves.toMatchObject({ path: MOVED })
    await expect(service.episode(MOVED)).resolves.toMatchObject({ path: MOVED })
    await expect(service.episode(NOTE)).resolves.toBeNull()
    // The audio is under the path that has a note, so it outlives the next expiry pass.
    await expect(service.sweep()).resolves.toBe(0)
  })

  it('leaves the episode alone when another window carried it over first', async () => {
    const { service, cache, noteFile, ipc } = await setup()
    await service.generate(NOTE)
    noteFile.set(MOVED, BODY)
    await noteFile.delete(NOTE, GENERATION)
    const toKey = noteBodyHash(MOVED)
    // The other window does its whole move right after this one listed the cache.
    let carried = false
    ipc.onCommand('podcast_cache_list', () => {
      const listing = [...cache].map(([key, value]) => ({
        key,
        meta: value.meta ?? null,
        audioBytes: value.audio?.byteLength ?? null,
      }))
      if (!carried) {
        carried = true
        const [[fromKey, entry] = ['', {}]] = [...cache]
        cache.delete(fromKey)
        const meta = JSON.stringify({ ...(JSON.parse(entry.meta ?? '{}') as object), path: MOVED })
        cache.set(toKey, { audio: entry.audio ?? new Uint8Array(), meta })
      }
      return listing
    })

    await service.move(NOTE, MOVED)

    // Nothing at the new path was touched by the window that came second.
    expect([...cache.keys()]).toEqual([toKey])
    await expect(service.episode(MOVED)).resolves.toMatchObject({ path: MOVED, createdAt: NOW })
    await expect(service.audio(MOVED)).resolves.not.toBeNull()
  })

  it('does not move a job that is making audio onto audio the new path already has', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = await setup()
    const existing = await first.service.generate(OTHER)
    const { service, cache, noteFile } = await setup({ beforeLine: () => held })
    for (const [key, entry] of first.cache) {
      cache.set(key, entry)
    }
    const job = service.generate(NOTE)
    await vi.waitFor(() => {
      expect(service.get().job?.stage.kind).toBe('speech')
    })
    await noteFile.delete(NOTE, GENERATION)

    await service.move(NOTE, OTHER)
    expect(service.get().job).toMatchObject({ path: NOTE })
    release()

    await expect(job).resolves.toMatchObject({ path: NOTE })
    // The audio that was already at the new path is still the one there.
    await expect(service.episode(OTHER)).resolves.toEqual(existing)
  })

  it('leaves the cache alone for a note with no audio', async () => {
    const { service, cache, noteFile } = await setup()
    await noteFile.delete(NOTE, GENERATION)

    await expect(service.move(NOTE, MOVED)).resolves.toBeUndefined()

    expect(cache.size).toBe(0)
  })
})

describe('PodcastService and the speech model’s go-ahead', () => {
  const ASKING = { kind: 'consent', model: 'speaker:latest', baseUrl: OLLAMA }

  it('waits for the go-ahead before a speech model first hears a note, then remembers it', async () => {
    const { service, settings, spoken, prompts } = await setup({
      settings: { podcastSpeechConsent: null },
    })
    const job = service.generate(NOTE)
    await vi.waitFor(() => {
      expect(service.get().job).toEqual({ path: NOTE, stage: ASKING })
    })
    // Nothing of the note has gone anywhere yet.
    expect(prompts).toEqual([])
    expect(spoken).toEqual([])

    service.allowSpeechModel()

    await expect(job).resolves.toMatchObject({ speechModel: 'speaker:latest' })
    expect(settings.get().podcastSpeechConsent).toEqual({
      baseUrl: OLLAMA,
      model: 'speaker:latest',
    })
    // The second job does not ask.
    await expect(service.generate(OTHER)).resolves.toMatchObject({ path: OTHER })
  })

  it('verifies both models after the go-ahead, however long the question stayed open', async () => {
    const { service, onDeviceModels, prompts } = await setup({
      settings: { podcastSpeechConsent: null },
    })
    const job = service.generate(NOTE)
    const refused = expect(job).rejects.toMatchObject({ kind: 'auth' })
    await vi.waitFor(() => {
      expect(service.get().job?.stage.kind).toBe('consent')
    })
    expect(onDeviceModels.verifyCalls()).toEqual([])
    // The writer starts routing off this Mac while the question is open.
    onDeviceModels.setVerdict({ kind: 'refused', reason: 'This model routes off this Mac.' })

    service.allowSpeechModel()

    await refused
    expect(prompts).toEqual([])
  })

  it('hears an answer given the moment the question appears', async () => {
    const { service } = await setup({ settings: { podcastSpeechConsent: null } })
    service.subscribe(() => {
      if (service.get().job?.stage.kind === 'consent') {
        service.allowSpeechModel()
      }
    })

    await expect(service.generate(NOTE)).resolves.toMatchObject({ path: NOTE })
  })

  it('stops when the question is declined the moment it appears', async () => {
    const { service } = await setup({ settings: { podcastSpeechConsent: null } })
    service.subscribe(() => {
      if (service.get().job?.stage.kind === 'consent') {
        service.cancel()
      }
    })

    await expect(service.generate(NOTE)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('asks again for any speech model but the one agreed to', async () => {
    const { service, settings } = await setup({
      speakers: ['speaker:latest', 'other:latest'],
      settings: {
        podcastSpeechModel: 'other:latest',
        podcastSpeechConsent: { baseUrl: OLLAMA, model: 'speaker:latest' },
      },
    })
    const job = service.generate(NOTE)
    await vi.waitFor(() => {
      expect(service.get().job?.stage).toEqual({ ...ASKING, model: 'other:latest' })
    })

    service.allowSpeechModel()

    await expect(job).resolves.toMatchObject({ speechModel: 'other:latest' })
    expect(settings.get().podcastSpeechConsent).toMatchObject({ model: 'other:latest' })
  })

  it('sends nothing when the question is declined', async () => {
    const { service, settings, spoken, prompts, cache } = await setup({
      settings: { podcastSpeechConsent: null },
    })
    const job = service.generate(NOTE)
    const stopped = expect(job).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => {
      expect(service.get().job?.stage.kind).toBe('consent')
    })

    service.cancel()

    await stopped
    expect(prompts).toEqual([])
    expect(spoken).toEqual([])
    expect(cache.size).toBe(0)
    expect(settings.get().podcastSpeechConsent).toBeNull()
    // A go-ahead with no job asking does nothing.
    service.allowSpeechModel()
    expect(settings.get().podcastSpeechConsent).toBeNull()
  })
})

describe('PodcastService.sweep', () => {
  it('deletes audio not played for the keep time', async () => {
    const { service, clock, cache } = await setup({ settings: { podcastRetentionDays: 14 } })
    await service.generate(NOTE)

    clock.setNow(NOW + 14 * DAY_MS)
    await expect(service.sweep()).resolves.toBe(0)

    clock.setNow(NOW + 14 * DAY_MS + 1)
    await expect(service.sweep()).resolves.toBe(1)
    expect(cache.size).toBe(0)
    await expect(service.episode(NOTE)).resolves.toBeNull()
  })

  it('keeps the audio of a note marked podcast: true', async () => {
    const { service, clock, noteFile } = await setup()
    await service.generate(NOTE)
    noteFile.set(NOTE, `---\npodcast: true\n---\n${BODY}`)
    await expect(service.isKept(NOTE)).resolves.toBe(true)
    await expect(service.isKept(OTHER)).resolves.toBe(false)

    clock.setNow(NOW + 400 * DAY_MS)

    await expect(service.sweep()).resolves.toBe(0)
    await expect(service.episode(NOTE)).resolves.toMatchObject({ path: NOTE })
  })

  it('counts from the last play, not from when the audio was made', async () => {
    const { service, clock } = await setup({ settings: { podcastRetentionDays: 14 } })
    await service.generate(NOTE)
    clock.setNow(NOW + 10 * DAY_MS)
    await service.audio(NOTE)

    clock.setNow(NOW + 20 * DAY_MS)

    await expect(service.sweep()).resolves.toBe(0)
  })

  it('deletes what an interrupted write left behind', async () => {
    const { service, cache } = await setup()
    cache.set('aaaaaaaaaaaaaaaa', { audio: new Uint8Array(4) })
    cache.set('bbbbbbbbbbbbbbbb', { meta: '{"path":"notes/gone.md"}' })

    await expect(service.sweep()).resolves.toBe(2)
    expect(cache.size).toBe(0)
  })

  it('leaves metadata it cannot read alone: a newer build may have written it', async () => {
    const { service, cache } = await setup()
    cache.set('cccccccccccccccc', { audio: new Uint8Array(4), meta: '{"version":2}' })

    await expect(service.sweep()).resolves.toBe(0)
    expect(cache.size).toBe(1)
  })

  it('deletes the audio of a note that no longer exists, expired or not', async () => {
    const { service, noteFile, cache } = await setup()
    await service.generate(NOTE)
    await noteFile.delete(NOTE, GENERATION)

    await expect(service.sweep()).resolves.toBe(1)
    expect(cache.size).toBe(0)
  })

  it('keeps the audio of a note that is only offloaded to iCloud', async () => {
    const { service, noteFile, cache } = await setup()
    await service.generate(NOTE)
    noteFile.evict(NOTE)

    await expect(service.sweep()).resolves.toBe(0)
    expect(cache.size).toBe(1)
  })

  it('keeps the audio of an offloaded note past the keep time: its flag cannot be read', async () => {
    const { service, clock, noteFile, cache } = await setup()
    await service.generate(NOTE)
    noteFile.set(NOTE, `---\npodcast: true\n---\n${BODY}`)
    noteFile.evict(NOTE)
    clock.setNow(NOW + 400 * DAY_MS)

    await expect(service.sweep()).resolves.toBe(0)
    expect(cache.size).toBe(1)
  })

  it('expires nothing while the stored keep time cannot be read', async () => {
    const made = await setup()
    await made.service.generate(NOTE)
    await made.service.generate(OTHER)
    const { service, clock, noteFile, cache } = await setup({ settingsLoadFails: true })
    for (const [key, entry] of made.cache) {
      cache.set(key, entry)
    }
    await noteFile.delete(OTHER, GENERATION)
    clock.setNow(NOW + 400 * DAY_MS)

    // The note that is gone still takes its audio with it.
    await expect(service.sweep()).resolves.toBe(1)
    expect(cache.size).toBe(1)
    await expect(service.episode(NOTE)).resolves.toMatchObject({ path: NOTE })
  })
})

describe('podcastSectionStart', () => {
  const sections = [
    { heading: 'Setup', start: 4 },
    { heading: 'Use **it**', start: 20 },
    { heading: 'Notes', start: null },
    { heading: 'Setup', start: 51 },
  ]

  it('finds a heading by its text, whatever Markdown marks or case it has', () => {
    expect(podcastSectionStart(sections, ['Setup', 'use it', 'Notes'], 1)).toBe(20)
  })

  it('matches the n-th of a repeated heading to the n-th', () => {
    const outline = ['Setup', 'Use it', 'Notes', 'Setup']

    expect(podcastSectionStart(sections, outline, 0)).toBe(4)
    expect(podcastSectionStart(sections, outline, 3)).toBe(51)
  })

  it('still finds the headings that are left after the note changed', () => {
    expect(podcastSectionStart(sections, ['New first', 'Use it'], 1)).toBe(20)
  })

  it('has no start for a section the script skipped or a heading it never saw', () => {
    expect(podcastSectionStart(sections, ['Setup', 'Use it', 'Notes'], 2)).toBeNull()
    expect(podcastSectionStart(sections, ['Brand new'], 0)).toBeNull()
    expect(podcastSectionStart(sections, ['Setup'], 5)).toBeNull()
  })
})
