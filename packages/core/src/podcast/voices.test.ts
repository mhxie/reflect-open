import { describe, expect, it } from 'vitest'
import { languageName, pickHostVoices, spokenLanguage } from './voices.ts'

/**
 * A slice of what Ollama reports for `lfm3-audio`, in its order.
 */
const LFM_VOICES = [
  'default',
  'female-american-english',
  'male-american-english',
  'female-british-english',
  'male-british-english',
  'female-chinese',
  'male-chinese',
  'female-japanese',
  'male-japanese',
]

describe('spokenLanguage', () => {
  it('reads English prose as English', () => {
    expect(spokenLanguage('The recorder taps system audio through Core Audio.')).toBe('en')
  })

  it('reads Chinese prose with English product names as Chinese', () => {
    expect(spokenLanguage('录音功能用 Core Audio 采集系统声音，再交给 Whisper 转写。')).toBe('zh')
  })

  it('keeps English when a note only quotes a Chinese phrase', () => {
    const text = 'The settings screen labels this option 保留音频 and nothing else changes here.'

    expect(spokenLanguage(text)).toBe('en')
  })

  it('tells Japanese and Korean from Chinese', () => {
    expect(spokenLanguage('録音はシステムの音声を取り込みます。')).toBe('ja')
    expect(spokenLanguage('녹음기는 시스템 오디오를 캡처합니다.')).toBe('ko')
  })

  it('takes a declared language over the script of the letters', () => {
    expect(spokenLanguage('Bonjour tout le monde', 'fr-CA')).toBe('fr')
    expect(spokenLanguage('Bonjour tout le monde', 'not a code')).toBe('en')
  })

  it('reads text without letters as English', () => {
    expect(spokenLanguage('2026-11-29 14:02')).toBe('en')
  })
})

describe('languageName', () => {
  it('names a known code in English', () => {
    expect(languageName('zh')).toBe('chinese')
    expect(languageName('en')).toBe('english')
  })

  it('answers null for an unknown code', () => {
    expect(languageName('qqq')).toBeNull()
    expect(languageName('')).toBeNull()
  })
})

describe('pickHostVoices', () => {
  it('gives the hosts a female and a male voice of the language', () => {
    expect(pickHostVoices(LFM_VOICES, 'zh')).toEqual({ a: 'female-chinese', b: 'male-chinese' })
    expect(pickHostVoices(LFM_VOICES, 'en')).toEqual({
      a: 'female-american-english',
      b: 'male-american-english',
    })
  })

  it('uses the first two voices of the language when none names a gender', () => {
    expect(pickHostVoices(['chinese-anna', 'chinese-bo', 'english-cy'], 'zh')).toEqual({
      a: 'chinese-anna',
      b: 'chinese-bo',
    })
    expect(pickHostVoices(['chinese-anna', 'english-cy'], 'zh')).toEqual({
      a: 'chinese-anna',
      b: 'chinese-anna',
    })
  })

  it('falls back to the default voice when no name carries the language', () => {
    expect(pickHostVoices(LFM_VOICES, 'fr')).toEqual({ a: 'default', b: 'default' })
    expect(pickHostVoices(['serena', 'ryan'], 'zh')).toEqual({ a: 'serena', b: 'serena' })
    expect(pickHostVoices([], 'en')).toEqual({ a: 'default', b: 'default' })
  })
})
