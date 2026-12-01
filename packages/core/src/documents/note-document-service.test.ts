import { sha256HexSync, type MaybePromise } from '@reflect/utils'
import { describe, expect, it, vi } from 'vitest'
import { AppError } from '../errors.ts'
import type { WritableNoteFileService } from '../graph/note-file-service.ts'
import {
  createTestNoteSession,
  type TestNoteSessionOptions,
  createTestNoteSessionService,
} from '../testing/documents.ts'
import {
  createTestNoteFileService,
  overrideNoteFileService,
  type TestNoteFileService,
  type TestNoteFileServiceOptions,
} from '../testing/graph.ts'
import { createTestIndexLifecycleService } from '../testing/index-lifecycle.ts'
import { createWikiResolverService } from '../indexing/wiki-resolver-service.ts'
import { createTestDatabaseService } from '../testing/database.ts'
import { createLinkedDailyNoteService } from './linked-daily-note-service.ts'
import { createNoteDocumentService } from './note-document-service.ts'
import { createTestGraphSessionService, type TestOpenGraph } from '../testing/graph-session.ts'
import { createTestLoggerService } from '../testing/logger.ts'
import { noop } from '@ocavue/utils'

function setup(options?: {
  files?: TestNoteFileServiceOptions['files']
  generation?: number
  session?: Omit<TestNoteSessionOptions, 'path'> & { path?: string }
  graph?: TestOpenGraph
  indexGeneration?: number | null
  /**
   * Wraps the file double, e.g. to interleave a concurrent change with a write.
   */
  noteFile?: (files: TestNoteFileService) => WritableNoteFileService
}) {
  const noteFile = createTestNoteFileService({
    files: options?.files,
    generation: options?.generation,
  })
  // Each queued text lands in `notes/a.md` right before one write, like an external writer.
  const externalWrites: string[] = []
  const racedNoteFile = overrideNoteFileService(noteFile, {
    write: (path, ...rest) => {
      const external = externalWrites.shift()
      if (external !== undefined) {
        noteFile.set(path, external)
      }
      return noteFile.write(path, ...rest)
    },
  })
  const session =
    options?.session === undefined
      ? null
      : createTestNoteSession({ path: 'notes/a.md', ...options.session })
  const noteSessions = createTestNoteSessionService()
  if (session !== null) {
    noteSessions.register({ session })
  }
  const indexLifecycle = createTestIndexLifecycleService()
  const indexNote = vi.spyOn(indexLifecycle, 'indexNote').mockResolvedValue(12)
  const logger = createTestLoggerService()
  const graphSession = createTestGraphSessionService({
    graph: {
      generation: 3,
      indexGeneration: options?.indexGeneration === undefined ? 5 : options.indexGeneration,
      ...options?.graph,
    },
  })
  const noteDocuments = createNoteDocumentService({
    noteSessions,
    noteFile: options?.noteFile?.(noteFile) ?? racedNoteFile,
    graphSession,
    indexLifecycle,
    linkedDailyNotes: createLinkedDailyNoteService({
      noteFile: racedNoteFile,
      wikiResolver: createWikiResolverService({ database: createTestDatabaseService() }),
      graphSession,
      logger,
    }),
    logger,
  })
  return { noteDocuments, noteFile, session, noteSessions, externalWrites, indexNote, logger }
}

/**
 * A file double whose first write runs `before` first: a concurrent change
 * landing between the read and the checked write.
 */
function interleaveFirstWrite(
  before: (files: TestNoteFileService) => MaybePromise<void>,
): (files: TestNoteFileService) => WritableNoteFileService {
  return (files) => {
    let first = true
    return overrideNoteFileService(files, {
      write: async (path, contents, generation, expectedContents, onMismatch) => {
        if (first) {
          first = false
          await before(files)
        }
        return await files.write(path, contents, generation, expectedContents, onMismatch)
      },
    })
  }
}

