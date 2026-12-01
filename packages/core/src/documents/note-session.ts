import type { ClockService, TimerHandle } from '../ports/clock-service.ts'
import {
  writeGenerationFor,
  type GraphSession,
  type GraphSessionSource,
} from '../graph/graph-session.ts'
import type { IdService } from '../ports/id-service.ts'
import type { LoggerService } from '../ports/logger-service.ts'
import { errorMessage, isAppError, AppError } from '../errors.ts'
import { WritableStore } from '../store.ts'
import type { Unlisten } from '../unlisten.ts'
import { isEditableLocalOnlyPath, isLocalOnlyReadOnlyPath } from '../graph/local-only.ts'
import type { WritableNoteFileService } from '../graph/note-file-service.ts'
import type { NoteRecovery } from '../graph/schemas.ts'
import { hasAuthoredTitle, parseNote } from '../markdown/extract.ts'
import {
  frontmatterPrivacy,
  parseFrontmatter,
  splitFrontmatter,
  upsertFrontmatter,
} from '../markdown/frontmatter.ts'
import type { NoteTitleMetadata } from '../markdown/note-title.ts'
import { notePrivate } from '../privacy/privacy-service.ts'
import { splitDoc } from './note-session-doc.ts'
import { frontmatterPatchToYaml, type FrontmatterPatch } from './note-session-frontmatter.ts'
import { isShallowEqual } from '@ocavue/utils'
import type {
  ManagedNoteSession,
  NoteSessionCommit,
  NoteSourceTransform,
  NoteSessionEditor,
  NoteSessionOptions,
  NoteSessionSnapshot,
  NoteSessionStatus,
} from './note-session-types.ts'
import { isSaveBlockingError } from './save-blocking-error.ts'

const DEFAULT_SAVE_DEBOUNCE_MS = 800

export interface NoteSessionDeps {
  readonly noteFile: WritableNoteFileService
  readonly clock: ClockService
  readonly logger: LoggerService
  readonly id: IdService
  readonly graphSession: GraphSessionSource
}

/**
 * Creates the state machine of one note.
 */
export function createNoteSession(
  deps: NoteSessionDeps,
  options: NoteSessionOptions,
): ManagedNoteSession {
  return new NoteSessionImpl(deps, options)
}

class NoteSessionImpl implements ManagedNoteSession {
  readonly id: number
  readonly #deps: NoteSessionDeps
  /**
   * The graph open at creation: every read and write is pinned to its generation.
   */
  readonly #graph: GraphSession | null
  readonly #classify: NoteSessionOptions['classify']
  readonly #onContent: NoteSessionOptions['onContent']
  readonly #onObservedChange: NoteSessionOptions['onObservedChange']
  readonly #store: WritableStore<NoteSessionSnapshot>
  /**
   * Whether the session has had a subscriber since it last reported none.
   */
  #observed = false
  #editor: NoteSessionEditor | null = null
  #editorRevision = 0
  readonly #createIfMissing: boolean
  readonly #missingSeed: NoteSessionOptions['missingSeed']
  readonly #saveDebounceMs: number

  /**
   * Mutable: a rename retargets the session in place (Plan 17).
   */
  path: string

  // Snapshot state.
  #status: NoteSessionStatus = 'loading'
  #loadedContent = ''
  #isProtected = false
  #dirty = false
  #missing = false
  #error: string | null = null
  #privateHeader = true
  #titleMetadata: NoteTitleMetadata | undefined = undefined
  #recovery: NoteRecovery | null = null
  #saveBlocked = false

  // Pipeline state.
  /**
   * The **body** the session holds (the editor never sees frontmatter). It is
   * behind the editor's document while `#bufferStale`.
   */
  #buffer = ''
  /**
   * True when the user edited the editor document after `#buffer` was last pulled.
   */
  #bufferStale = false
  /**
   * The exact frontmatter bytes (with delimiters), `''` when none.
   */
  #header = ''
  /**
   * The full content most recently read from or written to disk.
   */
  #disk = ''
  /**
   * The hash of `#disk`; `null` while no file holds that text.
   */
  #diskHash: string | null = null
  /**
   * The text the buffer was typed on: the base a checked write names. It
   * differs from `#disk` only after a merged write raced newer keystrokes.
   */
  #writeBase = ''
  #saveTimer: TimerHandle | null = null
  /**
   * Serializes writes so a flush can't interleave with a debounced save.
   */
  #saveChain: Promise<void> = Promise.resolve()
  /**
   * The count of save steps on `#saveChain` that have not settled.
   */
  #pendingSaves = 0
  /**
   * Settles when the latest load has committed its state; `null` before the first load.
   */
  #loadPromise: Promise<void> | null = null
  /**
   * Content of the write currently in flight (set when dispatched, before the
   * write resolves). The watcher event for our own save can arrive before the
   * write settles and `disk` updates — matching against this prevents a false
   * conflict when the user kept typing during the save.
   */
  #inFlightWrite: string | null = null
  /**
   * True while we push external content into the editor with `#applyToEditor`.
   */
  #applyingContent = false
  /**
   * A watcher event arrived during the load; replay reconciliation after it.
   */
  #missedChange = false
  #disposed = false
  /**
   * True while deletion has paused this session's persistence pipeline.
   */
  #deleting = false
  /**
   * Set by `discard`: the file is being deleted, so nothing writes it again.
   */
  #discarded = false

