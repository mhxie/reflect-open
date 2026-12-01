import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocalOnlyFolders } from '../graph/local-only.ts'
import { createTestClockService, type TestClockService } from '../testing/clock.ts'
import { createWikiResolverService } from '../indexing/wiki-resolver-service.ts'
import {
  createTestDatabaseService,
  seedNotes,
  type TestDatabaseService,
} from '../testing/database.ts'
import { createTestNoteDocumentService, typeIntoSession } from '../testing/documents.ts'
import { createLinkedDailyNoteService } from './linked-daily-note-service.ts'
import { createTestFileChangeService, type TestFileChangeService } from '../testing/file-change.ts'
import {
  createTestNoteCreationService,
  createTestNoteFileService,
  type TestNoteFileService,
} from '../testing/graph.ts'
import {
  createTestGraphSessionService,
  type TestGraphSessionService,
  type TestOpenGraph,
} from '../testing/graph-session.ts'
import { createTestIdService } from '../testing/id.ts'
import { createTestLoggerService } from '../testing/logger.ts'
import { createNoteSessionService, type SessionCoordinator } from './note-session-service.ts'
import type { NoteSession, NoteSessionService } from './note-session-types.ts'
import { noop } from '@ocavue/utils'

const PATH = 'notes/a.md'

let clock: TestClockService
let fileChanges: TestFileChangeService
let noteFile: TestNoteFileService
let database: TestDatabaseService
let graphSession: TestGraphSessionService
let coordinators: Array<{ path: string; log: string[]; origins: string[] }>
let noteSessions: NoteSessionService

/**
 * A session service over `files` in the open graph `openGraph` (generation 1
 * unless it says otherwise), whose local-only folders the note file knows too.
 */
function setup(files: Record<string, string>, openGraph: TestOpenGraph = {}): void {
  noteFile = createTestNoteFileService({
    files,
    localOnly: createLocalOnlyFolders(
      openGraph.localOnlyFolders ?? [],
      openGraph.localOnlyEditableFolders,
    ),
  })
  database = createTestDatabaseService()
  graphSession = createTestGraphSessionService({ graph: { generation: 1, ...openGraph } })
  noteSessions = createNoteSessionService({
    noteFile,
    clock,
    logger: createTestLoggerService(),
    id: createTestIdService(),
    graphSession,
    fileChanges,
    noteCreation: createTestNoteCreationService(),
    linkedDailyNotes: createLinkedDailyNoteService({
      noteFile,
      wikiResolver: createWikiResolverService({ database }),
      graphSession,
      logger: createTestLoggerService(),
    }),
    createCoordinator: (path): SessionCoordinator => {
      const coordinator = { path, log: [] as string[], origins: [] as string[] }
      coordinators.push(coordinator)
      return {
        content: (_content, origin) => {
          coordinator.origins.push(origin)
        },
        settle: () => {
          coordinator.log.push('settle')
        },
        settled: noop,
        retarget: (to) => {
          coordinator.log.push(`retarget:${to}`)
        },
        dispose: () => {
          coordinator.log.push('dispose')
        },
      }
    },
  })
}

/**
 * Let pending reads, writes and microtasks finish.
 */
async function settled(): Promise<void> {
  await clock.advance(50)
}

/**
 * Subscribe to `session` as a view does, and wait for its load.
 */
async function observe(session: NoteSession): Promise<() => void> {
  const unlisten = session.subscribe(vi.fn())
  await settled()
  return unlisten
}

beforeEach(() => {
  clock = createTestClockService()
  fileChanges = createTestFileChangeService()
  coordinators = []
  setup({ [PATH]: '# A\n' })
})

