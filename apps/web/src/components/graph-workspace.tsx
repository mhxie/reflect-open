import type { ReactElement, ReactNode } from 'react'
import type { GraphInfo } from '@reflect/core'
import { PaletteProvider, usePalette } from '@/components/command-palette/palette-provider.tsx'
import { NoteWindowContent } from '@/components/note-window-content.tsx'
import { OpenedFilesHandler } from '@/components/opened-files-handler.tsx'
import { WhatsNewDialog } from '@/components/whats-new/whats-new-dialog.tsx'
import { WorkspaceContent } from '@/components/workspace-content.tsx'
import { useNoteSummaries } from '@/hooks/use-note-summaries.ts'
import { AudioMemoProvider } from '@/providers/audio-memo-provider.tsx'
import { PodcastPlayerProvider } from '@/providers/podcast-player-provider.tsx'
import { RecorderProvider } from '@/providers/recorder-provider.tsx'
import { FocusedDailyProvider } from '@/providers/focused-daily-provider.tsx'
import { DeepLinkProvider } from '@/providers/deep-link-provider.tsx'
import { HeadingPickerProvider } from '@/providers/heading-picker-provider.tsx'
import { NoteFindProvider } from '@/providers/note-find-provider.tsx'
import { NoteTemplatesProvider } from '@/providers/note-templates-provider.tsx'
import { ShortcutsProvider } from '@/providers/shortcuts-provider.tsx'
import { SidebarProvider } from '@/providers/sidebar-provider.tsx'
import { V1ImportProvider } from '@/providers/v1-import-provider.tsx'
import { RouterProvider } from '@/routing/router.tsx'
import { PeekProvider } from '@/components/peek/peek-provider.tsx'
import { WikiTrustReportWatcher } from '@/components/wiki-trust-report-watcher.tsx'
import { useAppServices } from '@/services/services-provider.tsx'

interface GraphWorkspaceProps {
  graph: GraphInfo
}

/**
 * The main surface once a graph is open: mounts the per-graph
 * providers, the typed router, the ⌘K palette, and the sidebar state ,
 * around {@link WorkspaceContent}. The app opens to today's daily note, the
 * chronological spine. Keyed by the graph root so switching graphs starts a
 * fresh history.
 */
export function GraphWorkspace({ graph }: GraphWorkspaceProps): ReactElement {
  const { deepLinkRouter, window: appWindow } = useAppServices()
  useNoteSummaries(graph)
  // A note window's first route is its ⌘-clicked target (seeded by the boot
  // hook), starting on the default today route would flash the daily note
  // until the deep link navigated.
  const initialRoute = appWindow.isMainWindow() ? null : deepLinkRouter.getInitialWindowRoute()
  return (
    <RouterProvider key={graph.root} initialRoute={initialRoute ?? undefined}>
      {appWindow.isMainWindow() ? (
        <>
          <WikiTrustReportWatcher />
          <OpenedFilesHandler />
        </>
      ) : null}
      <PaletteProvider>
        <ShortcutsProvider>
          <NoteTemplatesProvider>
            <HeadingPickerProvider>
              <SidebarProvider>
                {/* Above the sidebar: a recording must survive the sidebar (and its
                    mic button) unmounting on collapse. The native recorder sits
                    above the audio-memo surface, which drives it on a Mac. */}
                <RecorderProvider graph={graph}>
                  <AudioMemoProvider graph={graph}>
                    {/* Above the routed views: a note's audio keeps playing
                        while the user moves to another note. */}
                    <PodcastPlayerProvider>
                      {/* Inside the router: deep links navigate. */}
                      <PaletteDeepLinks>
                        {/* Tracks the focused day in the daily stream so the right
                          sidebar describes it, not just the routed day. */}
                        <FocusedDailyProvider>
                          {/* Above Find and the shortcuts, which follow a peeked note;
                            a note window has no panel, so its links navigate. */}
                          <PeekProvider enabled={appWindow.isMainWindow()}>
                            <NoteFindProvider>
                              {/* A ⌘-clicked note window is chrome-free: the
                                routed view only, no sidebar/palette shell.
                                The Reflect Classic import lives above the routed views so
                                closing settings can't orphan a running
                                import; main window only: its dialog is the
                                import's single face. */}
                              {appWindow.isMainWindow() ? (
                                <V1ImportProvider>
                                  <WorkspaceContent graph={graph} />
                                  <WhatsNewDialog />
                                </V1ImportProvider>
                              ) : (
                                <NoteWindowContent />
                              )}
                            </NoteFindProvider>
                          </PeekProvider>
                        </FocusedDailyProvider>
                      </PaletteDeepLinks>
                    </PodcastPlayerProvider>
                  </AudioMemoProvider>
                </RecorderProvider>
              </SidebarProvider>
            </HeadingPickerProvider>
          </NoteTemplatesProvider>
        </ShortcutsProvider>
      </PaletteProvider>
    </RouterProvider>
  )
}

/**
 * Routes deep links into the workspace. A search link opens the ⌘K palette
 * with its query, over the screen on view.
 */
function PaletteDeepLinks({ children }: { children: ReactNode }): ReactElement {
  const { openPalette } = usePalette()
  return <DeepLinkProvider search={openPalette}>{children}</DeepLinkProvider>
}
