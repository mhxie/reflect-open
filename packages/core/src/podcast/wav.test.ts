import { describe, expect, it } from 'vitest'
import { AppError } from '../errors.ts'
import { joinWav, parseWav, pcmSeconds, type PcmAudio } from './wav.ts'

/**
 * A 16-bit mono WAV file holding `samples`, with `dataLength` as the stated
 * length of its `data` chunk (the real length when omitted).
 */
function wavFile(samples: readonly number[], sampleRate = 8000, dataLength?: number): Uint8Array {
  const data = new Uint8Array(samples.length * 2)
  const dataView = new DataView(data.buffer)
  for (const [index, sample] of samples.entries()) {
    dataView.setInt16(index * 2, sample, true)
  }
  const file = joinWav([{ sampleRate, channels: 1, bitsPerSample: 16, data }], 0)
  if (dataLength !== undefined) {
    const view = new DataView(file.buffer)
    view.setUint32(4, 0xffffffff, true)
    view.setUint32(40, dataLength, true)
  }
  return file
}

function samplesOf(audio: PcmAudio): number[] {
  const view = new DataView(audio.data.buffer, audio.data.byteOffset, audio.data.byteLength)
  return Array.from({ length: audio.data.byteLength / 2 }, (_, index) => {
    return view.getInt16(index * 2, true)
  })
}

describe('parseWav', () => {
  it('reads the format and the samples', () => {
    const audio = parseWav(wavFile([1, -2, 3]))

    expect(audio).toMatchObject({ sampleRate: 8000, channels: 1, bitsPerSample: 16 })
    expect(samplesOf(audio)).toEqual([1, -2, 3])
  })

  it('reads to the end when a streamed file states a placeholder length', () => {
    const audio = parseWav(wavFile([7, 8, 9, 10], 24000, 0xffffffff))

    expect(samplesOf(audio)).toEqual([7, 8, 9, 10])
  })

  it('drops a trailing partial frame', () => {
    const file = wavFile([4, 5], 8000, 0xffffffff)
    const cut = file.subarray(0, file.byteLength - 1)

    expect(samplesOf(parseWav(cut))).toEqual([4])
  })

  it('skips chunks that come before the audio', () => {
    const file = wavFile([11, 12])
    const list = new Uint8Array([0x4c, 0x49, 0x53, 0x54, 3, 0, 0, 0, 1, 2, 3, 0])
    const withList = new Uint8Array(file.byteLength + list.byteLength)
    withList.set(file.subarray(0, 36))
    withList.set(list, 36)
    withList.set(file.subarray(36), 36 + list.byteLength)

    expect(samplesOf(parseWav(withList))).toEqual([11, 12])
  })

  it('rejects bytes that are not WAV', () => {
    const notWav = new TextEncoder().encode('{"error":{"message":"unsupported format"}}')

    expect(() => parseWav(notWav)).toThrow(AppError)
  })
})

describe('joinWav', () => {
  it('puts silence between the clips and states the real lengths', () => {
    const first = parseWav(wavFile([1, 2], 8))
    const second = parseWav(wavFile([3], 8))

    const joined = joinWav([first, second], 0.25)
    const audio = parseWav(joined)

    // A quarter second at 8 Hz is two frames of silence.
    expect(samplesOf(audio)).toEqual([1, 2, 0, 0, 3])
    expect(new DataView(joined.buffer).getUint32(40, true)).toBe(10)
    expect(pcmSeconds(audio)).toBeCloseTo(5 / 8)
  })

  it('refuses clips of different formats', () => {
    const first = parseWav(wavFile([1], 8000))
    const second = parseWav(wavFile([2], 24000))

    expect(() => joinWav([first, second], 0)).toThrow('changed audio format')
  })

  it('refuses an empty list', () => {
    expect(() => joinWav([], 0.25)).toThrow(AppError)
  })
})