describe('sessionFor', () => {
  it('returns one session per path and reads nothing until it is observed', async () => {
    const read = vi.spyOn(noteFile, 'readWithHash')
    const session = noteSessions.sessionFor(PATH)

    expect(noteSessions.sessionFor(PATH)).toBe(session)
    expect(noteSessions.existingSessionFor(PATH)).toBe(session)
    expect(noteSessions.existingSessionFor('notes/b.md')).toBeNull()
    await settled()
    expect(read).not.toHaveBeenCalled()
    expect(session.get().status).toBe('loading')

    await observe(session)
    expect(session.get().status).toBe('ready')
    expect(session.editorSeed()).toBe('# A\n')
  })

  it('derives lazy creation, the seed and rename tracking from the path', async () => {
    const daily = noteSessions.sessionFor('daily/2026-11-26.md')
    const untitled = noteSessions.sessionFor('notes/01arz3ndektsv4rrffq69g5fav.md')
    const missing = noteSessions.sessionFor('notes/missing.md')
    await Promise.all([observe(daily), observe(untitled), observe(missing)])

    expect(daily.get()).toMatchObject({ status: 'ready', missing: true })
    expect(daily.editorSeed()).toBe('')
    expect(untitled.editorSeed()).toBe('#\n')
    expect(missing.get().status).toBe('error')
    expect(coordinators.map((coordinator) => coordinator.path)).toEqual([
      'notes/01arz3ndektsv4rrffq69g5fav.md',
      'notes/missing.md',
    ])
  })

  it('prefetch loads a session before a view observes it', async () => {
    noteSessions.prefetch(PATH)
    await settled()

    expect(noteSessions.sessionFor(PATH).get().status).toBe('ready')
  })
})

describe('an unobserved session', () => {
  it('keeps its text when the last view leaves, and shows it to the next view at once', async () => {
    const session = noteSessions.sessionFor(PATH)
    const unlisten = await observe(session)
    typeIntoSession(session, '# A\n\ntyped\n')
    unlisten()
    await settled()
    expect(noteFile.files().get(PATH)).toBe('# A\n\ntyped\n')

    const again = noteSessions.sessionFor(PATH)
    const statuses: string[] = []
    again.subscribe(() => {
      statuses.push(again.get().status)
    })

    // Before its check of the file resolves.
    expect(again).toBe(session)
    expect(again.get().status).toBe('ready')
    expect(again.editorSeed()).toBe('# A\n\ntyped\n')
    await settled()
    expect(statuses).not.toContain('loading')
  })

  it('settles its coordinator after the flush when the last view leaves', async () => {
    const session = noteSessions.sessionFor(PATH)
    const first = await observe(session)
    const second = session.subscribe(vi.fn())

    first()
    await settled()
    expect(coordinators[0]?.log).toEqual([])

    second()
    await settled()
    expect(coordinators[0]?.log).toEqual(['settle'])
  })

  it('stays observed when a view swaps its subscription in one task', async () => {
    const session = noteSessions.sessionFor(PATH)
    const first = await observe(session)

    first()
    session.subscribe(vi.fn())
    await settled()

    expect(coordinators[0]?.log).toEqual([])
  })

  it('reads no file on a change, and catches up when it is next observed', async () => {
    const session = noteSessions.sessionFor(PATH)
    ;(await observe(session))()
    await settled()
    const read = vi.spyOn(noteFile, 'readWithHash')

    noteFile.set(PATH, '# From the Mac\n')
    fileChanges.emit({ changes: [{ path: PATH, kind: 'upsert' }], source: 'external' })
    await settled()
    expect(read).not.toHaveBeenCalled()
    expect(session.editorSeed()).toBe('# A\n')

    await observe(session)
    expect(session.get().status).toBe('ready')
    expect(session.editorSeed()).toBe('# From the Mac\n')
  })

  it('catches up before currentSessionFor returns it', async () => {
    const session = noteSessions.sessionFor(PATH)
    ;(await observe(session))()
    await settled()
    noteFile.set(PATH, '# From the Mac\n')
    noteSessions.invalidateAll()

    const current = await noteSessions.currentSessionFor(PATH)

    expect(current).toBe(session)
    expect(current?.liveContent()).toBe('# From the Mac\n')
    await expect(noteSessions.currentSessionFor('notes/b.md')).resolves.toBeNull()
  })

  it('reads again when the file changes during its catch-up', async () => {
    const session = noteSessions.sessionFor(PATH)
    ;(await observe(session))()
    await settled()
    noteFile.set(PATH, '# One\n')
    noteSessions.invalidateAll()
    const read = noteFile.readWithHash.bind(noteFile)
    vi.spyOn(noteFile, 'readWithHash').mockImplementationOnce(async (path, generation) => {
      const result = await read(path, generation)
      noteFile.set(PATH, '# Two\n')
      noteSessions.invalidateAll()
      return result
    })

    const current = await noteSessions.currentSessionFor(PATH)

    expect(current?.liveContent()).toBe('# Two\n')
  })

  it('is forgotten when its clean note file is removed', async () => {
    const session = noteSessions.sessionFor(PATH)
    ;(await observe(session))()
    await settled()

    fileChanges.emit({ changes: [{ path: PATH, kind: 'remove' }], source: 'external' })
    await settled()

    expect(noteSessions.existingSessionFor(PATH)).toBeNull()
    expect(coordinators[0]?.log).toContain('dispose')
  })

  it('ends as a fresh load does when its file is gone at the next observe', async () => {
    setup({ [PATH]: '# A\n', 'daily/2026-11-26.md': 'today\n' })
    const note = noteSessions.sessionFor(PATH)
    const daily = noteSessions.sessionFor('daily/2026-11-26.md')
    ;(await observe(note))()
    ;(await observe(daily))()
    await settled()
    await noteFile.delete(PATH, 1)
    await noteFile.delete('daily/2026-11-26.md', 1)
    noteSessions.invalidateAll()

    await observe(note)
    await observe(daily)

    expect(note.get().status).toBe('error')
    expect(daily.get()).toMatchObject({ status: 'ready', missing: true })
    expect(daily.editorSeed()).toBe('')
  })

  it('keeps unsaved edits and retries a failed save with no view', async () => {
    const session = noteSessions.sessionFor(PATH)
    const unlisten = await observe(session)
    const write = vi.spyOn(noteFile, 'write').mockRejectedValueOnce(new Error('disk full'))
    typeIntoSession(session, '# A\n\ntyped\n')

    unlisten()
    await settled()

    expect(write).toHaveBeenCalledTimes(2)
    expect(noteFile.files().get(PATH)).toBe('# A\n\ntyped\n')
    expect(noteSessions.sessionFor(PATH)).toBe(session)
  })

  it('disposes the least recently observed clean sessions beyond the limit', async () => {
    const first = noteSessions.sessionFor(PATH)
    ;(await observe(first))()
    await settled()

    for (let i = 0; i < 32; i += 1) {
      noteSessions.prefetch(`daily/2026-01-${String(i + 1).padStart(2, '0')}.md`)
    }

    expect(noteSessions.existingSessionFor(PATH)).toBeNull()
    expect(noteSessions.sessionFor(PATH)).not.toBe(first)
  })

  it('keeps a session with unsaved edits beyond the limit', async () => {
    const dirty = noteSessions.sessionFor(PATH)
    const unlisten = await observe(dirty)
    vi.spyOn(noteFile, 'write').mockRejectedValue(new Error('disk full'))
    typeIntoSession(dirty, '# A\n\ntyped\n')
    unlisten()
    await settled()

    for (let i = 0; i < 40; i += 1) {
      noteSessions.prefetch(`daily/2026-01-${String(i + 1).padStart(2, '0')}.md`)
    }

    expect(noteSessions.existingSessionFor(PATH)).toBe(dirty)
    expect(noteSessions.dirtyPaths()).toEqual([PATH])
  })
})

