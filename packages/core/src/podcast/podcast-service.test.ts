import { noop } from '@ocavue/utils'
import { describe, expect, it } from 'vitest'
import type { MaybePromise } from '@reflect/utils'
import { MockLanguageModelV4 } from '@reflect/modules/ai/test'
import type { LanguageModelV4CallOptions, LanguageModelV4Usage } from '@ai-sdk/provider'
import { createAiCredentialService } from '../ai/ai-credential-service.ts'
import { createAiProviderConfigService } from '../ai/ai-provider-config-service.ts'
import { AppError } from '../errors.ts'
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
    ...options.settings,
  })
  await settings.whenLoaded()
  const aiCredentials = createAiCredentialService({ secretStore: createTestSecretStoreService() })
  const onDeviceModels = createTestOnDeviceModelService()
  const clock = createTestClockService({ now: NOW })
  const logger = createTestLoggerService()
  const service = createPodcastService({
    ipc,
    graphSession: createTestGraphSessionService({
      graph: { generation: GENERATION, indexGeneration: 9, localOnlyFolders: [] },
    }),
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
    const { service } = await setup({ speakers: ['speaker:latest', 'alto:latest'] })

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
    expect(service.get()).toEqual({ job: null, failure: null, revision: 0 })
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

  it('deletes what an interrupted write left behind and metadata it cannot read', async () => {
    const { service, cache } = await setup()
    cache.set('aaaaaaaaaaaaaaaa', { audio: new Uint8Array(4) })
    cache.set('bbbbbbbbbbbbbbbb', { meta: '{"path":"notes/gone.md"}' })
    cache.set('cccccccccccccccc', { audio: new Uint8Array(4), meta: 'not json' })

    await expect(service.sweep()).resolves.toBe(3)
    expect(cache.size).toBe(0)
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