  /**
   * This session has queued a draft; saves resolve only their captured versions.
   */
  #recoveryHeld = false
  /**
   * The text this session last put into the recovery copy.
   */
  #heldContents: string | null = null
  #heldRecovery: NoteRecovery | null = null
  #restoredRecovery: NoteRecovery | null = null
  #recoveryVersion = 0
  #heldVersion = 0
  /**
   * Serializes recovery-copy IO, so a drop never overtakes an earlier keep.
   */
  #recoveryChain: Promise<void> = Promise.resolve()
  /**
   * Names this session's recovery copy: Rust replaces only this owner's
   * earlier copy. Made when the session first keeps one.
   */
  #recoveryOwner: string | null = null

  constructor(deps: NoteSessionDeps, options: NoteSessionOptions) {
    this.#deps = deps
    this.id = options.id
    this.#classify = options.classify
    this.#onContent = options.onContent
    this.#onObservedChange = options.onObservedChange
    this.#graph = deps.graphSession.get().session
    this.path = options.path
    this.#createIfMissing = options.createIfMissing ?? false
    this.#missingSeed = options.missingSeed
    this.#saveDebounceMs = options.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS
    this.#store = new WritableStore(this.#snapshot(), isShallowEqual)
  }

  readonly get = (): NoteSessionSnapshot => {
    return this.#store.get()
  }

  readonly subscribe = (listener: VoidFunction): Unlisten => {
    if (!this.#observed) {
      this.#observed = true
      this.#onObservedChange?.(true)
    }
    const unlisten = this.#store.subscribe(listener)
    return () => {
      unlisten()
      // A view that swaps its subscription within one task is still a view.
      queueMicrotask(() => {
        if (this.#observed && !this.#store.subscribed()) {
          this.#observed = false
          this.#onObservedChange?.(false)
        }
      })
    }
  }

  editorSeed(): string | null {
    return this.#status === 'ready' && !this.#isProtected ? this.#body() : null
  }

  isSaving(): boolean {
    return this.#pendingSaves > 0
  }

  retarget(to: string): void {
    this.path = to
    this.#emit()
  }

  editorRevision(): number {
    return this.#editorRevision
  }

  attachEditor(editor: NoteSessionEditor, revision: number): Unlisten {
    this.#pullBuffer(false)
    this.#editor = editor
    if (revision !== this.#editorRevision) {
      this.#applyToEditor(this.#buffer)
    }
    return () => {
      if (this.#editor === editor) {
        this.#pullBuffer(true)
        this.#editor = null
      }
    }
  }

  liveContent(): string | null {
    return this.#status === 'ready' ? this.#content() : null
  }

  isDirty(): boolean {
    this.#pullBuffer(false)
    return this.#dirty
  }

