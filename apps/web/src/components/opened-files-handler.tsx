import { useEffect } from 'react'
import { routeForPath } from '@reflect/app'
import { useGraphSession } from '@/providers/graph-provider.tsx'
import { useRouterActions } from '@/routing/router.tsx'
import { useAppServices, useCoreServices } from '@/services/services-provider.tsx'

/**
 * Shows the Markdown files the system asks Reflect to open, once they are in
 * the open graph. Main window only: the files arrive for the app as a whole.
 */
export function OpenedFilesHandler(): null {
  const { navigate } = useRouterActions()
  const { openedFiles } = useCoreServices()
  const { linkNavigation, window: appWindow } = useAppServices()
  // Serve again for each graph session: the service copies into the graph open
  // when `serve` is called.
  const session = useGraphSession()

  useEffect(() => {
    return openedFiles.serve((path) => {
      // A link still resolving must not navigate over the file just opened.
      linkNavigation.beginIntent()
      navigate(routeForPath(path))
      void appWindow.focusMainWindow()
    })
  }, [openedFiles, linkNavigation, navigate, appWindow, session])

  return null
}
