import type { MaybePromise } from '@reflect/utils'
import { checkRoundTrip } from '@meowdown/markdown'
import { isLocalOnlyPath, NO_LOCAL_ONLY_FOLDERS } from '../graph/local-only.ts'
import { deferredCreationPolicy, type NoteCreationService } from '../graph/note-creation-service.ts'
import { isDaily } from '../graph/paths.ts'
import type { FileChange, FileChangeService } from '../indexing/file-change-service.ts'
import type { Unlisten } from '../unlisten.ts'
import type { LinkedDailyNoteService } from './linked-daily-note-service.ts'
import { createNoteSession, type NoteSessionDeps } from './note-session.ts'
import type {
  ManagedNoteSession,
  NoteContentOrigin,
  NoteSession,
  NoteSessionService,
} from './note-session-types.ts'

/**
 * How many unobserved sessions the service keeps.
 */
const MAX_IDLE_SESSIONS = 32

/**
 * The settle-time work of one session: the title rename that follows its saves.
 */
export interface SessionCoordinator {
  /**
   * Receives the session's known-on-disk content.
   */
  content(content: string, origin: NoteContentOrigin): void
  /**
   * A settle point (blur, last view gone, quit): fire any pending work now.
   */
  settle(): void
  /**
   * Resolves once fired settle-time work has landed.
   */
  settled(): MaybePromise<void>
  /**
   * The note moved to `path`.
   */
  retarget(path: string): void
  dispose(): void
}

export interface NoteSessionServiceDeps extends NoteSessionDeps {
  readonly fileChanges: FileChangeService
  readonly noteCreation: NoteCreationService
  readonly linkedDailyNotes: LinkedDailyNoteService
  /**
   * Creates the coordinator of a note that tracks renames.
   */
  readonly createCoordinator: (path: string) => SessionCoordinator
}

interface SessionEntry {
  readonly session: ManagedNoteSession
  readonly coordinator: SessionCoordinator | null
  /**
   * Whether a view shows the session.
   */
  observed: boolean
  /**
   * Whether the note file may hold text the session has not read.
   */
  stale: boolean
  /**
   * The running catch-up.
   */
  catchingUp: Promise<void> | null
}

class NoteSessionServiceImpl implements NoteSessionService {
  readonly #deps: NoteSessionServiceDeps
  readonly #entries = new Map<string, SessionEntry>()
  /**
   * The unobserved entries, least recently observed first.
   */
  readonly #idle = new Set<SessionEntry>()
  #nextId = 1
  #stopFileChanges: Unlisten | null = null

  constructor(deps: NoteSessionServiceDeps) {
    this.#deps = deps
  }

  sessionFor(path: string): NoteSession {
    return this.#entryFor(path).session
  }

  existingSessionFor(path: string, generation?: number): NoteSession | null {
    return this.#entryOf(path, generation)?.session ?? null
  }

  async currentSessionFor(path: string, generation?: number): Promise<NoteSession | null> {
    const entry = this.#entryOf(path, generation)
    if (entry === null) {
      return null
    }
    await this.#catchUp(entry)
    // The catch-up may have outlived the entry, or the session may have moved.
    return this.#entryOf(path, generation) === entry ? entry.session : null
  }

