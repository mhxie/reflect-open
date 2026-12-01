import { noop } from '@ocavue/utils'
import { sha256HexSync } from '@reflect/utils'
import type { RoundTripFidelity } from '@meowdown/markdown'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '../errors.ts'
import type { NoteRecovery } from '../graph/schemas.ts'
import { splitFrontmatter } from '../markdown/frontmatter.ts'
import { applyTaskEdits } from '../markdown/task-edit.ts'
import { projectTasks } from '../markdown/task-project.ts'
import type { TaskLocator } from '../markdown/task-model.ts'
import { createTestClockService, type TestClockService } from '../testing/clock.ts'
import { createTestNoteFileService, overrideNoteFileService } from '../testing/graph.ts'
import {
  createTestGraphSessionService,
  type TestGraphSessionService,
} from '../testing/graph-session.ts'
import { createTestIdService, type TestIdService } from '../testing/id.ts'
import { createTestLoggerService, type TestLoggerService } from '../testing/logger.ts'
import { createNoteSession } from './note-session.ts'
import type {
  ManagedNoteSession as NoteSession,
  NoteSessionCommit,
  NoteSessionEditor,
  NoteSessionSnapshot,
  NoteSourceTransform,
} from './note-session-types.ts'
import { createTitleRenameTracker, type TitleRename } from './title-rename-tracker.ts'

/**
 * The locator of the `index`th task as the index records it.
 */
function taskAt(source: string, index: number): TaskLocator {
  const task = projectTasks(splitFrontmatter(source).body)[index]
  return {
    revision: sha256HexSync(source),
    astPath: task!.astPath,
    markdown: task!.markdown,
    checked: task!.checked,
  }
}

/** The first task's locator as the index records it. */
function firstTask(source: string): TaskLocator {
  return taskAt(source, 0)
}

/** The Tasks view's open-note write: toggle `task` through the live buffer. */
function toggleTransform(task: TaskLocator): NoteSourceTransform {
  return (source, revision) => applyTaskEdits(source, revision, [{ kind: 'toggle', task }]).source
}

/**
 * Direct tests of the document state machine, no React. The desktop hook test
 * in `use-note-session.test.tsx` covers only how the hook binds a session to
 * the editor.
 */

const PATH = 'notes/a.md'

/** A note in the graph's local-only folder `secure` (see `harness({ localOnly })`). */
const LOCAL_PATH = 'secure/a.md'

let clock: TestClockService
let logger: TestLoggerService
/** Shared by every session of a test, so each session gets its own recovery owner. */
let id: TestIdService

beforeEach(() => {
  clock = createTestClockService()
  logger = createTestLoggerService()
  id = createTestIdService()
})

/**
 * An in-memory recovery store with one copy per owner, as Rust keeps them: a
 * session replaces only its own copy, and a read offers the newest one.
 */
interface RecoveryFake {
  /** The newest unresolved copy, `null` when there is none. */
  slot(): NoteRecovery | null
  /** Every recovery call, in order. */
  readonly calls: string[]
  /** The unresolved copies, by owner. */
  readonly copies: Map<string, NoteRecovery>
  /** Keep `contents` as `ownerId`'s copy, the way another session would. */
  keep(ownerId: string, contents: string, sourceRevision: string | null): NoteRecovery
  writeRecovery(
    path: string,
    contents: string,
    ownerId: string,
    sourceRevision: string | null,
  ): Promise<NoteRecovery>
  readRecovery(path: string): Promise<NoteRecovery | null>
  clearRecovery(path: string, ownerId: string, token: string): Promise<void>
}

/** An earlier session's kept text, kept against the default disk text. */
const EARLIER_OWNER = 'b'.repeat(32)

function recoveryCopy(contents: string): NoteRecovery {
  return {
    ownerId: EARLIER_OWNER,
    token: 'c'.repeat(32),
    sourceRevision: '# Hello\n',
    savedAtMs: 5,
    contents,
  }
}

/** `gate` holds each keep until it resolves. */
function recoveryFake(slot: NoteRecovery | null = null, gate?: () => Promise<void>): RecoveryFake {
  const copies = new Map<string, NoteRecovery>()
  if (slot !== null) {
    copies.set(slot.ownerId, slot)
  }
  const calls: string[] = []
  let version = 0
  const newest = (): NoteRecovery | null => [...copies.values()].at(-1) ?? null
  const keep = (ownerId: string, contents: string, sourceRevision: string | null): NoteRecovery => {
    version += 1
    const copy: NoteRecovery = {
      ownerId,
      token: version.toString(16).padStart(32, '0'),
      sourceRevision,
      savedAtMs: 1_700_000_000_000,
      contents,
    }
    copies.delete(ownerId)
    copies.set(ownerId, copy)
    return copy
  }
  return {
    slot: newest,
    calls,
    copies,
    keep,
    writeRecovery: async (_path, contents, ownerId, sourceRevision) => {
      await gate?.()
      calls.push(`preserve ${contents}`)
      return keep(ownerId, contents, sourceRevision)
    },
    readRecovery: () => {
      calls.push('read')
      return Promise.resolve(newest())
    },
    clearRecovery: (_path, ownerId, token) => {
      calls.push('clear')
      if (copies.get(ownerId)?.token === token) {
        copies.delete(ownerId)
      }
      return Promise.resolve()
    },
  }
}

/**
 * How to type into each harness session, for a test that holds only the session.
 */
const typers = new WeakMap<NoteSession, (markdown: string) => void>()

/**
 * Changes the document of the editor attached to `session`, the way typing does.
 */
function typeInto(session: NoteSession, markdown: string): void {
  const type = typers.get(session)
  if (type === undefined) {
    throw new Error('the session was not made by `harness`')
  }
  type(markdown)
}

/** The edit resolver's refusal when the local-only folder is gone: retrying alone won't help. */
const FOLDER_GONE = new AppError('traversal', 'the local-only folder finance/secure does not exist')

interface Harness {
  snapshots: NoteSessionSnapshot[]
  expectedContents: (string | null | undefined)[]
  writes: Array<{ path: string; contents: string }>
  applied: string[]
  contents: Array<{ content: string; origin: string }>
  /**
   * `null` deletes the file: subsequent reads reject with `notFound`.
   */
  setDisk: (contents: string | null) => void
  /** While set, writes reject with this message (the save-failure seam). */
  failWrites: (message: string | null) => void
  /** While set, writes reject with exactly this error (an app error, say). */
  failWritesWith: (cause: Error | null) => void
  /**
   * The next write merges with the disk and returns `content` as merged (the merge-on-write seam).
   */
  mergeNextWrite: (content: string) => void
  /**
   * The note's bytes on disk, `undefined` when missing.
   */
  disk: () => string | undefined
  session: NoteSession
  /**
   * Changes the document of the attached editor, the way typing does.
   */
  type: (markdown: string) => void
  /**
   * The graph open when the session was created.
   */
  graph: TestGraphSessionService<never>
  /**
   * The generation of every write, in order.
   */
  generations: () => number[]
}

function harness(options?: {
  /** Runs before every read resolves (the slow-load seam). */
  beforeRead?: () => Promise<void>
  beforeWrite?: () => Promise<void>
  /**
   * Runs after the file holds the new bytes and before the write resolves (the watcher-races-the-promise seam).
   */
  afterWrite?: () => Promise<void>
  classify?: (markdown: string) => RoundTripFidelity
  /**
   * `null` simulates a missing file: reads reject with `notFound`.
   */
  disk?: string | null
  createIfMissing?: boolean
  missingSeed?: string
  /**
   * Runs inside the attached editor's `getMarkdown`, where an editor reports
   * pending native input.
   */
  onGetMarkdown?: () => void
  /**
   * How the attached editor serializes content it loads. When set, the editor
   * reports that serialization as a change inside `setMarkdown`.
   */
  normalize?: (markdown: string) => string
  /**
   * Open the note at {@link LOCAL_PATH}, inside the graph's local-only folder
   * `secure`: editable in place (it keeps unsaved text), or read-only.
   */
  localOnly?: 'editable' | 'readOnly'
  /**
   * The store the session keeps unsaved text in (an editable local-only note).
   */
  recovery?: RecoveryFake
}): Harness {
  const snapshots: NoteSessionSnapshot[] = []
  const expectedContents: (string | null | undefined)[] = []
  const writes: Array<{ path: string; contents: string }> = []
  const applied: string[] = []
  const contents: Array<{ content: string; origin: string }> = []
  const disk = options?.disk === undefined ? '# Hello\n' : options.disk
  const home = options?.localOnly === undefined ? PATH : LOCAL_PATH
  let writeFailure: string | null = null
  let writeFailureCause: Error | null = null
  // One file, whatever path the session asks for: a retargeted session finds
  // its document at the new path, as it does after a real file move.
  const files = createTestNoteFileService(disk === null ? {} : { files: { [home]: disk } })
  const recovery = options?.recovery
  const noteFile = overrideNoteFileService(files, {
    read: async (_path, generation) => {
      await options?.beforeRead?.()
      return await files.read(home, generation)
    },
    write: async (path, contents, generation, expected) => {
      expectedContents.push(expected)
      await options?.beforeWrite?.()
      if (writeFailure !== null) {
        throw new Error(writeFailure)
      }
      if (writeFailureCause !== null) {
        throw writeFailureCause
      }
      const result = await files.write(home, contents, generation, expected)
      writes.push({ path, contents })
      await options?.afterWrite?.()
      return result
    },
    // Called through the fake at call time, so a test's spy on it takes effect.
    ...(recovery === undefined
      ? {}
      : {
          writeRecovery: async (path, contents, ownerId, sourceRevision) => {
            return await recovery.writeRecovery(path, contents, ownerId, sourceRevision)
          },
          readRecovery: async (path) => await recovery.readRecovery(path),
          clearRecovery: async (path, ownerId, token) => {
            await recovery.clearRecovery(path, ownerId, token)
          },
        }),
  })
  const graph = createTestGraphSessionService({
    graph: {
      generation: 1,
      ...(options?.localOnly === undefined
        ? {}
        : {
            localOnlyFolders: ['secure'],
            localOnlyEditableFolders: options.localOnly === 'editable' ? ['secure'] : [],
          }),
    },
  })
  const session = createNoteSession(
    { noteFile, clock, logger, id, graphSession: graph },
    {
      path: home,
      id: 1,
      classify: options?.classify ?? (() => 'exact'),
      onContent: (content, origin) => {
        contents.push({ content, origin })
      },
      createIfMissing: options?.createIfMissing,
      missingSeed: options?.missingSeed,
      saveDebounceMs: 10,
    },
  )
  session.subscribe(() => {
    snapshots.push(session.get())
  })
  let editorDocument = ''
  const editor: NoteSessionEditor = {
    getMarkdown: () => {
      options?.onGetMarkdown?.()
      return editorDocument
    },
    setMarkdown: (markdown) => {
      applied.push(markdown)
      editorDocument = markdown
      if (options?.normalize) {
        type(options.normalize(markdown))
      }
    },
  }
  const type = (markdown: string): void => {
    editorDocument = markdown
    session.editorChanged(editor)
  }
  typers.set(session, type)
  session.attachEditor(editor, session.editorRevision())
  return {
    type,
    snapshots,
    expectedContents,
    writes,
    applied,
    contents,
    setDisk: (next) => {
      if (next === null) {
        void files.delete(home, 1)
      } else {
        files.set(home, next)
      }
    },
    failWrites: (message) => {
      writeFailure = message
    },
    failWritesWith: (cause) => {
      writeFailureCause = cause
    },
    mergeNextWrite: (content) => {
      files.mergeNextWrite(home, content)
    },
    disk: () => files.files().get(home),
    session,
    graph,
    generations: () => files.writes().map((write) => write.generation),
  }
}