describe('an observed session', () => {
  it('reconciles with the file on an upsert of its path', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)

    noteFile.set(PATH, '# From the Mac\n')
    fileChanges.emit({ changes: [{ path: 'notes/b.md', kind: 'upsert' }], source: 'external' })
    await settled()
    expect(session.editorSeed()).toBe('# A\n')

    fileChanges.emit({ changes: [{ path: PATH, kind: 'upsert' }], source: 'external' })
    await settled()
    expect(session.editorSeed()).toBe('# From the Mac\n')
  })

  it('reconciles on invalidateAll, the signal of a reconcile pass', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)

    noteFile.set(PATH, '# From the Mac\n')
    noteSessions.invalidateAll()
    await settled()

    expect(session.editorSeed()).toBe('# From the Mac\n')
    expect(session.get().dirty).toBe(false)
  })

  it('shows a removed note as a fresh load does when a view returns', async () => {
    const session = noteSessions.sessionFor(PATH)
    const unlisten = await observe(session)
    await noteFile.delete(PATH, 1)
    fileChanges.emit({ changes: [{ path: PATH, kind: 'remove' }], source: 'external' })
    await settled()
    expect(session.editorSeed()).toBe('# A\n')

    unlisten()
    await settled()
    await observe(noteSessions.sessionFor(PATH))

    expect(noteSessions.sessionFor(PATH).get().status).toBe('error')
  })

  it('loads a note that failed to load when its file appears', async () => {
    const session = noteSessions.sessionFor('notes/later.md')
    await observe(session)
    expect(session.get().status).toBe('error')

    noteFile.set('notes/later.md', '# Later\n')
    fileChanges.emit({ changes: [{ path: 'notes/later.md', kind: 'upsert' }], source: 'external' })
    await settled()

    expect(session.get().status).toBe('ready')
  })

  it('loads again when a view returns to a session that failed to load', async () => {
    const session = noteSessions.sessionFor('notes/later.md')
    ;(await observe(session))()
    await settled()
    expect(session.get().status).toBe('error')

    noteFile.set('notes/later.md', '# Later\n')
    await observe(session)

    expect(session.get().status).toBe('ready')
  })
})

