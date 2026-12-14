import { isIsoDate } from '@reflect/utils'
import { sql } from 'kysely'
import { displayNoteTitle, noteTitlePresentation } from '../markdown/note-title.ts'
import type { DatabaseService } from './database-service.ts'
import type { ParsedSearchQuery } from './filter-query.ts'
import { editedOnDay, notesWithAttachment, type NoteListOptions } from './note-list-service.ts'
import { recallOrder } from './queries-shared.ts'
import { buildFtsMatch, buildTitleMatchSql, cjkSnippetSql } from './search-query.ts'
import { HIGHLIGHT_END, HIGHLIGHT_START } from './search.ts'
import { highlightTitle } from './title-highlight.ts'
import type { WikiResolverService } from './wiki-resolver-service.ts'

/**
 * The shared note search runs composable Kysely queries over the index.
 * Filter tokens become predicates on `notes`; free text constrains and ranks
 * through FTS plus folded title recall. Title recall matches each term at a
 * title word start, except terms in unsegmented scripts such as Japanese: FTS5's
 * `unicode61` tokenizer treats such a title as one token, so they match anywhere.
 * Plain text search is the empty-filter case, so there is one search path.
 * Without text, results order by recency (a recall feed).
 */

export interface FilteredSearchHit {
  path: string
  title: string
  /**
   * The note's display title (`display_title`, or a localized note's H1), when it has one.
   */
  displayTitle?: string | null | undefined
  /**
   * The note's `lang` frontmatter, when it has one.
   */
  lang?: string | null | undefined
  /**
   * The title's display form (a `//` subject reduced to its first segment)
   * with search matches marked; plain when the title did not match.
   */
  highlightedTitle: string
  dailyDate: string | null
  /**
   * Highlighted body snippet when free text was searched, else null.
   */
  snippet: string | null
  /**
   * The indexed row preview, shown as the no-text feed's snippet.
   */
  preview: string
  /**
   * The note's fresh AI summary for the no-text feed, which shows it in place
   * of `preview`; always empty when free text was searched, so search results
   * never show AI-written text.
   */
  summary: string
  /**
   * File modification time in epoch ms.
   */
  mtime: number
  isPinned: boolean
  pinnedOrder?: number | null
  /**
   * Privacy flags from the same index snapshot as the snippet.
   */
  isPrivate: boolean
  hasDeviceOnlyContent: boolean
  /**
   * Identity of attachment text folded into this search snapshot.
   */
  assetTextHash?: string
  /**
   * The display casing of each tag, ordered by tag key. Empty unless
   * `includeTags` asks for tags.
   */
  tags: string[]
}

export interface FilteredSearchOptions extends Pick<NoteListOptions, 'attachment' | 'updatedOn'> {
  /**
   * Result cap (default 12, the palette's row budget). `null` removes the cap,
   * for the no-text recall feed behind a virtualized list.
   */
  limit?: number | null
  /**
   * Order the no-text recall feed pinned-first (explicit pin order, then
   * unordered pins), then by recency. Free-text results keep relevance ranking.
   */
  pinnedFirst?: boolean
  /**
   * Restrict results to regular notes (`kind = 'note'`). An explicit `is:daily`
   * filter wins over this.
   */
  notesOnly?: boolean
  /**
   * Leave private notes out.
   */
  excludePrivate?: boolean
  /**
   * Fill each hit's `tags`.
   */
  includeTags?: boolean
}

/**
 * The columns every hit carries besides the FTS snippet.
 */
const HIT_COLUMNS = [
  'notes.path',
  'notes.title',
  'notes.displayTitle',
  'notes.lang',
  'notes.isPrivate',
  'notes.hasDeviceOnlyContent',
  'notes.assetTextHash',
  'notes.dailyDate',
  'notes.preview',
  'notes.summary',
  'notes.mtime',
  'notes.isPinned',
  'notes.pinnedOrder',
] as const

type HitFlags = Pick<FilteredSearchHit, 'isPinned' | 'isPrivate' | 'hasDeviceOnlyContent'>

/**
 * SQLite stores the hit's flags as 0/1 integers; every result path decodes them here.
 */
function hitFlags(row: Record<keyof HitFlags, number>): HitFlags {
  return {
    isPinned: row.isPinned !== 0,
    isPrivate: row.isPrivate !== 0,
    hasDeviceOnlyContent: row.hasDeviceOnlyContent !== 0,
  }
}

export interface SearchServiceDeps {
  readonly database: DatabaseService
  readonly wikiResolver: WikiResolverService
}

/**
 * Full-text search over the notes, with filters.
 */
export interface SearchService {
  searchWithFilters(
    parsed: ParsedSearchQuery,
    options?: FilteredSearchOptions,
  ): Promise<FilteredSearchHit[]>
}