async function settled(): Promise<void> {
  await clock.advance(50)
}

describe('createNoteSession', () => {
  it('dispose flushes the pending edit and emits only the closed snapshot', async () => {
    const { session, writes, snapshots, type } = harness()
    void session.revalidate()
    await settled()

    type('# Final\n')
    const emittedBeforeDispose = snapshots.length
    void session.dispose()
    await settled()

    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# Final\n' }])
    expect(snapshots.length).toBe(emittedBeforeDispose + 1)
    expect(snapshots.at(-1)?.status).toBe('closed')
  })

  it('reports the private flag from the loaded header, then follows every header change', async () => {
    const h = harness({ disk: '---\nprivate: true\n---\n# Secret\n' })
    expect(h.session.get().isPrivate).toBe(true) // fail closed while loading
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.isPrivate).toBe(true)

    expect(await h.session.commitFrontmatter({ private: false })).toBe(true)
    await settled()
    expect(h.snapshots.at(-1)?.isPrivate).toBe(false)

    h.setDisk('---\nprivate: true\n---\n# Secret\n')
    h.session.externalChanged()
    await settled()
    expect(h.snapshots.at(-1)?.isPrivate).toBe(true)
  })

  it('a flush reads the editor once, with the input it reports during the read', async () => {
    const onGetMarkdown = vi.fn(() => h.type('# 🧠 Business ideas\n'))
    const h = harness({ onGetMarkdown })
    const { session, writes } = h
    void session.revalidate()
    await settled()

    h.type('# Business ideas\n')
    await session.flush()

    expect(onGetMarkdown).toHaveBeenCalledOnce()
    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# 🧠 Business ideas\n' }])
  })

  it('a flush saves native input that the editor reports only when it is read', async () => {
    const onGetMarkdown = vi.fn().mockImplementationOnce(() => h.type('# 🧠 Business ideas\n'))
    const h = harness({ onGetMarkdown })
    void h.session.revalidate()
    await settled()

    await h.session.flush()
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# 🧠 Business ideas\n' }])
  })

  it('a source edit transforms native input that the editor reports only when it is read', async () => {
    const onGetMarkdown = vi.fn().mockImplementationOnce(() => h.type('# Reported\n'))
    const h = harness({ onGetMarkdown })
    void h.session.revalidate()
    await settled()

    await h.session.commitSourceEdit((source) => `${source}more\n`)
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Reported\nmore\n' }])
  })

  it('a second attach reads the unread edit of the first editor', async () => {
    const { session, writes, type } = harness()
    void session.revalidate()
    await settled()

    type('# Typed\n')
    session.attachEditor(
      { getMarkdown: () => '# Other\n', setMarkdown: noop },
      session.editorRevision(),
    )
    await settled()
    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# Typed\n' }])
  })

  it('gives the current body to an editor that attaches with an old revision', async () => {
    const { session } = harness({ disk: '- [ ] task\n' })
    void session.revalidate()
    await settled()
    const revision = session.editorRevision()

    await session.commitSourceEdit((source) => source.replace('[ ]', '[x]'))
    const returning: string[] = []
    session.attachEditor(
      {
        getMarkdown: () => '- [ ] task\n',
        setMarkdown: (markdown) => void returning.push(markdown),
      },
      revision,
    )

    expect(returning).toEqual(['- [x] task\n'])
  })

  it('leaves an editor that attaches with the current revision as it is', async () => {
    const { session } = harness()
    void session.revalidate()
    await settled()

    const setMarkdown = vi.fn()
    session.attachEditor({ getMarkdown: () => '# Hello\n', setMarkdown }, session.editorRevision())

    expect(setMarkdown).not.toHaveBeenCalled()
  })

  it('seeds a mounting editor with an edit that is not read yet', async () => {
    const { session, type } = harness()
    void session.revalidate()
    await settled()

    type('# Typed\n')
    expect(session.editorSeed()).toBe('# Typed\n')
  })

  it('reads the editor Markdown once for a save, not once for each edit', async () => {
    const onGetMarkdown = vi.fn()
    const { session, writes, type } = harness({ onGetMarkdown })
    void session.revalidate()
    await settled()

    type('# A\n')
    type('# AB\n')
    type('# ABC\n')
    expect(onGetMarkdown).not.toHaveBeenCalled()

    await settled()
    expect(onGetMarkdown).toHaveBeenCalledOnce()
    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# ABC\n' }])
  })

  it('reads an edit from the editor that reports it, in place of the attached one', async () => {
    const { session, writes, type } = harness()
    void session.revalidate()
    await settled()
    session.attachEditor(
      { getMarkdown: () => '# Other\n', setMarkdown: noop },
      session.editorRevision(),
    )

    type('# Typed\n')
    await settled()
    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# Typed\n' }])
  })

  it('discard detaches without writing — even with a pending edit (delete path)', async () => {
    const { session, writes, type } = harness()
    void session.revalidate()
    await settled()

    type('# Unsaved edit\n')
    session.discard()
    await settled()

    // Nothing written: the file is being deleted, so a flush would recreate it.
    expect(writes).toEqual([])

    // The pane tears down via flush() → dispose() (document-binding); neither
    // may write after a discard, or the trashed file would come back.
    await session.flush()
    void session.dispose()
    await settled()
    expect(writes).toEqual([])
  })

  it('resumes a paused pending save when prepared deletion fails', async () => {
    const { session, writes, type } = harness()
    void session.revalidate()
    await settled()

    type('# Unsaved edit\n')
    await expect(session.prepareDelete()).resolves.toBe(false)
    expect(writes).toEqual([])

    session.cancelDelete()
    await settled()
    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# Unsaved edit\n' }])
  })

  it('an edit that leaves the document as on disk settles clean without a write', async () => {
    const { session, writes, snapshots, type } = harness()
    void session.revalidate()
    await settled()

    type('# Hello\n')
    expect(snapshots.at(-1)?.dirty).toBe(true)
    expect(session.isDirty()).toBe(false)
    expect(snapshots.at(-1)?.dirty).toBe(false)
    await settled()
    expect(writes).toEqual([])
  })

  it('consecutive edits emit one dirty transition', async () => {
    const { session, snapshots, type } = harness()
    void session.revalidate()
    await clock.advance(0)

    const afterLoad = snapshots.length
    type('# First edit\n')
    type('# Second edit\n')
    expect(snapshots.length).toBe(afterLoad + 1) // one dirty transition, not two
  })

  it('an external change equal to the buffer saves cleanly', async () => {
    const { session, writes, snapshots, setDisk, type } = harness()
    void session.revalidate()
    await settled()

    type('# Same on both\n')
    setDisk('# Same on both\n')
    session.externalChanged()
    await settled()
    expect(writes).toEqual([{ path: 'notes/a.md', contents: '# Same on both\n' }])
    expect(snapshots.at(-1)?.dirty).toBe(false)
    expect(snapshots.at(-1)?.error).toBeNull()
  })

  it('re-gates protection when external content stops being representable', async () => {
    const lossyWhenTasks = (markdown: string): RoundTripFidelity => {
      return markdown.includes('+ [ ]') ? 'lossy' : 'exact'
    }
    const { session, snapshots, setDisk } = harness({ classify: lossyWhenTasks })
    void session.revalidate()
    await settled()
    expect(snapshots.at(-1)?.protected).toBe(false)

    setDisk('+ [ ] now has tasks\n')
    session.externalChanged()
    await settled()
    expect(snapshots.at(-1)?.protected).toBe(true)
    expect(snapshots.at(-1)?.loadedContent).toBe('+ [ ] now has tasks\n')
  })
})

/**
 * Feed a session's content reports to a title-rename tracker and return its renames.
 */
function replayRenames(
  contents: ReadonlyArray<{ content: string; origin: string }>,
): TitleRename[] {
  const renames: TitleRename[] = []
  const tracker = createTitleRenameTracker({
    path: PATH,
    clock,
    onRename: (rename) => {
      renames.push(rename)
    },
  })
  for (const { content, origin } of contents) {
    if (origin === 'saved') {
      tracker.saved(content)
    } else {
      tracker.baseline(content)
    }
  }
  tracker.settle()
  return renames
}