describe('linked daily notes', () => {
  const DAY = 'daily/2026-12-01.md'
  const linker = { path: 'notes/b.md', markdown: '# B\n\n[[2026-12-01]]\n' }

  it('creates the daily note of a day that a saved note links to', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)

    typeIntoSession(session, '# A\n\n[[2026-12-01]]\n')
    await session.flush()
    await vi.waitFor(() => {
      expect(noteFile.files().get(DAY)).toBe('')
    })
  })

  it('creates the daily note of an opened day that has no file and that a note links to', async () => {
    seedNotes(database, [linker])
    await observe(noteSessions.sessionFor(DAY))
    await observe(noteSessions.sessionFor('daily/2026-12-02.md'))
    await vi.waitFor(() => {
      expect(noteFile.files().get(DAY)).toBe('')
    })
    expect(noteFile.files().has('daily/2026-12-02.md')).toBe(false)
  })

  it('creates no note for a session of a graph that is no longer open', async () => {
    seedNotes(database, [linker])
    const session = noteSessions.sessionFor(DAY)
    graphSession.setGraph({ root: '/other', generation: 1 })
    await observe(session)
    expect(session.get().status).toBe('ready')
    expect(noteFile.files().has(DAY)).toBe(false)
  })
})

describe('moveSession', () => {
  it('carries the session and its coordinator to the new path', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)

    expect(noteSessions.moveSession(PATH, 'notes/b.md')).toBe(session)

    expect(session.path).toBe('notes/b.md')
    expect(session.get().path).toBe('notes/b.md')
    expect(noteSessions.existingSessionFor(PATH)).toBeNull()
    expect(noteSessions.sessionFor('notes/b.md')).toBe(session)
    expect(coordinators[0]?.log).toEqual(['retarget:notes/b.md'])
    expect(noteSessions.moveSession('notes/none.md', 'notes/c.md')).toBeNull()
  })

  it('disposes a session already at the destination, after its flush', async () => {
    setup({ [PATH]: '# A\n', 'notes/b.md': '# B\n' })
    const session = noteSessions.sessionFor(PATH)
    const occupant = noteSessions.sessionFor('notes/b.md')
    await observe(session)
    await observe(occupant)
    typeIntoSession(occupant, '# B\n\ntyped\n')

    noteSessions.moveSession(PATH, 'notes/b.md')
    await settled()

    expect(noteSessions.existingSessionFor('notes/b.md')).toBe(session)
    expect(noteFile.files().get('notes/b.md')).toBe('# B\n\ntyped\n')
  })

  it('routes a change of the new path to the moved session', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)
    noteSessions.moveSession(PATH, 'notes/b.md')

    noteFile.set('notes/b.md', '# Moved and edited\n')
    fileChanges.emit({ changes: [{ path: 'notes/b.md', kind: 'upsert' }], source: 'external' })
    await settled()

    expect(session.editorSeed()).toBe('# Moved and edited\n')
  })
})

describe('discardSession', () => {
  it('forgets the session and disposes its coordinator without settling', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)

    noteSessions.discardSession(PATH)

    expect(noteSessions.existingSessionFor(PATH)).toBeNull()
    expect(coordinators[0]?.log).toEqual(['dispose'])
  })
})

describe('teardown', () => {
  it('flushAll lands every buffer, then settles each coordinator', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)
    typeIntoSession(session, '# A\n\ntyped\n')

    await noteSessions.flushAll()

    expect(noteFile.files().get(PATH)).toBe('# A\n\ntyped\n')
    expect(coordinators[0]?.log).toEqual(['settle'])
  })

  it('releaseAll flushes and forgets every session', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)
    typeIntoSession(session, '# A\n\ntyped\n')

    noteSessions.releaseAll()
    await settled()

    expect(noteFile.files().get(PATH)).toBe('# A\n\ntyped\n')
    expect(noteSessions.existingSessionFor(PATH)).toBeNull()
    expect(coordinators[0]?.log).toEqual(['settle', 'dispose'])
  })

  it('listens to file changes only while it holds a session', async () => {
    expect(fileChanges.listenerCount().changes).toBe(0)
    const session = noteSessions.sessionFor(PATH)
    expect(fileChanges.listenerCount().changes).toBe(1)

    await observe(session)
    noteSessions.discardSession(PATH)

    expect(fileChanges.listenerCount().changes).toBe(0)
  })
})

