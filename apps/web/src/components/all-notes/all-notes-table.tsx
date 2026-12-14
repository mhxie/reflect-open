import { useCallback, type MouseEvent, type ReactElement, type RefObject } from 'react'
import { Virtualizer, type VirtualizerHandle } from 'virtua'
import type { DateFormat, NoteListEntry, NoteListSort, NoteListSortKey } from '@reflect/core'
import { formatShortDate } from '@reflect/core'
import type { ListSelection } from '@/lib/selection/use-list-selection.ts'
import { cn } from '@/lib/utils.ts'
import type { ModClickEvent } from '@/hooks/use-note-link-navigation.ts'
import { useSetting } from '@/providers/settings-provider.tsx'
import type { AllNotesTab } from '@reflect/app'
import { ALL_NOTES_GRID, ALL_NOTES_ROW_HEIGHT_PX, AllNotesRow } from './all-notes-row.tsx'
import { ATTACHMENT_FILTER_NOUNS } from './attachment-filter-labels.ts'
import { SortHeader } from './sort-header.tsx'

/**
 * The sticky header row, border included.
 */
const HEADER_HEIGHT_PX = 38

/**
 * Scrolls row `index` of the table into view, below the sticky header. Only
 * the virtualizer reaches an off-screen row, which is not in the DOM.
 */
export function scrollRowIntoView(virtualizer: VirtualizerHandle | null, index: number): void {
  if (virtualizer === null || index < 0) {
    return
  }
  // Item offsets exclude the header, and the sticky header covers the top
  // of the viewport.
  const top = virtualizer.getItemOffset(index)
  const bottom = HEADER_HEIGHT_PX + top + virtualizer.getItemSize(index)
  if (top < virtualizer.scrollOffset) {
    virtualizer.scrollToIndex(index, { align: 'start', offset: -HEADER_HEIGHT_PX })
  } else if (bottom > virtualizer.scrollOffset + virtualizer.viewportSize) {
    virtualizer.scrollToIndex(index, { align: 'end' })
  }
}

interface AllNotesTableProps {
  /**
   * `undefined` while the index query settles (renders nothing, not "empty").
   */
  notes: readonly NoteListEntry[] | undefined
  /** The active filter, for the empty state's wording. */
  tab: AllNotesTab
  /** The order `notes` arrive in, shown on the sortable column headers. */
  sort: NoteListSort
  /** Order the list by a column (a header click). */
  onSort: (key: NoteListSortKey) => void
  showPinIcon: boolean
  /**
   * The shared row selection (click/keyboard); rows read their selected state from it.
   */
  selection: ListSelection
  onOpen: (path: string, event?: ModClickEvent) => void
  /**
   * The list's virtualizer, for {@link scrollRowIntoView}.
   */
  virtualizerRef: RefObject<VirtualizerHandle | null>
}

/**
 * The All Notes table: a sticky header row over virtualized note rows. The
 * list is uncapped: virtualization keeps a many-thousand-note graph as cheap as
 * a ten-note one, so there is no silent "first N" truncation.
 *
 * Returns a fragment so the list virtualizes against the screen's scroll
 * container (its parent) directly. The header is a leading sibling, so its
 * height is the list's `startMargin`.
 */
export function AllNotesTable({
  notes,
  tab,
  sort,
  onSort,
  showPinIcon,
  selection,
  onOpen,
  virtualizerRef,
}: AllNotesTableProps): ReactElement | null {
  const { clickSelect, isSelected } = selection
  const dateFormat = useSetting('dateFormat')
  const timeFormat = useSetting('timeFormat')
  const handleToggle = useCallback(
    (path: string, event: Pick<MouseEvent, 'shiftKey'>) => {
      clickSelect(
        path,
        event.shiftKey
          ? { metaKey: false, ctrlKey: false, shiftKey: true }
          : { metaKey: true, ctrlKey: true, shiftKey: false },
      )
    },
    [clickSelect],
  )

  if (notes === undefined) {
    return null
  }
  return (
    <>
      <div
        className={cn(
          ALL_NOTES_GRID,
          'sticky top-0 z-10 border-b border-border bg-surface-canvas text-[13px] font-medium leading-none text-text-secondary shadow-sm',
        )}
        style={{ height: HEADER_HEIGHT_PX }}
      >
        <SortHeader
          label="Subject"
          sortKey="title"
          sort={sort}
          onSort={onSort}
          directionLabels={{ asc: 'A to Z', desc: 'Z to A' }}
        />
        <span>Wiki</span>
        <span>Snippet</span>
        <SortHeader
          label="Updated"
          sortKey="updated"
          sort={sort}
          onSort={onSort}
          directionLabels={{ asc: 'oldest first', desc: 'newest first' }}
          alignEnd
        />
      </div>
      {notes.length === 0 ? (
        <p className="py-8 pl-12 pr-7 text-sm text-text-muted">
          {emptyListMessage(tab, dateFormat)}
        </p>
      ) : (
        <Virtualizer
          ref={virtualizerRef}
          as="ul"
          item="li"
          data={notes}
          itemSize={ALL_NOTES_ROW_HEIGHT_PX}
          bufferSize={10 * ALL_NOTES_ROW_HEIGHT_PX}
          startMargin={HEADER_HEIGHT_PX}
        >
          {(note) => (
            <AllNotesRow
              key={note.path}
              note={note}
              selected={isSelected(note.path)}
              onSelect={clickSelect}
              onToggle={handleToggle}
              onOpen={onOpen}
              showPinIcon={showPinIcon}
              dateFormat={dateFormat}
              timeFormat={timeFormat}
            />
          )}
        </Virtualizer>
      )}
    </>
  )
}

/** What an empty list says under `tab`. */
function emptyListMessage(tab: AllNotesTab, dateFormat: DateFormat): string {
  switch (tab.kind) {
    case 'pinned':
      return 'No pinned notes.'
    case 'all':
      return 'No notes yet.'
    case 'tag':
      return `No notes tagged #${tab.tag}.`
    case 'attachment':
      return `No notes with ${ATTACHMENT_FILTER_NOUNS[tab.type]}.`
    case 'updated':
      return `No notes edited on ${formatShortDate(tab.date, dateFormat)}.`
    case 'level':
      return `No L${tab.level} notes.`
  }
}
