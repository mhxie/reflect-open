import { describe, expect, it } from 'vitest'
import { parseNote } from '../markdown/index.ts'
import { createTestDatabaseService } from '../testing/database.ts'
import { createTestIndexStoreService } from '../testing/index-store.ts'
import { createTestIpcBridgeService } from '../testing/ipc.ts'
import { buildIndexedNote, type IndexedNote } from './indexed-note.ts'
import { createIndexStoreService } from './index-store-service.ts'
import { returnNull } from '@ocavue/utils'

function note(path: string): IndexedNote {
  const source = `# ${path}\n`
  return buildIndexedNote(parseNote({ path, source }), { fileHash: 'hash', mtime: 1, source })
}

/**
 * The write commands: the ones that change rows answer with their commit.
 */
function writeCommands(): Record<string, () => { seq: number } | null> {
  const commit = () => ({ seq: 1 })
  return {
    index_apply_batch: commit,
    index_remove: commit,
    index_move: commit,
    index_touch: commit,
    index_clear: commit,
    note_move_indexed: returnNull,
    index_meta_set: returnNull,
  }
}

describe('createIndexStoreService', () => {
  it('sends each write to its command with the generation', async () => {
    const ipc = createTestIpcBridgeService({ commands: writeCommands() })
    const store = createIndexStoreService({ ipc, database: createTestDatabaseService() })
    const a = note('notes/a.md')

    await store.applyBatch([a], 3)
    await store.remove('notes/a.md', 3)
    await store.touch([{ path: 'notes/a.md', mtime: 9 }], 3)
    await store.clear(3)
    await store.setMeta('k', 'v', 3)

    expect(ipc.calls()).toEqual([
      { command: 'index_apply_batch', args: { notes: [a], generation: 3 } },
      { command: 'index_remove', args: { path: 'notes/a.md', generation: 3 } },
      {
        command: 'index_touch',
        args: { entries: [{ path: 'notes/a.md', mtime: 9 }], generation: 3 },
      },
      { command: 'index_clear', args: { generation: 3, keepEmbeddings: false } },
      { command: 'index_meta_set', args: { key: 'k', value: 'v', generation: 3 } },
    ])
  })

  it('spares the embeddings on request and prunes the ones whose note went', async () => {
    const ipc = createTestIpcBridgeService({
      commands: { index_clear: () => ({ seq: 1 }), index_prune_embeddings: () => 4 },
    })
    const store = createIndexStoreService({ ipc, database: createTestDatabaseService() })

    await store.clear(3, { keepEmbeddings: true })
    await expect(store.pruneEmbeddings(3, ['notes/evicted.md'])).resolves.toBe(4)

    expect(ipc.calls()).toEqual([
      { command: 'index_clear', args: { generation: 3, keepEmbeddings: true } },
      {
        command: 'index_prune_embeddings',
        args: { generation: 3, keep: ['notes/evicted.md'] },
      },
    ])
  })

  it('skips the backend for an empty batch or touch', async () => {
    const ipc = createTestIpcBridgeService()
    const store = createIndexStoreService({ ipc, database: createTestDatabaseService() })

    await store.applyBatch([], 1)
    await store.touch([], 1)

    expect(ipc.calls()).toEqual([])
  })

  it('opens the index and resolves with its generation', async () => {
    const ipc = createTestIpcBridgeService({ commands: { index_open: () => 12 } })
    const store = createIndexStoreService({ ipc, database: createTestDatabaseService() })

    await expect(store.open()).resolves.toBe(12)
  })

  it('re-states the path-derived addresses of a move', async () => {
    const ipc = createTestIpcBridgeService({ commands: writeCommands() })
    const store = createIndexStoreService({ ipc, database: createTestDatabaseService() })

    await store.move('notes/Old.md', 'daily/2026-01-02.md', 4)
    await store.moveIndexed('notes/Old.md', 'notes/New Name.md', 8)

    expect(ipc.calls()).toEqual([
      {
        command: 'index_move',
        args: {
          from: 'notes/Old.md',
          to: 'daily/2026-01-02.md',
          generation: 4,
          toAddress: {
            pathKey: 'daily/2026-01-02.md',
            basenameKey: '2026-01-02',
            dailyDate: '2026-01-02',
          },
        },
      },
      {
        command: 'note_move_indexed',
        args: {
          request: {
            from: 'notes/Old.md',
            to: 'notes/New Name.md',
            toAddress: { pathKey: 'notes/new name.md', basenameKey: 'new name', dailyDate: null },
            fromAddress: { pathKey: 'notes/old.md', basenameKey: 'old', dailyDate: null },
          },
          generation: 8,
        },
      },
    ])
  })

  it('validates the reconcile scan', async () => {
    const scan = {
      total: 2,
      candidates: [{ path: 'notes/a.md', modifiedMs: 5, storedMtime: null, storedHash: null }],
      orphans: [{ path: 'notes/b.md', storedMtime: 1, storedHash: 'h' }],
      stalePlaceholders: ['notes/c.md'],
    }
    const ipc = createTestIpcBridgeService({ commands: { index_reconcile_scan: () => scan } })
    const store = createIndexStoreService({ ipc, database: createTestDatabaseService() })

    await expect(store.reconcileScan(5)).resolves.toEqual(scan)
    expect(ipc.calls()).toEqual([{ command: 'index_reconcile_scan', args: { generation: 5 } }])
  })

  it('reads `index_meta` through the database', async () => {
    const database = createTestDatabaseService()
    database.invoke('index_meta_set', { key: 'k', value: 'v', generation: database.generation() })
    const store = createIndexStoreService({ ipc: createTestIpcBridgeService(), database })
    try {
      await expect(store.getMeta('k')).resolves.toBe('v')
      await expect(store.getMeta('missing')).resolves.toBeNull()
    } finally {
      database.close()
    }
  })
})

