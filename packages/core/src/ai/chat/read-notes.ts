import { z } from 'zod'
import { isAppError } from '../../errors.ts'
import { isLocalOnlyPath, type LocalOnlyFolders } from '../../graph/local-only.ts'
import type { DeviceNoteRead } from '../../graph/note-file-service.ts'
import { isNotePath } from '../../graph/paths.ts'
import { parseNote } from '../../markdown/extract.ts'
import { splitFrontmatter } from '../../markdown/frontmatter.ts'
import { localSafeNoteContent, type LocalSafe } from '../../privacy/local-checkers.ts'
import type { VerifiedModelTarget } from '../../privacy/on-device.ts'
import {
  isPrivateNoteError,
  notePrivate,
  type CloudNoteContent,
  type PrivacyService,
} from '../../privacy/privacy-service.ts'
import type { CloudSafe } from '../../privacy/cloud-safe.ts'

/**
 * The read_notes tool's input, output, and per-note reader.
 */

/**
 * The per-note refusal a private note's read returns — local-only notes share it.
 */
export const PRIVATE_NOTE_REFUSAL = 'This note is marked private and cannot be read by AI.'

/**
 * The per-path refusal for anything that is not a note: a hidden file
 * (`.git/config`, `.reflect/…`), an attachment, or an `assets/` description
 * sidecar, which read_assets reads instead.
 */
export const NOT_A_NOTE_REFUSAL =
  'Not a note path — pass .md note paths exactly as search_notes or the listings return them; read attachments with read_assets.'

/**
 * Cap on returned note content so one huge note can't flood the context.
 */
export const MAX_NOTE_CONTENT_CHARS = 24_000

/**
 * Cap on notes one read_notes call returns.
 */
export const MAX_READ_NOTES = 10

/**
 * One note in a {@link ReadNotesOutput}: its content, or a structured refusal/miss.
 */
export type ReadNoteResult =
  | { ok: true; note: CloudSafe<CloudNoteContent> | LocalSafe<CloudNoteContent> }
  | { ok: false; path: string; error: string }

/**
 * The read_notes output: one {@link ReadNoteResult} per path read, in order.
 */
export interface ReadNotesOutput {
  notes: ReadNoteResult[]
  /**
   * Requested paths past {@link MAX_READ_NOTES}, not read.
   */
  skipped: string[]
}

export const readNotesInput = z.object({
  paths: z
    .array(z.string().min(1))
    .min(1)
    .describe('Graph-relative note paths as the other tools return them, e.g. ["notes/abc.md"]'),
})

export interface ReadNoteDeps {
  /**
   * The cloud tier's reader: Rust refuses a note in a local-only folder
   * however its path is spelled, and the refusal surfaces as a
   * `PrivateNoteError`, which every tool already treats as private.
   */
  readNote: (path: string) => Promise<string>
  /**
   * The on-device tier's reader, which reports a local-only note instead of refusing it.
   */
  readDeviceNote: (path: string) => Promise<DeviceNoteRead>
  privacy: PrivacyService
  /**
   * The verified destination of the model the tools serve.
   */
  target: VerifiedModelTarget
  /**
   * The local-only folders of the graph the tools read.
   */
  localOnly: LocalOnlyFolders
}

/**
 * Build the per-note reader for read_notes: the body (frontmatter stripped,
 * capped), or a structured per-note miss/refusal so one bad path never fails
 * the batch. Content is minted CloudSafe only after the live private re-check
 * (the frontmatter flag and the local-only path rule); a verified on-device
 * model gets every note, minted LocalSafe with its provenance.
 *
 * Only note paths are read. The gate lives here rather than in the reader,
 * which read_assets also uses to read the `assets/` description sidecars.
 */
export function buildReadOneNote(deps: ReadNoteDeps) {
  const onDevice = deps.target.kind === 'on-device' ? deps.target : null
  return async function readOneNote(path: string): Promise<ReadNoteResult> {
    // The path is model-supplied: anything but a note is refused unread, and
    // so is a note inside a local-only folder, whatever its frontmatter says.
    if (!isNotePath(path)) {
      return { ok: false, path, error: NOT_A_NOTE_REFUSAL }
    }
    if (onDevice === null && isLocalOnlyPath(deps.localOnly, path)) {
      return { ok: false, path, error: PRIVATE_NOTE_REFUSAL }
    }
    let source: string
    let localOnly = false
    try {
      if (onDevice !== null) {
        const read = await deps.readDeviceNote(path)
        source = read.content
        localOnly = read.localOnly
      } else {
        source = await deps.readNote(path)
      }
    } catch (cause) {
      if (isAppError(cause) && cause.kind === 'notFound') {
        return { ok: false, path, error: 'No note exists at this path.' }
      }
      if (isPrivateNoteError(cause)) {
        return { ok: false, path, error: PRIVATE_NOTE_REFUSAL }
      }
      throw cause
    }
    const parsed = parseNote({ path, source })
    const { body } = splitFrontmatter(source)
    const truncated = body.length > MAX_NOTE_CONTENT_CHARS
    const content = {
      path,
      isPrivate: localOnly || notePrivate(source),
      title: parsed.title,
      content: truncated ? body.slice(0, MAX_NOTE_CONTENT_CHARS) : body,
      truncated,
    }
    try {
      return {
        ok: true,
        note:
          onDevice !== null
            ? localSafeNoteContent(deps.localOnly, onDevice, content)
            : deps.privacy.cloudSafeNoteContent(content),
      }
    } catch (cause) {
      if (isPrivateNoteError(cause)) {
        return { ok: false, path, error: PRIVATE_NOTE_REFUSAL }
      }
      throw cause
    }
  }
}
