import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { OllamaModels, OllamaSpeechModels, Settings } from '@reflect/core'
import {
  createTestCoreServices,
  createTestDatabaseService,
  createTestOnDeviceModelService,
} from '@reflect/core/testing'
import '@/test-utils/locator.ts'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { PodcastSection } from './podcast-section.tsx'

const OLLAMA = 'http://localhost:11434/v1'

const WRITERS: OllamaModels = {
  kind: 'ok',
  models: [{ name: 'qwen3.8:27b', parameterSize: '27.4B' }],
}

const SPEAKERS: OllamaSpeechModels = {
  kind: 'ok',
  models: [{ name: 'lfm3-audio:latest', voices: ['default', 'female-chinese', 'male-chinese'] }],
}

interface SetupOptions {
  readonly ollama?: OllamaModels
  readonly ollamaSpeech?: OllamaSpeechModels
  readonly settings?: Partial<Settings>
}

async function setup(options: SetupOptions = {}) {
  const app = createTestCoreServices({
    database: createTestDatabaseService(),
    onDeviceModels: createTestOnDeviceModelService({
      ollama: options.ollama ?? WRITERS,
      ollamaSpeech: options.ollamaSpeech ?? SPEAKERS,
    }),
  })
  onTestFinished(() => app.database.close())
  await renderInApp(<PodcastSection />, { core: app, settings: options.settings ?? {} })
  return { saved: (): Settings | undefined => app.settings.saves().at(-1) }
}

describe('PodcastSection', () => {
  it('needs no speech model chosen: it is automatic, and names what it will use', async () => {
    const { saved } = await setup()

    await expect
      .element(page.getByRole('combobox', { name: 'Speech model' }))
      .toMatchTextContent('Automatic · lfm3-audio:latest')
    expect(saved()?.podcastSpeechModel ?? null).toBeNull()
  })

  it('stores a chosen speech model by name; the go-ahead is asked when it first reads a note', async () => {
    const { saved } = await setup({
      ollamaSpeech: {
        kind: 'ok',
        models: [
          { name: 'lfm3-audio:latest', voices: ['default'] },
          { name: 'other-voice:latest', voices: [] },
        ],
      },
    })

    await page.getByRole('combobox', { name: 'Speech model' }).click()
    await page.getByRole('option', { name: 'other-voice:latest' }).click()

    await vi.waitFor(() => {
      expect(saved()?.podcastSpeechModel).toBe('other-voice:latest')
    })
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
    // Choosing is not agreeing: the job that first uses the model asks.
    expect(saved()?.podcastSpeechConsent ?? null).toBeNull()
    // A speech model is never an AI provider entry: it would be offered for chat.
    expect(saved()?.aiProviders).toEqual([])

    await page.getByRole('combobox', { name: 'Speech model' }).click()
    await page.getByRole('option', { name: 'Automatic · lfm3-audio:latest' }).click()
    await vi.waitFor(() => {
      expect(saved()?.podcastSpeechModel).toBeNull()
    })
  })

  it('says how to get a speech model when Ollama has none', async () => {
    await setup({ ollamaSpeech: { kind: 'ok', models: [] } })

    await expect.element(page.getByText(/Ollama has no speech model yet/)).toBeVisible()
    await expect.element(page.getByText('ollama pull lfm3-audio')).toBeVisible()
  })

  it('keeps showing the chosen speech model while Ollama is closed', async () => {
    await setup({
      ollamaSpeech: { kind: 'unreachable' },
      settings: { podcastSpeechModel: 'lfm3-audio:latest' },
    })

    await expect
      .element(page.getByRole('combobox', { name: 'Speech model' }))
      .toMatchTextContent('lfm3-audio:latest')
    await expect.element(page.getByText(/Ollama isn’t running on this Mac/)).toBeVisible()
  })

  it('sets up an Ollama model to write scripts once the user confirms it runs here', async () => {
    const { saved } = await setup()

    await page.getByRole('combobox', { name: 'Podcast script model' }).click()
    await page.getByRole('option', { name: 'qwen3.8:27b · 27.4B' }).click()
    await page.getByRole('button', { name: 'Turn on' }).click()

    await vi.waitFor(() => {
      const document = saved()
      expect(document?.aiProviders).toEqual([
        expect.objectContaining({
          provider: 'openai-compatible',
          model: 'qwen3.8:27b',
          onDevice: { model: 'qwen3.8:27b', baseUrl: OLLAMA, server: 'ollama' },
        }),
      ])
      expect(document?.podcastScriptModel).toEqual({
        configId: document?.aiProviders[0]?.id,
        modelId: 'qwen3.8:27b',
      })
    })
    // The summary model is its own choice and does not move.
    expect(saved()?.aiSummariesLocalModel).toBeNull()
  })

  it('stores a new number of days and refuses one out of range', async () => {
    const { saved } = await setup()
    const days = page.getByRole('textbox', { name: 'Days to keep podcast audio' })
    await expect.element(days).toHaveValue('14')

    await userEvent.fill(days, '0')
    await userEvent.keyboard('{Enter}')
    await expect
      .element(page.getByText('Enter a whole number of days from 1 to 365.'))
      .toBeVisible()
    expect(saved()?.podcastRetentionDays ?? 14).toBe(14)

    await userEvent.fill(days, '30')
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => {
      expect(saved()?.podcastRetentionDays).toBe(30)
    })
  })

  it('does not offer a speech model for writing scripts, and says so when one is in use', async () => {
    await setup({
      ollama: {
        kind: 'ok',
        models: [
          { name: 'lfm3-audio:latest', parameterSize: '2.1B' },
          { name: 'qwen3.8:27b', parameterSize: '27.4B' },
        ],
      },
      settings: {
        aiProviders: [
          {
            id: 'speaker',
            provider: 'openai-compatible',
            model: 'lfm3-audio:latest',
            baseUrl: OLLAMA,
            keyHint: '',
            onDevice: { model: 'lfm3-audio:latest', baseUrl: OLLAMA, server: 'ollama' },
          },
        ],
        defaultAiProviderId: 'speaker',
      },
    })
    await expect
      .element(page.getByText(/is a speech model and writes short, weak scripts/))
      .toBeVisible()

    await page.getByRole('combobox', { name: 'Podcast script model' }).click()

    await expect.element(page.getByRole('option', { name: 'qwen3.8:27b · 27.4B' })).toBeVisible()
    await expect
      .element(page.getByRole('option', { name: /lfm3-audio:latest · 2\.1B/ }))
      .not.toBeInTheDocument()
  })
})
