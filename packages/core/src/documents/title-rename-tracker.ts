import type { ClockService, TimerHandle } from '../ports/clock-service.ts'
import { hasAuthoredTitle, parseNote } from '../markdown/extract.ts'
import { foldKey } from '../markdown/keys.ts'

/**
 * Settled-title detection for the auto-rename flow. A title change triggers a
 * graph-wide link rewrite and a file move (`docs/readable-filenames.md`), so it
 * fires on settled titles only: each debounced save of a half-typed title would
 * otherwise rewrite backlinks to junk.
 *
 * The tracker reduces the session's `onContent` stream to at most one pending
 * event:
 *
 * - `load`/`external` content re-baselines, so only local edits rewrite;
 * - `saved` content arms (or re-arms) a quiet timer;
 * - a settle point (blur, pane teardown, quit) fires the pending event now.
 */

export interface TitleRename {
  /**
   * The settled-away-from title, or `null` for a birth: the first authored
   * title on an untitled note. A birth rewrites no links and adds no alias, but
   * the file still adopts its slug name (Plan 17).
   */
  from: string | null
  to: string
  /**
   * The title this session's previous rename left behind, or `null` when this
   * rename starts a new chain (a first rename, or external content re-baselined).
   */
  previousAutoAlias: string | null
}

export interface TitleRenameTrackerOptions {
  /**
   * Graph-relative path (feeds title derivation's path fallback).
   */
  path: string
  onRename: (rename: TitleRename) => void
  quietMs?: number | undefined
  clock: ClockService
}

export interface TitleRenameTracker {
  /**
   * New ground truth from disk (load / adopted external change): re-baseline.
   */
  baseline(content: string): void
  /**
   * A user-driven save landed; arms (or re-arms) the quiet timer.
   */
  saved(content: string): void
  /**
   * A settle point (blur, teardown): fire any pending rename now.
   */
  settle(): void
  /**
   * The last fired rename did not land: back to the state before it, so the
   * next save renames again if the H1 still differs, and not if reverted.
   */
  restore(): void
  dispose(): void
}

const DEFAULT_QUIET_MS = 5000

/**
 * A note's title (what links resolve to) and its first H1, which may differ.
 */
interface Titles {
  readonly title: string
  readonly heading: string | null
}

class TitleRenameTrackerImpl implements TitleRenameTracker {
  readonly #path: string
  readonly #onRename: (rename: TitleRename) => void
  readonly #clock: ClockService
  readonly #quietMs: number
  #baselineTitles: Titles | null = null
  #pending: Titles | null = null
  #previousAutoAlias: string | null = null
  /**
   * The state the last fired rename replaced, for {@link TitleRenameTracker.restore}.
   */
  #beforeFire: { titles: Titles | null; previousAutoAlias: string | null } | null = null
  #timer: TimerHandle | null = null
  #disposed = false

  constructor(options: TitleRenameTrackerOptions) {
    this.#path = options.path
    this.#onRename = options.onRename
    this.#clock = options.clock
    this.#quietMs = options.quietMs ?? DEFAULT_QUIET_MS
  }

  baseline(content: string): void {
    this.#cancelTimer()
    this.#pending = null
    this.#baselineTitles = this.#titlesOf(content)
    this.#beforeFire = null
    // External content is a new ground truth: the alias chain this session was
    // building no longer describes it, so pruning stops here.
    this.#previousAutoAlias = null
  }

  saved(content: string): void {
    if (this.#disposed) {
      return
    }
    const current = this.#titlesOf(content)
    if (current === null) {
      // No title to rename to. Keep the baseline, so a later title still
      // compares against the old one.
      this.#cancelTimer()
      this.#pending = null
      return
    }
    const baseline = this.#baselineTitles
    if (baseline === null) {
      // A birth. It still waits for the quiet timer, because it moves the file
      // onto its slug name (Plan 17).
      this.#pending = current
      this.#cancelTimer()
      this.#timer = this.#clock.setTimeout(this.#fire, this.#quietMs)
      return
    }
    // The H1 is what the person edits, so an edit to it renames the note even
    // under a frontmatter `title:`, which the rename then rewrites to match.
    // Only an H1 the note had when loaded counts: one typed under a `title:`
    // may be a section heading. Saved content never changes frontmatter on
    // its own, so while the note has an H1 only the H1 is followed.
    const headingEdited =
      current.heading !== null &&
      baseline.heading !== null &&
      foldKey(current.heading) !== foldKey(baseline.heading)
    const to = headingEdited
      ? current.heading
      : current.heading === null
        ? current.title
        : baseline.title
    if (foldKey(to) === foldKey(baseline.title)) {
      // Resolution is case-insensitive, so a case change is not a rename, and a
      // reverted edit clears what was pending.
      this.#cancelTimer()
      this.#pending = null
      return
    }
    this.#pending = { title: to, heading: current.heading }
    this.#cancelTimer()
    this.#timer = this.#clock.setTimeout(this.#fire, this.#quietMs)
  }

  settle(): void {
    if (this.#pending !== null) {
      this.#fire()
    }
  }

  restore(): void {
    if (this.#beforeFire === null) {
      return
    }
    this.#baselineTitles = this.#beforeFire.titles
    this.#previousAutoAlias = this.#beforeFire.previousAutoAlias
    this.#beforeFire = null
  }

  dispose(): void {
    this.#disposed = true
    this.#cancelTimer()
    this.#pending = null
  }

  // Only an authored title counts. `parseNote` falls back to the filename stem,
  // and a baseline on that would make a new note's first heading a rename from
  // its ULID filename.
  #titlesOf(content: string): Titles | null {
    const parsed = parseNote({ path: this.#path, source: content })
    if (!hasAuthoredTitle(parsed)) {
      return null
    }
    const h1 = parsed.headings.find((heading) => heading.level === 1 && heading.text)
    return { title: parsed.title, heading: h1?.text ?? null }
  }

  #cancelTimer(): void {
    if (this.#timer !== null) {
      this.#clock.clearTimeout(this.#timer)
      this.#timer = null
    }
  }

  readonly #fire = (): void => {
    this.#cancelTimer()
    const pending = this.#pending
    if (this.#disposed || pending === null) {
      return
    }
    const from = this.#baselineTitles?.title ?? null
    const rename: TitleRename = {
      from,
      to: pending.title,
      previousAutoAlias: from === null ? null : this.#previousAutoAlias,
    }
    // A follow-up rename prunes the alias this one added, instead of adding
    // one alias per edit.
    this.#beforeFire = { titles: this.#baselineTitles, previousAutoAlias: this.#previousAutoAlias }
    this.#previousAutoAlias = from
    this.#baselineTitles = pending
    this.#pending = null
    this.#onRename(rename)
  }
}

export function createTitleRenameTracker(options: TitleRenameTrackerOptions): TitleRenameTracker {
  return new TitleRenameTrackerImpl(options)
}
