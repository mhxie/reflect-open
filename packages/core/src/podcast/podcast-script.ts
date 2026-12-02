import { noop } from '@ocavue/utils'
import { timeoutSignal } from '@reflect/utils'
import type { TargetModel } from '../ai/language-model-service.ts'
import { skipsReasoning } from '../ai/reasoning.ts'
import { AppError } from '../errors.ts'
import { renderInlineText } from '../markdown/inline-text.ts'
import type { VerifiedOnDeviceTarget } from '../privacy/on-device.ts'
import { languageName, spokenLanguage } from './voices.ts'

/**
 * A note rewritten as a conversation between two hosts, for the speech model
 * to read aloud. Only a model verified to run on this Mac writes one, so a
 * private note's body never needs the cloud gate here.
 */

/**
 * One host's turn. `A` explains the note; `B` asks the listener's questions.
 */
export interface PodcastTurn {
  readonly speaker: 'A' | 'B'
  readonly text: string
}

/**
 * A turn as the script model wrote it, with the note section it is about.
 */
export interface PodcastScriptTurn extends PodcastTurn {
  /**
   * Index into the sections the script was written for, or `null` for a turn
   * before the first section (the hook) and for a script that marks none.
   */
  readonly section: number | null
}

/**
 * The script of one episode.
 */
export interface PodcastScript {
  /**
   * The episode title the model gave, or empty.
   */
  readonly title: string
  readonly turns: readonly PodcastScriptTurn[]
}

/**
 * A note as the script writer reads it: its title and Markdown body.
 */
export interface PodcastScriptSource {
  readonly title: string
  readonly content: string
  /**
   * The note's declared language (`lang` frontmatter), when it has one.
   */
  readonly language?: string | undefined
  /**
   * The note's section headings in order ({@link podcastSections}). The
   * script covers them in this order and marks where each starts, so the
   * audio can be opened at a heading. Empty asks for no marks.
   */
  readonly sections?: readonly string[] | undefined
}

export interface WritePodcastScriptRequest {
  readonly model: TargetModel<VerifiedOnDeviceTarget>
  readonly note: PodcastScriptSource
  readonly signal?: AbortSignal | undefined
}

/**
 * Body characters sent to the model, the same cap a note summary uses: local
 * models often run with small contexts.
 */
export const MAX_PODCAST_SOURCE_CHARS = 12_000

/**
 * The most turns an episode keeps; a longer answer is cut here.
 */
export const MAX_PODCAST_TURNS = 60

/**
 * The most sections a script is asked to mark. A note with more headings gets
 * a script without marks: the model would have to write a turn per heading.
 */
export const MAX_PODCAST_SECTIONS = 24

/**
 * A local model writes a script slowly, and may have to load first.
 */
const SCRIPT_TIMEOUT_MS = 5 * 60_000

const RULES = `You turn a note into a short two-host podcast script.

Hosts:
- A knows the note well and explains it.
- B is curious, asks the questions a listener would ask, and reacts briefly.

Rules:
- Spoken language only: short turns of one to three sentences, contractions, natural reactions.
- No markdown, bullet lists, URLs, file paths, or code. Say things the way a person would say them aloud.
- Use only facts that are in the note. Do not invent details.
- Open with a one-line hook from A, and end with a one-line recap from B.
- Write 12 to 16 turns in total, alternating speakers.
`

const FORMAT = `Output format, plain text only:
TITLE: <episode title>
A: <what A says>
B: <what B says>
One turn per line, each starting with "A:" or "B:". Nothing else`

/**
 * The system prompt. With sections, the model is told their order and asked
 * for a `SECTION: <number>` line where each one starts. Checked against
 * qwen3.8:27b and gemma4:31b through Ollama: they mark every section, in
 * order, for notes of three to nine sections.
 */
function systemPrompt(sections: readonly string[], language: string): string {
  if (sections.length === 0) {
    return `${RULES}\n${FORMAT}.\n\n${languageRule(language)}`
  }
  const listing = sections.map((heading, index) => `${index + 1}. ${heading}`).join('\n')
  return [
    RULES,
    'The note has these sections, in this order:',
    listing,
    'Cover the sections in this order. Before the first turn about a section, write a line "SECTION: <number>" with that section\'s number. Do not repeat a section, and do not go back to an earlier one.',
    '',
    `${FORMAT} except the "SECTION:" lines.`,
    '',
    languageRule(language),
  ].join('\n')
}

const CHINESE_RULE =
  '用简体中文写脚本，口语化、自然。产品名、快捷键和技术术语保留英文原文，数字和版本号照常写出。'

function languageRule(language: string): string {
  if (language === 'zh') {
    return CHINESE_RULE
  }
  const name = languageName(language)
  return name === null
    ? 'Write the script in the language of the note.'
    : `Write the script in ${name.replace(/^\p{L}/u, (letter) => letter.toUpperCase())}.`
}

