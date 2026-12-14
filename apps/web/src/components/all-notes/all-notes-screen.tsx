import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { VirtualizerHandle } from 'virtua'
import {
  canTrashNote,
  chooseNoteListSort,
  classifyKnowledgePath,
  sortNoteListRows,
  type NoteListSortKey,
  type NoteListEntry,
  type FilteredSearchHit,
} from '@reflect/core'
import { Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button.tsx'
import { useKnowledgeLevels } from '@/hooks/use-knowledge-level.ts'
import { useNoteLinkNavigation, type ModClickEvent } from '@/hooks/use-note-link-navigation.ts'
import { useNoteRows } from '@/hooks/note-row-overlay.ts'
import { queryKeys } from '@/lib/query-client.ts'
import { useOpenNoteMenu } from '@/lib/notes/use-open-note-menu.ts'
import { createAllNotesQueryOptions } from '@/lib/query-options.ts'
import { useListSelection } from '@/lib/selection/use-list-selection.ts'
import { useScrollRestoration } from '@/lib/use-scroll-restoration.ts'
import { useGraphInfo } from '@/providers/graph-provider.tsx'
import {
  buildAllNotesSearch,
  EMPTY_ALL_NOTES_FILTERS,
  routeForAllNotesTab,
  routeForPath,
  type AllNotesTab,
} from '@reflect/app'
import { useSetting, useSettingsService } from '@/providers/settings-provider.tsx'
import { useRouterActions } from '@/routing/router.tsx'
import { useAppServices, useCoreServices } from '@/services/services-provider.tsx'
import { useAllNotesPinnedFirst } from '@/hooks/use-all-notes-pinned-first.ts'
import { AllNotesTabs } from './all-notes-tabs.tsx'
import { AllNotesTable, scrollRowIntoView } from './all-notes-table.tsx'
import { AllNotesPrivacyButton } from './all-notes-privacy-button.tsx'
import { AttachmentGallery } from './attachment-gallery.tsx'
import { AllNotesTrashDialog } from './all-notes-trash-dialog.tsx'
import { NewNoteButton } from './new-note-button.tsx'
import { useAllNotesKeyboard } from './use-all-notes-keyboard.ts'
import { isModEvent } from '@meowdown/core'

function listEntries(rows: FilteredSearchHit[] | NoteListEntry[]): NoteListEntry[] {
  return rows.map((row) =>
    'preview' in row
      ? { ...row, snippet: row.summary || row.preview, pinnedOrder: row.pinnedOrder ?? null }
      : row,
  )
}

interface AllNotesScreenProps {
  tab: AllNotesTab
}

/**
 * The All Notes screen (a routed view, like settings): every non-daily note,
 * newest first or in the order chosen from the column headers (the
 * `allNotesSort` setting, so it holds across filters and restarts), filterable
 * by pin, tag, attachment type, edit day, or knowledge level. The active filter lives on the route so
 * back/forward and "open a note, come back" keep it.
 * Daily notes are deliberately absent from the unfiltered view, but appear when
 * they match the active filter.
 *
 * Rows are multi-selectable (Reflect Classic parity), and keyboard shortcuts
 * act on the selection. Trash goes to the OS trash, after a confirm.
 *
 * Owns its scroll container (the daily stream's shape, not `ScrollRestored`'s)
 * so the header and tab bar stay put while the virtualized table scrolls,
 * wired to the router's per-entry scroll memory by hand.
 */
export function AllNotesScreen({ tab }: AllNotesScreenProps): ReactElement {
  const graph = useGraphInfo()
  const { indexQuery, noteList } = useCoreServices()
  const { allNotesSearch } = useAppServices()
  const pinnedFirst = useAllNotesPinnedFirst()
  const settingsService = useSettingsService()
  const knowledgeLevels = useKnowledgeLevels()
  const sort = useSetting('allNotesSort')
  const { navigate } = useRouterActions()
  const navigateNoteLink = useNoteLinkNavigation()
  const scrollRef = useRef<HTMLDivElement>(null)
  // The surface, so the keyboard shortcuts can scope to it (and focus it on mount).
  const rootRef = useRef<HTMLDivElement>(null)

  const enabled = graph !== null

  const pinnedOnly = tab.kind === 'pinned'
  const tag = tab.kind === 'tag' ? tab.tag : null
  const parsed = useMemo(
    () => buildAllNotesSearch('', { ...EMPTY_ALL_NOTES_FILTERS, pinned: pinnedOnly }, tag),
    [pinnedOnly, tag],
  )
  const searchOptions = { hybrid: false, pinnedFirst }
  const extraFilter =
    tab.kind === 'attachment' || tab.kind === 'updated' || tab.kind === 'level'
      ? createAllNotesQueryOptions(noteList, graph?.root, tab)
      : null
  const { data: indexedNotes, isPlaceholderData } = useQuery({
    queryKey:
      extraFilter?.queryKey ?? queryKeys.index.allNotesSearch(graph?.root, parsed, searchOptions),
    queryFn: extraFilter?.queryFn ?? (() => allNotesSearch.search(parsed, searchOptions)),
    select: listEntries,
    enabled,
    // The last loaded list while a filter switch loads the next, so the table
    // doesn't flash empty.
    placeholderData: keepPreviousData,
  })
  // Unfiltered, the list holds every note that can be trashed; a held
  // previous list may not.
  const liveNotes = useNoteRows(indexedNotes, {
    complete: (tab.kind === 'all' || tab.kind === 'level') && !isPlaceholderData,
  })
  const { data: facets } = useQuery({
    queryKey: queryKeys.index.allNotesTags(graph?.root),
    queryFn: () => indexQuery.listNoteTags(),
    enabled,
  })

  // The index read is newest first; another order re-sorts the cached rows, so
  // switching order is instant and shares the filter's query.
  const sortedNotes = useMemo(() => {
    if (liveNotes === undefined) return
    if (tab.kind !== 'level') return sortNoteListRows(liveNotes, sort, pinnedFirst)
    if (knowledgeLevels === undefined) return
    if (knowledgeLevels.kind !== 'ready') return []
    return sortNoteListRows(
      liveNotes.filter(
        (note) => classifyKnowledgePath(note.path, knowledgeLevels.config)?.level === tab.level,
      ),
      sort,
      pinnedFirst,
    )
  }, [liveNotes, sort, tab, knowledgeLevels, pinnedFirst])
  const levels = useMemo(() => {
    return knowledgeLevels?.kind === 'ready'
      ? knowledgeLevels.config.levels.map(({ level }) => level).sort((left, right) => left - right)
      : []
  }, [knowledgeLevels])
  const levelUnavailable =
    tab.kind === 'level' && knowledgeLevels !== undefined && knowledgeLevels.kind !== 'ready'
  const handleSort = useCallback(
    (key: NoteListSortKey) => {
      settingsService.updateWith((current) => ({
        allNotesSort: chooseNoteListSort(current.allNotesSort, key),
      }))
    },
    [settingsService],
  )

  const ready = !isPlaceholderData && sortedNotes !== undefined
  const { onScroll } = useScrollRestoration(scrollRef, ready)

  // Render order, flat.
  const orderedPaths = useMemo(() => (sortedNotes ?? []).map((note) => note.path), [sortedNotes])
  const selection = useListSelection(orderedPaths)
  const openNote = useCallback(
    (path: string, event?: ModClickEvent) => {
      navigateNoteLink({
        target: routeForPath(path),
        openInNewWindow: event !== undefined && isModEvent(event),
      })
    },
    [navigateNoteLink],
  )
  const selectTab = useCallback(
    (next: AllNotesTab) => navigate(routeForAllNotesTab(next)),
    [navigate],
  )

  // The bulk-trash confirm: the screen owns whether it's open and which paths it
  // acts on (snapshotted at open time, since the delete prunes the live
  // selection); the dialog owns the delete and its error. Daily rows remain
  // selectable for keyboard navigation, but are never valid trash targets.
  const [pendingTrash, setPendingTrash] = useState<{
    paths: readonly string[]
    inSelection: boolean
  } | null>(null)
  const trashableSelectedPaths = useMemo(
    () => [...selection.selected].filter((path) => canTrashNote(path)),
    [selection.selected],
  )
  const selectedNotes = useMemo(
    () => (sortedNotes ?? []).filter((note) => selection.selected.has(note.path)),
    [sortedNotes, selection.selected],
  )
  const requestTrash = useCallback((paths: readonly string[], inSelection: boolean) => {
    const trashable = paths.filter((path) => canTrashNote(path))
    if (trashable.length > 0) {
      setPendingTrash({ paths: trashable, inSelection })
    }
  }, [])
  const openTrashConfirm = useCallback(() => {
    requestTrash(trashableSelectedPaths, true)
  }, [requestTrash, trashableSelectedPaths])
  const closeTrashConfirm = useCallback((open: boolean) => {
    if (!open) {
      setPendingTrash(null)
    }
  }, [])
  const { clear: clearSelection, getSelected } = selection
  const onTrashed = useCallback(() => {
    if (pendingTrash?.inSelection ?? false) {
      clearSelection()
    }
  }, [pendingTrash, clearSelection])

  const openNoteMenu = useOpenNoteMenu()
  // A selected row targets the whole selection, any other row only itself without selecting it.
  const onListContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!(event.target instanceof Element)) {
        return
      }
      const path = event.target.closest<HTMLElement>('[data-note-path]')?.dataset.notePath
      const rows = sortedNotes ?? []
      const note = rows.find((candidate) => candidate.path === path)
      if (note === undefined) {
        return
      }
      event.preventDefault()
      const selected = getSelected()
      const inSelection = selected.has(note.path)
      openNoteMenu({
        surface: 'allNotes',
        notes: inSelection ? rows.filter((row) => selected.has(row.path)) : [note],
        onTrash: (paths) => requestTrash(paths, inSelection),
      })
    },
    [sortedNotes, getSelected, openNoteMenu, requestTrash],
  )

  const virtualizerRef = useRef<VirtualizerHandle>(null)
  const galleryScroll = useRef<((index: number) => void) | null>(null)
  const registerScrollToIndex = useCallback((scroll: (index: number) => void) => {
    galleryScroll.current = scroll
  }, [])
  const scrollToIndex = useCallback((index: number) => {
    if (virtualizerRef.current !== null) {
      scrollRowIntoView(virtualizerRef.current, index)
    } else {
      galleryScroll.current?.(index)
    }
  }, [])

  useAllNotesKeyboard({
    selection,
    orderedPaths,
    onOpen: openNote,
    onRequestTrash: openTrashConfirm,
    rootRef,
    scrollToIndex,
  })

  // Move focus into the surface on mount so the shortcuts work the moment you
  // navigate here, without first clicking the list (mirrors the Tasks view).
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true })
  }, [])

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      aria-label="All notes"
      className="flex h-full min-h-0 flex-col outline-none @container/all-notes"
    >
      <header className="flex min-w-0 flex-none flex-wrap items-center gap-2 border-b border-border px-3 py-4 @xs/all-notes:flex-nowrap @xl/all-notes:gap-3 @3xl/all-notes:pl-12 @3xl/all-notes:pr-7">
        <h1 className="hidden shrink-0 text-[15px] font-semibold text-text @xl/all-notes:block">
          Notes
        </h1>
        <div className="ml-auto w-full min-w-0 @xs/all-notes:w-auto">
          <AllNotesTabs
            active={tab}
            facets={facets ?? []}
            levels={levels}
            onSelect={selectTab}
          />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2 @xs/all-notes:ml-0 @xl/all-notes:gap-3">
          <AllNotesPrivacyButton notes={selectedNotes} />
          {trashableSelectedPaths.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              aria-label={`Trash (${trashableSelectedPaths.length})`}
              onClick={openTrashConfirm}
              className="px-2 text-text-secondary hover:text-destructive @3xl/all-notes:px-2.5"
            >
              <Trash2 aria-hidden className="size-3.5" />
              <span className="hidden @3xl/all-notes:inline">Trash</span>
              <span
                aria-hidden
                className="flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive/10 px-1 text-[10px] font-semibold leading-none tabular-nums text-destructive"
              >
                {trashableSelectedPaths.length}
              </span>
            </Button>
          ) : null}
          <NewNoteButton />
        </div>
      </header>
      <div
        ref={scrollRef}
        data-testid="all-notes-scroll"
        onScroll={onScroll}
        onContextMenu={onListContextMenu}
        className="min-h-0 flex-1 overflow-auto"
      >
        {levelUnavailable ? (
          <p role="status" className="py-8 pl-12 pr-7 text-sm text-text-muted">
            Knowledge levels are unavailable. Choose All levels to show notes.
          </p>
        ) : tab.kind === 'attachment' &&
          (tab.type === 'image' || tab.type === 'pdf') &&
          sortedNotes !== undefined &&
          sortedNotes.length > 0 ? (
          <AttachmentGallery
            type={tab.type}
            notes={sortedNotes}
            selection={selection}
            onOpen={openNote}
            registerScrollToIndex={registerScrollToIndex}
          />
        ) : (
          <AllNotesTable
            notes={sortedNotes}
            tab={tab}
            showPinIcon={pinnedFirst}
            sort={sort}
            onSort={handleSort}
            selection={selection}
            onOpen={openNote}
            virtualizerRef={virtualizerRef}
          />
        )}
      </div>

      <AllNotesTrashDialog
        open={pendingTrash !== null}
        onOpenChange={closeTrashConfirm}
        paths={pendingTrash?.paths ?? []}
        onTrashed={onTrashed}
      />
    </div>
  )
}
