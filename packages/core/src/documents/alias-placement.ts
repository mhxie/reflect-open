import { AppError } from '../errors.ts'
import { nextAliases } from '../indexing/rename.ts'
import { parseNote } from '../markdown/extract.ts'
import { foldKey } from '../markdown/keys.ts'
import type { FrontmatterPatch } from './note-session-frontmatter.ts'
import type { NoteDocumentService } from './note-document-service.ts'

/**
 * Frontmatter writes for a settled rename (Plan 07b): the renamed note
 * records the title it renamed *away from* as an alias, so any inbound link
 * the rewrite missed (or couldn't reach) still resolves to this note, and a
 * declared `title:` moves to the new title before the rewrite.
 *
 * Placement is a frontmatter commit (`NoteDocumentService.commitFrontmatter`):
 * it routes through the live session whenever the note is open — in the
 * renaming pane or a *reopened* one. A direct disk write under a reopened
 * dirty buffer would race the buffer's own save. Only when no session can
 * take the patch does it go to disk; a loading/clean session reconciles it
 * like any external change, and a header-only patch is body-safe even for
 * protected notes. That disk write lands only on the text the patch was
 * computed from, and is computed again over a concurrent change.
 */

/** A settled rename, `from` already known to be a real previous title. */
export interface SettledRename {
  from: string
  to: string
  /** The aliases this session's previous rename added (pruned, never user-authored ones). */
  previousAutoAliases: readonly string[]
}

/**
 * The frontmatter change a settled rename makes, and the aliases it adds.
 */
interface RenamePatch {
  readonly patch: FrontmatterPatch
  readonly added: string[]
}

/**
 * What a settled rename writes to the note's frontmatter: either the old
 * title as an alias, or, in a note that declares `title:`, the new title
 * there, which outranks the H1. The title moves only while it still holds
 * the title renamed from, so a newer retitle made meanwhile stands. Null when
 * nothing changes.
 */
function renamePatch(
  path: string,
  source: string,
  rename: SettledRename,
  part: 'alias' | 'title',
): RenamePatch | null {
  const { frontmatter } = parseNote({ path, source })
  if (part === 'alias') {
    const aliases = nextAliases(frontmatter.aliases, rename)
    return aliases === null
      ? null
      : { patch: { aliases }, added: addedAliases(frontmatter.aliases, aliases) }
  }
  const declared = frontmatter['title']
  return typeof declared === 'string' &&
    declared.trim() !== '' &&
    foldKey(declared.trim()) === foldKey(rename.from) &&
    declared.trim() !== rename.to
    ? { patch: { title: rename.to }, added: [] }
    : null
}

/** The entries of `next` that `current` did not already carry. */
function addedAliases(current: readonly string[], next: readonly string[]): string[] {
  const kept = new Set(current.map((alias) => foldKey(alias)))
  return next.filter((alias) => !kept.has(foldKey(alias)))
}

/**
 * Record `rename.from` as an alias on the note at `path`, returning the
 * aliases that were added (empty when nothing changed) so the next rename in
 * the chain can prune exactly those. Aliases are computed against the note's
 * **current** frontmatter at placement time — `aliases` replaces the whole
 * key, and any earlier snapshot can be stale (an external edit adopted
 * mid-rewrite, a racing chained rename): replacing from it would drop
 * concurrently-gained entries. Throws on failure; the caller owns reporting.
 */
export async function placeOldTitleAlias(
  noteDocuments: NoteDocumentService,
  path: string,
  rename: SettledRename,
  generation: number,
): Promise<string[]> {
  return (await patchForRename(noteDocuments, path, rename, generation, 'alias')).added
}

/**
 * Move a declared `title:` from `rename.from` to `rename.to`. Runs before any
 * link is rewritten to the new title, which would otherwise resolve nowhere.
 * Resolves whether a title moved (a note without `title:` has none). Throws
 * on failure, like {@link placeOldTitleAlias}.
 */
export async function moveDeclaredTitle(
  noteDocuments: NoteDocumentService,
  path: string,
  rename: SettledRename,
  generation: number,
): Promise<boolean> {
  return (await patchForRename(noteDocuments, path, rename, generation, 'title')).changed
}

/**
 * One frontmatter commit of the renamed note. The patch is made from the
 * text it lands on (the open session's buffer, else the file), so a change
 * made meanwhile is patched, never overwritten, and the commit resolves once
 * the patch has persisted: links are rewritten to a moved title next, and
 * quit-time teardown awaits a placed alias.
 */
async function patchForRename(
  noteDocuments: NoteDocumentService,
  path: string,
  rename: SettledRename,
  generation: number,
  part: 'alias' | 'title',
): Promise<{ changed: boolean; added: string[] }> {
  let change: RenamePatch | null = null
  await noteDocuments.commitFrontmatter(
    path,
    (source) => {
      if (source === null) {
        throw new AppError('notFound', `${path} does not exist`)
      }
      change = renamePatch(path, source, rename, part)
      return change?.patch ?? null
    },
    generation,
  )
  const made = change as RenamePatch | null
  return { changed: made !== null, added: made?.added ?? [] }
}
