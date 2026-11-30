import { AppError } from '../errors.ts'

/**
 * Uncompressed PCM audio, as a speech server's WAV answer carries it.
 */
export interface PcmAudio {
  readonly sampleRate: number
  readonly channels: number
  readonly bitsPerSample: number
  /**
   * Interleaved little-endian samples, a whole number of frames.
   */
  readonly data: Uint8Array
}

const HEADER_BYTES = 44
const PCM_FORMAT = 1

function tag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4))
}

/**
 * Decode a PCM WAV file. A streamed WAV states placeholder lengths (Ollama
 * writes `0xFFFFFFFF`), so the `data` chunk runs to the end of the bytes when
 * its stated length does not fit. Anything that is not PCM WAV throws an
 * `invalid` {@link AppError}.
 */
export function parseWav(bytes: Uint8Array): PcmAudio {
  if (bytes.byteLength < 12 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') {
    throw new AppError('invalid', 'The speech server did not answer with WAV audio.')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let format: Omit<PcmAudio, 'data'> | null = null
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(bytes, offset)
    const stated = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (id === 'fmt ' && start + 16 <= bytes.byteLength) {
      if (view.getUint16(start, true) !== PCM_FORMAT) {
        throw new AppError('invalid', 'The speech server answered with compressed WAV audio.')
      }
      format = {
        channels: view.getUint16(start + 2, true),
        sampleRate: view.getUint32(start + 4, true),
        bitsPerSample: view.getUint16(start + 14, true),
      }
    }
    if (id === 'data') {
      if (format === null) {
        break
      }
      const frameBytes = (format.channels * format.bitsPerSample) / 8
      if (!Number.isSafeInteger(frameBytes) || frameBytes === 0 || format.sampleRate === 0) {
        break
      }
      const available = bytes.byteLength - start
      const length = stated > 0 && stated <= available ? stated : available
      return { ...format, data: bytes.subarray(start, start + length - (length % frameBytes)) }
    }
    offset = start + stated + (stated % 2)
  }
  throw new AppError('invalid', 'The speech server answered with unreadable WAV audio.')
}

/**
 * How long `audio` plays, in seconds.
 */
export function pcmSeconds(audio: PcmAudio): number {
  return audio.data.byteLength / ((audio.sampleRate * audio.channels * audio.bitsPerSample) / 8)
}

/**
 * Join `clips` into one WAV file, with `gapSeconds` of silence between
 * neighbours. Every clip must share the first clip's format; a clip that does
 * not, or an empty list, throws an `invalid` {@link AppError}.
 */
export function joinWav(clips: readonly PcmAudio[], gapSeconds: number): Uint8Array<ArrayBuffer> {
  const first = clips[0]
  if (first === undefined) {
    throw new AppError('invalid', 'There is no audio to join.')
  }
  const { sampleRate, channels, bitsPerSample } = first
  for (const clip of clips) {
    if (
      clip.sampleRate !== sampleRate ||
      clip.channels !== channels ||
      clip.bitsPerSample !== bitsPerSample
    ) {
      throw new AppError('invalid', 'The speech server changed audio format between lines.')
    }
  }
  const frameBytes = (channels * bitsPerSample) / 8
  const gapBytes = Math.round(gapSeconds * sampleRate) * frameBytes
  const dataBytes =
    clips.reduce((total, clip) => total + clip.data.byteLength, 0) + gapBytes * (clips.length - 1)

  const file = new Uint8Array(HEADER_BYTES + dataBytes)
  const view = new DataView(file.buffer)
  const ascii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index))
    }
  }
  ascii(0, 'RIFF')
  view.setUint32(4, HEADER_BYTES - 8 + dataBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, PCM_FORMAT, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * frameBytes, true)
  view.setUint16(32, frameBytes, true)
  view.setUint16(34, bitsPerSample, true)
  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)

  // 8-bit PCM is unsigned, so its silence is the midpoint, not zero.
  const silence = bitsPerSample === 8 ? 0x80 : 0
  let offset = HEADER_BYTES
  for (const [index, clip] of clips.entries()) {
    if (index > 0) {
      file.fill(silence, offset, offset + gapBytes)
      offset += gapBytes
    }
    file.set(clip.data, offset)
    offset += clip.data.byteLength
  }
  return file
}
