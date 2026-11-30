import {
  isLocalOnlyReadOnlyPath,
  type AttachmentInsertTarget,
  type CoreServices,
} from '@reflect/core'
import type { DialogService } from '../app/dialog-service.ts'

/**
 * The Attach file… command for the note at `notePath`: the native file
 * picker, then `AttachmentService.attachFilesToNote`, which copies each pick
 * into the note's attachment folder (the graph's `assets/`, or an editable
 * local-only note's own `<folder>/assets/`) and links it in the editor.
 * No-ops without an open graph or a mounted editor, for a note inside a
 * read-only local-only folder (it takes no attachments, and its files must
 * never be copied into the synced `assets/`), and when the graph changed
 * while the picker was open. `findEditor` is asked for the editor of the
 * session's generation, so the same path's editor of another graph never
 * receives the links.
 */
export async function attachFilesToNote(
  { attachments, graphSession }: CoreServices,
  dialog: DialogService,
  notePath: string,
  findEditor: (generation: number) => AttachmentInsertTarget | null,
): Promise<void> {
  const { session } = graphSession.get()
  if (session === null || isLocalOnlyReadOnlyPath(session.localOnly, notePath)) {
    return
  }
  const { generation } = session
  const findSessionEditor = (): AttachmentInsertTarget | null => findEditor(generation)
  if (findSessionEditor() === null) {
    return
  }
  const sources = await dialog.pickFiles({ multiple: true, title: 'Attach files' })
  if (sources === null || graphSession.get().session !== session) {
    return
  }
  await attachments.attachFilesToNote({ notePath, sources, findEditor: findSessionEditor })
}