  #isUnpersisted(): boolean {
    return this.#status === 'ready' && this.#missing && this.#inFlightWrite === null
  }

  #snapshot(): NoteSessionSnapshot {
    return {
      path: this.path,
      status: this.#status,
      loadedContent: this.#loadedContent,
      protected: this.#isProtected,
      dirty: this.#dirty,
      isPrivate: this.#status === 'ready' ? notePrivate(this.#header) : true,
      missing: this.#missing,
      error: this.#error,
      privateHeader: this.#privateHeader,
      ...(this.#titleMetadata === undefined ? {} : { titleMetadata: this.#titleMetadata }),
      recovery: this.#recovery,
      saveBlocked: this.#saveBlocked,
    }
  }

  generation(): number | null {
    return this.#graph === null ? null : writeGenerationFor(this.#deps.graphSession, this.#graph)
  }

  /**
   * The generation every file call of this session carries; throws while the
   * session has no graph.
   */
  #fileGeneration(): number {
    if (this.#graph === null) {
      throw new AppError('noGraph', 'No graph is open.')
    }
    return writeGenerationFor(this.#deps.graphSession, this.#graph)
  }

  /**
   * Whether the session writes its note. One created while no graph was open
   * never does, and neither does one whose note is in a read-only local-only
   * folder, which the app reads but never edits: it tracks dirtiness, and
   * every save and commit declines. Judged on the path the session has now,
   * since a move can take the note into or out of such a folder.
   */
  #writes(): boolean {
    return this.#graph !== null && !isLocalOnlyReadOnlyPath(this.#graph.localOnly, this.path)
  }

  /**
   * Whether the session keeps its unsaved text in the graph's
   * `.reflect/recovery/` when a save can't land: only for a note in an
   * editable local-only folder, which has no Git history to fall back on.
   * Such a session keeps the buffer whenever it can't be saved (a failed
   * save, a teardown or quit with one), drops the copy it kept once a save
   * lands, offers an earlier session's copy on load, and blocks input while
   * saves are blocked ({@link NoteSessionSnapshot.saveBlocked}). Judged on the
   * path the session has now, like {@link NoteSessionImpl.#writes}.
   */
  #keepsRecovery(): boolean {
    return this.#graph !== null && isEditableLocalOnlyPath(this.#graph.localOnly, this.path)
  }

  /**
   * Keep `contents` as this session's copy for `forPath` and return the
   * ownership receipt for this version.
   */
  async #writeRecoveryCopy(
    forPath: string,
    contents: string,
    sourceRevision: string | null,
  ): Promise<NoteRecovery> {
    this.#recoveryOwner ??= this.#deps.id.uuid().replaceAll('-', '')
    return await this.#deps.noteFile.writeRecovery(
      forPath,
      contents,
      this.#recoveryOwner,
      sourceRevision,
      this.#fileGeneration(),
    )
  }

  /**
   * The newest unresolved copy any session kept for `forPath`, or `null`.
   */
  async #readRecoveryCopy(forPath: string): Promise<NoteRecovery | null> {
    return await this.#deps.noteFile.readRecovery(forPath, this.#fileGeneration())
  }

  /**
   * Drop exactly `copy`; a missing or newer copy stays untouched.
   */
  async #clearRecoveryCopy(forPath: string, copy: NoteRecovery): Promise<void> {
    await this.#deps.noteFile.clearRecovery(
      forPath,
      copy.ownerId,
      copy.token,
      this.#fileGeneration(),
    )
  }

  #emit(): void {
    if (!this.#disposed) {
      this.#store.set(this.#snapshot())
    }
  }

  /**
   * Re-classify the live header after it changed. The whole document is
   * classified, not the header alone: a frontmatter block behind a leading
   * byte-order mark splits as body, yet the shared fail-closed classifier
   * counts it.
   */
  #classifyHeader(): void {
    this.#privateHeader = frontmatterPrivacy(this.#header + this.#buffer).kind !== 'public'
    const { data } = parseFrontmatter(splitFrontmatter(this.#header).raw)
    const next: NoteTitleMetadata | undefined =
      data.display_title || data.lang
        ? { displayTitle: data.display_title, lang: data.lang }
        : undefined
    // The snapshot is compared key by key: keep the object while it says the same.
    if (
      next?.displayTitle !== this.#titleMetadata?.displayTitle ||
      next?.lang !== this.#titleMetadata?.lang ||
      (next === undefined) !== (this.#titleMetadata === undefined)
    ) {
      this.#titleMetadata = next
    }
  }

  /**
   * Queue recovery-copy IO behind any earlier; a failure is logged, never thrown.
   */
  #enqueueRecovery(step: () => Promise<void>): void {
    this.#recoveryChain = this.#recoveryChain.then(step).catch((cause: unknown) => {
      this.#deps.logger.error('failed to keep or drop unsaved note text:', cause)
    })
  }

  /**
   * Keep this session's unsaved document where a later launch finds it. Runs
   * after `dispose` too: a teardown flush that fails is exactly when the text
   * must survive the session.
   */
  #preserveBuffer(): void {
    if (!this.#keepsRecovery() || this.#discarded) {
      return
    }
    const forPath = this.path
    // The editor's latest text: a copy of a stale buffer would lose keystrokes.
    const contents = this.#content()
    if (this.#recoveryHeld && this.#heldContents === contents) {
      return // already kept (a teardown flushes, then disposes)
    }
    this.#recoveryHeld = true
    this.#heldContents = contents
    this.#recoveryVersion += 1
    const version = this.#recoveryVersion
    const sourceRevision = this.#missing ? null : this.#writeBase
    if (this.#recovery !== null) {
      this.#recovery = null
      this.#emit()
    }
    this.#enqueueRecovery(async () => {
      try {
        this.#heldRecovery = await this.#writeRecoveryCopy(forPath, contents, sourceRevision)
        this.#heldVersion = version
      } catch (cause) {
        if (this.#recoveryVersion === version) {
          this.#recoveryHeld = this.#heldRecovery !== null
          this.#heldContents = this.#heldRecovery?.contents ?? null
        }
        throw cause
      }
    })
  }

  async #refreshRecovery(forPath: string): Promise<void> {
    const next = this.#keepsRecovery() ? await this.#readRecoveryCopy(forPath) : null
    if (!this.#disposed && this.path === forPath && this.#restoredRecovery === null) {
      this.#recovery = next
      this.#emit()
    }
  }

  /**
   * A write clears only copies that existed when it began.
   */
  #clearHeldRecovery(throughVersion: number, restored: NoteRecovery | null): void {
    if (this.#graph === null || (!this.#recoveryHeld && restored === null)) {
      return
    }
    const forPath = this.path
    this.#enqueueRecovery(async () => {
      if (this.#heldRecovery !== null && this.#heldVersion <= throughVersion) {
        await this.#clearRecoveryCopy(forPath, this.#heldRecovery)
        this.#heldRecovery = null
      }
      if (restored !== null) {
        await this.#clearRecoveryCopy(forPath, restored)
        if (this.#restoredRecovery?.token === restored.token) {
          this.#restoredRecovery = null
        }
      }
      if (this.#recoveryVersion <= throughVersion) {
        this.#recoveryHeld = false
        this.#heldContents = null
      }
      await this.#refreshRecovery(forPath)
    })
  }

  /**
   * Queue a write of the buffer. With `retryOnFailure`, a failed write queues one more.
   */
  #save(retryOnFailure: boolean): void {
    // A discarded session never writes: its file is being deleted, so any
    // save, including an already-queued step, would recreate it. Neither does
    // a session that writes nothing.
    if (
      this.#discarded ||
      this.#deleting ||
      !this.#writes() ||
      !this.isDirty() ||
      this.#isProtected
    ) {
      return
    }
    this.#pendingSaves += 1
    this.#saveChain = this.#saveChain
      .then(async () => {
        // Re-check at execution time and take the freshest buffer — a queued
        // step can run behind a slow prior write, during which the user may
        // have reverted or kept typing, or the session may have been discarded
        // for a delete.
        if (this.#discarded || this.#deleting || !this.isDirty() || this.#isProtected) {
          return
        }
        const content = this.#content()
        const throughVersion = this.#recoveryVersion
        const restored = this.#restoredRecovery
        this.#inFlightWrite = content
        try {
          const result = await this.#deps.noteFile.write(
            this.path,
            content,
            this.#fileGeneration(),
            this.#missing ? null : this.#writeBase,
          )
          this.#missing = false // the landed write created the file if it was missing
          this.#error = null // a previous save failure is resolved by this success
          this.#saveBlocked = false
          // The text landed, merged or not: a copy kept for it is not needed.
          this.#clearHeldRecovery(throughVersion, restored)
          if (result.merged === null) {
            this.#disk = content
            this.#diskHash = result.hash
            this.#writeBase = content
            this.#dirty = this.#content() !== content
            this.#emit()
            this.#onContent?.(content, 'saved')
          } else {
            this.#adoptMergedWrite(content, result.merged, result.hash)
          }
        } finally {
          this.#inFlightWrite = null
        }
      })
      .catch(async (cause) => {
        this.#deps.logger.error('failed to save note:', cause)
        this.#error = errorMessage(cause)
        this.#saveBlocked = this.#keepsRecovery() && isSaveBlockingError(cause)
        // Kept before the reconcile reads disk: the text must outlive this
        // session even when the read fails or the session is already gone.
        this.#preserveBuffer()
        await this.#reconcileFromDisk(false, false)
        if (retryOnFailure) {
          this.#save(false)
        }
        this.#emit()
      })
      .finally(() => {
        this.#pendingSaves -= 1
      })
  }

  /**
   * Take the text a write merged into the file, and its hash. `sent` is the
   * content given to that write.
   */
  #adoptMergedWrite(sent: string, merged: string, hash: string): void {
    this.#inFlightWrite = null
    // A merge that kept the title we sent is a local save for the rename tracker
    // (it may still hold a pending rename); any other title comes from elsewhere.
    const keptTitle = this.#titleOf(merged) === this.#titleOf(sent)
    this.#onContent?.(merged, keptTitle ? 'saved' : 'external')
    if (this.#content() !== sent) {
      // Keystrokes arrived during the write. They were typed on `sent`, so the
      // next save names it as the base and merges them with the file again.
      this.#disk = merged
      this.#diskHash = hash
      this.#writeBase = sent
      this.#dirty = true
      this.#emit()
      return
    }
    this.#adoptCleanContent(merged, hash)
  }

  #titleOf(content: string): string | null {
    const parsed = parseNote({ path: this.path, source: content })
    return hasAuthoredTitle(parsed) ? parsed.title : null
  }

  #scheduleSave(): void {
    if (this.#deleting) {
      return
    }
    if (this.#saveTimer !== null) {
      this.#deps.clock.clearTimeout(this.#saveTimer)
    }
    this.#saveTimer = this.#deps.clock.setTimeout(() => {
      this.#saveTimer = null
      this.#save(true)
    }, this.#saveDebounceMs)
  }

  #cancelScheduledSave(): void {
    if (this.#saveTimer !== null) {
      this.#deps.clock.clearTimeout(this.#saveTimer)
      this.#saveTimer = null
    }
  }

  async flush(): Promise<void> {
    this.#pullBuffer(true)
    this.#cancelScheduledSave()
    this.#save(true)
    await this.#settleSaves()
    // A failed save queues its recovery copy before it settles, so waiting on
    // the recovery chain after the saves covers the copy too.
    await this.#recoveryChain
  }

  /**
   * Wait for the save chain, including the one retry a failed save queues behind itself.
   */
  async #settleSaves(): Promise<void> {
    let chain: Promise<void>
    do {
      chain = this.#saveChain
      await chain
    } while (chain !== this.#saveChain)
  }

  editorChanged(editor: NoteSessionEditor): void {
    if (this.#applyingContent) {
      // This change is our own `#applyToEditor` pushing disk content, not a user
      // edit. The editor's serialization may normalize (trailing newline, loose
      // lists) and differ from the disk bytes — that must not dirty the buffer
      // or schedule a save, or a reload would rewrite a file the user never
      // touched. Track the serialized form; dirtiness resumes with the next
      // real edit.
      this.#buffer = editor.getMarkdown()
      return
    }
    if (editor !== this.#editor) {
      // The session reads the editor that the user types in.
      this.attachEditor(editor, this.#editorRevision)
    }
    // The next read of the content pulls the Markdown and settles `#dirty`;
    // until then the note counts as dirty.
    this.#bufferStale = true
    this.#dirty = true
    this.#emit()
    this.#scheduleSave()
  }

  /**
   * The body, pulled from the editor first when it is stale.
   */
  #body(): string {
    this.#pullBuffer(false)
    return this.#buffer
  }

  /**
   * The whole note: the frontmatter and the body.
   */
  #content(): string {
    return this.#header + this.#body()
  }

  /**
   * Read the editor's Markdown into `#buffer` when the user edited it since
   * the last read, and settle `#dirty` against the disk. With `reconcile`,
   * read the editor even when no edit is known, so it reports pending native
   * input first.
   */
  #pullBuffer(reconcile: boolean): void {
    const editor = this.#editor
    if (editor === null || (!reconcile && !this.#bufferStale)) {
      return
    }
    // Pending native input arrives through `editorChanged` before this returns.
    const markdown = editor.getMarkdown()
    if (!this.#bufferStale) {
      // A normalized but unchanged document is not an edit.
      return
    }
    this.#bufferStale = false
    this.#buffer = markdown
    this.#dirty = this.#header + markdown !== this.#disk
    if (!this.#dirty) {
      this.#writeBase = this.#disk
    }
    if (this.#missing && markdown.trim() === '') {
      // A still-unwritten note cleared back to nothing (e.g. the seeded
      // empty-title template deleted wholesale) stays unwritten: creating an
      // empty file would break the lazy no-litter contract. Dirtiness — and
      // the file's birth — resume with the next real content.
      this.#dirty = false
    }
    this.#emit()
  }

  /**
   * Apply external content to the live editor without entering the save path.
   */
  #applyToEditor(content: string): void {
    this.#editorRevision += 1
    this.#applyingContent = true
    try {
      // The editor dispatches synchronously, so its change handler runs (and is
      // suppressed) within this call.
      this.#editor?.setMarkdown(content)
    } finally {
      this.#applyingContent = false
    }
  }

  /**
   * Adopt `content`, the file text with hash `hash`, as the new clean
   * document state, re-gating protection.
   */
  #adoptCleanContent(content: string, hash: string): void {
    const doc = splitDoc(content)
    this.#header = doc.header
    this.#buffer = doc.body
    this.#classifyHeader()
    this.#disk = content
    this.#diskHash = hash
    this.#writeBase = content
    this.#dirty = false
    this.#missing = false // external content means the file exists on disk now
    // Nothing unsaved is left to protect, so the editor takes input again; a
    // later save that still can't land blocks it anew.
    this.#saveBlocked = false
    // Re-gate: the content may have introduced (or removed) syntax the editor
    // can't round-trip. When protection flips the pane swaps the editor
    // and the read-only view; otherwise reload the live editor in place.
    const unsafe = this.#classify(doc.body) === 'lossy'
    const flipped = unsafe !== this.#isProtected
    this.#isProtected = unsafe
    this.#loadedContent = unsafe ? content : doc.body
    this.#emit()
    // While protected there is no live editor mounted (the pane shows the
    // read-only view), and unsafe content must never enter one regardless.
    if (!flipped && !unsafe && !this.#disposed) {
      this.#applyToEditor(doc.body)
    }
  }

  /**
   * Re-read the note and reconcile the buffer with what's on disk (the
   * external-change path).
   */
  async #reconcileFromDisk(saveIfDirty: boolean, resetIfGone: boolean): Promise<void> {
    let content: string
    let hash: string
    try {
      ;({ content, hash } = await this.#read())
    } catch (cause) {
      if (isAppError(cause) && cause.kind === 'notFound') {
        if (resetIfGone && !this.isDirty() && !this.#missing && !this.#disposed) {
          this.#adoptGone(cause)
          return
        }
        this.#missing = true
        this.#emit()
      }
      return // preserve the buffer if the file disappeared or cannot be read
    }
    if (content === this.#disk || content === this.#inFlightWrite) {
      // Nothing to reconcile (stale, or an echo of our own possibly
      // still-settling save) — but a successful read of a previously-missing
      // note means the file exists now (e.g. another device wrote the seed
      // verbatim), so record that transition before skipping.
      if (this.#missing) {
        this.#missing = false
        this.#emit()
      }
      return
    }
    if (this.isDirty()) {
      // The file exists now, so the save is a checked write against the base
      // the buffer was typed on, and the write merges it with this content.
      if (this.#missing) {
        this.#missing = false
        this.#emit()
      }
      if (saveIfDirty) {
        this.#cancelScheduledSave()
        this.#save(true)
      }
      return
    }
    if (this.#disposed) {
      return
    }
    this.#adoptCleanContent(content, hash)
    this.#onContent?.(content, 'external')
  }

  /**
   * The note file is gone and the buffer holds nothing to keep: end as a
   * load of the missing file would.
   */
  #adoptGone(cause: unknown): void {
    if (!this.#createIfMissing) {
      this.#error = errorMessage(cause)
      this.#status = 'error'
      this.#emit()
      return
    }
    this.#adoptInitial('', null)
    if (!this.#isProtected) {
      this.#applyToEditor(this.#buffer)
    }
  }

  /**
   * Take `content`, the file text with hash `hash`, as the loaded document.
   * `hash` is `null` for a missing file. `keptCopy` is the unsaved text an
   * earlier session kept for the note, as the load read it: it becomes the
   * offer, unless the file holds that text already.
   */
  #adoptInitial(content: string, hash: string | null, keptCopy?: NoteRecovery | null): void {
    const fileMissing = hash === null
    // A missing note adopts the seed as its clean baseline: the editor
    // shows the template, but disk-comparison sees no difference, so
    // nothing is written until a real edit (the lazy no-litter contract).
    const adopted = fileMissing && this.#missingSeed !== undefined ? this.#missingSeed : content
    const doc = splitDoc(adopted)
    this.#header = doc.header
    this.#buffer = doc.body
    this.#classifyHeader()
    this.#disk = adopted
    this.#diskHash = hash
    this.#writeBase = adopted
    this.#dirty = false
    this.#missing = fileMissing
    // The data-loss gate: a note the editor can't reproduce opens read-only.
    this.#isProtected = this.#classify(doc.body) === 'lossy'
    this.#loadedContent = this.#isProtected ? adopted : doc.body
    if (keptCopy !== undefined) {
      if (keptCopy !== null && keptCopy.contents === content) {
        // The text did reach disk after all: nothing to offer.
        this.#clearHeldRecovery(this.#recoveryVersion, keptCopy)
      } else {
        this.#recovery = keptCopy
      }
    }
    this.#status = 'ready'
    this.#emit()
    // The real disk content, not the seed: the rename tracker must
    // baseline untitled so the first authored title is a birth.
    this.#onContent?.(content, 'load')
  }

  async #read(): Promise<{ content: string; hash: string }> {
    return await this.#deps.noteFile.readWithHash(this.path, this.#fileGeneration())
  }

  /**
   * An earlier session's kept unsaved text, read alongside the note so the
   * offer is in place before the editor can take (and fail to save) an edit.
   * Failing to read it never fails the load.
   */
  async #readRecovery(): Promise<NoteRecovery | null> {
    if (!this.#keepsRecovery()) {
      return null
    }
    try {
      return await this.#readRecoveryCopy(this.path)
    } catch (cause) {
      this.#deps.logger.error('failed to read kept unsaved note text:', cause)
      return null
    }
  }

  /**
   * The initial read; with `createIfMissing`, a missing file is an empty note.
   */
  async #readInitial(): Promise<{ content: string; hash: string | null }> {
    try {
      return await this.#read()
    } catch (cause) {
      if (this.#createIfMissing && isAppError(cause) && cause.kind === 'notFound') {
        return { content: '', hash: null } // lazy note: created by the first save
      }
      throw cause
    }
  }

  #load(): void {
    this.#missedChange = false
    this.#status = 'loading'
    this.#error = null
    this.#emit()
    this.#loadPromise = (async () => {
      try {
        const kept = this.#readRecovery()
        const { content, hash } = await this.#readInitial()
        const keptCopy = await kept
        if (this.#disposed) {
          return
        }
        this.#adoptInitial(content, hash, keptCopy)
      } catch (cause) {
        if (!this.#disposed) {
          this.#error = errorMessage(cause)
          this.#status = 'error'
          this.#emit()
        }
      } finally {
        if (!this.#disposed) {
          // A change event during the load was deferred (reconciling mid-load
          // could be overwritten by this load's older read committing later);
          // replay it now against the committed state.
          if (this.#missedChange) {
            this.#missedChange = false
            this.externalChanged()
          }
        }
      }
    })()
  }

  async revalidate(): Promise<void> {
    if (this.#disposed) {
      return
    }
    if (this.#loadPromise === null || this.#status === 'error') {
      this.#load()
      await this.#loadPromise
      return
    }
    await this.#loadPromise
    if (this.#disposed || this.#status !== 'ready') {
      return
    }
    await this.#reconcileFromDisk(true, true)
    await this.#settleSaves()
    await this.#offerKeptRecovery()
  }

  /**
   * Offer unsaved text another session kept for this note since the load, as
   * the load would: a session outlives its views, so the next view of a kept
   * session is when the user learns of it.
   */
  async #offerKeptRecovery(): Promise<void> {
    const idle = (): boolean => {
      return (
        !this.#disposed &&
        this.#status === 'ready' &&
        this.#recovery === null &&
        !this.#recoveryHeld &&
        this.#restoredRecovery === null
      )
    }
    if (!idle()) {
      return
    }
    const forPath = this.path
    const kept = await this.#readRecovery()
    if (kept === null || !idle() || this.path !== forPath) {
      return
    }
    if (kept.contents === this.#disk) {
      // The text did reach disk after all: nothing to offer.
      this.#clearHeldRecovery(this.#recoveryVersion, kept)
    } else {
      this.#recovery = kept
      this.#emit()
    }
  }

  externalChanged(): void {
    if (this.#disposed) {
      return
    }
    if (this.#status === 'loading') {
      this.#missedChange = true // deferred; replayed when the load commits
      return
    }
    if (this.#status === 'error') {
      this.#load() // the file may exist now
      return
    }
    void this.#reconcileFromDisk(true, false)
  }

  followDisplacement(to: string, incomingAtFrom: string | null, keptOut: boolean): boolean {
    if (this.#disposed) {
      return false
    }
    if (incomingAtFrom !== null && incomingAtFrom === this.#disk) {
      // A reload or a merged save took the note now at the old path in before
      // this event: the document's bytes are the ones there, so it stays.
      return false
    }
    if (!keptOut && !this.isDirty() && !this.#livePrivate()) {
      // A clean, public note: the other device's note now holds the path,
      // and this document adopts it like any external change.
      this.externalChanged()
      return false
    }
    this.retarget(to)
    this.externalChanged()
    if (this.isDirty()) {
      // Saves resume at the new path, checked against the base the buffer
      // was typed on.
      this.#scheduleSave()
    }
    return true
  }

  /**
   * The live document's frontmatter locks it (or can't be read): fail closed.
   */
  #livePrivate(): boolean {
    return this.#status === 'ready' && frontmatterPrivacy(this.#content()).kind !== 'public'
  }

  restoreRecovery(): void {
    if (
      this.#recovery === null ||
      this.#disposed ||
      this.#isProtected ||
      this.#status !== 'ready' ||
      !this.#writes()
    ) {
      return
    }
    const kept = this.#recovery
    // The restored text replaces whatever the editor held.
    this.#pullBuffer(true)
    const doc = splitDoc(kept.contents)
    // The kept copy stays until this text lands, then goes like this
    // session's own.
    this.#restoredRecovery = kept
    this.#recovery = null
    this.#header = doc.header
    this.#buffer = doc.body
    this.#classifyHeader()
    this.#applyToEditor(doc.body)
    this.#dirty = this.#content() !== this.#disk
    if (this.#dirty && !this.#missing) {
      // The kept text was typed on the revision it was kept against: named as
      // the base, a note that changed since merges with the restored text
      // instead of being replaced by it.
      this.#writeBase = kept.sourceRevision ?? ''
    }
    this.#emit()
    if (this.#dirty) {
      this.#save(true)
    } else {
      this.#clearHeldRecovery(this.#recoveryVersion, this.#restoredRecovery)
    }
  }

  discardRecovery(): void {
    if (this.#recovery === null) {
      return
    }
    const discardedCopy = this.#recovery
    this.#recovery = null
    this.#emit()
    if (this.#graph !== null) {
      const forPath = this.path
      this.#enqueueRecovery(async () => {
        await this.#clearRecoveryCopy(forPath, discardedCopy)
        await this.#refreshRecovery(forPath)
      })
    }
  }

  #updateFrontmatter(patch: FrontmatterPatch): boolean {
    if (this.#disposed || this.#isProtected || this.#status !== 'ready' || !this.#writes()) {
      return false
    }
    const body = this.#body()
    const patched = splitDoc(upsertFrontmatter(this.#header + body, frontmatterPatchToYaml(patch)))
    // Only the header is taken from the patch, so one that rewrote the body
    // (a block behind a byte-order mark, which the editor shows as body)
    // would leave that old block, `private` and all, below the new one.
    if (patched.body !== body) {
      throw new Error('refusing to update frontmatter the editor shows as body')
    }
    this.#header = patched.header
    this.#classifyHeader()
    this.#dirty = this.#content() !== this.#disk
    this.#emit()
    if (this.#dirty) {
      this.#scheduleSave()
    }
    return true
  }

  async commitFrontmatter(patch: FrontmatterPatch): Promise<boolean> {
    const previousHeader = this.#header
    if (!this.#updateFrontmatter(patch)) {
      return false
    }
    const attemptedHeader = this.#header
    try {
      const shouldPersist = this.#dirty
      await this.flush()
      if (shouldPersist && this.#error !== null) {
        throw new Error(this.#error)
      }
      return true
    } catch (cause) {
      // Preserve body edits and any newer metadata change made during the write.
      if (this.#header === attemptedHeader) {
        this.#header = previousHeader
        this.#classifyHeader()
      }
      this.#dirty = this.#content() !== this.#disk
      this.#emit()
      throw cause
    }
  }

  async commitSourceEdit(transform: NoteSourceTransform): Promise<NoteSessionCommit | null> {
    if (this.#status === 'loading') {
      // Never rejects: a failed load settles as `status === 'error'`, which the
      // gate below refuses like any other unready session.
      await this.#loadPromise
    }
    // Protection is decided by the load, so this gate runs after the wait.
    if (this.#disposed || this.#isProtected || this.#status !== 'ready' || !this.#writes()) {
      return null
    }
    this.#pullBuffer(true)
    const previousHeader = this.#header
    const previousBuffer = this.#buffer
    const source = previousHeader + previousBuffer
    const edited = transform(source, source === this.#disk ? this.#diskHash : null)
    const doc = splitDoc(edited)
    this.#header = doc.header
    this.#buffer = doc.body
    this.#classifyHeader()
    this.#applyToEditor(doc.body) // an already open editor shows the edited line
    const applied = this.#buffer
    this.#dirty = this.#content() !== this.#disk
    // A no-op edit (transform changed nothing) writes nothing, so a *prior*
    // surfaced save error must not be mistaken for this edit's failure.
    const shouldPersist = this.#dirty
    this.#emit()
    await this.flush()
    // `flush()` resolves even when the write failed (captured in `error`, not
    // thrown). Revert and surface the failure: it persists, or nothing changes.
    if (shouldPersist && this.#error !== null) {
      const message = this.#error
      if (this.#header === doc.header) this.#header = previousHeader
      if (this.#body() === applied) {
        this.#buffer = previousBuffer
        this.#applyToEditor(previousBuffer)
      }
      this.#classifyHeader()
      this.#dirty = this.#content() !== this.#disk
      this.#error = null
      this.#saveBlocked = false
      this.#emit()
      throw new Error(message)
    }
    return { content: this.#disk, revision: this.#diskHash, merged: this.#disk !== edited }
  }

  dispose(): Promise<void> {
    // A discarded session writes nothing: `#save` refuses.
    const flushed = this.flush()
    this.#disposed = true
    this.#store.set({ ...this.#snapshot(), status: 'closed' })
    return flushed
  }

  discard(): void {
    this.#cancelScheduledSave()
    this.#discarded = true
    this.#disposed = true
  }

  async prepareDelete(): Promise<boolean> {
    this.#deleting = true
    this.#cancelScheduledSave()
    await this.#loadPromise
    await this.#saveChain
    return this.#isUnpersisted()
  }

  cancelDelete(): void {
    if (!this.#deleting || this.#discarded) {
      return
    }
    this.#deleting = false
    if (!this.#disposed && this.isDirty()) {
      this.#scheduleSave()
    }
  }
}