const TITLE_PATTERN = /^\s*TITLE\s*[:：]\s*(\S.*)$/i
const TURN_PATTERN = /^\s*(A|B)\s*[:：]\s*(\S.*)$/
const SECTION_PATTERN = /^\s*SECTION\s*[:：]\s*(\d+)\s*$/i

/**
 * Read a model's answer as a script: `TITLE:`, `SECTION:` and `A:` / `B:`
 * lines, with every other line dropped and at most {@link MAX_PODCAST_TURNS}
 * turns kept. A `SECTION: <number>` line puts the turns after it in that
 * section (one of `sectionCount`, counted from 1); a number out of range, or
 * one that goes back or repeats, is dropped, so sections only move forward.
 * `null` when fewer than two turns are left: that is not a conversation.
 */
export function parsePodcastScript(answer: string, sectionCount = 0): PodcastScript | null {
  let title = ''
  let section: number | null = null
  const turns: PodcastScriptTurn[] = []
  for (const line of answer.split(/\r?\n/)) {
    const titleMatch = TITLE_PATTERN.exec(line)
    if (titleMatch?.[1] !== undefined) {
      title = titleMatch[1].trim()
      continue
    }
    const marked = SECTION_PATTERN.exec(line)?.[1]
    if (marked !== undefined) {
      const index = Number(marked) - 1
      if (index >= 0 && index < sectionCount && (section === null || index > section)) {
        section = index
      }
      continue
    }
    const turnMatch = TURN_PATTERN.exec(line)
    const text = turnMatch?.[2]?.trim() ?? ''
    if (text !== '' && turns.length < MAX_PODCAST_TURNS) {
      turns.push({ speaker: turnMatch?.[1] === 'B' ? 'B' : 'A', text, section })
    }
  }
  return turns.length < 2 ? null : { title, turns }
}

/**
 * The section headings a script is written for, which are the rows of the
 * editor's outline: the note's headings in order, as they read (marks dropped,
 * a link reduced to its text), without a leading H1 (that is the note's
 * title), without the ones nested in a list or a quote, and without empty
 * ones. Empty when the note has more than {@link MAX_PODCAST_SECTIONS}.
 */
export function podcastSections(
  headings: readonly {
    readonly level: number
    readonly text: string
    readonly topLevel?: boolean
  }[],
  body: string,
): string[] {
  const titled = /^\s*#\s/u.test(body)
  const sections = headings
    .filter((heading) => heading.topLevel !== false)
    .filter((heading, index) => !(titled && index === 0 && heading.level === 1))
    .map((heading) => renderInlineText(heading.text))
    .filter((heading) => heading !== '')
  return sections.length > MAX_PODCAST_SECTIONS ? [] : sections
}

function classify(
  cause: unknown,
  sdk: Pick<typeof import('@reflect/modules/ai'), 'APICallError'>,
): Error {
  if (sdk.APICallError.isInstance(cause)) {
    const status = cause.statusCode ?? 0
    if (status === 401 || status === 403) {
      return new AppError('auth', `The model server rejected the request (${status}).`)
    }
    return new AppError('network', `The model server could not write the script (${status}).`)
  }
  if (cause instanceof DOMException && cause.name === 'TimeoutError') {
    return new AppError('network', 'Writing the script timed out.')
  }
  return cause instanceof Error ? cause : new Error(String(cause))
}

/**
 * Write the script for one note. The script is in the note's language: its
 * declared one, else the one its letters show. Rejects with an
 * {@link AppError} (`auth`, `network`) when the model cannot be reached, with
 * `invalid` when its answer holds no conversation, and with the caller's
 * abort reason when `signal` aborts.
 */
export async function writePodcastScript(
  request: WritePodcastScriptRequest,
): Promise<PodcastScript> {
  const { model, note, signal } = request
  const content = note.content.slice(0, MAX_PODCAST_SOURCE_CHARS)
  const language = spokenLanguage(content, note.language)
  const sections = note.sections ?? []
  const sdk = await import('@reflect/modules/ai')
  const abortSignal = timeoutSignal(SCRIPT_TIMEOUT_MS, signal)
  let answer: string
  try {
    const result = sdk.streamText({
      model: model.model,
      instructions: systemPrompt(sections, language),
      prompt: `Title: ${note.title}\n\nThe note:\n\n${content}`,
      ...(skipsReasoning(model.target) ? { reasoning: 'none' } : {}),
      abortSignal,
      maxRetries: 0,
      onError: noop,
    })
    for await (const part of result.stream) {
      if (part.type === 'error') throw part.error
    }
    abortSignal.throwIfAborted()
    answer = await result.text
  } catch (cause) {
    signal?.throwIfAborted()
    throw classify(cause, sdk)
  }
  const script = parsePodcastScript(answer, sections.length)
  if (script === null) {
    throw new AppError('invalid', 'The model did not write a usable script. Try again.')
  }
  return script
}