describe('a lookup by file generation', () => {
  it('finds a session only by the generation its writes carry now', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)

    expect(noteSessions.existingSessionFor(PATH, 1)).toBe(session)
    expect(noteSessions.existingSessionFor(PATH, 2)).toBeNull()
    await expect(noteSessions.currentSessionFor(PATH, 2)).resolves.toBeNull()

    // Its graph reopened: the session carries over to the new generation.
    graphSession.setGraph({ generation: 2 })
    expect(noteSessions.existingSessionFor(PATH, 2)).toBe(session)
    expect(noteSessions.existingSessionFor(PATH, 1)).toBeNull()

    // Another graph took its place: a session that lingers is not that graph's note.
    graphSession.setGraph({ root: '/graphs/other', generation: 3 })
    expect(noteSessions.existingSessionFor(PATH, 3)).toBeNull()
    await expect(noteSessions.currentSessionFor(PATH, 3)).resolves.toBeNull()
  })

  it('checks the generation again after the catch-up', async () => {
    const session = noteSessions.sessionFor(PATH)
    const read = Promise.withResolvers<void>()
    const readWithHash = noteFile.readWithHash.bind(noteFile)
    vi.spyOn(noteFile, 'readWithHash').mockImplementation(async (path, generation) => {
      await read.promise
      return await readWithHash(path, generation)
    })

    const current = noteSessions.currentSessionFor(PATH, 1)
    graphSession.setGraph({ generation: 2 })
    read.resolve()

    // The work was issued for the graph session that ended during the read.
    await expect(current).resolves.toBeNull()
    expect(noteSessions.existingSessionFor(PATH, 2)).toBe(session)
  })

  it('keeps a commit issued for another graph out of a session that lingers at its path', async () => {
    const session = noteSessions.sessionFor(PATH)
    const unlisten = await observe(session)
    unlisten()
    await settled()
    const noteDocuments = createTestNoteDocumentService({
      noteSessions,
      noteFile,
      graphSession,
    })
    const commit = vi.spyOn(session, 'commitSourceEdit')

    graphSession.setGraph({ root: '/graphs/other', generation: 2 })
    await noteDocuments.commitSourceEdit(PATH, (source) => `${source}\nfor the other graph\n`, {
      generation: 2,
    })

    expect(commit).not.toHaveBeenCalled()
    expect(session.liveContent()).toBe('# A\n')
    expect(noteFile.writes().at(-1)).toMatchObject({ path: PATH, generation: 2 })
  })

  it('a commit through a session that failed to save writes its unsaved text first', async () => {
    const session = noteSessions.sessionFor(PATH)
    const unlisten = await observe(session)
    const write = vi.spyOn(noteFile, 'write')
    write
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'))
    typeIntoSession(session, '# A\n\ntyped\n')
    unlisten()
    await settled()
    // The save and its one retry failed: the session holds the text, with no view.
    expect(session.isDirty()).toBe(true)
    expect(noteFile.files().get(PATH)).toBe('# A\n')
    const noteDocuments = createTestNoteDocumentService({
      noteSessions,
      noteFile,
      graphSession,
    })

    await noteDocuments.commitSourceEdit(PATH, (source) => `${source}\nappended\n`, {
      generation: 1,
    })

    expect(noteFile.files().get(PATH)).toBe('# A\n\ntyped\n\nappended\n')
    expect(session.isDirty()).toBe(false)
  })
})

describe('isObserved', () => {
  it('is true only while a view shows the note', async () => {
    const session = noteSessions.sessionFor(PATH)
    expect(noteSessions.isObserved(PATH)).toBe(false)

    const unlisten = await observe(session)
    expect(noteSessions.isObserved(PATH)).toBe(true)

    // The session lingers after its view; it does not count as shown.
    unlisten()
    await settled()
    expect(noteSessions.existingSessionFor(PATH)).toBe(session)
    expect(noteSessions.isObserved(PATH)).toBe(false)
    expect(noteSessions.isObserved('notes/none.md')).toBe(false)
  })
})

