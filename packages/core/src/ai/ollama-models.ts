import { timeoutSignal } from '@reflect/utils'
import { z } from 'zod'
import type { HttpService } from '../ports/http-service.ts'
import {
  isOllamaCloudModel,
  ollamaNativeUrl,
  readBoundedJson,
} from '../privacy/on-device-verification.ts'

/**
 * Where Ollama serves its OpenAI-compatible API on this Mac by default.
 */
export const OLLAMA_BASE_URL = 'http://localhost:11434/v1'

const TIMEOUT_MS = 5_000
const MAX_TAGS_BYTES = 1_048_576
const MAX_SHOW_BYTES = 1_048_576

const tagsSchema = z.object({
  models: z.array(
    z.object({
      name: z.string().min(1),
      details: z.object({ parameter_size: z.string().optional() }).optional(),
      remote_host: z.string().optional(),
      remote_model: z.string().optional(),
    }),
  ),
})

const showSchema = z.object({ capabilities: z.array(z.string()).optional() })

const speechShowSchema = z.object({
  capabilities: z.array(z.string()),
  voices: z.array(z.string()).catch([]).default([]),
})

/**
 * The capability Ollama lists for a model that turns text into speech.
 */
const SPEECH_CAPABILITY = 'speech'

/**
 * One model installed in Ollama.
 */
export interface OllamaModel {
  /**
   * The id requests name, tag included (`gemma4:31b`).
   */
  readonly name: string
  /**
   * Ollama's parameter-count label (`31B`), when it reports one.
   */
  readonly parameterSize: string | null
}

/**
 * What a look at the local Ollama server found.
 */
export type OllamaModels =
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'ok'; readonly models: readonly OllamaModel[] }

/**
 * Optional cancellation of a look at the Ollama server.
 */
export interface ListOllamaModelsOptions {
  signal?: AbortSignal | undefined
}

/**
 * Whether `model` can write text (`POST /api/show` lists `completion` among
 * its capabilities). An embedding model can't, and every summary request to
 * it would fail. A server too old to report capabilities, or a look that
 * fails or runs out of time, counts as able: the list stays what Ollama has
 * installed.
 */
async function canComplete(
  http: HttpService,
  model: string,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const response = await http.fetch(ollamaNativeUrl(OLLAMA_BASE_URL, 'show'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, verbose: false }),
      signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return true
    }
    const parsed = showSchema.safeParse(await readBoundedJson(response, MAX_SHOW_BYTES))
    return !parsed.success || parsed.data.capabilities?.includes('completion') !== false
  } catch {
    callerSignal?.throwIfAborted()
    return true
  }
}

/**
 * The models installed in the Ollama server on this Mac that can write a
 * summary (`GET /api/tags`, then each model's capabilities), through `http`,
 * the loopback-only transport (`OnDeviceHttpService`), sorted by name. Cloud
 * models are left out: Ollama runs them elsewhere, and on-device verification
 * refuses them. So are embedding models. `unreachable` covers a server that
 * is not running and one that does not answer like Ollama.
 */
export async function listOllamaModels(
  http: HttpService,
  options: ListOllamaModelsOptions = {},
): Promise<OllamaModels> {
  const signal = timeoutSignal(TIMEOUT_MS, options.signal)
  const installed = await installedOnThisMac(http, signal, options.signal)
  if (installed === null) {
    return { kind: 'unreachable' }
  }
  const models: OllamaModel[] = []
  // One look at a time: the loopback transport holds a few requests at once.
  for (const model of installed) {
    if (await canComplete(http, model.name, signal, options.signal)) {
      models.push({ name: model.name, parameterSize: model.details?.parameter_size ?? null })
    }
  }
  options.signal?.throwIfAborted()
  return { kind: 'ok', models: models.sort((left, right) => left.name.localeCompare(right.name)) }
}

/**
 * The models Ollama has installed and runs on this Mac (`GET /api/tags`,
 * without cloud models and remote aliases), or `null` when the server is not
 * running or does not answer like Ollama.
 */