describe('external changes and saves', () => {
  it('ignores an external event whose content matches the disk state (the echo of its own save)', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.session.externalChanged()
    await settled()

    expect(h.applied).toEqual([])
    expect(h.writes).toEqual([])
  })

  it('a dirty buffer saves at once when an external change arrives', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.type('# Hello\n\nmine\n')
    h.setDisk('# Hello\n\ntheirs\n')
    h.mergeNextWrite('# Hello\n\nmine\n\ntheirs\n')
    h.session.externalChanged()
    await clock.advance(0) // well inside the save debounce

    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Hello\n\nmine\n' }])
    expect(h.expectedContents).toEqual(['# Hello\n'])
  })

  it('an exact merge adopts the merged text and the session is clean', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.type('# Hello\n\nmine\n')
    h.setDisk('# Hello\n\ntheirs\n')
    h.mergeNextWrite('# Hello\n\nmine\n\ntheirs\n')
    h.session.externalChanged()
    await settled()

    expect(h.disk()).toBe('# Hello\n\nmine\n\ntheirs\n')
    expect(h.applied).toEqual(['# Hello\n\nmine\n\ntheirs\n'])
    expect(h.session.liveContent()).toBe('# Hello\n\nmine\n\ntheirs\n')
    expect(h.snapshots.at(-1)).toMatchObject({ dirty: false, protected: false, error: null })

    h.type('# Hello\n\nmine\n\ntheirs\n\nmore\n')
    await settled()
    expect(h.expectedContents.at(-1)).toBe('# Hello\n\nmine\n\ntheirs\n')
    expect(h.disk()).toBe('# Hello\n\nmine\n\ntheirs\n\nmore\n')
  })

  it('a lossy merged result opens protected', async () => {
    const lossyWhenTasks = (markdown: string): RoundTripFidelity => {
      return markdown.includes('+ [ ]') ? 'lossy' : 'exact'
    }
    const h = harness({ classify: lossyWhenTasks })
    void h.session.revalidate()
    await settled()

    h.type('# Hello\n\nmine\n')
    h.setDisk('# Hello\n\n+ [ ] theirs\n')
    h.mergeNextWrite('# Hello\n\nmine\n\n+ [ ] theirs\n')
    h.session.externalChanged()
    await settled()

    expect(h.applied).toEqual([])
    expect(h.snapshots.at(-1)).toMatchObject({
      dirty: false,
      protected: true,
      loadedContent: '# Hello\n\nmine\n\n+ [ ] theirs\n',
    })
    h.type('# Hello\n\nmine\n')
    await settled()
    expect(h.disk()).toBe('# Hello\n\nmine\n\n+ [ ] theirs\n')
  })

  it('a merged title change is reported as external before saved', async () => {
    const h = harness({ disk: '# Old title\n\nbody\n' })
    void h.session.revalidate()
    await settled()

    h.type('# Old title\n\nbody mine\n')
    h.setDisk('# Their title\n\nbody\n')
    h.mergeNextWrite('# Their title\n\nbody mine\n')
    h.session.externalChanged()
    await settled()
    h.type('# Their title\n\nbody mine more\n')
    await settled()

    expect(h.contents).toEqual([
      { content: '# Old title\n\nbody\n', origin: 'load' },
      { content: '# Their title\n\nbody mine\n', origin: 'external' },
      { content: '# Their title\n\nbody mine more\n', origin: 'saved' },
    ])
  })

  it('a title typed by the user survives a merged write and renames the file', async () => {
    const h = harness({ disk: '# Old title\n\nbody\n' })
    void h.session.revalidate()
    await settled()

    h.type('# New title\n\nbody\n')
    h.setDisk('# Old title\n\nbody theirs\n')
    h.mergeNextWrite('# New title\n\nbody theirs\n')
    h.session.externalChanged()
    await settled()

    expect(h.contents.at(-1)).toEqual({ content: '# New title\n\nbody theirs\n', origin: 'saved' })
    expect(replayRenames(h.contents)).toEqual([
      { from: 'Old title', to: 'New title', previousAutoAlias: null },
    ])
  })

  it('a body-only merge after a pending rename is reported as saved and keeps the rename', async () => {
    const h = harness({ disk: '# Old title\n\nbody\n' })
    void h.session.revalidate()
    await settled()

    h.type('# New title\n\nbody\n')
    await settled()
    h.type('# New title\n\nbody mine\n')
    h.setDisk('# New title\n\nbody theirs\n')
    h.mergeNextWrite('# New title\n\nbody mine theirs\n')
    h.session.externalChanged()
    await settled()

    expect(h.contents.map((c) => c.origin)).toEqual(['load', 'saved', 'saved'])
    expect(replayRenames(h.contents)).toEqual([
      { from: 'Old title', to: 'New title', previousAutoAlias: null },
    ])
  })

  it('a merge that changes the title after a local rename is reported as external', async () => {
    const h = harness({ disk: '# Old title\n\nbody\n' })
    void h.session.revalidate()
    await settled()

    h.type('# New title\n\nbody\n')
    await settled()
    h.type('# New title\n\nbody mine\n')
    h.setDisk('# Their title\n\nbody\n')
    h.mergeNextWrite('# Their title\n\nbody mine\n')
    h.session.externalChanged()
    await settled()

    expect(h.contents.map((c) => c.origin)).toEqual(['load', 'saved', 'external'])
  })

  it('keystrokes during a merging write stay dirty and merge on the next write', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h = harness({
      beforeWrite: () => {
        started.resolve()
        return release.promise
      },
    })
    void h.session.revalidate()
    await settled()

    h.type('# Hello\n\nmine\n')
    h.setDisk('# Hello\n\ntheirs\n')
    h.mergeNextWrite('# Hello\n\nmine\n\ntheirs\n')
    h.session.externalChanged()
    await started.promise
    h.type('# Hello\n\nmine typed on\n')
    release.resolve()
    await clock.advance(0)

    expect(h.applied).toEqual([]) // the newer keystrokes are not replaced
    expect(h.session.liveContent()).toBe('# Hello\n\nmine typed on\n')
    expect(h.snapshots.at(-1)?.dirty).toBe(true)

    h.mergeNextWrite('# Hello\n\nmine typed on\n\ntheirs\n')
    await h.session.flush()
    // The second write names the text the keystrokes were typed on, which the
    // first write already merged into the file.
    expect(h.expectedContents).toEqual(['# Hello\n', '# Hello\n\nmine\n'])
    expect(h.session.liveContent()).toBe('# Hello\n\nmine typed on\n\ntheirs\n')
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
  })

  it('dispose after flush still completes a merging write', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h = harness({
      beforeWrite: () => {
        started.resolve()
        return release.promise
      },
    })
    void h.session.revalidate()
    await settled()

    h.type('# Hello\n\nmine\n')
    h.setDisk('# Hello\n\ntheirs\n')
    h.mergeNextWrite('# Hello\n\nmine\n\ntheirs\n')
    const flushed = h.session.flush()
    void h.session.dispose()
    await started.promise
    const emitted = h.snapshots.length
    release.resolve()
    await flushed

    expect(h.disk()).toBe('# Hello\n\nmine\n\ntheirs\n')
    expect(h.applied).toEqual([]) // no editor is mounted after dispose
    expect(h.snapshots).toHaveLength(emitted)
  })

  it('treats an external event for an in-flight save as an echo', async () => {
    const hold = Promise.withResolvers<void>()
    const h = harness({ afterWrite: () => hold.promise })
    void h.session.revalidate()
    await settled()

    h.type('# Saved\n')
    await settled() // the file holds the bytes, the write promise is pending

    // The user keeps typing while the watcher reports our own write.
    h.type('# Saved and more\n')
    h.session.externalChanged()
    await settled()
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Saved\n' }])

    hold.resolve()
    await settled()
    expect(h.writes).toEqual([
      { path: 'notes/a.md', contents: '# Saved\n' },
      { path: 'notes/a.md', contents: '# Saved and more\n' },
    ])
    expect(h.snapshots.at(-1)?.error).toBeNull()
  })

  it('a queued save re-checks the buffer at write time (revert during a slow write)', async () => {
    const hold = Promise.withResolvers<void>()
    let writeCount = 0
    const h = harness({
      beforeWrite: async () => {
        writeCount += 1
        if (writeCount === 1) {
          await hold.promise
        }
      },
    })
    void h.session.revalidate()
    await settled()

    h.type('# A\n')
    await settled() // write 1 (A) is dispatched and held
    expect(writeCount).toBe(1)

    // A second save queues behind it; the user reverts to A before write 1 settles.
    h.type('# B\n')
    await settled()
    h.type('# A\n')
    hold.resolve()
    await settled()
    await settled()

    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# A\n' }])
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
  })

  it('an external reload never dirties the buffer, even when the editor reports a normalized serialization', async () => {
    const h = harness({
      // The editor’s change handler fires synchronously inside setMarkdown
      // and reports a normalized serialization (an extra trailing newline).
      normalize: (markdown) => `${markdown}\n`,
    })
    void h.session.revalidate()
    await settled()

    h.setDisk('# Changed outside\n')
    h.session.externalChanged()
    await settled()
    expect(h.applied).toEqual(['# Changed outside\n'])
    expect(h.snapshots.at(-1)?.dirty).toBe(false)

    await clock.advance(5000)
    await h.session.flush()
    expect(h.writes).toEqual([])
  })

  it('a missing note without createIfMissing is an error', async () => {
    const h = harness({ disk: null })
    void h.session.revalidate()
    await settled()

    expect(h.snapshots.at(-1)?.status).toBe('error')
  })
})

describe('frontmatter ownership (Plan 07b)', () => {
  const FM = '---\naliases:\n  - Old\n---\n\n'

  it('the editor sees only the body; classification gates on the body', async () => {
    // A joined round-trip would classify lossy (meowdown mangles ---) — the
    // session must split first, or every frontmatter note opens read-only.
    const h = harness({
      disk: `${FM}# Hello\n`,
      classify: (markdown) => (markdown.includes('---') ? 'lossy' : 'exact'),
    })
    void h.session.revalidate()
    await settled()
    const ready = h.snapshots.at(-1)
    expect(ready?.status).toBe('ready')
    expect(ready?.protected).toBe(false)
    expect(ready?.loadedContent).toBe('# Hello\n')
  })

  it('a protected note shows the full file, frontmatter included', async () => {
    const h = harness({
      disk: `${FM}+ [ ] lossy body\n`,
      classify: (markdown) => (markdown.includes('+ [ ]') ? 'lossy' : 'exact'),
    })
    void h.session.revalidate()
    await settled()
    const ready = h.snapshots.at(-1)
    expect(ready?.protected).toBe(true)
    // The read-only view's job is honest display of a file we refuse to
    // touch — hiding the frontmatter would misrepresent it.
    expect(ready?.loadedContent).toBe(`${FM}+ [ ] lossy body\n`)
  })

  it('writes with the generation of its graph reopened, never of another graph', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()
    h.graph.setGraph({ generation: 2 })
    h.type('# Reopened\n')
    await settled()
    h.graph.setGraph({ root: '/graphs/other', generation: 3 })
    h.type('# Switched\n')
    await settled()

    // The second write keeps the opening generation, so Rust rejects it.
    expect(h.generations()).toEqual([2, 1])
  })

  it('saves rejoin the exact header bytes around the edited body', async () => {
    const h = harness({ disk: `${FM}# Hello\n` })
    void h.session.revalidate()
    await settled()
    h.type('# Hello edited\n')
    await settled()
    expect(h.writes.at(-1)?.contents).toBe(`${FM}# Hello edited\n`)
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
  })

  it('commitFrontmatter patches the header and saves without touching the editor', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()
    void h.session.commitFrontmatter({ aliases: ['Old Title'] })
    await settled()
    const written = h.writes.at(-1)?.contents ?? ''
    expect(written).toContain('aliases:')
    expect(written).toContain('Old Title')
    expect(written.endsWith('# Hello\n')).toBe(true)
    expect(h.applied).toEqual([]) // the editor was never reloaded
  })

  it('pinning writes the flag; unpinning removes the key, not `pinned: false`', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()
    void h.session.commitFrontmatter({ pinned: true })
    await settled()
    expect(h.writes.at(-1)?.contents).toBe('---\npinned: true\n---\n\n# Hello\n')

    void h.session.commitFrontmatter({ pinned: false })
    await settled()
    // The only metadata was the pin — the note returns to no frontmatter at all.
    expect(h.writes.at(-1)?.contents).toBe('# Hello\n')
    expect(h.applied).toEqual([]) // the editor was never reloaded
  })

  it('marking private writes the flag; un-marking removes the key, not `private: false`', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()
    void h.session.commitFrontmatter({ private: true })
    await settled()
    expect(h.writes.at(-1)?.contents).toBe('---\nprivate: true\n---\n\n# Hello\n')

    void h.session.commitFrontmatter({ private: false })
    await settled()
    // Same contract as the pin: not-private is the absence of the flag.
    expect(h.writes.at(-1)?.contents).toBe('# Hello\n')
    expect(h.applied).toEqual([]) // the editor was never reloaded
  })

  it('an external frontmatter-only change adopts cleanly', async () => {
    const h = harness({ disk: `${FM}# Hello\n` })
    void h.session.revalidate()
    await settled()
    h.setDisk(`---\naliases:\n  - Newer\n---\n# Hello\n`)
    h.session.externalChanged()
    await settled()
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
    // Next save preserves the adopted header.
    h.type('# Hello!\n')
    await settled()
    expect(h.writes.at(-1)?.contents).toBe('---\naliases:\n  - Newer\n---\n\n# Hello!\n')
  })

  it('commitFrontmatter lands the patch immediately on a clean session', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()
    await expect(h.session.commitFrontmatter({ pinned: true })).resolves.toBe(true)
    // Flushed, not riding the save debounce.
    expect(h.writes.at(-1)?.contents).toBe('---\npinned: true\n---\n\n# Hello\n')
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
  })

  it('commitFrontmatter rejects a failed save without dropping newer body edits', async () => {
    const writeStarted = Promise.withResolvers<void>()
    const writeFinished = Promise.withResolvers<void>()
    const h = harness({
      beforeWrite: () => {
        writeStarted.resolve()
        return writeFinished.promise
      },
    })
    try {
      void h.session.revalidate()
      await settled()
      h.failWrites('disk full')
      const commit = h.session.commitFrontmatter({ pinned: true })
      const rejected = expect(commit).rejects.toThrow('disk full')
      await writeStarted.promise
      h.type('# Typed during pin\n')
      writeFinished.resolve()
      await rejected

      expect(h.session.liveContent()).toBe('# Typed during pin\n')
      expect(h.snapshots.at(-1)?.dirty).toBe(true)
      expect(h.snapshots.at(-1)?.error).toBe('disk full')
      h.failWrites(null)
      await h.session.flush()
      expect(h.writes.at(-1)?.contents).toBe('# Typed during pin\n')
    } finally {
      h.session.discard()
    }
  })

  it('a no-op frontmatter commit does not report an earlier save error', async () => {
    const h = harness()
    try {
      void h.session.revalidate()
      await settled()
      h.failWrites('disk full')
      await expect(h.session.commitFrontmatter({ pinned: true })).rejects.toThrow('disk full')
      expect(h.session.liveContent()).toBe('# Hello\n')
      expect(h.snapshots.at(-1)?.dirty).toBe(false)
      await expect(h.session.commitFrontmatter({})).resolves.toBe(true)
      expect(h.writes).toEqual([])
    } finally {
      h.session.discard()
    }
  })

  it('commitFrontmatter reports a patch that landed through an exact merge', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()
    h.setDisk('# Hello\n\ntheirs\n')
    h.mergeNextWrite('---\npinned: true\n---\n\n# Hello\n\ntheirs\n')

    await expect(h.session.commitFrontmatter({ pinned: true })).resolves.toBe(true)
    expect(h.session.liveContent()).toBe('---\npinned: true\n---\n\n# Hello\n\ntheirs\n')
  })

  it('onContent reports full joined content with the right origins', async () => {
    const h = harness({ disk: `${FM}# Hello\n` })
    void h.session.revalidate()
    await settled()
    h.type('# Renamed\n')
    await settled()
    h.setDisk(`${FM}# External\n`)
    h.session.externalChanged()
    await settled()
    expect(h.contents.map((c) => c.origin)).toEqual(['load', 'saved', 'external'])
    expect(h.contents[1]!.content).toBe(`${FM}# Renamed\n`)
  })

  it('reports the generation its writes carry: its graph reopened, else its own', () => {
    const h = harness()
    expect(h.session.generation()).toBe(1)
    h.graph.setGraph({ generation: 2 })
    expect(h.session.generation()).toBe(2)
    // Another graph never lends its generation: the opening one is what Rust rejects.
    h.graph.setGraph({ root: '/graphs/other', generation: 3 })
    expect(h.session.generation()).toBe(1)
  })

  it('a session created with no graph open has no generation and never writes', async () => {
    const session = createNoteSession(
      {
        noteFile: createTestNoteFileService({ files: { [PATH]: '# Hello\n' } }),
        clock,
        logger,
        id,
        graphSession: createTestGraphSessionService({ graph: null }),
      },
      { path: PATH, id: 1, classify: () => 'exact' },
    )
    expect(session.generation()).toBeNull()
    await expect(session.commitFrontmatter({ pinned: true })).resolves.toBe(false)
  })

  it('commitFrontmatter names the text it patched, so a newer disk text is never overwritten', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()
    // A newer version landed before its watcher event, and this write can't merge with it.
    h.setDisk('# Newer\n')

    await expect(h.session.commitFrontmatter({ private: true })).rejects.toThrow(
      'Note changed on disk',
    )
    expect(h.expectedContents.at(-1)).toBe('# Hello\n')
    expect(h.disk()).toBe('# Newer\n')
    expect(h.session.liveContent()).toBe('# Hello\n')
  })
})