describe('followDisplacement', () => {
  const TO = 'notes/a (this device).md'
  const INCOMING = '# From the phone\n'

  it('files a session that follows its text under the new path, with its coordinator', async () => {
    setup({ [PATH]: '# A\n', [TO]: '# Stale\n' })
    const session = noteSessions.sessionFor(PATH)
    const occupant = noteSessions.sessionFor(TO)
    const unlisten = await observe(session)
    await observe(occupant)
    typeIntoSession(session, '# A\n\nmine\n')
    // What the pull did: this device's text moved aside, the phone's took the path.
    noteFile.set(TO, '# A\n')
    noteFile.set(PATH, INCOMING)

    expect(noteSessions.followDisplacement(PATH, TO, INCOMING, false)).toBe(true)
    // The view leaves before anything else: its flush goes to the copy, never the old path.
    unlisten()
    await settled()

    expect(session.path).toBe(TO)
    expect(noteFile.writes().map((write) => write.path)).toEqual([TO])
    expect(noteSessions.existingSessionFor(TO)).toBe(session)
    expect(noteSessions.existingSessionFor(PATH)).toBeNull()
    expect(coordinators[0]?.log).toContain(`retarget:${TO}`)
    // The session that was at the new path is gone.
    expect(coordinators[1]?.log).toContain('dispose')
    expect(noteFile.files().get(TO)).toBe('# A\n\nmine\n')
    expect(noteFile.files().get(PATH)).toBe(INCOMING)
  })

  it('leaves a session that stays with the incoming note where it is', async () => {
    const session = noteSessions.sessionFor(PATH)
    await observe(session)
    noteFile.set(TO, '# A\n')
    noteFile.set(PATH, INCOMING)

    expect(noteSessions.followDisplacement(PATH, TO, INCOMING, false)).toBe(false)
    await settled()

    expect(noteSessions.existingSessionFor(PATH)).toBe(session)
    expect(noteSessions.existingSessionFor(TO)).toBeNull()
    expect(session.editorSeed()).toBe(INCOMING)
    expect(coordinators[0]?.log).toEqual([])
    expect(noteSessions.followDisplacement('notes/none.md', TO, INCOMING, true)).toBe(false)
  })
})

