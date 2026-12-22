import { parseNote, splitFrontmatter } from '../markdown/index.ts'
import { sha256Hex } from '@reflect/utils'
import { isUnsegmented } from '../indexing/cjk.ts'
import {
  MAX_ASSET_TEXT_CHARS,
  type AssetDescriptionBody,
} from '../indexing/asset-description-text.ts'

/**
 * Sentence-aware note chunking (Plan 09). Sections split on headings, then
 * sentences accumulate toward a target size: small enough that a chunk is
 * about one idea, large enough that the embedding has context. Offsets are
 * whole-file positions (the same base the index uses for links), and each
 * chunk carries a content hash so unchanged chunks are never re-embedded.
 */

export interface NoteChunk {
  /**
   * Nearest enclosing heading's text, if any.
   */
  heading: string | null
  posFrom: number
  posTo: number
  text: string
  contentHash: string
}

/**
 * In addition to the character target, count approximate model tokens: a Han, kana or
 * Hangul character is about one token, other text about one per four
 * characters, so a thousand characters of Chinese would overrun the 512-token
 * window the embedding models read while the same span of English fits twice.
 */
const TARGET_CHARS = 1000
const TARGET_TOKENS = 300
/**
 * No chunk runs past this (the window less room for the title context).
 */
const MAX_TOKENS = 450
/**
 * A trailing chunk smaller than this merges into its predecessor.
 */
const MIN_TOKENS = 50
/**
 * Units for text above {@link TARGET_CHARS}, largest first. The locale is
 * fixed, so chunks do not depend on the device language.
 */
const SEGMENTERS = (['sentence', 'word', 'grapheme'] as const).map(
  (granularity) => new Intl.Segmenter('en', { granularity }),
)

/**
 * Split `text` into the largest units that fit {@link TARGET_CHARS}.
 */
function* splitLongText(text: string, [segmenter, ...smaller] = SEGMENTERS): Generator<string> {
  if (
    segmenter === undefined ||
    (text.length <= TARGET_CHARS && approxTokens(text) <= TARGET_TOKENS)
  ) {
    yield text
    return
  }
  for (const { segment } of segmenter.segment(text)) {
    yield* splitLongText(segment, smaller)
  }
}

/**
 * Approximate model tokens in `text` (see the size note above).
 */
export function approxTokens(text: string): number {
  let unsegmented = 0
  let other = 0
  for (const char of text) {
    if (isUnsegmented(char)) {
      unsegmented += 1
    } else if (char.trim() !== '') {
      other += 1
    }
  }
  return unsegmented + Math.ceil(other / 4)
}

/**
 * Split on sentence ends and blank lines, then segment spans over either target.
 */
function sentenceSpans(text: string, base: number): Array<{ from: number; to: number }> {
  const spans: Array<{ from: number; to: number }> = []
  let start = 0
  const push = (end: number): void => {
    for (const part of splitLongText(text.slice(start, end))) {
      spans.push({ from: base + start, to: base + start + part.length })
      start += part.length
    }
  }
  const breaks = /[.!?][)"'”]?\s+|[。！？；…]+[」』”’）)]*|\n{2,}/g
  for (const match of text.matchAll(breaks)) {
    push(match.index + match[0].length)
  }
  if (start < text.length) {
    push(text.length)
  }
  return spans
}

interface Section {
  heading: string | null
  from: number
  to: number
}

/**
 * Accumulate one run of text into chunks: sentence spans gather toward
 * {@link TARGET_TOKENS} without passing {@link MAX_TOKENS}; offsets are
 * `base`-relative into the enclosing document. No runt-tail merging here —
 * each caller owns its own merge rule (the note merges only its final chunk,
 * asset bodies merge per body).
 */
async function chunkRun(text: string, base: number, heading: string | null): Promise<NoteChunk[]> {
  const chunks: NoteChunk[] = []
  let chunkFrom = -1
  let chunkTo = -1
  let chunkTokens = 0
  const flush = async (): Promise<void> => {
    if (chunkFrom === -1) {
      return
    }
    const chunkText = text.slice(chunkFrom - base, chunkTo - base)
    if (chunkText.trim() === '') {
      chunkFrom = -1
      return
    }
    chunks.push({
      heading,
      posFrom: chunkFrom,
      posTo: chunkTo,
      text: chunkText,
      contentHash: await sha256Hex(chunkText),
    })
    chunkFrom = -1
  }
  for (const span of sentenceSpans(text, base)) {
    const spanTokens = approxTokens(text.slice(span.from - base, span.to - base))
    if (chunkFrom !== -1 && chunkTokens + spanTokens > MAX_TOKENS) {
      await flush()
    }
    if (chunkFrom === -1) {
      chunkFrom = span.from
      chunkTokens = 0
    }
    chunkTo = span.to
    chunkTokens += spanTokens
    if (chunkTo - chunkFrom >= TARGET_CHARS || chunkTokens >= TARGET_TOKENS) {
      await flush()
    }
  }
  await flush()
  return chunks
}

