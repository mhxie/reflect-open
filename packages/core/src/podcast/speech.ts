import { timeoutSignal } from '@reflect/utils'
import { AppError } from '../errors.ts'
import type { HttpService } from '../ports/http-service.ts'
import type { VerifiedOnDeviceTarget } from '../privacy/on-device.ts'
import { parseWav, type PcmAudio } from './wav.ts'

/**
 * One line of a script and the voice that reads it.
 */
export interface SpokenLine {
  readonly text: string
  readonly voice: string
}

/**
 * A line is a few sentences; a model that takes longer than this is stuck.
 */
const LINE_TIMEOUT_MS = 2 * 60_000

/**
 * The most audio one line may answer with (about five minutes at 24 kHz).
 */
const MAX_LINE_BYTES = 16 * 1024 * 1024

async function readBoundedBytes(response: Response, maximumBytes: number): Promise<Uint8Array> {
  if (response.body === null) {
    throw new AppError('invalid', 'The speech model answered with no audio.')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        break
      }
      size += chunk.value.byteLength
      if (size > maximumBytes) {
        throw new AppError('invalid', 'The speech model answered with too much audio for a line.')
      }
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * Have the speech model behind `target` read one line aloud, through `http`,
 * the loopback-only transport (`OnDeviceHttpService`). The request goes to
 * the OpenAI-style `/audio/speech` route of the target's own endpoint and
 * model, so a verified target cannot be paired with another server. Rejects
 * with a `network` {@link AppError} when the server refuses or times out,
 * with `invalid` when the answer is not PCM WAV, and with the caller's abort
 * reason when `signal` aborts.
 */
export async function speakLine(
  http: HttpService,
  target: VerifiedOnDeviceTarget,
  line: SpokenLine,
  signal?: AbortSignal,
): Promise<PcmAudio> {
  const { baseUrl, model } = target.config
  let response: Response
  let bytes: Uint8Array
  try {
    response = await http.fetch(`${baseUrl.replace(/\/+$/u, '')}/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: line.text, voice: line.voice, response_format: 'wav' }),
      signal: timeoutSignal(LINE_TIMEOUT_MS, signal),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new AppError(
        'network',
        `The speech model could not read a line aloud (${response.status}).`,
      )
    }
    bytes = await readBoundedBytes(response, MAX_LINE_BYTES)
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof AppError) {
      throw cause
    }
    const timedOut = cause instanceof DOMException && cause.name === 'TimeoutError'
    throw new AppError(
      'network',
      timedOut
        ? 'The speech model took too long to read a line aloud.'
        : 'Could not reach the speech model. Check that Ollama is running.',
      { cause },
    )
  }
  return parseWav(bytes)
}
