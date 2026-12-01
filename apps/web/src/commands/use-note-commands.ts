import {
  attachFilesToNote,
  copyNoteDeepLink,
  copyNotePath,
  publishGistAndCopyLink,
  routeForPath,
} from '@reflect/app'
import { noteEditorHandleFor } from '@/editor/editor-handle-registry.ts'
import { requestNoteMenu } from '@/editor/status/note-menu-request.ts'
import { toggleKeepNoteAudio } from '@/lib/note-podcast-toast.ts'
import { toggleNotePrivate } from '@/lib/note-privacy-toast.ts'
import { usePodcastPlayer } from '@/providers/podcast-player-provider.tsx'
import { printNote } from '@/lib/print-note.ts'
import { useAppServices, useCoreServices } from '@/services/services-provider.tsx'
import { useCommandHandler } from './use-commands.ts'

/**
 * Register the commands that act on the note at `path`. With a `null` path
 * (a screen that edits no note) they have no handler.
 */
export function useNoteCommands(path: string | null): void {
  const services = useCoreServices()
  const app = useAppServices()
  const player = usePodcastPlayer()

  // Converting the path back to a route also canonicalizes Today to a dated
  // daily link, so every way of opening the day dedupes to the same window.
  useCommandHandler(
    'note.openInNewWindow',
    path === null
      ? undefined
      : async () => {
          await app.linkNavigation.openRouteInNewWindow(routeForPath(path))
        },
  )
  // `togglePinned` updates the shared note rows before the file write, so
  // every pin surface reacts at once.
  useCommandHandler(
    'note.togglePin',
    path === null
      ? undefined
      : async () => {
          await services.noteActions.togglePinned(path)
        },
  )
  useCommandHandler(
    'note.togglePrivate',
    path === null
      ? undefined
      : async () => {
          // The toast names the new state and offers Undo.
          await toggleNotePrivate(services.noteActions, path)
        },
  )
  // Opens the status bar's menu for the note, so its privacy, edit state and
  // backup are reachable without the mouse.
  useCommandHandler(
    'note.showDetails',
    path === null
      ? undefined
      : () => {
          requestNoteMenu(path)
        },
  )
  // `GistPublishService.publish` owns the progress line and the failure
  // surface; `publishGistAndCopyLink` owns the "link copied" confirmation.
  useCommandHandler(
    'note.publishGist',
    path === null ? undefined : () => publishGistAndCopyLink(services, app, path),
  )
  // Native file picker, then a markdown link per file at the caret: the
  // keyboard-native twin of dropping a file on the note.
  useCommandHandler(
    'note.attachFile',
    path === null
      ? undefined
      : async () => {
          await attachFilesToNote(services, app.dialog, path, (generation) => {
            return noteEditorHandleFor(path, generation)
          })
        },
  )
  // Id-shaped, so the link survives renames; the first copy mints the
  // frontmatter id. `copyNoteDeepLink` owns all feedback.
  useCommandHandler(
    'note.copyDeepLink',
    path === null ? undefined : () => copyNoteDeepLink(services, app, path),
  )
  // For use outside Reflect, where a reflect:// address cannot resolve.
  useCommandHandler(
    'note.copyPath',
    path === null ? undefined : () => copyNotePath(services, app, path),
  )
  // The note as a two-host conversation. Only the macOS desktop app has a
  // player, so no other platform handles, or lists, these three. Audio that
  // is playing is paused from anywhere, also from a screen that edits no note.
  const heard = player.playing && player.path !== null ? player.path : path
  useCommandHandler(
    'note.listen',
    !player.available || heard === null
      ? undefined
      : () => {
          player.listen(heard)
        },
  )
  useCommandHandler(
    'note.regenerateAudio',
    !player.available || path === null
      ? undefined
      : () => {
          player.regenerate(path)
        },
  )
  // Flips the `podcast` frontmatter flag; the toast names the new state.
  useCommandHandler(
    'note.toggleKeepAudio',
    !player.available || path === null
      ? undefined
      : async () => {
          await toggleKeepNoteAudio(services.noteActions, path)
        },
  )
  // In the daily stream `path` is the focused day, so only that day prints.
  useCommandHandler(
    'note.print',
    path === null
      ? undefined
      : () => {
          printNote(path)
        },
  )
}