  /**
   * The entry of `path`, if any; with a `generation`, only one whose session
   * writes at that file generation now.
   */
  #entryOf(path: string, generation?: number): SessionEntry | null {
    const entry = this.#entries.get(path)
    return entry !== undefined &&
      (generation === undefined || entry.session.generation() === generation)
      ? entry
      : null
  }

  isObserved(path: string): boolean {
    return this.#entries.get(path)?.observed === true
  }

  prefetch(path: string): void {
    void this.#catchUp(this.#entryFor(path))
    this.#evict()
  }

  dirtyPaths(): string[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.session.isDirty())
      .map((entry) => entry.session.path)
  }

  invalidate(path: string): void {
    const entry = this.#entries.get(path)
    if (entry !== undefined) {
      this.#invalidate(entry)
    }
  }

  invalidateAll(): void {
    for (const entry of this.#entries.values()) {
      this.#invalidate(entry)
    }
  }

  moveSession(from: string, to: string): NoteSession | null {
    const entry = this.#entries.get(from)
    if (entry === undefined) {
      return null
    }
    entry.session.retarget(to)
    this.#rekey(entry, from, to)
    return entry.session
  }

  followDisplacement(
    from: string,
    to: string,
    incomingAtFrom: string | null,
    keptOut: boolean,
  ): boolean {
    const entry = this.#entries.get(from)
    if (entry === undefined || !entry.session.followDisplacement(to, incomingAtFrom, keptOut)) {
      return false
    }
    this.#rekey(entry, from, to)
    return true
  }

  /**
   * File `entry`, whose session already moved from `from` to `to`, under
   * `to`, with its title rename. A session already at `to` is disposed.
   */
  #rekey(entry: SessionEntry, from: string, to: string): void {
    const occupant = this.#entries.get(to)
    if (occupant !== undefined && occupant !== entry) {
      this.#drop(occupant)
    }
    if (this.#entries.get(from) === entry) {
      this.#entries.delete(from)
    }
    this.#entries.set(to, entry)
    entry.coordinator?.retarget(to)
  }

  discardSession(path: string): void {
    const entry = this.#entries.get(path)
    if (entry !== undefined) {
      this.#forget(entry)
      entry.session.discard()
      entry.coordinator?.dispose()
    }
  }

  async flushAll(): Promise<void> {
    await Promise.allSettled(
      [...this.#entries.values()].map(async (entry) => {
        await this.#flushAndSettle(entry)
        await entry.coordinator?.settled()
      }),
    )
  }

  releaseAll(): void {
    for (const entry of this.#entries.values()) {
      this.#drop(entry)
    }
  }

  #entryFor(path: string): SessionEntry {
    const existing = this.#entries.get(path)
    if (existing !== undefined) {
      return existing
    }
    const { noteCreation, createCoordinator, graphSession } = this.#deps
    const policy = deferredCreationPolicy(path)
    const localOnly = graphSession.get().session?.localOnly ?? NO_LOCAL_ONLY_FOLDERS
    // Opening a missing note inside a local-only folder never creates it.
    const lazyCreatable = policy.lazyCreatable && !isLocalOnlyPath(localOnly, path)
    // A note in a read-only local-only folder gets a coordinator too: a
    // rename follows a save, and its session never saves while the note is
    // there. A move out of the folder then finds the title already tracked.
    const coordinator = policy.trackRenames ? createCoordinator(path) : null
    const session = createNoteSession(this.#deps, {
      path,
      id: this.#nextId,
      classify: checkRoundTrip,
      createIfMissing: lazyCreatable,
      missingSeed:
        lazyCreatable && policy.seedsUntitled ? noteCreation.untitledNoteSeed() : undefined,
      onContent: (content, origin) => {
        coordinator?.content(content, origin)
        this.#ensureLinkedDailyNotes(session, content, origin)
      },
      onObservedChange: (observed) => {
        this.#observedChanged(entry, observed)
      },
    })
    this.#nextId += 1
    const entry: SessionEntry = {
      session,
      coordinator,
      observed: false,
      stale: true,
      catchingUp: null,
    }
    this.#entries.set(path, entry)
    this.#idle.add(entry)
    this.#stopFileChanges ??= this.#deps.fileChanges.subscribe(({ changes }) => {
      this.#onFileChanges(changes)
    })
    return entry
  }

  /**
   * Create the daily notes that a saved note links to, and the daily note of
   * a loaded day that has no file and that notes link to.
   */
  #ensureLinkedDailyNotes(session: NoteSession, content: string, origin: NoteContentOrigin): void {
    const graph = this.#deps.graphSession.get().session
    if (graph === null) {
      return
    }
    const { generation } = graph
    const { linkedDailyNotes } = this.#deps
    if (origin === 'saved') {
      // A note in a local-only folder never leaves this device, and neither
      // does a sign of the days it links to: no daily note is made for them.
      if (!isLocalOnlyPath(graph.localOnly, session.path)) {
        void linkedDailyNotes.ensureDailyNotesLinkedFrom(session.path, content, generation)
      }
    } else if (origin === 'load' && isDaily(session.path) && session.get().missing) {
      void linkedDailyNotes.ensureDailyNoteAt(session.path, generation)
    }
  }

  #observedChanged(entry: SessionEntry, observed: boolean): void {
    entry.observed = observed
    if (observed) {
      this.#idle.delete(entry)
      void this.#catchUp(entry)
      return
    }
    if (this.#entries.get(entry.session.path) !== entry) {
      return
    }
    this.#idle.add(entry)
    // No event reaches an unobserved session reliably: the next view checks the file.
    entry.stale = true
    void this.#flushAndSettle(entry)
    this.#evict()
  }

  #invalidate(entry: SessionEntry): void {
    if (entry.observed) {
      entry.session.externalChanged()
    } else {
      entry.stale = true
    }
  }

  /**
   * Bring a stale session up to date with the note file.
   */
  #catchUp(entry: SessionEntry): Promise<void> {
    entry.catchingUp ??= this.#revalidate(entry).finally(() => {
      entry.catchingUp = null
    })
    return entry.catchingUp
  }

  async #revalidate(entry: SessionEntry): Promise<void> {
    // A change during a read makes the entry stale again.
    while (entry.stale) {
      entry.stale = false
      await entry.session.revalidate()
    }
  }

  /**
   * Flush the session, then fire its settle-time work: the rename tracker
   * must have seen the final title.
   */
  async #flushAndSettle({ session, coordinator }: SessionEntry): Promise<void> {
    await session.flush()
    coordinator?.settle()
  }

  #onFileChanges(changes: readonly FileChange[]): void {
    for (const change of changes) {
      const entry = this.#entries.get(change.path)
      if (entry === undefined) {
        continue
      }
      const { session } = entry
      if (change.kind === 'upsert') {
        this.#invalidate(entry)
      } else if (!entry.observed && !session.isDirty() && !session.isSaving()) {
        this.#drop(entry)
      }
    }
  }

  /**
   * Dispose the least recently observed clean sessions beyond the idle limit.
   */
  #evict(): void {
    let excess = this.#idle.size - MAX_IDLE_SESSIONS
    for (const entry of this.#idle) {
      if (excess <= 0) {
        return
      }
      if (entry.session.isDirty() || entry.session.isSaving()) {
        continue
      }
      this.#drop(entry)
      excess -= 1
    }
  }

  #drop(entry: SessionEntry): void {
    const { session, coordinator } = entry
    this.#forget(entry)
    const flushed = session.dispose()
    if (coordinator !== null) {
      void flushed.then(() => {
        coordinator.settle()
        coordinator.dispose()
      })
    }
  }

  #forget(entry: SessionEntry): void {
    this.#idle.delete(entry)
    if (this.#entries.get(entry.session.path) === entry) {
      this.#entries.delete(entry.session.path)
    }
    if (this.#entries.size === 0) {
      this.#stopFileChanges?.()
      this.#stopFileChanges = null
    }
  }
}

export function createNoteSessionService(deps: NoteSessionServiceDeps): NoteSessionService {
  return new NoteSessionServiceImpl(deps)
}
