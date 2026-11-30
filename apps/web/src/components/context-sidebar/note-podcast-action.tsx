import type { ReactElement } from 'react'
import { Headphones, Trash2 } from 'lucide-react'
import type { PodcastStage } from '@reflect/core'
import { Spinner } from '@/components/ui/spinner.tsx'
import { useNoteMtime } from '@/hooks/use-note-mtime.ts'
import { useNotePodcast } from '@/hooks/use-note-podcast.ts'
import { useStore } from '@/lib/use-store.ts'
import { usePodcastPlayer } from '@/providers/podcast-player-provider.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'
import { NoteActionButton } from './note-action-button.tsx'

function stageLabel(stage: PodcastStage): string {
  switch (stage.kind) {
    case 'preparing':
      return 'Checking models…'
    case 'consent':
      return 'Waiting for your go-ahead…'
    case 'script':
      return 'Writing script…'
    case 'speech':
      return `Voicing ${stage.line}/${stage.lines}`
    case 'saving':
      return 'Saving…'
  }
}

interface NotePodcastActionProps {
  /** Graph-relative path of the note the action operates on. */
  path: string
}

/**
 * The note's podcast audio as one Note actions button. It generates the audio
 * (a conversation between two hosts, made on this Mac), shows the progress and
 * cancels on a second click; once the note has audio, it deletes it. Playing
 * the audio belongs to the player section that appears below once there is
 * some (`NotePodcastSection`). Renders nothing where podcasts are unavailable
 * (off macOS).
 */
export function NotePodcastAction({ path }: NotePodcastActionProps): ReactElement | null {
  const { podcasts } = useCoreServices()
  const player = usePodcastPlayer()
  const { job, failure } = useStore(podcasts)
  // The saved time, not the last keystroke: noticing a change reads the note.
  const savedAt = useNoteMtime(player.available ? path : null) ?? 0
  const cached = useNotePodcast(player.available ? path : null, savedAt)
  if (!player.available) {
    return null
  }

  const generating = job?.path === path ? job.stage : null
  const busyElsewhere = job !== null && job.path !== path
  const failed = failure?.path === path ? failure.message : null

  if (generating !== null) {
    return (
      <NoteActionButton
        isActive
        onClick={() => {
          podcasts.cancel()
          return Promise.resolve()
        }}
        icon={<Spinner className="size-3.5" />}
        labels={{ active: stageLabel(generating), inactive: stageLabel(generating) }}
        tooltip="Click to stop making the audio."
      />
    )
  }
  if (cached !== null) {
    return (
      <NoteActionButton
        isActive={false}
        onClick={() => {
          player.remove(path)
          return Promise.resolve()
        }}
        icon={<Trash2 size={14} aria-hidden />}
        labels={{ active: 'Delete audio', inactive: 'Delete audio' }}
        tooltip="Deletes this note’s audio. It can be generated again."
      />
    )
  }
  let tooltip = 'Turns this note into a conversation between two hosts, made on this Mac.'
  if (busyElsewhere) {
    tooltip = 'Another note is being turned into audio.'
  } else if (failed !== null) {
    tooltip = `${failed} Click to try again.`
  }
  return (
    <NoteActionButton
      isActive={false}
      disabled={busyElsewhere}
      onClick={() => {
        player.generate(path)
        return Promise.resolve()
      }}
      icon={<Headphones size={14} aria-hidden />}
      labels={{ active: 'Generate audio', inactive: 'Generate audio' }}
      tooltip={tooltip}
    />
  )
}