describe('missing-note seed (new ordinary notes)', () => {
  // The empty H1 the new-note flow seeds (`untitledNoteSeed` body): the
  // caret lands in it and typing names the note.
  const SEED = '#\n'

  it('a missing note opens ready with the seed, marked missing, and writes nothing', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    const ready = h.snapshots.at(-1)
    expect(ready?.status).toBe('ready')
    expect(ready?.missing).toBe(true)
    expect(ready?.loadedContent).toBe(SEED)
    expect(ready?.dirty).toBe(false)
    expect(h.writes).toEqual([]) // opening never litters the graph
    // The rename tracker baselines on the real (empty) disk content, never
    // the seed, so the first authored title is a birth, not a rename.
    expect(h.contents).toEqual([{ content: '', origin: 'load' }])
  })

  it('the editor echoing the seed back stays clean — no file is created', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    // Mount-time serialization: the editor reports the document it was seeded
    // with. That is not a user edit and must not reach disk.
    h.type(SEED)
    await h.session.flush()
    await settled()

    expect(h.writes).toEqual([])
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
  })

  it('a pending first edit can still be discarded without creating a file', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    h.type('# Draft\n')
    h.session.discard()
    await settled()

    expect(h.writes).toEqual([])
  })

  it('clearing the seed back to empty writes nothing — the note stays unborn', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    // The user deletes the seeded empty title without typing a replacement:
    // an empty unwritten note must not be created on disk.
    h.type('')
    await h.session.flush()
    await settled()

    expect(h.writes).toEqual([])
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
    expect(h.snapshots.at(-1)?.missing).toBe(true)

    // Typing real content afterwards still births the file.
    h.type('# Plans\n')
    await settled()
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Plans\n' }])
    expect(h.snapshots.at(-1)?.missing).toBe(false)
  })

  it('a real edit creates the file with the full content and clears missing', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    h.type('# My Note\n\nFirst line.\n')
    await settled()

    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# My Note\n\nFirst line.\n' }])
    expect(h.snapshots.at(-1)?.missing).toBe(false)
    expect(h.snapshots.at(-1)?.dirty).toBe(false)
  })

  it('a missing note without a seed opens empty (the lazy daily contract)', async () => {
    const h = harness({ disk: null, createIfMissing: true })
    void h.session.revalidate()
    await settled()

    const ready = h.snapshots.at(-1)
    expect(ready?.status).toBe('ready')
    expect(ready?.missing).toBe(true)
    expect(ready?.loadedContent).toBe('')
    expect(h.writes).toEqual([])
  })

  it('an existing file ignores the seed entirely', async () => {
    const h = harness({ disk: '# Hello\n', createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    const ready = h.snapshots.at(-1)
    expect(ready?.missing).toBe(false)
    expect(ready?.loadedContent).toBe('# Hello\n')
    expect(h.contents).toEqual([{ content: '# Hello\n', origin: 'load' }])
  })

  it('an external write while the seed is showing adopts cleanly and clears missing', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    h.setDisk('# Created elsewhere\n')
    h.session.externalChanged()
    await settled()

    const ready = h.snapshots.at(-1)
    expect(ready?.dirty).toBe(false)
    expect(ready?.missing).toBe(false)
    expect(h.applied).toEqual(['# Created elsewhere\n'])
    expect(h.writes).toEqual([])
  })

  it('a file created elsewhere under unsaved seed edits merges against the seed', async () => {
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()

    h.type('# Mine\n')
    h.setDisk('# Created elsewhere\n')
    h.mergeNextWrite('# Mine\n\nCreated elsewhere\n')
    h.session.externalChanged()
    await settled()

    expect(h.expectedContents).toEqual([SEED])
    expect(h.session.liveContent()).toBe('# Mine\n\nCreated elsewhere\n')
    expect(h.snapshots.at(-1)).toMatchObject({ dirty: false, missing: false })
  })

  it('an external write matching the seed verbatim still clears missing', async () => {
    // The read equals the adopted baseline, so there is nothing to reconcile —
    // but the file exists on disk now, and the snapshot must say so.
    const h = harness({ disk: null, createIfMissing: true, missingSeed: SEED })
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.missing).toBe(true)

    h.setDisk(SEED)
    h.session.externalChanged()
    await settled()

    const ready = h.snapshots.at(-1)
    expect(ready?.missing).toBe(false)
    expect(h.applied).toEqual([]) // content unchanged: no editor reload
    expect(h.writes).toEqual([])
  })

  it('an external delete reconciles to a no-op: the buffer survives, edits still save', async () => {
    // createIfMissing applies only to the initial load; a deletion mid-session
    // must not error the session or empty the editor — the buffer is the user's.
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()

    h.setDisk(null) // deleted out from under us
    h.session.externalChanged()
    await settled()

    const after = h.snapshots.at(-1)
    expect(after?.status).toBe('ready')
    expect(after?.error).toBeNull()
    expect(h.applied).toEqual([]) // nothing pushed into the editor

    // The next edit recreates the file through the normal save path.
    h.type('# Hello again\n')
    await settled()
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Hello again\n' }])
  })

  it('a delete racing unsaved edits keeps them', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()

    h.type('# Unsaved\n')
    h.setDisk(null)
    h.session.externalChanged() // read fails: nothing to merge against
    await settled()

    const after = h.snapshots.at(-1)
    expect(after?.error).toBeNull()
    expect(after?.dirty).toBe(false) // the debounced save already landed…
    expect(h.writes.at(-1)).toEqual({ path: 'notes/a.md', contents: '# Unsaved\n' }) // …recreating the file
  })

  it('a failed save surfaces the error and a later save clears it', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.failWrites('disk full')
    h.type('# Edited\n')
    await settled()

    const failed = h.snapshots.at(-1)
    expect(failed?.error).toBe('disk full')
    // The save and its one retry.
    expect(logger.getErrors().map((entry) => entry.message)).toEqual([
      'failed to save note:',
      'failed to save note:',
    ])
    expect(failed?.dirty).toBe(true) // the edit is kept, not lost
    expect(h.writes).toEqual([])

    // The disk recovers; the next edit re-enters the pipeline and the
    // landed save resolves the surfaced error.
    h.failWrites(null)
    h.type('# Edited more\n')
    await settled()

    const recovered = h.snapshots.at(-1)
    expect(recovered?.error).toBeNull()
    expect(recovered?.dirty).toBe(false)
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Edited more\n' }])
  })

  it('flush also waits for the retry of a failed save', async () => {
    let attempts = 0
    const h: Harness = harness({
      beforeWrite: () => {
        attempts += 1
        if (attempts === 1) {
          h.setDisk('# Other\n') // the checked write lost a race with another writer
          return Promise.reject(new Error('Note changed on disk; reload before retrying'))
        }
        return Promise.resolve()
      },
    })
    void h.session.revalidate()
    await settled()

    h.mergeNextWrite('# Other\n\nEdited\n')
    h.type('# Edited\n')
    await h.session.flush()
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Edited\n' }])
    expect(h.disk()).toBe('# Other\n\nEdited\n')
  })

  it('flush after a failed save retries the same buffer', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.failWrites('disk full')
    h.type('# Edited\n')
    await settled()
    expect(h.snapshots.at(-1)?.error).toBe('disk full')

    h.failWrites(null)
    await h.session.flush() // a settle point (blur/quit) retries without a new edit
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '# Edited\n' }])
    expect(h.snapshots.at(-1)?.error).toBeNull()
  })

  it('dispose retries a save that found a file where none was expected', async () => {
    let attempts = 0
    const h: Harness = harness({
      disk: null,
      createIfMissing: true,
      beforeWrite: () => {
        attempts += 1
        if (attempts === 1) {
          h.setDisk('theirs\n')
          return Promise.reject(new Error('Note changed on disk; reload before retrying'))
        }
        return Promise.resolve()
      },
    })
    void h.session.revalidate()
    await settled()

    h.mergeNextWrite('theirs\nmine\n')
    h.type('mine\n')
    void h.session.dispose()
    await settled()

    expect(h.expectedContents).toEqual([null, ''])
    expect(h.disk()).toBe('theirs\nmine\n')
  })

  it('dispose retries a save that found an empty file where none was expected', async () => {
    const h = harness({ disk: null, createIfMissing: true })
    void h.session.revalidate()
    await settled()

    h.type('mine\n')
    h.setDisk('')
    void h.session.dispose()
    await settled()

    expect(h.expectedContents).toEqual([null, ''])
    expect(h.disk()).toBe('mine\n')
  })

  it('a save after a failed retry retries too', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.failWrites('disk full')
    h.type('# Edited\n')
    await settled()
    h.failWrites(null)

    h.setDisk(null)
    void h.session.dispose()
    await settled()

    expect(h.disk()).toBe('# Edited\n')
  })

  it('dispose retries a save whose file was deleted', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()

    h.type('# Edited\n')
    h.setDisk(null)
    void h.session.dispose()
    await settled()

    expect(h.expectedContents).toEqual(['# Hello\n', null])
    expect(h.disk()).toBe('# Edited\n')
  })

  it('retries a save that failed after its text landed without applying it twice', async () => {
    let attempts = 0
    // An editable local-only note: its saves name the text they were typed on.
    const h: Harness = harness({
      localOnly: 'editable',
      afterWrite: () => {
        attempts += 1
        // The text is on disk; the write still rejects, once.
        return attempts === 1 ? Promise.reject(new Error('listener failed')) : Promise.resolve()
      },
    })
    void h.session.revalidate()
    await settled()

    typeInto(h.session, '# Hello\n\nmine\n')
    await h.session.flush()

    expect(attempts).toBe(2)
    expect(h.disk()).toBe('# Hello\n\nmine\n')
    expect(h.snapshots.at(-1)).toMatchObject({ dirty: false, error: null })
  })
})

