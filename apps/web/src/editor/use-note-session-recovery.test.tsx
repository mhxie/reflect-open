import { expect, it, onTestFinished, vi } from 'vitest'
import { AppError, createLocalOnlyFolders, type NoteRecovery } from '@reflect/core'
import {
  createTestCoreServices,
  createTestIdService,
  createTestNoteFileService,
  overrideNoteFileService,
  createTestDatabaseService,
  typeIntoSession,
} from '@reflect/core/testing'
import { renderHookInApp } from '@/test-utils/render-in-app.tsx'
import { useNoteSession } from './use-note-session.ts'

const NOTE = 'secure/note.md'

/**
 * A note in the editable local-only folder `secure`, whose writes fail while
 * `blocked()` (the folder is unmounted) and whose kept unsaved text lives one
 * copy per owner, the newest offered first, the way the Rust store keeps it.
 * `bases` holds the revision each landed write named.
 */
function recoveryStore(blocked: () => boolean) {
  const inner = createTestNoteFileService({
    files: { [NOTE]: '# Hello\n' },
    localOnly: createLocalOnlyFolders(['secure'], ['secure']),
  })
  const copies = new Map<string, NoteRecovery>()
  const cleared: string[] = []
  const bases: (string | null | undefined)[] = []
  let version = 0
  const noteFile = overrideNoteFileService(inner, {
    async write(path, contents, generation, expectedContents) {
      if (blocked()) {
        throw new AppError('traversal', 'local-only folder is unmounted')
      }
      const result = await inner.write(path, contents, generation, expectedContents)
      bases.push(expectedContents)
      return result
    },
    writeRecovery: (path, contents, ownerId, sourceRevision, generation) => {
      return Promise.try(() => {
        expect({ path, generation }).toEqual({ path: NOTE, generation: 1 })
        expect(ownerId).toMatch(/^[a-f0-9]{32}$/)
        version += 1
        const copy: NoteRecovery = {
          ownerId,
          contents,
          sourceRevision,
          token: version.toString(16).padStart(32, '0'),
          savedAtMs: 5,
        }
        copies.delete(ownerId)
        copies.set(ownerId, copy)
        return copy
      })
    },
    readRecovery: () => Promise.resolve([...copies.values()].at(-1) ?? null),
    clearRecovery: (path, ownerId, token) => {
      return Promise.try(() => {
        expect(path).toBe(NOTE)
        cleared.push(token)
        if (copies.get(ownerId)?.token === token) copies.delete(ownerId)
      })
    },
  })
  return {
    noteFile,
    copies,
    cleared,
    bases,
    disk: () => inner.files().get(NOTE),
    mergeNextWrite: (content: string) => inner.mergeNextWrite(NOTE, content),
  }
}

function useSessionAndSnapshot(path: string) {
  const [session, snapshot] = useNoteSession(path)
  return { session, snapshot }
}

it('pins recovery ownership to the window’s session and offers each closed window’s draft', async () => {
  let blocked = true
  const store = recoveryStore(() => blocked)
  // One set of services per window, over the one note file: a window keeps
  // its sessions after their views unmount, so only another window is
  // another session of the note. Each window draws its own ids.
  let windows = 0
  const openWindow = () => {
    windows += 1
    const app = createTestCoreServices({
      database: createTestDatabaseService(),
      noteFile: store.noteFile,
      id: createTestIdService({ seed: `window ${windows}` }),
    })
    onTestFinished(() => app.database.close())
    return app
  }
  const graph = {
    generation: 1,
    localOnlyFolders: ['secure'],
    localOnlyEditableFolders: ['secure'],
  }

  // Every draft keeps the title: a new one would add its rename to the writes.
  for (const contents of ['# Hello\n\nA\n', '# Hello\n\nB\n']) {
    const app = openWindow()
    const window = await renderHookInApp(() => useSessionAndSnapshot(NOTE), { core: app, graph })
    await vi.waitFor(() => expect(window.result.current.snapshot.status).toBe('ready'))
    typeIntoSession(window.result.current.session, contents)
    await app.noteSessions.flushAll()
    await vi.waitFor(() => expect(window.result.current.snapshot.saveBlocked).toBe(true))
    await window.unmount()
  }
  expect(store.copies.size).toBe(2)
  const [first, second] = [...store.copies.values()]
  expect(first?.ownerId).not.toBe(second?.ownerId)
  expect(first?.sourceRevision).toBe('# Hello\n')
  expect(second?.sourceRevision).toBe('# Hello\n')

  blocked = false
  const app = openWindow()
  const reopened = await renderHookInApp(() => useSessionAndSnapshot(NOTE), { core: app, graph })
  await vi.waitFor(() => expect(reopened.result.current.snapshot.recovery).toEqual(second))
  reopened.result.current.session.restoreRecovery()
  await app.noteSessions.flushAll()
  await vi.waitFor(() => expect(reopened.result.current.snapshot.recovery).toEqual(first))
  expect(store.disk()).toBe('# Hello\n\nB\n')
  // A was kept against the note B has since replaced, so restoring it names
  // that older revision as the write's base: the file merges A into B
  // instead of silently overwriting it.
  store.mergeNextWrite('# Hello\n\nA\n\nB\n')
  reopened.result.current.session.restoreRecovery()
  await app.noteSessions.flushAll()
  await vi.waitFor(() => expect(store.disk()).toBe('# Hello\n\nA\n\nB\n'))
  expect(store.bases.at(-1)).toBe('# Hello\n')
  await vi.waitFor(() => expect(store.copies.size).toBe(0))
  await vi.waitFor(() => expect(reopened.result.current.snapshot.recovery).toBeNull())
  expect(store.cleared[0]).toBe(second?.token)
  expect(store.cleared.at(-1)).toBe(first?.token)
})
