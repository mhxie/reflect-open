/**
 * The voices of an episode's two hosts, as the speech model names them.
 */
export interface HostVoices {
  /**
   * The host who explains the note.
   */
  readonly a: string
  /**
   * The host who asks the questions.
   */
  readonly b: string
}

/**
 * The share of East Asian letters from which a text counts as written in one
 * of those languages. Chinese prose packs a sentence into few characters, so
 * a Chinese note full of English product names still clears it, while an
 * English note that quotes a Chinese phrase does not.
 */
const EAST_ASIAN_SHARE = 0.2

/**
 * The share of East Asian letters that are kana from which a text is Japanese.
 */
const KANA_SHARE = 0.1

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/**
 * The language a text is spoken in, as an ISO 639-1 code. A `declared`
 * language (a note's `lang` frontmatter) wins; otherwise the script of the
 * letters decides between Chinese, Japanese and Korean, and anything else
 * reads as English: alphabetic languages cannot be told apart by script.
 */
export function spokenLanguage(text: string, declared?: string): string {
  const primary = declared?.split('-')[0]?.toLowerCase()
  if (primary !== undefined && /^[a-z]{2,3}$/.test(primary)) {
    return primary
  }
  const han = count(text, /\p{Script=Han}/gu)
  const kana = count(text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu)
  const hangul = count(text, /\p{Script=Hangul}/gu)
  const eastAsian = han + kana + hangul
  const letters = count(text, /\p{L}/gu)
  if (letters === 0 || eastAsian / letters < EAST_ASIAN_SHARE) {
    return 'en'
  }
  if (kana / eastAsian >= KANA_SHARE) {
    return 'ja'
  }
  return hangul > han ? 'ko' : 'zh'
}

/**
 * The English name of a language code, lower-cased (`zh` gives `chinese`), or
 * `null` when the runtime does not know the code.
 */
export function languageName(language: string): string | null {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(language)
    return name === undefined || name === language ? null : name.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Choose the two hosts' voices for `language` from the voices a speech model
 * reports. Voices whose name carries the language's English name are
 * preferred, a female one for the first host and a male one for the second
 * when the names say so. This reads names, so it is a best guess: a model
 * that names its voices otherwise gets its `default` voice (or its first) for
 * both hosts, and an empty list asks for `default`.
 */
export function pickHostVoices(voices: readonly string[], language: string): HostVoices {
  const name = languageName(language)
  const matching = name === null ? [] : voices.filter((voice) => voice.toLowerCase().includes(name))
  const female = matching.find((voice) => voice.toLowerCase().includes('female'))
  // Not a lookbehind: the oldest WebKit the apps support cannot parse one.
  const male = matching.find((voice) => {
    const lower = voice.toLowerCase()
    return lower.includes('male') && !lower.includes('female')
  })
  if (female !== undefined && male !== undefined) {
    return { a: female, b: male }
  }
  const [first, second] = matching
  if (first !== undefined) {
    return { a: first, b: second ?? first }
  }
  const fallback = voices.find((voice) => voice === 'default') ?? voices[0] ?? 'default'
  return { a: fallback, b: fallback }
}