describe('default-bullet editor seed (daily notes)', () => {
  // The `editorDefaultBullet` feature seeds the *editor* of an empty daily note
  // with `- `; meowdown serializes that lone empty bullet back to `"\n"`. The
  // session has no `missingSeed` for daily notes, so the only way the bullet can
  // reach it is a mount-time serialization — which must be treated as the empty
  // note it is, never written, so a future placeholder stays uncreated.
  it('an empty-bullet serialization on a missing daily note writes nothing', async () => {
    const h = harness({ disk: null, createIfMissing: true })
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.missing).toBe(true)

    h.type('\n') // docToMarkdown of an unedited empty bullet
    await h.session.flush()
    await settled()

    expect(h.writes).toEqual([]) // the placeholder is still not on disk
    expect(h.snapshots.at(-1)?.missing).toBe(true)
    expect(h.snapshots.at(-1)?.dirty).toBe(false)

    // Typing into the bullet births the file with the real content.
    h.type('- groceries\n')
    await settled()
    expect(h.writes).toEqual([{ path: 'notes/a.md', contents: '- groceries\n' }])
    expect(h.snapshots.at(-1)?.missing).toBe(false)
  })
})

describe('retarget (Plan 17)', () => {
  it('rebinds reads and writes to the new path without touching document state', async () => {
    const h = harness()
    void h.session.revalidate()
    await vi.waitFor(() => expect(h.snapshots.at(-1)?.status).toBe('ready'))

    h.type('# Hello\n\nfirst edit\n')
    await h.session.flush()
    expect(h.writes.at(-1)?.path).toBe('notes/a.md')

    h.session.retarget('notes/hello.md')
    expect(h.session.path).toBe('notes/hello.md')
    // Reported at once: observers that gate on the note's path (privacy) follow it.
    expect(h.snapshots.at(-1)?.path).toBe('notes/hello.md')
    // The buffer carried over: not dirty, nothing rewritten on retarget alone.
    expect(h.snapshots.at(-1)?.dirty).toBe(false)

    h.type('# Hello\n\nsecond edit\n')
    await h.session.flush()
    expect(h.writes.at(-1)).toEqual({
      path: 'notes/hello.md',
      contents: '# Hello\n\nsecond edit\n',
    })
  })

  it('keeps frontmatter ownership across a retarget', async () => {
    const h = harness({ disk: '---\nid: 01abc\n---\n\n# Hello\n' })
    void h.session.revalidate()
    await vi.waitFor(() => expect(h.snapshots.at(-1)?.status).toBe('ready'))

    h.session.retarget('notes/hello.md')
    h.type('# Hello\n\nbody\n')
    await h.session.flush()
    // The exact header bytes ride along to the new path.
    expect(h.writes.at(-1)).toEqual({
      path: 'notes/hello.md',
      contents: '---\nid: 01abc\n---\n\n# Hello\n\nbody\n',
    })
  })
})