describe('local-only folders', () => {
  const READ_ONLY = 'secure/a.md'
  const EDITABLE = 'vault/a.md'
  const LOCAL_ONLY = { localOnlyFolders: ['secure', 'vault'], localOnlyEditableFolders: ['vault'] }

  it('never creates a missing note inside one by opening it', async () => {
    setup({}, { localOnlyFolders: ['daily', 'notes'], localOnlyEditableFolders: ['notes'] })
    const daily = noteSessions.sessionFor('daily/2026-11-26.md')
    const untitled = noteSessions.sessionFor('notes/01arz3ndektsv4rrffq69g5fav.md')
    await Promise.all([observe(daily), observe(untitled)])

    expect(daily.get().status).toBe('error')
    expect(untitled.get().status).toBe('error')
    expect(noteFile.writes()).toEqual([])
  })

  it('makes no daily note for the days a local-only note links to', async () => {
    setup({ [EDITABLE]: '# A\n', [PATH]: '# A\n' }, LOCAL_ONLY)
    const local = noteSessions.sessionFor(EDITABLE)
    const synced = noteSessions.sessionFor(PATH)
    await Promise.all([observe(local), observe(synced)])

    typeIntoSession(local, '# A\n\n[[2026-12-01]]\n')
    await noteSessions.flushAll()
    await settled()
    expect(noteFile.files().get(EDITABLE)).toBe('# A\n\n[[2026-12-01]]\n')
    expect(noteFile.files().has('daily/2026-12-01.md')).toBe(false)

    typeIntoSession(synced, '# A\n\n[[2026-12-01]]\n')
    await noteSessions.flushAll()
    await settled()
    expect(noteFile.files().get('daily/2026-12-01.md')).toBe('')
  })

  it('never writes a note in a read-only folder, whatever asks', async () => {
    setup({ [READ_ONLY]: '# Secret\n' }, LOCAL_ONLY)
    const session = noteSessions.sessionFor(READ_ONLY)
    const unlisten = await observe(session)

    typeIntoSession(session, '# Secret\n\ntyped\n')
    await expect(session.commitSourceEdit((source) => `${source}more\n`)).resolves.toBeNull()
    await expect(session.commitFrontmatter({ pinned: true })).resolves.toBe(false)
    unlisten()
    await noteSessions.flushAll()

    expect(noteFile.writes()).toEqual([])
    expect(noteFile.recoveries().size).toBe(0)
    expect(noteFile.files().get(READ_ONLY)).toBe('# Secret\n')
  })

  it('saves a note that moved out of a read-only folder, and tracks its title', async () => {
    setup({ [READ_ONLY]: '# Secret\n' }, LOCAL_ONLY)
    const session = noteSessions.sessionFor(READ_ONLY)
    await observe(session)
    noteFile.set('notes/b.md', '# Secret\n')

    noteSessions.moveSession(READ_ONLY, 'notes/b.md')
    typeIntoSession(session, '# Public now\n')
    await noteSessions.flushAll()

    expect(noteFile.files().get('notes/b.md')).toBe('# Public now\n')
    expect(session.isDirty()).toBe(false)
    // The rename that follows a save has the title it loaded with to compare.
    expect(coordinators[0]?.origins).toEqual(['load', 'saved'])
  })

  it('stops writing a note that moved into a read-only folder', async () => {
    setup({ [PATH]: '# A\n' }, LOCAL_ONLY)
    const session = noteSessions.sessionFor(PATH)
    await observe(session)
    noteFile.set(READ_ONLY, '# A\n')

    noteSessions.moveSession(PATH, READ_ONLY)
    await expect(session.commitSourceEdit((source) => `${source}more\n`)).resolves.toBeNull()
    await expect(session.commitFrontmatter({ pinned: true })).resolves.toBe(false)
    typeIntoSession(session, '# A\n\ntyped\n')
    await noteSessions.flushAll()

    expect(noteFile.writes()).toEqual([])
    expect(noteFile.files().get(READ_ONLY)).toBe('# A\n')
  })

  it('keeps the unsaved text of a note that moved into an editable folder', async () => {
    setup({ [PATH]: '# A\n' }, LOCAL_ONLY)
    const session = noteSessions.sessionFor(PATH)
    await observe(session)
    noteFile.set(EDITABLE, '# A\n')
    noteSessions.moveSession(PATH, EDITABLE)
    vi.spyOn(noteFile, 'write').mockRejectedValue(new Error('disk full'))

    typeIntoSession(session, '# A\n\ntyped\n')
    await noteSessions.flushAll()

    expect(noteFile.recoveries().get(EDITABLE)).toMatchObject({
      contents: '# A\n\ntyped\n',
      sourceRevision: '# A\n',
    })
  })

  it('drops the copy a session kept once its text lands, with no view left', async () => {
    setup({ [EDITABLE]: '# A\n' }, LOCAL_ONLY)
    const session = noteSessions.sessionFor(EDITABLE)
    const unlisten = await observe(session)
    const write = vi.spyOn(noteFile, 'write').mockRejectedValue(new Error('disk full'))
    typeIntoSession(session, '# A\n\ntyped\n')
    unlisten()
    await settled()
    // The view is gone, and the session holds the text and its copy.
    expect(noteFile.recoveries().get(EDITABLE)?.contents).toBe('# A\n\ntyped\n')
    expect(noteSessions.dirtyPaths()).toEqual([EDITABLE])

    write.mockRestore()
    await noteSessions.flushAll()
    await settled()

    expect(noteFile.files().get(EDITABLE)).toBe('# A\n\ntyped\n')
    expect(noteFile.recoveries().size).toBe(0)
    expect(session.get()).toMatchObject({ dirty: false, recovery: null, saveBlocked: false })
  })

  it('offers text another window kept when a view returns to a session', async () => {
    setup({ [EDITABLE]: '# A\n' }, LOCAL_ONLY)
    const session = noteSessions.sessionFor(EDITABLE)
    const unlisten = await observe(session)
    unlisten()
    await settled()
    expect(session.get().recovery).toBeNull()
    // Another window of the graph could not save this note and closed.
    const kept = await noteFile.writeRecovery(
      EDITABLE,
      '# A\n\ntheirs\n',
      'b'.repeat(32),
      '# A\n',
      1,
    )

    await observe(session)

    expect(session.get().recovery).toEqual(kept)
  })
})