describe('readSource', () => {
  it("reads the open session's loaded buffer, not disk", async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# disk\n' },
      session: { content: '# live\n', generation: 3 },
    })
    await expect(noteDocuments.readSource('notes/a.md')).resolves.toBe('# live\n')
  })

  it('reads disk when the session at the path belongs to another graph generation', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# disk\n' },
      session: { content: '# another graph\n', generation: 2 },
    })
    await expect(noteDocuments.readSource('notes/a.md')).resolves.toBe('# disk\n')
  })

  it('falls back to disk while the session is still loading (liveContent null)', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# disk\n' },
      session: { content: '', loaded: false },
    })
    await expect(noteDocuments.readSource('notes/a.md')).resolves.toBe('# disk\n')
  })

  it('reads disk when no session is open', async () => {
    const { noteDocuments } = setup({ files: { 'notes/a.md': '# disk\n' } })
    await expect(noteDocuments.readSource('notes/a.md')).resolves.toBe('# disk\n')
  })

  it('reads a missing file as an empty note', async () => {
    const { noteDocuments } = setup()
    await expect(noteDocuments.readSource('notes/a.md')).resolves.toBe('')
  })
})

describe('commitFrontmatter', () => {
  it('lands the patch through the live session when it can take it', async () => {
    const { noteDocuments, noteFile, session } = setup({
      files: { 'notes/a.md': '# A\n' },
      session: { content: '# A\n', generation: 3 },
    })

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(session?.getCalls('commitFrontmatter')).toEqual([[{ pinned: true }]])
    expect(noteFile.writes()).toEqual([])
  })

  it('writes a session patch through to the index', async () => {
    const { noteDocuments, indexNote } = setup({
      files: { 'notes/a.md': '# A\n' },
      session: { content: '# A\n', generation: 3 },
    })

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(indexNote.mock.calls).toEqual([
      ['notes/a.md', { generation: 5, fileGeneration: 3, note: undefined, mtime: undefined }],
    ])
  })

  it('falls back to a disk patch when the session declines the patch', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '# A\n' },
      session: { content: '# A\n', accepts: false, generation: 3 },
    })

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(noteFile.writes()).toEqual([
      { path: 'notes/a.md', contents: '---\npinned: true\n---\n\n# A\n', generation: 3 },
    ])
  })

  it('patches disk directly when no session is open', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': '# A\n' } })

    await noteDocuments.commitFrontmatter('notes/a.md', { private: true }, 3)

    expect(noteFile.writes()).toEqual([
      { path: 'notes/a.md', contents: '---\nprivate: true\n---\n\n# A\n', generation: 3 },
    ])
  })

  it('writes nothing when the patch changes nothing', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '---\npinned: true\n---\n\n# A\n' },
    })

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(noteFile.writes()).toEqual([])
  })

  it('patches the text of a concurrent external write instead of overwriting it', async () => {
    const { noteDocuments, noteFile, externalWrites } = setup({ files: { 'notes/a.md': '# A\n' } })
    externalWrites.push('# A\n\ntheirs\n')

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(noteFile.files().get('notes/a.md')).toBe('---\npinned: true\n---\n\n# A\n\ntheirs\n')
  })

  it('creates a missing file from the patch', async () => {
    const { noteDocuments, noteFile } = setup()

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(noteFile.files().get('notes/a.md')).toContain('pinned: true')
  })

  it('re-applies the patch to a concurrent change instead of clobbering it', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '# A\n' },
      noteFile: interleaveFirstWrite((files) => files.set('notes/a.md', '# A\n\nsynced line\n')),
    })

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(noteFile.files().get('notes/a.md')).toBe(
      '---\npinned: true\n---\n\n# A\n\nsynced line\n',
    )
  })

  it('surfaces the conflict after three refused writes', async () => {
    let version = 0
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '# A\n' },
      noteFile: (files) => {
        return overrideNoteFileService(files, {
          write: async (path, ...rest) => {
            version += 1
            files.set(path, `# A\n\nv${version}\n`)
            return await files.write(path, ...rest)
          },
        })
      },
    })

    await expect(
      noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3),
    ).rejects.toMatchObject({ kind: 'conflict' })
    expect(version).toBe(3)
    expect(noteFile.writes()).toEqual([])
  })

  it('patches a file that appeared after the missing read, never replacing it with the stub', async () => {
    const { noteDocuments, noteFile } = setup({
      noteFile: interleaveFirstWrite((files) => files.set('notes/a.md', '# Pulled\n')),
    })

    await noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3)

    expect(noteFile.files().get('notes/a.md')).toBe('---\npinned: true\n---\n\n# Pulled\n')
  })

  it('fails rather than bring back a note deleted while the patch is in flight', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '# A\n' },
      noteFile: interleaveFirstWrite(async (files) => {
        await files.delete('notes/a.md', 3)
      }),
    })

    await expect(
      noteDocuments.commitFrontmatter('notes/a.md', { pinned: true }, 3),
    ).rejects.toMatchObject({ kind: 'notFound' })
    expect(noteFile.files().has('notes/a.md')).toBe(false)
  })
})

