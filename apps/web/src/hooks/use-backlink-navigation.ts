import { useCallback } from 'react'
import { type WikilinkClickHandler, isModEvent } from '@meowdown/core'
import { isLocalOnlyPath } from '@reflect/core'
import { useWikiLinkNavigation } from '@/editor/use-wiki-link-navigation.ts'
import { useLocalOnlyFolders } from '@/hooks/use-local-only-folders.ts'
import { useNoteLinkNavigation, type ModClickEvent } from '@/hooks/use-note-link-navigation.ts'
import { routeForPath } from '@reflect/app'

/** A snippet's `[[wiki link]]` click, with the path of the note the snippet is from. */
export type BacklinkWikilinkClick = (
  payload: Parameters<WikilinkClickHandler>[0],
  sourcePath: string,
) => void

export interface BacklinkNavigation {
  /**
   * Open a resolved source-note path: a daily note opens the daily view, and
   * anything else opens the note. The arrival requests no focus: on mobile it
   * would raise the keyboard during the stack animation. `event` (desktop)
   * lets ⌘-click open a new window.
   */
  openSource: (path: string, event?: ModClickEvent) => void
  /**
   * Navigate a `[[wiki link]]` clicked *inside* a snippet — resolves its
   * target the same way the editor does, distinct from {@link openSource}.
   * A link in a snippet from a local-only note only opens an existing note,
   * exactly like its read-only note pane: creating one would carry the
   * link's local-only text out as a public note's title. Stable, so it never
   * rebuilds the snippet trees.
   */
  onWikilinkClick: BacklinkWikilinkClick
}

/**
 * Navigation for an incoming-backlinks surface.
 */
export function useBacklinkNavigation(): BacklinkNavigation {
  const navigateNoteLink = useNoteLinkNavigation()

  const openSource = useCallback(
    (target: string, event?: ModClickEvent) => {
      navigateNoteLink({
        target: routeForPath(target),
        openInNewWindow: event !== undefined && isModEvent(event),
      })
    },
    [navigateNoteLink],
  )

  const localOnly = useLocalOnlyFolders()
  const navigateWikiLink = useWikiLinkNavigation()
  const navigateExisting = useWikiLinkNavigation({ readOnly: true })
  const onWikilinkClick = useCallback<BacklinkWikilinkClick>(
    (payload, sourcePath) => {
      const navigate = isLocalOnlyPath(localOnly, sourcePath) ? navigateExisting : navigateWikiLink
      navigate({ target: payload.target, openInNewWindow: payload.mod })
    },
    [localOnly, navigateExisting, navigateWikiLink],
  )

  return { openSource, onWikilinkClick }
}
