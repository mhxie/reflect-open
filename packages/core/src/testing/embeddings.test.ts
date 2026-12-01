import { describe, expect, it } from 'vitest'
import type { EmbeddingProgress } from '../embeddings/semantic-search-service.ts'
import { createTestSemanticSearchService } from './embeddings.ts'

describe('createTestSemanticSearchService', () => {
  it('reports a set index progress to its subscribers', () => {
    const semanticSearch = createTestSemanticSearchService()
    const seen: (EmbeddingProgress | null)[] = []
    const unsubscribe = semanticSearch.progress.subscribe(() => {
      seen.push(semanticSearch.progress.get())
    })

    semanticSearch.setIndexProgress({ done: 30, total: 120 })
    semanticSearch.setIndexProgress(null)
    unsubscribe()
    semanticSearch.setIndexProgress({ done: 60, total: 120 })

    expect(seen).toEqual([{ done: 30, total: 120 }, null])
    expect(semanticSearch.progress.get()).toEqual({ done: 60, total: 120 })
  })
})