describe('commitSourceEdit', () => {
  const shout = (source: string): string => source.toUpperCase()

  it('applies the transform through the live session and leaves disk alone', async () => {
    const { noteDocuments, noteFile, session } = setup({
      files: { 'notes/a.md': 'disk\n' },
      session: { content: 'live\n', generation: 7 },
    })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).resolves.toEqual({
      content: 'LIVE\n',
      revision: sha256HexSync('LIVE\n'),
      merged: false,
      indexSeq: null,
    })
    expect(session!.liveContent()).toBe('LIVE\n')
    expect(noteFile.writes()).toEqual([])
  })

  it('writes disk when a session without unsaved edits declines', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': 'disk\n' },
      session: { content: 'disk\n', accepts: false, generation: 7 },
    })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).resolves.toMatchObject({ content: 'DISK\n', revision: sha256HexSync('DISK\n') })
    expect(noteFile.writes()).toEqual([{ path: 'notes/a.md', contents: 'DISK\n', generation: 7 }])
  })

  it('refuses as not writable when a session with unsaved edits declines', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': 'disk\n' },
      session: { content: 'live\n', accepts: false, dirty: true, generation: 7 },
    })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).rejects.toMatchObject({ kind: 'notWritable' })
    expect(noteFile.writes()).toEqual([])
  })

  it('edits disk, not a session of another file generation', async () => {
    const { noteDocuments, noteFile, session } = setup({
      files: { 'notes/a.md': 'disk\n' },
      session: { content: 'live\n', generation: 8 },
    })
    await noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 })
    expect(session!.getCalls('commitSourceEdit')).toEqual([])
    expect(noteFile.writes()).toEqual([{ path: 'notes/a.md', contents: 'DISK\n', generation: 7 }])
  })

  it('reads, transforms and writes disk when no session is open', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': 'disk\n' } })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).resolves.toEqual({
      content: 'DISK\n',
      revision: sha256HexSync('DISK\n'),
      merged: false,
      indexSeq: null,
    })
    expect(noteFile.writes()).toEqual([{ path: 'notes/a.md', contents: 'DISK\n', generation: 7 }])
  })

  it('reruns the transform on a concurrent external write instead of overwriting it', async () => {
    const { noteDocuments, noteFile, externalWrites } = setup({ files: { 'notes/a.md': 'disk\n' } })
    externalWrites.push('disk\ntheirs\n')
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).resolves.toMatchObject({ content: 'DISK\nTHEIRS\n', merged: false })
    expect(noteFile.files().get('notes/a.md')).toBe('DISK\nTHEIRS\n')
    expect(noteFile.getWrites('notes/a.md')).toEqual(['DISK\nTHEIRS\n'])
  })

  it('gives up with a conflict when the file changes during every attempt', async () => {
    const { noteDocuments, noteFile, externalWrites } = setup({ files: { 'notes/a.md': 'disk\n' } })
    externalWrites.push('one\n', 'two\n', 'three\n')
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).rejects.toMatchObject({ kind: 'conflict' })
    expect(noteFile.files().get('notes/a.md')).toBe('three\n')
    expect(noteFile.writes()).toEqual([])
  })

  it('writes a disk commit through to the index of its graph session', async () => {
    const { noteDocuments, indexNote } = setup({ files: { 'notes/a.md': 'disk\n' } })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 3 }),
    ).resolves.toMatchObject({ content: 'DISK\n', indexSeq: 12 })
    expect(indexNote.mock.calls).toEqual([
      [
        'notes/a.md',
        {
          generation: 5,
          fileGeneration: 3,
          note: { content: 'DISK\n', hash: sha256HexSync('DISK\n') },
          mtime: 1,
        },
      ],
    ])
  })

  it('writes a session commit through to the index', async () => {
    const { noteDocuments, indexNote } = setup({ session: { content: 'live\n', generation: 3 } })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 3 }),
    ).resolves.toMatchObject({ content: 'LIVE\n', indexSeq: 12 })
    expect(indexNote.mock.calls).toEqual([
      [
        'notes/a.md',
        {
          generation: 5,
          fileGeneration: 3,
          note: { content: 'LIVE\n', hash: sha256HexSync('LIVE\n') },
          mtime: undefined,
        },
      ],
    ])
  })

  it('returns a null indexSeq while the index is closed', async () => {
    const { noteDocuments, indexNote } = setup({
      files: { 'notes/a.md': 'disk\n' },
      indexGeneration: null,
    })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 3 }),
    ).resolves.toMatchObject({ content: 'DISK\n', indexSeq: null })
    expect(indexNote).not.toHaveBeenCalled()
  })

  it('keeps the commit and logs when the index write fails', async () => {
    const { noteDocuments, noteFile, indexNote, logger } = setup({
      files: { 'notes/a.md': 'disk\n' },
    })
    indexNote.mockRejectedValue(new Error('index on fire'))
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 3 }),
    ).resolves.toMatchObject({ content: 'DISK\n', indexSeq: null })
    expect(noteFile.files().get('notes/a.md')).toBe('DISK\n')
    expect(logger.getErrors()).toHaveLength(1)
  })

  it('writes nothing when the transform changes nothing', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': 'disk\n' } })
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', (source) => source, { generation: 7 }),
    ).resolves.toMatchObject({ content: 'disk\n', revision: sha256HexSync('disk\n') })
    expect(noteFile.writes()).toEqual([])
  })

  it('re-applies the transform to a concurrent change instead of clobbering it', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '+ [ ] do it\n' },
      noteFile: interleaveFirstWrite((files) => {
        files.set('notes/a.md', '+ [ ] do it\n+ [ ] synced\n')
      }),
    })
    const toggleFirst = (source: string): string => source.replace('+ [ ]', '+ [x]')
    await noteDocuments.commitSourceEdit('notes/a.md', toggleFirst, { generation: 7 })
    expect(noteFile.files().get('notes/a.md')).toBe('+ [x] do it\n+ [ ] synced\n')
  })

  it('never applies a transform twice when its write fails only after landing', async () => {
    // A write whose text is already on disk can still reject: a change
    // listener that throws after the write landed.
    const { noteDocuments, noteFile, indexNote } = setup({
      files: { 'notes/a.md': '# Plan\n' },
      noteFile: (files) => {
        return overrideNoteFileService(files, {
          write: async (...args) => {
            await files.write(...args)
            throw new Error('listener failed')
          },
        })
      },
    })
    const append = (source: string): string => `${source}- step\n`

    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', append, { generation: 3 }),
    ).resolves.toMatchObject({ content: '# Plan\n- step\n', merged: false, indexSeq: 12 })

    expect(noteFile.getWrites('notes/a.md')).toEqual(['# Plan\n- step\n'])
    expect(noteFile.files().get('notes/a.md')).toBe('# Plan\n- step\n')
    // The index gets the text the note holds.
    expect(indexNote.mock.calls.map(([path, options]) => [path, options.note?.content])).toEqual([
      ['notes/a.md', '# Plan\n- step\n'],
    ])
  })

  it('takes a concurrent writer that left the same text as the commit as written', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '# Plan\n' },
      noteFile: interleaveFirstWrite((files) => {
        files.set('notes/a.md', '# Plan\n- step\n')
      }),
    })
    const append = (source: string): string => `${source}- step\n`

    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', append, { generation: 7 }),
    ).resolves.toMatchObject({ content: '# Plan\n- step\n', merged: false })

    expect(noteFile.files().get('notes/a.md')).toBe('# Plan\n- step\n')
    expect(noteFile.writes()).toEqual([])
  })

  it('stops once the transform finds nothing left to do on a concurrent change', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': '# Plan\n' },
      noteFile: interleaveFirstWrite((files) => {
        files.set('notes/a.md', '# Plan\n- step\n- more\n')
      }),
    })
    // Adds the step only to a note that has none.
    const addOnce = (source: string): string => {
      return source.includes('- step\n') ? source : `${source}- step\n`
    }

    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', addOnce, { generation: 7 }),
    ).resolves.toMatchObject({ content: '# Plan\n- step\n- more\n' })

    expect(noteFile.writes()).toEqual([])
  })

  it('surfaces a write failure at once when the file did not change', async () => {
    let attempts = 0
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': 'disk\n' },
      noteFile: (files) => {
        return overrideNoteFileService(files, {
          write: () => {
            attempts += 1
            return Promise.reject(new AppError('io', 'disk full'))
          },
        })
      },
    })

    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).rejects.toMatchObject({ kind: 'io', message: 'disk full' })

    expect(attempts).toBe(1)
    expect(noteFile.files().get('notes/a.md')).toBe('disk\n')
  })

  it('surfaces the refusal when the note cannot be read again', async () => {
    let reads = 0
    const { noteDocuments } = setup({
      files: { 'notes/a.md': 'disk\n' },
      noteFile: (files) => {
        return overrideNoteFileService(files, {
          readWithHash: async (path, generation) => {
            reads += 1
            if (reads > 1) {
              throw new AppError('io', 'stream did not contain valid UTF-8')
            }
            return await files.readWithHash(path, generation)
          },
          write: () => Promise.reject(new AppError('io', 'the graph changed')),
        })
      },
    })

    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).rejects.toMatchObject({ kind: 'io', message: 'the graph changed' })
  })

  it('refuses every edit in a read-only local-only folder without reading or writing the note', async () => {
    const { noteDocuments, noteFile, session } = setup({
      files: { 'archive/bank.md': 'disk\n' },
      graph: { localOnlyFolders: ['archive'] },
      session: { path: 'archive/bank.md', content: 'live\n', generation: 7 },
    })
    await expect(
      noteDocuments.commitSourceEdit('archive/bank.md', shout, { generation: 7 }),
    ).rejects.toThrow(/read-only local-only/)
    expect(session!.getCalls('commitSourceEdit')).toEqual([])
    expect(noteFile.getReads()).toEqual([])
    expect(noteFile.writes()).toEqual([])
  })

  it('edits a note in an editable local-only folder, checked against what it read', async () => {
    const { noteDocuments, noteFile } = setup({
      files: { 'secure/bank.md': 'disk\n' },
      graph: { localOnlyFolders: ['secure'], localOnlyEditableFolders: ['secure'] },
      noteFile: interleaveFirstWrite((files) => files.set('secure/bank.md', 'newer\n')),
    })
    await noteDocuments.commitSourceEdit('secure/bank.md', shout, { generation: 7 })
    expect(noteFile.getWrites('secure/bank.md')).toEqual(['NEWER\n'])
  })

  it('rejects a missing note unless createIfMissing is set', async () => {
    const { noteDocuments, noteFile } = setup()
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 }),
    ).rejects.toMatchObject({ kind: 'notFound' })
    expect(noteFile.writes()).toEqual([])

    await noteDocuments.commitSourceEdit('notes/a.md', (source) => `${source}new\n`, {
      generation: 7,
      createIfMissing: true,
    })
    expect(noteFile.getWrites('notes/a.md')).toEqual(['new\n'])
  })

  it('keeps both texts when another writer creates the note first', async () => {
    const { noteDocuments, noteFile, externalWrites } = setup()
    externalWrites.push('theirs\n')

    await noteDocuments.commitSourceEdit('notes/a.md', (source) => `${source}mine\n`, {
      generation: 7,
      createIfMissing: true,
    })

    expect(noteFile.files().get('notes/a.md')).toBe('theirs\nmine\n')
  })

  it('propagates a transform error and writes nothing', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': 'disk\n' } })
    const fail = (): string => {
      throw new Error('stale')
    }
    await expect(
      noteDocuments.commitSourceEdit('notes/a.md', fail, { generation: 7 }),
    ).rejects.toThrow('stale')
    expect(noteFile.writes()).toEqual([])
  })

  it('serializes edits to one path, so the second reads what the first wrote', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': 'a' } })
    const append = (source: string): string => `${source}+`
    await Promise.all([
      noteDocuments.commitSourceEdit('notes/a.md', append, { generation: 7 }),
      noteDocuments.commitSourceEdit('notes/a.md', append, { generation: 7 }),
    ])
    expect(noteFile.getWrites('notes/a.md')).toEqual(['a+', 'a++'])
  })

  it('keeps the chain alive after a failed edit', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': 'a' } })
    const fail = (): string => {
      throw new Error('stale')
    }
    const first = noteDocuments.commitSourceEdit('notes/a.md', fail, { generation: 7 })
    const second = noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 })
    await expect(first).rejects.toThrow('stale')
    await second
    expect(noteFile.getWrites('notes/a.md')).toEqual(['A'])
  })

  it('runs a new graph’s edit without waiting for the old graph’s same-path write', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const { noteDocuments, noteFile } = setup({
      files: { 'notes/a.md': 'a' },
      noteFile: interleaveFirstWrite(() => firstWrite.promise),
    })
    const append = (source: string): string => `${source}+`
    const first = noteDocuments.commitSourceEdit('notes/a.md', append, { generation: 7 })
    try {
      await noteDocuments.commitSourceEdit('notes/a.md', append, { generation: 8 })
      expect(noteFile.writes()).toEqual([{ path: 'notes/a.md', contents: 'a+', generation: 8 }])
    } finally {
      firstWrite.resolve()
      await first.catch(noop)
    }
  })

  it('never routes a queued edit into another graph’s same-path session', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const { noteDocuments, noteFile, noteSessions } = setup({
      files: { 'notes/a.md': 'private text\n' },
      noteFile: interleaveFirstWrite(() => firstWrite.promise),
    })
    const first = noteDocuments.commitSourceEdit('notes/a.md', shout, { generation: 7 })
    const queued = noteDocuments.commitSourceEdit('notes/a.md', (source) => `${source}more\n`, {
      generation: 7,
    })
    // The next graph opens the same path while the old graph's edit is queued.
    const nextGraph = createTestNoteSession({
      path: 'notes/a.md',
      content: 'other graph\n',
      generation: 8,
    })
    noteSessions.register({ session: nextGraph })
    firstWrite.resolve()
    await first
    await queued
    expect(nextGraph.getCalls('commitSourceEdit')).toEqual([])
    expect(nextGraph.liveContent()).toBe('other graph\n')
    expect(noteFile.getWrites('notes/a.md')).toEqual(['PRIVATE TEXT\n', 'PRIVATE TEXT\nmore\n'])
  })
})

