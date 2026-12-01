import { createDb } from '@reflect/db'
import type { ChunkToEmbed, IndexReadCommand, IndexWriteCommand } from '@reflect/types'
import { sha256HexSync } from '@reflect/utils'
import { createWasmIndexBackend, type WasmIndexBackend } from '@reflect/index-wasm'
import { toAppError } from '../errors.ts'
import type { LocalOnlyFolders } from '../graph/local-only.ts'
import type { DatabaseService } from '../indexing/database-service.ts'
import { buildIndexedNote, type IndexedNote } from '../indexing/indexed-note.ts'
import type { CommandArgs, CommandResult } from '../ipc/ipc-service.ts'
import { parseNote } from '../markdown/extract.ts'

/**
 * One chunk of a `test_embed_apply` write, with its vector.
 */
export interface TestEmbeddedChunk extends ChunkToEmbed {
  readonly modelId: string
  readonly vector: readonly number[]
}

/**
 * One query the database ran, in its compiled form.
 */
export interface TestDatabaseQuery {
  readonly sql: string
  readonly params: readonly unknown[]
}

/**
 * One read command the database ran.
 */
export interface TestDatabaseRead {
  readonly command: string
  readonly args: Readonly<Record<string, unknown>>
}

/**
 * The name of every command that writes or reads the index.
 */
export type IndexCommand = IndexWriteCommand | IndexReadCommand

export interface TestDatabaseService extends DatabaseService {
  /**
   * Replace every projected row of `note.path` with `note`, like `index_apply`.
   */
  applyProjection(note: IndexedNote): void
  /**
   * Replace the embedding chunk set of `path` with `chunks`, vectors
   * included, like the native `embed_note_chunks` write.
   */
  applyEmbeddings(path: string, chunks: readonly TestEmbeddedChunk[]): void
  /**
   * Run one index command on the database, like the native shell.
   */
  invoke<C extends IndexCommand>(command: C, args: CommandArgs<C>): CommandResult<C>
  /**
   * The generation of the open index, which a write command must carry.
   */
  generation(): number
  /**
   * Every query run so far, in order.
   */
  getQueries(): readonly TestDatabaseQuery[]
  /**
   * Every read command run through `read` so far, in order.
   */
  getReads(): readonly TestDatabaseRead[]
  /**
   * Release the database; later queries and seeding throw.
   */
  close(): void
  /**
   * Runs one SQL statement and returns its rows. A statement that writes
   * seeds rows the index writer would never produce.
   */
  query(sql: string, params?: readonly unknown[]): Record<string, unknown>[]
}

const READ_STATEMENT = /^\s*(?:select|with|explain)\b/i

class TestDatabaseServiceImpl implements TestDatabaseService {
  readonly db: DatabaseService['db']
  readonly #queries: TestDatabaseQuery[] = []
  readonly #reads: TestDatabaseRead[] = []
  #index: WasmIndexBackend | null = null
  #generation = 0
  #closed = false

  constructor() {
    this.db = createDb(this.runQuery)
  }

  readonly runQuery = (sql: string, params: readonly unknown[]): Promise<unknown> => {
    return Promise.try(() => {
      this.#queries.push({ sql, params: [...params] })
      return this.query(sql, params)
    })
  }

  query(sql: string, params: readonly unknown[] = []): Record<string, unknown>[] {
    // A statement that writes seeds rows the index writer would never
    // produce; the wasm index runs it through its test-only command.
    const command = READ_STATEMENT.test(sql) ? 'db_query' : 'test_execute'
    return this.#invoke(command, { sql, params: [...params] }) as Record<string, unknown>[]
  }

  read<C extends IndexReadCommand>(command: C, args: CommandArgs<C>): Promise<CommandResult<C>> {
    return Promise.try(() => {
      this.#reads.push({ command, args: structuredClone(args) })
      return this.invoke(command, args)
    })
  }

  applyProjection(note: IndexedNote): void {
    this.invoke('index_apply', { note, generation: this.generation() })
  }

  applyEmbeddings(path: string, chunks: readonly TestEmbeddedChunk[]): void {
    this.#invoke('test_embed_apply', { path, chunks, generation: this.generation() })
  }

  invoke<C extends IndexCommand>(command: C, args: CommandArgs<C>): CommandResult<C> {
    return this.#invoke(command, args) as CommandResult<C>
  }

  generation(): number {
    this.#open()
    return this.#generation
  }

  getQueries(): readonly TestDatabaseQuery[] {
    return [...this.#queries]
  }

  getReads(): readonly TestDatabaseRead[] {
    return [...this.#reads]
  }

  close(): void {
    this.#closed = true
    this.#index?.close()
    this.#index = null
  }

  #invoke(command: string, args: Readonly<Record<string, unknown>>): unknown {
    try {
      return this.#open().invoke(command, args)
    } catch (error) {
      throw toAppError(error)
    }
  }

  #open(): WasmIndexBackend {
    if (this.#closed) {
      throw new Error('the test database is closed')
    }
    if (this.#index === null) {
      this.#index = createWasmIndexBackend()
      this.#generation = this.#index.invoke('index_open', {}) as number
    }
    return this.#index
  }
}

/**
 * A {@link DatabaseService} over the index of the native shells, compiled to
 * wasm, with a new in-memory database. The database opens on first use, so
 * building one is cheap.
 */
export function createTestDatabaseService(): TestDatabaseService {
  return new TestDatabaseServiceImpl()
}

/**
 * One note to project into a test index from its markdown.
 */
export interface TestNote {
  /**
   * Graph-relative path.
   */
  readonly path: string
  /**
   * The file contents.
   */
  readonly markdown: string
  /**
   * File modification time (epoch ms); defaults to 0.
   */
  readonly mtime?: number
  /**
   * The stored content hash. Defaults to a placeholder; a test whose writes
   * are checked against the note's content gives the real SHA-256.
   */
  readonly fileHash?: string | undefined
}

/**
 * Project each note through the real markdown indexing pipeline into `database`.
 * `options.localOnly` is the graph's local-only folders (none by default),
 * whose notes the projection marks private.
 */
export function seedNotes(
  database: TestDatabaseService,
  notes: readonly TestNote[],
  options?: { readonly localOnly?: LocalOnlyFolders },
): void {
  for (const { path, markdown, mtime, fileHash } of notes) {
    database.applyProjection(
      buildIndexedNote(parseNote({ path, source: markdown }), {
        fileHash: fileHash ?? sha256HexSync(markdown),
        mtime: mtime ?? 0,
        source: markdown,
        ...(options?.localOnly === undefined ? {} : { localOnly: options.localOnly }),
      }),
    )
  }
}