class SearchServiceImpl implements SearchService {
  readonly #deps: SearchServiceDeps

  constructor(deps: SearchServiceDeps) {
    this.#deps = deps
  }

  async #withTags(
    hits: Omit<FilteredSearchHit, 'tags'>[],
    includeTags: boolean | undefined,
  ): Promise<FilteredSearchHit[]> {
    const tags = new Map<string, string[]>()
    if (includeTags && hits.length > 0) {
      // One parameter even for the uncapped list, in the same order as the tag facets.
      const paths = JSON.stringify(hits.map((hit) => hit.path))
      const rows = await this.#deps.database.db
        .selectFrom('tags')
        .select(['notePath', 'tag'])
        .where('notePath', 'in', sql<string>`(select value from json_each(${paths}))`)
        .orderBy('tagKey')
        .execute()
      for (const { notePath, tag } of rows) {
        const current = tags.get(notePath)
        if (current === undefined) {
          tags.set(notePath, [tag])
        } else {
          current.push(tag)
        }
      }
    }
    return hits.map((hit) => ({ ...hit, tags: tags.get(hit.path) ?? [] }))
  }

  async searchWithFilters(
    parsed: ParsedSearchQuery,
    options: FilteredSearchOptions = {},
  ): Promise<FilteredSearchHit[]> {
    const { wikiResolver } = this.#deps
    const { db } = this.#deps.database
    const { filters } = parsed
    const limit = options.limit === undefined ? 12 : options.limit

    // An unresolvable link target matches nothing, because the filter is
    // explicit. Picker-set exact paths skip resolution: a title could resolve
    // to a duplicate.
    let linksToPath: string | null = filters.linksToPath ?? null
    if (linksToPath === null && filters.linksTo !== null) {
      const resolution = await wikiResolver.resolveWikiTarget(filters.linksTo)
      if (resolution.kind !== 'resolved') {
        return []
      }
      linksToPath = resolution.ref
    }
    let linkedFromPath: string | null = filters.linkedFromPath ?? null
    if (linkedFromPath === null && filters.linkedFrom !== null) {
      const resolution = await wikiResolver.resolveWikiTarget(filters.linkedFrom)
      if (resolution.kind !== 'resolved') {
        return []
      }
      linkedFromPath = resolution.ref
    }

    const match = buildFtsMatch(parsed.text)
    // An explicit daily filter and the notes-only population contradict; the
    // filter is the user's latest word, so it wins.
    const notesOnly = options.notesOnly === true && !filters.dailyOnly

    if (match === null && filters.tags.length > 0) {
      const [primaryTag, ...remainingTags] = filters.tags
      let taggedQuery = db
        .selectFrom('tags')
        .innerJoin('notes', 'notes.path', 'tags.notePath')
        .select(HIT_COLUMNS)
        // The length guard above guarantees a primary tag.
        .where('tags.tagKey', '=', primaryTag!)
        .where('notes.kind', '!=', 'template')
        .distinct()

      for (const tag of remainingTags) {
        taggedQuery = taggedQuery.where((eb) => {
          return eb.exists(
            eb
              .selectFrom('tags as filterTags')
              .select(sql<number>`1`.as('one'))
              .whereRef('filterTags.notePath', '=', 'notes.path')
              .where('filterTags.tagKey', '=', tag),
          )
        })
      }
      if (options.excludePrivate) {
        taggedQuery = taggedQuery.where('notes.isPrivate', '=', 0)
      }
      if (filters.dailyOnly) {
        taggedQuery = taggedQuery.where('notes.dailyDate', 'is not', null)
      }
      if (notesOnly) {
        taggedQuery = taggedQuery.where('notes.kind', '=', 'note')
      }
      if (filters.pinnedOnly) {
        taggedQuery = taggedQuery.where('notes.isPinned', '=', 1)
      }
      if (linksToPath !== null) {
        const target = linksToPath
        taggedQuery = taggedQuery.where((eb) => {
          return eb.exists(
            eb
              .selectFrom('backlinks')
              .select(sql<number>`1`.as('one'))
              .whereRef('backlinks.sourcePath', '=', 'notes.path')
              .where('backlinks.targetPath', '=', target),
          )
        })
      }
      if (linkedFromPath !== null) {
        const source = linkedFromPath
        taggedQuery = taggedQuery.where((eb) => {
          return eb.exists(
            eb
              .selectFrom('backlinks')
              .select(sql<number>`1`.as('one'))
              .whereRef('backlinks.targetPath', '=', 'notes.path')
              .where('backlinks.sourcePath', '=', source),
          )
        })
      }
      if (filters.updatedAfterMs !== null) {
        taggedQuery = taggedQuery.where('notes.mtime', '>=', filters.updatedAfterMs)
      }
      if (filters.updatedBeforeMs !== null) {
        taggedQuery = taggedQuery.where('notes.mtime', '<', filters.updatedBeforeMs)
      }
      if (limit !== null) {
        taggedQuery = taggedQuery.limit(limit)
      }

      for (const order of recallOrder(options.pinnedFirst === true)) {
        taggedQuery = taggedQuery.orderBy(order)
      }
      const rows = await taggedQuery.execute()
      const hits = rows.map((row) => ({
        ...row,
        highlightedTitle: noteTitlePresentation(row.title, row).text,
        snippet: null,
        ...hitFlags(row),
      }))
      return await this.#withTags(hits, options.includeTags)
    }

    // Templates never surface in search — they are boilerplate, not notes.
    let query = db.selectFrom('notes').select(HIT_COLUMNS).where('notes.kind', '!=', 'template')

    if (filters.tags.length === 0) {
      if (options.attachment != null) {
        query = query.where('notes.path', 'in', notesWithAttachment(db, options.attachment))
      } else if (options.updatedOn != null) {
        if (!isIsoDate(options.updatedOn)) {
          return []
        }
        query = query.where(editedOnDay(options.updatedOn))
      }
    }
    if (options.excludePrivate) {
      query = query.where('notes.isPrivate', '=', 0)
    }

    // `filters.tags` are folded keys (filter-query) matched against the stored
    // `tag_key` — folded in JS at index time, since SQLite's lower() is
    // ASCII-only and would miss non-ASCII casings.
    for (const tag of filters.tags) {
      query = query.where((eb) => {
        return eb.exists(
          eb
            .selectFrom('tags')
            .select(sql<number>`1`.as('one'))
            .whereRef('tags.notePath', '=', 'notes.path')
            .where('tags.tagKey', '=', tag),
        )
      })
    }
    if (filters.dailyOnly) {
      query = query.where('notes.dailyDate', 'is not', null)
    }
    if (notesOnly) {
      query = query.where('notes.kind', '=', 'note')
    }
    if (filters.pinnedOnly) {
      query = query.where('notes.isPinned', '=', 1)
    }
    if (linksToPath !== null) {
      const target = linksToPath
      query = query.where((eb) => {
        return eb.exists(
          eb
            .selectFrom('backlinks')
            .select(sql<number>`1`.as('one'))
            .whereRef('backlinks.sourcePath', '=', 'notes.path')
            .where('backlinks.targetPath', '=', target),
        )
      })
    }
    if (linkedFromPath !== null) {
      const source = linkedFromPath
      query = query.where((eb) => {
        return eb.exists(
          eb
            .selectFrom('backlinks')
            .select(sql<number>`1`.as('one'))
            .whereRef('backlinks.targetPath', '=', 'notes.path')
            .where('backlinks.sourcePath', '=', source),
        )
      })
    }
    if (filters.updatedAfterMs !== null) {
      query = query.where('notes.mtime', '>=', filters.updatedAfterMs)
    }
    if (filters.updatedBeforeMs !== null) {
      query = query.where('notes.mtime', '<', filters.updatedBeforeMs)
    }
    if (match === null) {
      // No free text: a filtered recall feed, newest first.
      let recallQuery = query
      for (const order of recallOrder(options.pinnedFirst === true)) {
        recallQuery = recallQuery.orderBy(order)
      }
      if (limit !== null) {
        recallQuery = recallQuery.limit(limit)
      }
      const rows = await recallQuery.execute()
      const hits = rows.map((row) => ({
        ...row,
        highlightedTitle: noteTitlePresentation(row.title, row).text,
        snippet: null,
        ...hitFlags(row),
      }))
      return await this.#withTags(hits, options.includeTags)
    }

    // SQLite rejects `MATCH ... OR title_key LIKE ...`, and flattening an FTS
    // subquery under this notes-first join reruns MATCH for every note. An
    // explicitly materialized CTE computes lexical hits once, while the outer
    // join safely admits title-recall-only rows. The admission OR can't use an
    // index, so the ranked path scans the (filtered) notes table once per
    // query — `instr` over titles is cheap at graph scale.
    //
    // Ranking reads only bm25 scores; the display columns (`snippet()` above
    // all, which re-tokenizes a note's whole body) are built in a second MATCH
    // for just the ranked page. A short prefix matches most of a graph, and
    // snippeting every match first made those queries ~10× slower.
    const titleMatch = buildTitleMatchSql(sql.ref<string>('filteredNotes.titleKey'), parsed.text)
    const rankedDb = db
      .with(
        (cte) => cte('lexical').materialized(),
        (queryDb) => {
          return queryDb
            .selectFrom('searchFts')
            .select([
              'searchFts.path',
              sql<number>`bm25(search_fts, 0, 10.0, 1.0, 1.0)`.as('rank'),
              // Non-zero exactly when the body holds a match: the case where
              // `snippet()` over the body would carry a highlight.
              sql<number>`bm25(search_fts, 0, 0.0, 1.0, 0.0)`.as('bodyRank'),
            ])
            .where(sql<boolean>`search_fts MATCH ${match}`)
        },
      )
      .with(
        (cte) => cte('ranked').materialized(),
        (queryDb) => {
          let rankedQuery = queryDb
            .selectFrom(query.select('notes.titleKey').as('filteredNotes'))
            .leftJoin('lexical', 'lexical.path', 'filteredNotes.path')
            .select([
              'filteredNotes.path',
              'filteredNotes.title',
              'filteredNotes.displayTitle',
              'filteredNotes.lang',
              'filteredNotes.isPrivate',
              'filteredNotes.hasDeviceOnlyContent',
              'filteredNotes.assetTextHash',
              'filteredNotes.dailyDate',
              'filteredNotes.preview',
              'filteredNotes.mtime',
              'filteredNotes.isPinned',
              titleMatch.rank.as('titleRank'),
              // A title-only prefix already admitted by manual recall keeps its
              // historical rank (`0`). Tokenizer-only title matches such as
              // `cafe` -> `Café` retain lexical bm25 so they still outrank body
              // hits.
              sql<number>`case
                when ${sql.ref('lexical.bodyRank')} != 0 or not (${titleMatch.containsAllTerms})
                then coalesce(${sql.ref('lexical.rank')}, 0)
                else 0
              end`.as('lexicalRank'),
            ])
            .where(
              sql<boolean>`(${sql.ref('lexical.path')} is not null or ${titleMatch.containsAllTerms})`,
            )
            .orderBy('titleRank')
            .orderBy('lexicalRank')
            .orderBy('filteredNotes.isPinned', 'desc')
            .orderBy('filteredNotes.mtime', 'desc')
            .orderBy('filteredNotes.path', 'asc')
          if (limit !== null) {
            rankedQuery = rankedQuery.limit(limit)
          }
          return rankedQuery
        },
      )
      .with(
        (cte) => cte('display').materialized(),
        (queryDb) => {
          return queryDb
            .selectFrom('searchFts')
            .select([
              'searchFts.path',
              sql<string>`highlight(search_fts, 1, ${HIGHLIGHT_START}, ${HIGHLIGHT_END})`.as(
                'ftsHighlightedTitle',
              ),
              sql<string>`snippet(search_fts, 2, ${HIGHLIGHT_START}, ${HIGHLIGHT_END}, '…', 10)`.as(
                'snippet',
              ),
              cjkSnippetSql(parsed.text, HIGHLIGHT_START, HIGHLIGHT_END).as('cjkSnippet'),
            ])
            .where(sql<boolean>`search_fts MATCH ${match}`)
            .where('searchFts.path', 'in', queryDb.selectFrom('ranked').select('ranked.path'))
        },
      )
    const rankedQuery = rankedDb
      .selectFrom('ranked')
      .leftJoin('display', 'display.path', 'ranked.path')
      .select([
        'ranked.path',
        'ranked.title',
        'ranked.displayTitle',
        'ranked.lang',
        'ranked.isPrivate',
        'ranked.hasDeviceOnlyContent',
        'ranked.assetTextHash',
        'ranked.dailyDate',
        'ranked.preview',
        'ranked.mtime',
        'ranked.isPinned',
        'display.ftsHighlightedTitle',
        'display.snippet',
        'display.cjkSnippet',
      ])
      // The CTE's order doesn't survive the join: restate it. `path` is unique,
      // so the order is total and matches the ranked page exactly.
      .orderBy('ranked.titleRank')
      .orderBy('ranked.lexicalRank')
      .orderBy('ranked.isPinned', 'desc')
      .orderBy('ranked.mtime', 'desc')
      .orderBy('ranked.path', 'asc')
    const rows = await rankedQuery.execute()
    const hits = rows.map(({ ftsHighlightedTitle, snippet, cjkSnippet, ...row }) => ({
      ...row,
      summary: '',
      // SQLite returns an unmarked body fragment when only the title or the
      // `cjk` column matched. That is not a search snippet; a CJK run found in
      // the body gets its own marked fragment instead.
      snippet: snippet?.includes(HIGHLIGHT_START) === true ? snippet : cjkSnippet,
      // The FTS markers describe the complete title; the same display
      // derivation keeps them aligned with the shortened title they highlight.
      highlightedTitle: highlightTitle(
        noteTitlePresentation(row.title, row).text,
        parsed.text,
        ftsHighlightedTitle === null || row.displayTitle != null
          ? null
          : displayNoteTitle(ftsHighlightedTitle),
      ),
      ...hitFlags(row),
    }))
    return await this.#withTags(hits, options.includeTags)
  }
}

export function createSearchService(deps: SearchServiceDeps): SearchService {
  return new SearchServiceImpl(deps)
}
