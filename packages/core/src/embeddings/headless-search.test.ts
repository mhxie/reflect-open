import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { NO_LOCAL_ONLY_FOLDERS } from '../graph/local-only.ts'
import { createSearchService } from '../indexing/search-service.ts'
import { createWikiResolverService } from '../indexing/wiki-resolver-service.ts'
import {
  createTestDatabaseService,
  createTestEmbeddingIndexService,
  createTestEmbeddingRuntimeService,
  createTestGraphSessionService,
  createTestIpcBridgeService,
  createTestLoggerService,
  createTestNoteFileService,
  createTestPlatformService,
  createTestSettingsService,
  seedNotes,
} from '../testing/index.ts'
import { createRetrievalService } from './retrieval-service.ts'
import { createSearchIpcService } from './search-ipc-service.ts'

// apps/cli/tests/headless generates these with the desktop model loader,
// then runs a fresh CPU-only CLI for each query. See docs/cli.md.
const evaluation = process.env['REFLECT_SEARCH_EVAL']
const schema = z.object({
  modelId: z.string(),
  notes: z
    .array(z.object({ path: z.string(), markdown: z.string(), vector: z.array(z.number()) }))
    .nonempty(),
  cases: z
    .array(
      z.object({
        query: z.string(),
        mode: z.enum(['semantic', 'hybrid']),
        expected: z.string(),
        vector: z.array(z.number()),
        paths: z.array(z.string()),
      }),
    )
    .nonempty(),
})

it.skipIf(!evaluation)(
  'ranks the real-model CLI corpus in the same order as desktop search',
  async () => {
    const { modelId, notes, cases } = schema.parse(JSON.parse(readFileSync(evaluation!, 'utf8')))
    const database = createTestDatabaseService()
    seedNotes(database, notes)
    const vectors = new Map(notes.map(({ markdown, vector }) => [markdown, vector]))
    for (const { query, vector } of cases) {
      vectors.set(query, vector)
    }
    const embeddingRuntime = createTestEmbeddingRuntimeService({
      status: { status: 'ready', model: modelId },
      vectors: (text) => {
        const vector = vectors.get(text)
        if (!vector) {
          throw new Error(`Missing desktop embedding for ${text}`)
        }
        return vector
      },
    })
    const index = createTestEmbeddingIndexService({
      database,
      noteFile: createTestNoteFileService({
        files: Object.fromEntries(notes.map(({ path, markdown }) => [path, markdown])),
      }),
      embeddingRuntime,
      storeChunksIn: database,
    })
    await expect(
      index.backfill({
        generation: 1,
        fileGeneration: 1,
        modelId,
        localOnly: NO_LOCAL_ONLY_FOLDERS,
      }),
    ).resolves.toBe('completed')

    const settings = createTestSettingsService({ semanticSearchEnabled: true })
    settings.get()
    await settings.whenLoaded()
    const graphSession = createTestGraphSessionService({ graph: {} })
    const logger = createTestLoggerService()
    const retrieval = createRetrievalService({
      database,
      search: createSearchService({
        database,
        wikiResolver: createWikiResolverService({ database }),
      }),
      embeddingRuntime,
      graphSession,
      logger,
    })
    const desktop = createSearchIpcService({
      ipc: createTestIpcBridgeService(),
      retrieval,
      graphSession,
      logger,
      embeddingRuntime,
      settings,
      role: 'main',
      platform: createTestPlatformService(),
    })
    for (const { query, mode, expected, paths } of cases) {
      const answer = await desktop.answer({ id: 1, query, mode, limit: 10 })
      if ('error' in answer) {
        throw new Error(answer.error)
      }
      expect(answer.mode).toBe(mode)
      if (expected) {
        expect(
          answer.results.slice(0, 3).map((hit) => hit.path),
          query,
        ).toContain(expected)
      } else {
        expect(answer.results).toEqual([])
      }
      expect(
        answer.results.map((hit) => hit.path),
        `${mode} ${query}`,
      ).toEqual(paths)
    }
    database.close()
  },
)
