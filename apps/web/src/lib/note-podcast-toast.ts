import type { NoteActionsService } from '@reflect/core'
import { toast } from '@/components/ui/toast.tsx'

/**
 * Toggle whether a note keeps its podcast audio (`podcast: true`) and say
 * what it now does. A note the toggle left alone (read-only, an unreadable
 * lock, a failure it already reported) gets no toast.
 */
export async function toggleKeepNoteAudio(
  noteActions: NoteActionsService,
  path: string,
): Promise<void> {
  const outcome = await noteActions.togglePodcast(path)
  if (outcome.status !== 'done') {
    return
  }
  toast.add(
    outcome.kept
      ? { title: 'Keeping this note’s audio', description: 'Its audio will not expire.' }
      : {
          title: 'No longer keeping this note’s audio',
          description: 'Its audio expires when it has not been played for a while.',
        },
  )
}