describe('commitSourceEdit', () => {
  it('applies a task toggle to the live buffer, preserving unsaved edits, and reflects it in the editor', async () => {
    const source = '# Todo\n\n+ [ ] buy milk\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()

    // The user appends a line below the task — unsaved when the toggle arrives.
    h.type('# Todo\n\n+ [ ] buy milk\n\njot\n')
    expect(h.snapshots.at(-1)?.dirty).toBe(true)

    expect(await h.session.commitSourceEdit(toggleTransform(firstTask(source)))).toEqual({
      content: '# Todo\n\n+ [x] buy milk\n\njot\n',
      revision: sha256HexSync('# Todo\n\n+ [x] buy milk\n\njot\n'),
      merged: false,
    })
    // The write carries both the unsaved edit and the toggled checkbox.
    expect(h.writes.at(-1)?.contents).toBe('# Todo\n\n+ [x] buy milk\n\njot\n')
    // The open editor was updated to show the toggled checkbox.
    expect(h.applied.at(-1)).toBe('# Todo\n\n+ [x] buy milk\n\njot\n')
  })

  it('returns the merged text when the flush merged with a newer disk text', async () => {
    const source = '# Todo\n\n+ [ ] buy milk\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()

    h.setDisk('# Todo\n\n+ [ ] buy milk\n\ntheirs\n')
    h.mergeNextWrite('# Todo\n\n+ [x] buy milk\n\ntheirs\n')

    expect(await h.session.commitSourceEdit(toggleTransform(firstTask(source)))).toEqual({
      content: '# Todo\n\n+ [x] buy milk\n\ntheirs\n',
      revision: sha256HexSync('# Todo\n\n+ [x] buy milk\n\ntheirs\n'),
      merged: true,
    })
  })

  it('toggles the second of two equal tasks in a clean buffer the editor reformatted', async () => {
    const loose = '+ [ ] same\n\n+ [ ] same\n'
    const h = harness({
      normalize: (markdown) => markdown.replaceAll('\n\n+', '\n+'),
    })
    void h.session.revalidate()
    await settled()
    h.setDisk(loose)
    h.session.externalChanged()
    await settled()
    expect(h.snapshots.at(-1)?.dirty).toBe(false)

    const transform = vi.fn(toggleTransform(taskAt(loose, 1)))
    await h.session.commitSourceEdit(transform)

    expect(transform).toHaveBeenCalledWith('+ [ ] same\n+ [ ] same\n', null)
    expect(h.disk()).toBe('+ [ ] same\n+ [x] same\n')
  })

  it('gives the transform no revision while the buffer holds unsaved edits', async () => {
    const source = '+ [ ] ship it\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()
    h.type('+ [ ] ship it\n\njot\n')

    const transform = vi.fn(toggleTransform(firstTask(source)))
    await h.session.commitSourceEdit(transform)

    expect(transform).toHaveBeenCalledWith('+ [ ] ship it\n\njot\n', null)
    expect(h.disk()).toBe('+ [x] ship it\n\njot\n')
  })

  it('keeps the frontmatter around a body transform', async () => {
    const source = '---\nid: 01abc\n---\n\n+ [ ] ship it\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()

    expect(
      await h.session.commitSourceEdit(toggleTransform(firstTask('+ [ ] ship it\n'))),
    ).not.toBeNull()
    expect(h.writes.at(-1)?.contents).toBe('---\nid: 01abc\n---\n\n+ [x] ship it\n')
  })

  it('waits for a loading session, then applies the edit to the loaded buffer', async () => {
    // ⌘D from the Tasks view: the daily note's session is created in the same
    // tick the unmounting task editor flushes its edit into it (#1099).
    const source = '# Todo\n\n+ [ ] buy milk\n'
    const pendingRead = Promise.withResolvers<void>()
    const h = harness({
      disk: source,
      beforeRead: () => pendingRead.promise,
    })
    void h.session.revalidate()
    expect(h.session.get().status).toBe('loading')

    let result: NoteSessionCommit | null | undefined
    const commit = h.session
      .commitSourceEdit((full) => full.replace('buy milk', 'buy oat milk'))
      .then((applied) => {
        result = applied
      })
    await settled()
    expect(result).toBeUndefined() // still waiting on the read, not refused
    expect(h.writes).toEqual([])

    pendingRead.resolve()
    await commit
    await settled()
    expect(result).toEqual({
      content: '# Todo\n\n+ [ ] buy oat milk\n',
      revision: sha256HexSync('# Todo\n\n+ [ ] buy oat milk\n'),
      merged: false,
    })
    expect(h.writes.at(-1)?.contents).toBe('# Todo\n\n+ [ ] buy oat milk\n')
    expect(h.applied.at(-1)).toBe('# Todo\n\n+ [ ] buy oat milk\n')
    // An editor that mounts after the ready snapshot opens on the edit.
    expect(h.session.editorSeed()).toBe('# Todo\n\n+ [ ] buy oat milk\n')
  })

  it('refuses (returns null) a note that loads as protected while the edit waits', async () => {
    // Protection is decided by the load, so the gate must run after the wait.
    const pendingRead = Promise.withResolvers<void>()
    const h = harness({
      disk: '+ [ ] x\n',
      classify: () => 'lossy',
      beforeRead: () => pendingRead.promise,
    })
    void h.session.revalidate()

    const transform = vi.fn(toggleTransform(firstTask('+ [ ] x\n')))
    const commit = h.session.commitSourceEdit(transform)
    pendingRead.resolve()
    expect(await commit).toBeNull()
    expect(h.snapshots.at(-1)?.protected).toBe(true)
    expect(transform).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('refuses (returns null) a session whose load failed', async () => {
    const h = harness({
      disk: '+ [ ] x\n',
      beforeRead: () => Promise.reject(new Error('read failed')),
    })
    void h.session.revalidate()

    const transform = vi.fn(toggleTransform(firstTask('+ [ ] x\n')))
    expect(await h.session.commitSourceEdit(transform)).toBeNull()
    expect(h.snapshots.at(-1)?.status).toBe('error')
    expect(transform).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('refuses (returns null) a protected note rather than write', async () => {
    const h = harness({ disk: '+ [ ] x\n', classify: () => 'lossy' })
    void h.session.revalidate()
    await settled()

    const transform = vi.fn(toggleTransform(firstTask('+ [ ] x\n')))
    expect(await h.session.commitSourceEdit(transform)).toBeNull()
    expect(transform).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  })

  it('reverts the edit and surfaces the error when the write fails', async () => {
    const source = '+ [ ] x\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()

    h.failWrites('disk full')
    await expect(h.session.commitSourceEdit(toggleTransform(firstTask(source)))).rejects.toThrow(
      'disk full',
    )
    // Transactional: nothing persisted, so the buffer and the editor revert to
    // the un-toggled line (no divergence with the rolled-back Tasks list).
    expect(h.session.liveContent()).toBe('+ [ ] x\n')
    expect(h.applied.at(-1)).toBe('+ [ ] x\n')
    expect(h.snapshots.at(-1)?.loadedContent).toBe('+ [ ] x\n')
    expect(h.snapshots.at(-1)?.error).toBeNull()
  })

  it('reverts a failed edit that the editor reformatted', async () => {
    const source = '+ [ ] x\n'
    const h = harness({
      disk: source,
      normalize: (markdown) => `${markdown}\n`,
    })
    void h.session.revalidate()
    await settled()

    h.failWrites('disk full')
    await expect(h.session.commitSourceEdit(toggleTransform(firstTask(source)))).rejects.toThrow(
      'disk full',
    )

    expect(h.session.liveContent()).toBe('+ [ ] x\n\n')
  })

  it('propagates an error the transform throws, such as a stale refusal, without writing', async () => {
    const source = '+ [ ] gone\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()

    h.type('+ [ ] something else entirely\n')
    await expect(
      h.session.commitSourceEdit(toggleTransform(firstTask(source))),
    ).rejects.toMatchObject({ kind: 'stale' })
    expect(h.writes).toEqual([])
    expect(h.session.liveContent()).toBe('+ [ ] something else entirely\n')
  })

  it('keeps dirty body text while committing metadata and a bookmark together', async () => {
    const h = harness()
    void h.session.revalidate()
    await settled()
    h.type('# My unsaved thought\n')
    expect(
      await h.session.commitSourceEdit(
        (source) => `---\nreceipt: saved\n---\n${source}\n[X post](https://x.com/i/status/20)\n`,
      ),
    ).not.toBeNull()
    expect(h.writes.at(-1)?.contents).toContain('# My unsaved thought')
    expect(h.writes.at(-1)?.contents).toContain('receipt: saved')
    expect(h.writes.at(-1)?.contents).toContain('https://x.com/i/status/20')
  })

  it('saves a simple localized H1 without rewriting the canonical identity or language', async () => {
    const header = '---\ntitle: Anchoring (中文)\nlang: zh-CN\n---\n\n'
    const h = harness({ disk: `${header}# Anchoring\n\n正文\n` })
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.titleMetadata?.lang).toBe('zh-CN')
    typeInto(h.session, '# Anchoring\n\n修订正文\n')
    await h.session.flush()
    expect(h.writes.at(-1)?.contents).toBe(`${header}# Anchoring\n\n修订正文\n`)
  })

  it('refreshes presentation metadata on external changes while keeping canonical title bytes', async () => {
    const source =
      '---\ntitle: Anchoring (中文)\ndisplay_title: Anchoring\nlang: zh-CN\n---\n\n# Anchoring (中文)\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.titleMetadata).toEqual({ displayTitle: 'Anchoring', lang: 'zh-CN' })
    h.setDisk(source.replace('display_title: Anchoring', 'display_title: Anchor'))
    h.session.externalChanged()
    await settled()
    expect(h.snapshots.at(-1)?.titleMetadata?.displayTitle).toBe('Anchor')
    expect(h.applied.at(-1)).toBe('# Anchoring (中文)\n')
    expect(h.writes).toEqual([])
  })
})

it.each([null, '# Hello\n'])(
  'sends the last disk revision for checked writes: %s',
  async (disk) => {
    const h = harness({ disk, createIfMissing: true })
    void h.session.revalidate()
    await settled()
    h.type('# First edit\n')
    await h.session.flush()
    h.type('# Second edit\n')
    await h.session.flush()
    expect(h.expectedContents).toEqual([disk, '# First edit\n'])
    h.session.discard()
  },
)

it('a rejected source edit preserves typing made while its write was pending', async () => {
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const h = harness({
    beforeWrite: () => {
      started.resolve()
      return finished.promise
    },
  })
  try {
    void h.session.revalidate()
    await settled()
    h.failWrites('disk full')
    const commit = h.session.commitSourceEdit(
      (source) => `---\nreceipt: queued\n---\n${source}\nBookmark\n`,
    )
    const failure = expect(commit).rejects.toThrow('disk full')
    await started.promise
    h.type('# Typed during capture\n')
    finished.resolve()
    await failure
    expect(h.session.liveContent()).toBe('# Typed during capture\n')
    expect(h.snapshots.at(-1)?.dirty).toBe(true)
    expect(h.writes).toEqual([])
  } finally {
    h.session.discard()
  }
})

describe('frontmatter separator line', () => {
  it('keeps the separator line out of the editor body', async () => {
    const { session, snapshots } = harness({ disk: '---\nid: x\n---\n\n# T\n' })
    void session.revalidate()
    await settled()

    expect(snapshots.at(-1)?.loadedContent).toBe('# T\n')
  })

  it('keeps a blank line added above the body across a reopen', async () => {
    const first = harness({ disk: '---\nid: x\n---\n# T\n' })
    void first.session.revalidate()
    await settled()
    first.type('\n# T\n')
    await first.session.flush()

    const saved = '---\nid: x\n---\n\n\n# T\n'
    expect(first.writes.at(-1)?.contents).toBe(saved)

    const second = harness({ disk: saved })
    void second.session.revalidate()
    await settled()
    expect(second.snapshots.at(-1)?.loadedContent).toBe('\n# T\n')
  })

  it('keeps a leading blank line through a source edit', async () => {
    const { session, applied, type } = harness({ disk: '---\nid: x\n---\n# T\n' })
    void session.revalidate()
    await settled()
    type('\n+ [ ] a\n')

    await session.commitSourceEdit(toggleTransform(firstTask(session.liveContent() ?? '')))

    expect(applied.at(-1)).toBe('\n+ [x] a\n')
  })

  it('keeps the frontmatter when the file ends at the closing fence', async () => {
    const { session, writes, type } = harness({ disk: '---\nid: x\n---' })
    void session.revalidate()
    await settled()
    type('hello')
    await session.flush()

    expect(writes.at(-1)?.contents).toBe('---\nid: x\n---\n\nhello')
  })
})

describe('followDisplacement', () => {
  const FROM = 'daily/2026-10-04.md'
  const TO = 'daily/2026-10-04 (this device).md'
  const INCOMING = '# From the phone\n'

  /** A session on FROM over a two-path disk where every write is checked. */
  function displacementHarness(initial: string) {
    const files = createTestNoteFileService({ files: { [FROM]: initial } })
    const writes: Array<{ path: string; contents: string; expected: string | null }> = []
    const snapshots: NoteSessionSnapshot[] = []
    const applied: string[] = []
    const noteFile = overrideNoteFileService(files, {
      write: async (path, contents, generation, expected) => {
        const result = await files.write(path, contents, generation, expected)
        writes.push({ path, contents, expected })
        return result
      },
    })
    const session = createNoteSession(
      {
        noteFile,
        clock,
        logger,
        id,
        graphSession: createTestGraphSessionService({ graph: { generation: 1 } }),
      },
      { path: FROM, id: 1, classify: () => 'exact', saveDebounceMs: 10 },
    )
    session.subscribe(() => {
      snapshots.push(session.get())
    })
    let editorDocument = ''
    const editor: NoteSessionEditor = {
      getMarkdown: () => editorDocument,
      setMarkdown: (markdown) => {
        applied.push(markdown)
        editorDocument = markdown
      },
    }
    typers.set(session, (markdown) => {
      editorDocument = markdown
      session.editorChanged(editor)
    })
    session.attachEditor(editor, session.editorRevision())
    /** What the pull does: the bytes at FROM move to TO; the phone's take FROM. */
    function pull(): void {
      files.set(TO, files.files().get(FROM) ?? '')
      files.set(FROM, INCOMING)
    }
    return { files, writes, snapshots, applied, session, pull }
  }

  it('follows a dirty session after a merged save; it saves only the copy', async () => {
    const h = displacementHarness('# Today\n')
    void h.session.revalidate()
    await settled()
    typeInto(h.session, '# Today\n\nmine\n')
    h.files.set(FROM, '# Today\n\nfrom another editor\n')
    h.files.mergeNextWrite(FROM, '# Today\n\nmine\n\nfrom another editor\n')
    h.session.externalChanged()
    await settled()
    expect(h.session.liveContent()).toBe('# Today\n\nmine\n\nfrom another editor\n')

    typeInto(h.session, '# Today\n\nmine\n\nfrom another editor\n\nmore\n')
    h.pull()
    expect(h.session.followDisplacement(TO, INCOMING, false)).toBe(true)
    await settled()

    expect(h.session.path).toBe(TO)
    expect(h.writes.at(-1)).toEqual({
      path: TO,
      contents: '# Today\n\nmine\n\nfrom another editor\n\nmore\n',
      expected: '# Today\n\nmine\n\nfrom another editor\n',
    })
    expect(h.files.files().get(FROM)).toBe(INCOMING)
  })

  it('a save the incoming note refused follows the move and lands on the copy', async () => {
    const h = displacementHarness('# Today\n')
    void h.session.revalidate()
    await settled()
    typeInto(h.session, '# Today\n\nmine\n')
    h.pull()
    // The pull's file event reached the editor first: its save can't land on the phone's note.
    h.session.externalChanged()
    await settled()
    expect(h.writes).toEqual([])

    expect(h.session.followDisplacement(TO, INCOMING, false)).toBe(true)
    await settled()

    expect(h.writes).toEqual([{ path: TO, contents: '# Today\n\nmine\n', expected: '# Today\n' }])
    expect(h.files.files().get(FROM)).toBe(INCOMING)
    expect(h.snapshots.at(-1)).toMatchObject({ dirty: false, error: null })
  })

  it('follows a dirty session when the old path could not be read', async () => {
    const h = displacementHarness('# Today\n')
    void h.session.revalidate()
    await settled()
    typeInto(h.session, '# Today\n\nmine\n')
    h.pull()

    // The follow-up read of FROM failed: the document follows its own bytes.
    expect(h.session.followDisplacement(TO, null, false)).toBe(true)
    await settled()

    expect(h.writes).toEqual([{ path: TO, contents: '# Today\n\nmine\n', expected: '# Today\n' }])
    expect(h.files.files().get(FROM)).toBe(INCOMING)
  })

  it('stays when a merged save already took the incoming note in', async () => {
    const h = displacementHarness('# Today\n')
    void h.session.revalidate()
    await settled()
    typeInto(h.session, '# Today\n\nmine\n')
    h.pull()
    h.files.mergeNextWrite(FROM, '# From the phone\n\nmine\n')
    h.session.externalChanged()
    await settled()

    // The move's read of FROM finds what the merged save left there.
    expect(h.session.followDisplacement(TO, '# From the phone\n\nmine\n', false)).toBe(false)
    await settled()

    expect(h.session.path).toBe(FROM)
    expect(h.session.liveContent()).toBe('# From the phone\n\nmine\n')
    expect(h.files.files().get(TO)).toBe('# Today\n')
    expect(h.writes).toEqual([{ path: FROM, contents: '# Today\n\nmine\n', expected: '# Today\n' }])
  })

  it('follows a clean session when the moved note was kept out', async () => {
    const h = displacementHarness('# Today\n')
    void h.session.revalidate()
    await settled()
    h.pull()

    expect(h.session.followDisplacement(TO, INCOMING, true)).toBe(true)
    await settled()

    expect(h.session.path).toBe(TO)
    expect(h.applied).toEqual([])
    expect(h.writes).toEqual([])
  })

  it('follows a clean session whose live header is private', async () => {
    const locked = '---\nprivate: true\n---\n\n# Today\n'
    const h = displacementHarness(locked)
    void h.session.revalidate()
    await settled()
    h.pull()

    expect(h.session.followDisplacement(TO, INCOMING, false)).toBe(true)
    await settled()

    expect(h.session.path).toBe(TO)
    expect(h.session.liveContent()).toBe(locked)
    expect(h.writes).toEqual([])
  })

  it('keeps a clean public session where it is, adopting the incoming note', async () => {
    const h = displacementHarness('# Today\n')
    void h.session.revalidate()
    await settled()
    h.pull()

    expect(h.session.followDisplacement(TO, INCOMING, false)).toBe(false)
    await settled()

    expect(h.session.path).toBe(FROM)
    expect(h.applied.at(-1)).toBe(INCOMING)
    expect(h.session.liveContent()).toBe(INCOMING)
    expect(h.writes).toEqual([])
  })
})

describe('live header privacy', () => {
  it('starts private and classifies the loaded header', async () => {
    const publicNote = harness({ disk: '---\nid: x\n---\n# Hello\n' })
    void publicNote.session.revalidate()
    expect(publicNote.session.get().privateHeader).toBe(true) // still loading
    await settled()
    expect(publicNote.snapshots.at(-1)?.privateHeader).toBe(false)

    const locked = harness({ disk: '---\nprivate: true\n---\n# Hello\n' })
    void locked.session.revalidate()
    await settled()
    expect(locked.snapshots.at(-1)?.privateHeader).toBe(true)

    // A value the classifier can't read counts as locked.
    const unreadable = harness({ disk: '---\nprivate: maybe\n---\n# Hello\n' })
    void unreadable.session.revalidate()
    await settled()
    expect(unreadable.snapshots.at(-1)?.privateHeader).toBe(true)
  })

  it('counts a frontmatter block behind a byte-order mark', async () => {
    const h = harness({ disk: '\u{FEFF}---\nprivate: true\n---\n# Hello\n' })
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.privateHeader).toBe(true)
  })

  it('never leaves an open block behind a byte-order mark below a new one', async () => {
    // The editor shows that block as body, so a header patch would keep it,
    // `private` and all, below the new header.
    const source = '\u{FEFF}---\nprivate: true\n---\n\nsecret\n'
    const h = harness({ disk: source })
    void h.session.revalidate()
    await settled()
    expect(h.session.liveContent()).toBe(source)
    await expect(h.session.commitFrontmatter({ pinned: true })).rejects.toThrow(/shows as body/)
    expect(h.session.liveContent()).toBe(source)
  })

  it('stays private when the note fails to load', async () => {
    const h = harness({ disk: null })
    void h.session.revalidate()
    await settled()
    expect(h.snapshots.at(-1)?.status).toBe('error')
    expect(h.snapshots.at(-1)?.privateHeader).toBe(true)
  })

  it('follows a Lock patch before it is saved, and its removal', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()

    void h.session.commitFrontmatter({ private: true })
    expect(h.snapshots.at(-1)?.privateHeader).toBe(true)
    expect(h.writes).toEqual([])
    await settled()

    void h.session.commitFrontmatter({ private: false })
    expect(h.snapshots.at(-1)?.privateHeader).toBe(false)
  })

  it('follows an adopted external change', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()
    h.setDisk('---\nprivate: true\n---\n# Hello\n')
    h.session.externalChanged()
    await settled()
    expect(h.snapshots.at(-1)?.privateHeader).toBe(true)
  })

  it('restores the verdict when a Lock commit fails', async () => {
    const h = harness({ disk: '# Hello\n' })
    void h.session.revalidate()
    await settled()
    h.failWrites('disk full')

    await expect(h.session.commitFrontmatter({ private: true })).rejects.toThrow('disk full')
    expect(h.session.liveContent()).toBe('# Hello\n')
    expect(h.snapshots.at(-1)?.privateHeader).toBe(false)
  })
})