describe('createTestIndexStoreService', () => {
  it('records calls and mirrors applies into its database', async () => {
    const database = createTestDatabaseService()
    const store = createTestIndexStoreService({ database, meta: { seeded: 'yes' } })
    try {
      await store.applyBatch([note('notes/a.md'), note('notes/b.md')], 1)
      await store.applyBatch([note('notes/a.md')], 1)
      await store.remove('notes/b.md', 1)
      await store.move('notes/x.md', 'notes/y.md', 1)
      await store.setMeta('k', 'v', 1)

      expect(store.applied().map((indexed) => indexed.path)).toEqual([
        'notes/a.md',
        'notes/b.md',
        'notes/a.md',
      ])
      expect(store.removed()).toEqual(['notes/b.md'])
      expect(store.moved()).toEqual([{ from: 'notes/x.md', to: 'notes/y.md' }])
      await expect(database.db.selectFrom('notes').select('path').execute()).resolves.toEqual([
        { path: 'notes/a.md' },
      ])
      await expect(store.getMeta('k')).resolves.toBe('v')
      await expect(store.getMeta('seeded')).resolves.toBe('yes')
    } finally {
      database.close()
    }
  })

  it('mirrors a move into its database, re-stating the path-derived claims', async () => {
    const database = createTestDatabaseService()
    const store = createTestIndexStoreService({ database })
    try {
      const source = '# Title\n\n[[Other]] #tag\n'
      await store.applyBatch(
        [
          buildIndexedNote(parseNote({ path: 'notes/old.md', source }), {
            fileHash: 'hash',
            mtime: 1,
            source,
          }),
        ],
        1,
      )
      await store.applyBatch([note('notes/taken.md')], 1)
      await store.moveIndexed('notes/old.md', 'notes/New Name.md', 1)

      await expect(
        database.db.selectFrom('notes').select(['path', 'pathKey']).orderBy('path').execute(),
      ).resolves.toEqual([
        { path: 'notes/New Name.md', pathKey: 'notes/new name.md' },
        { path: 'notes/taken.md', pathKey: 'notes/taken.md' },
      ])
      await expect(
        database.runQuery('SELECT key, tier FROM note_claims WHERE note_path = ? ORDER BY tier', [
          'notes/New Name.md',
        ]),
      ).resolves.toEqual([
        { key: 'title', tier: 2 },
        { key: 'new name', tier: 4 },
      ])
      await expect(
        database.runQuery('SELECT source_path FROM links UNION SELECT note_path FROM tags', []),
      ).resolves.toEqual([{ source_path: 'notes/New Name.md' }])
      await expect(
        database.runQuery('SELECT path FROM search_fts ORDER BY path', []),
      ).resolves.toEqual([{ path: 'notes/New Name.md' }, { path: 'notes/taken.md' }])

      await expect(store.move('notes/New Name.md', 'notes/taken.md', 1)).rejects.toMatchObject({
        kind: 'io',
        message: 'cannot move note: notes/taken.md is already indexed',
      })
    } finally {
      database.close()
    }
  })

  it('rejects a call that `fail` answers, after recording it', async () => {
    const store = createTestIndexStoreService({
      fail: (call) => (call.method === 'clear' ? new Error('refused') : undefined),
    })

    await expect(store.clear(1)).rejects.toThrow('refused')
    expect(store.calls()).toEqual([{ method: 'clear', generation: 1, keepEmbeddings: false }])
  })
})
