import { useEffect, useRef } from 'react'
import {
  allNotesRoute,
  routeForPath,
  routesEqual,
  wikiRoute,
  type AppCommandId,
  type Route,
} from '@reflect/app'
import { reverseNoteListSort, type NoteListSort } from '@reflect/core'
import { usePinnedNotes } from '@/hooks/use-pinned-notes.ts'
import { useHeadingPicker } from '@/providers/heading-picker-provider.tsx'
import { useRouterActions, useRouterState } from '@/routing/router.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'
import { useCommandBlock, useCommandHandler } from './use-commands.ts'

const NO_COMMANDS: readonly AppCommandId[] = []

/**
 * Register the main window's handlers for this fork's commands: the pinned
 * notes on ⌘1–⌘0, Attachments, the All Notes orders, the wiki, and the
 * heading picker. `notePath` is the note that note-scoped commands act on.
 * Kept apart from `useWorkspaceCommands`, which upstream owns.
 */
export function useForkWorkspaceCommands(notePath: string | null): void {
  const { graphSession, settings, wiki } = useCoreServices()
  const { route } = useRouterState()
  const { navigate } = useRouterActions()
  // Also keeps the shared pinned query active while the workspace sidebar is
  // collapsed, so the keys always see the shelf in its sidebar order.
  const pinnedNotes = usePinnedNotes()
  const { openHeadingPicker, open: headingPickerOpen } = useHeadingPicker()

  // `index` is zero-based: `pinned.open1` opens the first pinned note.
  const openPinnedNote = (index: number) => () => {
    const note = pinnedNotes[index]
    if (graphSession.get().graph !== null && note !== undefined) {
      navigate(routeForPath(note.path), { focusEditor: true })
    }
  }
  useCommandHandler('pinned.open1', openPinnedNote(0))
  useCommandHandler('pinned.open2', openPinnedNote(1))
  useCommandHandler('pinned.open3', openPinnedNote(2))
  useCommandHandler('pinned.open4', openPinnedNote(3))
  useCommandHandler('pinned.open5', openPinnedNote(4))
  useCommandHandler('pinned.open6', openPinnedNote(5))
  useCommandHandler('pinned.open7', openPinnedNote(6))
  useCommandHandler('pinned.open8', openPinnedNote(7))
  useCommandHandler('pinned.open9', openPinnedNote(8))
  useCommandHandler('pinned.open10', openPinnedNote(9))

  useCommandHandler('nav.attachments', () => {
    navigate({ kind: 'attachments', type: null, tag: null })
  })

  // Set the All Notes order and show the list.
  const sortAllNotes = (update: (current: NoteListSort) => NoteListSort) => () => {
    settings.updateWith((current) => ({ allNotesSort: update(current.allNotesSort) }))
    if (route.kind !== 'allNotes') {
      navigate(allNotesRoute(null))
    }
  }
  useCommandHandler(
    'allNotes.sortByTitle',
    sortAllNotes(() => ({ key: 'title', direction: 'asc' })),
  )
  useCommandHandler(
    'allNotes.sortByUpdated',
    sortAllNotes(() => ({ key: 'updated', direction: 'desc' })),
  )
  useCommandHandler('allNotes.reverseOrder', sortAllNotes(reverseNoteListSort))

  useCommandHandler('nav.wiki', () => navigate(wikiRoute()))

  // What is on screen now, for a handler that waits: its own render's values
  // are from when it started.
  const shownRef = useRef<{ route: Route; notePath: string | null }>({ route, notePath })
  useEffect(() => {
    shownRef.current = { route, notePath }
  })
  // Open the working wiki entry in the next language (Settings order,
  // wrapping around) that has a copy of it. A note outside the wiki, or one
  // with no other copy, stays put.
  useCommandHandler(
    'wiki.switchLanguage',
    notePath === null
      ? undefined
      : async () => {
          const copies = await wiki.copies(notePath, settings.get().wikiLanguages)
          // A navigation, or a peek opened or closed, while the copies loaded
          // wins over this switch.
          const shown = shownRef.current
          if (!routesEqual(route, shown.route) || shown.notePath !== notePath) {
            return
          }
          const current = copies.findIndex((copy) => copy.path === notePath)
          const next = [...copies.slice(current + 1), ...copies.slice(0, current)].find((copy) => {
            return copy.path !== null
          })
          if (current !== -1 && next?.path) {
            navigate(routeForPath(next.path))
          }
        },
  )

  // Only the note route's editor publishes an outline.
  useCommandHandler(
    'outline.jumpToHeading',
    route.kind === 'note' && notePath !== null ? openHeadingPicker : undefined,
  )
  // The heading picker is modal, like the palette: nothing may run behind it.
  useCommandBlock(headingPickerOpen, NO_COMMANDS)
}
