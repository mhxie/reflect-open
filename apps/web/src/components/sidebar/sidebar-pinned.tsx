import { useCallback, useState, type ReactElement } from 'react'
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { usePinnedNotes } from '@/hooks/use-pinned-notes.ts'
import { useReorderPinnedNotes } from '@/hooks/use-reorder-pinned-notes.ts'
import { APP_COMMANDS, routeForPath, routesEqual } from '@reflect/app'
import { useRouterState } from '@/routing/router.tsx'
import { SidebarPinnedRowPreview } from './sidebar-pinned-row-preview.tsx'
import { SidebarSortablePinnedRow } from './sidebar-sortable-pinned-row.tsx'
import { useNoteLabel } from '@/hooks/use-note-label.ts'

// Shelf rows are zero-based: the first pinned note opens with `pinned.open1`.
const PINNED_OPEN_COMMAND_IDS = [
  'pinned.open1',
  'pinned.open2',
  'pinned.open3',
  'pinned.open4',
  'pinned.open5',
  'pinned.open6',
  'pinned.open7',
  'pinned.open8',
  'pinned.open9',
  'pinned.open10',
] as const

function pinnedNoteBindingFor(index: number): string | undefined {
  const id = PINNED_OPEN_COMMAND_IDS[index]
  return id === undefined ? undefined : APP_COMMANDS[id].keybinding
}

/**
 * The sidebar's Pinned section (the Mac app's "Pinned notes" shelf):
 * every pinned note, shelf-ordered, above the Recents feed. Hidden entirely
 * while nothing is pinned, an empty shelf is sidebar noise, not an affordance.
 */
export function SidebarPinned(): ReactElement | null {
  const pinned = usePinnedNotes()
  const reorder = useReorderPinnedNotes(pinned)
  const noteLabel = useNoteLabel()
  const { route } = useRouterState()
  const [activePath, setActivePath] = useState<string | null>(null)
  const pointerSensor = useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  const sensors = useSensors(pointerSensor)
  const activeNote =
    activePath === null ? undefined : pinned.find((note) => note.path === activePath)
  const handleDragStart = useCallback((event: DragStartEvent): void => {
    setActivePath(String(event.active.id))
  }, [])
  const handleDragEnd = useCallback(
    (event: DragEndEvent): void => {
      const activeId = String(event.active.id)
      setActivePath(null)
      if (event.over === null) {
        return
      }
      reorder(activeId, String(event.over.id))
    },
    [reorder],
  )
  const handleDragCancel = useCallback((): void => {
    setActivePath(null)
  }, [])

  if (pinned.length === 0) {
    return null
  }

  return (
    // px-6.5 starts the section's text at the nav rows' icon edge (the nav's
    // px-4 plus each row's px-2.5).
    <section aria-label="Pinned notes" className="px-6.5">
      <h2 className="pt-4 text-2xs font-medium leading-5 tracking-wide text-text-muted">
        Pinned notes
      </h2>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <SortableContext
          items={pinned.map((note) => note.path)}
          strategy={verticalListSortingStrategy}
        >
          <ul className="mt-2 flex flex-col space-y-1">
            {pinned.map((note, index) => (
              <SidebarSortablePinnedRow
                key={note.path}
                note={note}
                binding={pinnedNoteBindingFor(index)}
              />
            ))}
          </ul>
        </SortableContext>
        <DragOverlay>
          {activeNote === undefined ? null : (
            <SidebarPinnedRowPreview
              active={routesEqual(route, routeForPath(activeNote.path))}
              overlay
              label={noteLabel(activeNote)}
            />
          )}
        </DragOverlay>
      </DndContext>
    </section>
  )
}