/**
 * Merge the final chunk into its predecessor when it is a runt (smaller than
 * {@link MIN_TOKENS}) under the same heading — a tail that reads better (and
 * embeds better) merged, unless the merge would overrun {@link MAX_TOKENS}.
 * `sliceText` re-slices the merged span from the source the positions index
 * into.
 */
async function mergeRuntTail(
  chunks: NoteChunk[],
  sliceText: (from: number, to: number) => string,
): Promise<NoteChunk[]> {
  if (chunks.length < 2) {
    return chunks
  }
  const last = chunks[chunks.length - 1]!
  const prev = chunks[chunks.length - 2]!
  const lastTokens = approxTokens(last.text)
  if (
    lastTokens >= MIN_TOKENS ||
    prev.heading !== last.heading ||
    approxTokens(prev.text) + lastTokens > MAX_TOKENS
  ) {
    return chunks
  }
  const text = sliceText(prev.posFrom, last.posTo)
  return [
    ...chunks.slice(0, -2),
    {
      heading: prev.heading,
      posFrom: prev.posFrom,
      posTo: last.posTo,
      text,
      contentHash: await sha256Hex(text),
    },
  ]
}

/**
 * Chunk a note's source into embedding units. Pure; empty input returns [].
 * Pass `parsed` when the caller already parsed the note to avoid a second
 * parse.
 */
export async function chunkNote(
  path: string,
  source: string,
  parsed = parseNote({ path, source }),
): Promise<NoteChunk[]> {
  const headings = parsed.headings

  const sections: Section[] = []
  const bodyStart = splitFrontmatter(source).bodyOffset
  const firstHeadingAt = headings.length > 0 ? headings[0]!.from : source.length
  if (firstHeadingAt > bodyStart) {
    sections.push({ heading: null, from: bodyStart, to: firstHeadingAt })
  }
  for (const [i, heading] of headings.entries()) {
    const to = i + 1 < headings.length ? headings[i + 1]!.from : source.length
    sections.push({ heading: heading.text, from: heading.from, to })
  }

  const chunks: NoteChunk[] = []
  for (const section of sections) {
    const text = source.slice(section.from, section.to)
    if (text.trim() === '') {
      continue
    }
    chunks.push(...(await chunkRun(text, section.from, section.heading)))
  }

  // Only the note's final chunk merges. Mid-note section tails keep their
  // historical shape, so existing chunk hashes and the re-embed skip hold.
  return await mergeRuntTail(chunks, (from, to) => source.slice(from, to))
}

/**
 * `assets/graphs/q4.png` → `q4.png` — the chunk heading for an asset body.
 */
function assetBasename(assetPath: string): string {
  return assetPath.split('/').pop() ?? assetPath
}

/**
 * Chunk a note's asset-description bodies (Plan 20) into embedding units
 * attributed to the referencing note. Each body chunks like a section whose
 * heading is the asset's filename. Positions are synthetic: they start at
 * `baseOffset` (past the end of the note source, which owns the real offsets)
 * and advance as if the bodies were appended to the note, so asset chunks
 * sort after note chunks. The combined text is capped at
 * {@link MAX_ASSET_TEXT_CHARS}, mirroring the FTS fold.
 */
export async function chunkAssetDescriptions(
  bodies: readonly AssetDescriptionBody[],
  baseOffset: number,
): Promise<NoteChunk[]> {
  const chunks: NoteChunk[] = []
  let offset = baseOffset
  let budget = MAX_ASSET_TEXT_CHARS
  for (const { assetPath, body } of bodies) {
    if (chunks.length > 0) {
      budget -= 2 // the FTS fold's joiner counts against its slice
    }
    if (budget <= 0) {
      break
    }
    const text = body.slice(0, budget)
    budget -= text.length
    const heading = assetBasename(assetPath)
    const bodyChunks = await mergeRuntTail(await chunkRun(text, offset, heading), (from, to) => {
      return text.slice(from - offset, to - offset)
    })
    chunks.push(...bodyChunks)
    offset += text.length + 2 // as if joined by the FTS fold's blank line
  }
  return chunks
}