describe('local-only folders', () => {
  it('never writes a note in a read-only local-only folder, nor keeps its text', async () => {
    const recovery = recoveryFake()
    const h = harness({ localOnly: 'readOnly', recovery })
    void h.session.revalidate()
    await settled()

    typeInto(h.session, '# Edited\n')
    await h.session.flush()
    expect(h.writes).toEqual([])
    expect(h.snapshots.at(-1)?.dirty).toBe(true) // edits are not silently "clean"
    await expect(h.session.commitFrontmatter({ pinned: true })).resolves.toBe(false)
    expect(recovery.calls).toEqual([])
  })

  it('reads and keeps unsaved text with its own owner, pinned to its graph', async () => {
    const recovery = recoveryFake()
    const pane = harness({ localOnly: 'editable', recovery })
    void pane.session.revalidate()
    await settled()
    pane.failWritesWith(FOLDER_GONE)
    typeInto(pane.session, '# Unsaved\n')
    await pane.session.flush()

    expect(recovery.calls).toEqual(['read', 'preserve # Unsaved\n'])
    // One owner per session, from the id service, in the shape Rust requires.
    expect(recovery.slot()?.ownerId).toBe(id.issued()[0]?.replaceAll('-', ''))
    expect(recovery.slot()?.ownerId).toMatch(/^[a-f0-9]{32}$/)
  })
})