async function installedOnThisMac(
  http: HttpService,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  baseUrl: string = OLLAMA_BASE_URL,
): Promise<z.infer<typeof tagsSchema>['models'] | null> {
  try {
    const response = await http.fetch(ollamaNativeUrl(baseUrl, 'tags'), { signal })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const parsed = tagsSchema.safeParse(await readBoundedJson(response, MAX_TAGS_BYTES))
    if (!parsed.success) {
      return null
    }
    return parsed.data.models.filter((model) => {
      return (
        !isOllamaCloudModel(model.name) && !model.remote_host?.trim() && !model.remote_model?.trim()
      )
    })
  } catch {
    callerSignal?.throwIfAborted()
    return null
  }
}

/**
 * A model installed in Ollama that turns text into speech.
 */
export interface OllamaSpeechModel {
  /**
   * The id requests name, tag included (`lfm3-audio:latest`).
   */
  readonly name: string
  /**
   * The voices the model reports, in its order; empty when it reports none.
   */
  readonly voices: readonly string[]
}

/**
 * What a look for speech models in the local Ollama server found.
 */
export type OllamaSpeechModels =
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'ok'; readonly models: readonly OllamaSpeechModel[] }

/**
 * What the Ollama server at `baseUrl` (its OpenAI-compatible base URL) says
 * about `model` as a speech model, through `http`, the loopback-only
 * transport: its voices, or `null` when the model does not list the `speech`
 * capability or the look fails. Unlike {@link listOllamaModels}, a failed
 * look does not count as able: a model that cannot speak fails every line.
 */
export async function ollamaSpeechModel(
  http: HttpService,
  baseUrl: string,
  model: string,
  options: ListOllamaModelsOptions = {},
): Promise<OllamaSpeechModel | null> {
  const signal = timeoutSignal(TIMEOUT_MS, options.signal)
  return await speechFacts(http, baseUrl, model, signal, options.signal)
}

async function speechFacts(
  http: HttpService,
  baseUrl: string,
  model: string,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Promise<OllamaSpeechModel | null> {
  try {
    const response = await http.fetch(ollamaNativeUrl(baseUrl, 'show'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, verbose: false }),
      signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const parsed = speechShowSchema.safeParse(await readBoundedJson(response, MAX_SHOW_BYTES))
    if (!parsed.success || !parsed.data.capabilities.includes(SPEECH_CAPABILITY)) {
      return null
    }
    return { name: model, voices: parsed.data.voices }
  } catch {
    callerSignal?.throwIfAborted()
    return null
  }
}

/**
 * Where to look for speech models, and optional cancellation.
 */
export interface ListOllamaSpeechModelsOptions extends ListOllamaModelsOptions {
  /**
   * The Ollama server's OpenAI-compatible base URL; {@link OLLAMA_BASE_URL}
   * when left out.
   */
  baseUrl?: string | undefined
}

/**
 * The speech models installed in an Ollama server on this Mac, with their
 * voices, sorted by name, through `http`, the loopback-only transport. Cloud
 * models are left out, as in {@link listOllamaModels}.
 */
export async function listOllamaSpeechModels(
  http: HttpService,
  options: ListOllamaSpeechModelsOptions = {},
): Promise<OllamaSpeechModels> {
  const baseUrl = options.baseUrl ?? OLLAMA_BASE_URL
  const signal = timeoutSignal(TIMEOUT_MS, options.signal)
  const installed = await installedOnThisMac(http, signal, options.signal, baseUrl)
  if (installed === null) {
    return { kind: 'unreachable' }
  }
  const models: OllamaSpeechModel[] = []
  // One look at a time: the loopback transport holds a few requests at once.
  for (const model of installed) {
    const speech = await speechFacts(http, baseUrl, model.name, signal, options.signal)
    if (speech !== null) {
      models.push(speech)
    }
  }
  options.signal?.throwIfAborted()
  return { kind: 'ok', models: models.sort((left, right) => left.name.localeCompare(right.name)) }
}