describe('linked daily notes', () => {
  it('creates the daily note of a day that a source edit links to', async () => {
    const { noteDocuments, noteFile } = setup({ files: { 'notes/a.md': '# A\n' } })
    await noteDocuments.commitSourceEdit(
      'notes/a.md',
      (source) => `${source}\n- [ ] call [[2026-12-01]]\n`,
      { generation: 7 },
    )
    await vi.waitFor(() => {
      expect(noteFile.files().get('daily/2026-12-01.md')).toBe('')
    })
  })
})

describe('readExisting', () => {
  it('reads the live buffer of an open, ready session', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# On disk' },
      generation: 7,
      session: { content: '# Live', generation: 7 },
    })

    await expect(noteDocuments.readExisting('notes/a.md', 7)).resolves.toBe('# Live')
  })

  it('preserves an authoritative empty live buffer', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# On disk' },
      generation: 7,
      session: { content: '', generation: 7 },
    })

    await expect(noteDocuments.readExisting('notes/a.md', 7)).resolves.toBe('')
  })

  it('refuses a stale live buffer when its generation-pinned file is gone', async () => {
    const { noteDocuments } = setup({
      generation: 7,
      session: { content: '# Stale', generation: 7 },
    })

    await expect(noteDocuments.readExisting('notes/a.md', 7)).rejects.toMatchObject({
      kind: 'notFound',
    })
  })

  it('refuses a live buffer when the read is pinned to another generation', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# On disk' },
      generation: 7,
      session: { content: '# Live', generation: 7 },
    })

    await expect(noteDocuments.readExisting('notes/a.md', 8)).rejects.toBeDefined()
  })

  it('reads disk, not the live buffer of another generation’s session', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# On disk' },
      session: { content: '# Other graph', generation: 8 },
    })

    await expect(noteDocuments.readExisting('notes/a.md', 7)).resolves.toBe('# On disk')
  })

  it('falls back to a generation-pinned disk read while the session is loading', async () => {
    const { noteDocuments } = setup({
      files: { 'notes/a.md': '# On disk' },
      generation: 7,
      session: { content: '', loaded: false, generation: 7 },
    })

    await expect(noteDocuments.readExisting('notes/a.md', 7)).resolves.toBe('# On disk')
    await expect(noteDocuments.readExisting('notes/a.md', 8)).rejects.toBeDefined()
  })
})

describe('isOstensiblyEmpty', () => {
  const { noteDocuments } = setup()

  it('treats blank and frontmatter-only notes as empty', () => {
    expect(noteDocuments.isOstensiblyEmpty('')).toBe(true)
    expect(noteDocuments.isOstensiblyEmpty('\n  \n')).toBe(true)
    expect(noteDocuments.isOstensiblyEmpty('---\npinned: true\n---\n')).toBe(true)
  })

  it('treats plain empty bullets as empty', () => {
    expect(noteDocuments.isOstensiblyEmpty('- ')).toBe(true)
    expect(noteDocuments.isOstensiblyEmpty('  *\n\n+   \n')).toBe(true)
  })

  it('treats bullet content as authored content', () => {
    expect(noteDocuments.isOstensiblyEmpty('- groceries\n')).toBe(false)
  })
})