describe('unsaved-text recovery (editable local-only notes)', () => {
  it('retries the same text at teardown after its recovery writes failed', async () => {
    const recovery = recoveryFake()
    // The failed save and its one retry each try to keep the text.
    const preserve = vi
      .spyOn(recovery, 'writeRecovery')
      .mockRejectedValueOnce(new Error('temporary disk error'))
      .mockRejectedValueOnce(new Error('temporary disk error'))
    const pane = harness({ localOnly: 'editable', recovery })
    void pane.session.revalidate()
    await settled()
    pane.failWritesWith(FOLDER_GONE)
    typeInto(pane.session, '# Unsaved\n')
    await pane.session.flush()
    expect(preserve).toHaveBeenCalledTimes(2)
    expect(recovery.slot()).toBeNull()

    const flushed = pane.session.flush()
    void pane.session.dispose()
    await flushed
    expect(preserve).toHaveBeenCalledTimes(3)
    expect(recovery.slot()?.contents).toBe('# Unsaved\n')
  })

  it('keeps the text in the retry of a failed save when the first recovery write failed', async () => {
    const recovery = recoveryFake()
    const preserve = vi
      .spyOn(recovery, 'writeRecovery')
      .mockRejectedValueOnce(new Error('temporary disk error'))
    const pane = harness({ localOnly: 'editable', recovery })
    void pane.session.revalidate()
    await settled()
    pane.failWritesWith(FOLDER_GONE)
    typeInto(pane.session, '# Unsaved\n')
    await pane.session.flush()

    expect(preserve).toHaveBeenCalledTimes(2)
    expect(recovery.slot()?.contents).toBe('# Unsaved\n')
  })

  it('a recovery retry and successful save leave an earlier session’s copy intact', async () => {
    const kept = recoveryCopy('# Earlier window\n')
    const recovery = recoveryFake(kept)
    // Both tries of the first flush fail: the failed save's and its retry's.
    const preserve = vi
      .spyOn(recovery, 'writeRecovery')
      .mockRejectedValueOnce(new Error('temporary disk error'))
      .mockRejectedValueOnce(new Error('temporary disk error'))
    const pane = harness({ localOnly: 'editable', recovery })
    void pane.session.revalidate()
    await settled()
    pane.failWritesWith(FOLDER_GONE)
    typeInto(pane.session, '# Unsaved\n')
    await pane.session.flush()
    expect(recovery.slot()).toEqual(kept)
    await pane.session.flush()
    expect(preserve).toHaveBeenCalledTimes(3)
    expect(recovery.copies.size).toBe(2)

    pane.failWritesWith(null)
    await pane.session.flush()
    expect(recovery.slot()).toEqual(kept)
    expect(pane.snapshots.at(-1)?.recovery).toEqual(kept)
  })

  it('a failed replacement keeps its old receipt and cannot clear a newer token', async () => {
    const recovery = recoveryFake()
    const clear = vi.spyOn(recovery, 'clearRecovery')
    const pane = harness({ localOnly: 'editable', recovery })
    void pane.session.revalidate()
    await settled()
    pane.failWritesWith(FOLDER_GONE)
    typeInto(pane.session, '# First\n')
    await pane.session.flush()
    const first = recovery.slot()
    expect(first?.contents).toBe('# First\n')
    // The same owner kept a newer version meanwhile (its receipt is not this session's).
    const newer = recovery.keep(first!.ownerId, '# Newer copy\n', '# Hello\n')
    // The replacement fails for the failed save and for its one retry.
    vi.spyOn(recovery, 'writeRecovery')
      .mockRejectedValueOnce(new Error('temporary disk error'))
      .mockRejectedValueOnce(new Error('temporary disk error'))
    typeInto(pane.session, '# Replacement\n')
    await pane.session.flush()
    expect(recovery.slot()).toEqual(newer)

    pane.failWritesWith(null)
    await pane.session.flush()
    expect(clear).toHaveBeenCalledWith(LOCAL_PATH, first!.ownerId, first!.token)
    expect(recovery.slot()).toEqual(newer)
    expect(pane.snapshots.at(-1)?.recovery).toEqual(newer)
  })

  it('keeps the text when a save fails, and blocks input when retrying alone won’t help', async () => {
    const recovery = recoveryFake()
    const { session, snapshots, failWritesWith, writes } = harness({
      localOnly: 'editable',
      recovery,
    })
    void session.revalidate()
    await settled()

    failWritesWith(FOLDER_GONE)
    typeInto(session, '# Hello\n\nunsaved\n')
    await settled()

    expect(writes).toEqual([])
    expect(recovery.slot()?.contents).toBe('# Hello\n\nunsaved\n')
    expect(recovery.slot()?.sourceRevision).toBe('# Hello\n')
    expect(snapshots.at(-1)).toMatchObject({
      saveBlocked: true,
      dirty: true,
      error: FOLDER_GONE.message,
    })
  })

  it('a landed save drops the copy this session kept and takes input again', async () => {
    const recovery = recoveryFake()
    const { session, snapshots, failWritesWith, writes } = harness({
      localOnly: 'editable',
      recovery,
    })
    void session.revalidate()
    await settled()
    failWritesWith(FOLDER_GONE)
    typeInto(session, '# Hello\n\nunsaved\n')
    await settled()

    failWritesWith(null)
    await session.flush()

    expect(writes).toEqual([{ path: LOCAL_PATH, contents: '# Hello\n\nunsaved\n' }])
    expect(recovery.calls.slice(-2)).toEqual(['clear', 'read'])
    expect(recovery.slot()).toBeNull()
    expect(snapshots.at(-1)).toMatchObject({ saveBlocked: false, error: null, dirty: false })
  })

  it('a changed-on-disk refusal keeps the text, without blocking', async () => {
    const recovery = recoveryFake()
    const { session, snapshots, setDisk } = harness({ localOnly: 'editable', recovery })
    void session.revalidate()
    await settled()

    typeInto(session, '# Mine\n')
    setDisk('# Theirs\n') // lands before the save, which can't merge with it
    await settled()

    expect(snapshots.at(-1)).toMatchObject({
      dirty: true,
      saveBlocked: false,
      error: 'Note changed on disk; reload before retrying',
    })
    expect(recovery.slot()?.contents).toBe('# Mine\n')
  })

  it('a merged save over a blocked save takes input again', async () => {
    const recovery = recoveryFake()
    const { session, snapshots, setDisk, failWritesWith, mergeNextWrite } = harness({
      localOnly: 'editable',
      recovery,
    })
    void session.revalidate()
    await settled()
    failWritesWith(FOLDER_GONE)
    typeInto(session, '# Mine\n')
    await settled()
    expect(snapshots.at(-1)).toMatchObject({ saveBlocked: true, dirty: true })

    failWritesWith(null)
    setDisk('# Theirs\n')
    mergeNextWrite('# Mine\n\n# Theirs\n')
    await session.flush()

    expect(session.liveContent()).toBe('# Mine\n\n# Theirs\n')
    expect(recovery.slot()).toBeNull()
    expect(snapshots.at(-1)).toMatchObject({
      saveBlocked: false,
      dirty: false,
      error: null,
      recovery: null,
    })
  })

  it('a teardown over a refused save keeps the latest text, and its flush waits for it', async () => {
    let releaseKeep: () => void = noop
    const recovery = recoveryFake(null, () => {
      return new Promise<void>((resolve) => {
        releaseKeep = resolve
      })
    })
    const { session, setDisk, writes } = harness({ localOnly: 'editable', recovery })
    void session.revalidate()
    await settled()
    typeInto(session, '# Mine\n')
    setDisk('# Theirs\n')
    session.externalChanged()
    await clock.advance(0)
    releaseKeep() // the keep when the save was refused

    typeInto(session, '# Mine, edited further\n')
    let flushed = false
    void session.flush().then(() => {
      flushed = true
    })
    void session.dispose()
    await clock.advance(0)
    expect(flushed).toBe(false) // quit must not exit before the copy lands

    releaseKeep()
    await clock.advance(0)
    expect(flushed).toBe(true)
    expect(writes).toEqual([]) // every save was refused
    expect(recovery.slot()?.contents).toBe('# Mine, edited further\n')
  })

  it('offers an earlier session’s copy, and Restore saves it over what disk holds', async () => {
    const kept = recoveryCopy('# Hello\n\nkept\n')
    const recovery = recoveryFake(kept)
    const { session, snapshots, applied, writes, expectedContents } = harness({
      localOnly: 'editable',
      recovery,
    })
    void session.revalidate()
    await settled()
    expect(snapshots.at(-1)).toMatchObject({ status: 'ready', recovery: kept })

    session.restoreRecovery()
    await settled()

    expect(applied).toEqual(['# Hello\n\nkept\n'])
    expect(writes).toEqual([{ path: LOCAL_PATH, contents: '# Hello\n\nkept\n' }])
    expect(expectedContents).toEqual(['# Hello\n'])
    expect(recovery.calls).toEqual(['read', 'clear', 'read'])
    expect(snapshots.at(-1)).toMatchObject({ recovery: null, dirty: false })
  })

  it('never drops an earlier session’s copy on a save: only Restore or Discard resolve it', async () => {
    const kept = recoveryCopy('# Hello\n\nkept\n')
    const recovery = recoveryFake(kept)
    const { session, snapshots, writes } = harness({ localOnly: 'editable', recovery })
    void session.revalidate()
    await settled()

    typeInto(session, '# Hello\n\ntyped instead\n')
    await session.flush()
    expect(writes).toHaveLength(1)
    expect(recovery.calls).toEqual(['read'])
    expect(snapshots.at(-1)?.recovery).toEqual(kept)

    session.discardRecovery()
    await session.flush()
    expect(recovery.calls).toEqual(['read', 'clear', 'read'])
    expect(snapshots.at(-1)?.recovery).toBeNull()
  })

  it('drops a copy that matches what disk holds instead of offering it', async () => {
    const recovery = recoveryFake(recoveryCopy('# Hello\n'))
    const { session, snapshots } = harness({ localOnly: 'editable', recovery })
    void session.revalidate()
    await settled()

    expect(snapshots.at(-1)).toMatchObject({ status: 'ready', recovery: null })
    expect(recovery.calls).toEqual(['read', 'clear', 'read'])
  })

  it('keeps two failed sessions after both close and restores their drafts one at a time', async () => {
    const recovery = recoveryFake()
    const first = harness({ localOnly: 'editable', recovery })
    const second = harness({ localOnly: 'editable', recovery })
    void first.session.revalidate()
    void second.session.revalidate()
    await settled()
    for (const [pane, contents] of [
      [first, '# A\n'],
      [second, '# B\n'],
    ] as const) {
      pane.failWritesWith(FOLDER_GONE)
      typeInto(pane.session, contents)
      await pane.session.flush()
      void pane.session.dispose()
    }
    expect(recovery.copies.size).toBe(2)

    const reopened = harness({ localOnly: 'editable', recovery })
    void reopened.session.revalidate()
    await settled()
    expect(reopened.snapshots.at(-1)?.recovery?.contents).toBe('# B\n')
    reopened.session.restoreRecovery()
    await reopened.session.flush()
    expect(reopened.snapshots.at(-1)?.recovery?.contents).toBe('# A\n')
    // A was kept against the note B has since replaced: restoring it must
    // not silently drop B, so its write names A's revision and merges.
    reopened.mergeNextWrite('# B\n\n# A\n')
    reopened.session.restoreRecovery()
    await reopened.session.flush()
    expect(reopened.writes.map((write) => write.contents)).toEqual(['# B\n', '# A\n'])
    expect(reopened.expectedContents).toEqual(['# Hello\n', '# Hello\n'])
    expect(reopened.disk()).toBe('# B\n\n# A\n')
    expect(recovery.copies.size).toBe(0)
    expect(reopened.snapshots.at(-1)).toMatchObject({ recovery: null, dirty: false })
  })

  it('restoring a copy kept against an older revision merges it with the newer note', async () => {
    const kept = recoveryCopy('# Hello\n\nkept\n')
    const recovery = recoveryFake(kept)
    const { session, snapshots, applied, expectedContents, mergeNextWrite } = harness({
      localOnly: 'editable',
      recovery,
      disk: '# Hello\n\nchanged since\n',
    })
    void session.revalidate()
    await settled()
    expect(snapshots.at(-1)?.recovery).toEqual(kept)

    mergeNextWrite('# Hello\n\nkept\n\nchanged since\n')
    session.restoreRecovery()
    await session.flush()

    // The write names the revision the copy was kept against, never the newer note.
    expect(expectedContents).toEqual(['# Hello\n'])
    expect(applied).toEqual(['# Hello\n\nkept\n', '# Hello\n\nkept\n\nchanged since\n'])
    // The merged save resolves the restored copy too.
    expect(recovery.copies.size).toBe(0)
    expect(snapshots.at(-1)).toMatchObject({ dirty: false, recovery: null })
  })

  it('a merged save drops the copy kept for its text', async () => {
    const recovery = recoveryFake()
    const { session, snapshots, setDisk, mergeNextWrite } = harness({
      localOnly: 'editable',
      recovery,
    })
    void session.revalidate()
    await settled()
    typeInto(session, '# Mine\n')
    setDisk('# Theirs\n')
    await settled()
    expect(recovery.slot()?.contents).toBe('# Mine\n')

    mergeNextWrite('# Mine\n\n# Theirs\n')
    await session.flush()

    expect(recovery.slot()).toBeNull()
    expect(snapshots.at(-1)).toMatchObject({ dirty: false, recovery: null })
  })

  it('a successful save clears only its own draft and offers another window’s copy', async () => {
    const recovery = recoveryFake()
    const first = harness({ localOnly: 'editable', recovery })
    const second = harness({ localOnly: 'editable', recovery })
    void first.session.revalidate()
    void second.session.revalidate()
    await settled()
    for (const [pane, contents] of [
      [first, '# A\n'],
      [second, '# B\n'],
    ] as const) {
      pane.failWritesWith(FOLDER_GONE)
      typeInto(pane.session, contents)
      await pane.session.flush()
    }
    first.failWritesWith(null)
    await first.session.flush()
    expect(recovery.copies.size).toBe(1)
    expect(recovery.slot()?.contents).toBe('# B\n')
    expect(first.snapshots.at(-1)?.recovery?.contents).toBe('# B\n')
  })

  it.each(['restore', 'discard'] as const)(
    'a stale %s action preserves a newer copy from that owner',
    async (action) => {
      const kept = recoveryCopy('# Old\n')
      const recovery = recoveryFake(kept)
      const pane = harness({ localOnly: 'editable', recovery })
      void pane.session.revalidate()
      await settled()
      const newer = recovery.keep(kept.ownerId, '# New\n', '# Hello\n')
      if (action === 'restore') {
        pane.session.restoreRecovery()
      } else {
        pane.session.discardRecovery()
      }
      await pane.session.flush()
      expect(recovery.slot()).toEqual(newer)
      expect(pane.snapshots.at(-1)?.recovery).toEqual(newer)
    },
  )

  it('opens the note when the kept copy can’t be read', async () => {
    const recovery = recoveryFake()
    vi.spyOn(recovery, 'readRecovery').mockRejectedValue(
      new AppError('traversal', 'symlink in .reflect/recovery'),
    )
    const { session, snapshots } = harness({ localOnly: 'editable', recovery })
    void session.revalidate()
    await settled()

    expect(snapshots.at(-1)).toMatchObject({ status: 'ready', recovery: null })
    expect(logger.getErrors().map((entry) => entry.message)).toContain(
      'failed to read kept unsaved note text:',
    )
  })

  it('keeps nothing and never blocks input outside an editable local-only folder', async () => {
    const recovery = recoveryFake()
    const { session, snapshots, failWritesWith } = harness({ recovery })
    void session.revalidate()
    await settled()

    failWritesWith(FOLDER_GONE)
    typeInto(session, '# Hello\n\nunsaved\n')
    await settled()

    expect(snapshots.at(-1)).toMatchObject({ saveBlocked: false, error: FOLDER_GONE.message })
    expect(recovery.calls).toEqual([])
  })
})
