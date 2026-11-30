import { useSyncExternalStore, type ReactElement } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Bookmark, BookmarkCheck, Pause, Play, RefreshCw } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import { useNoteMtime } from '@/hooks/use-note-mtime.ts'
import { useNotePodcast } from '@/hooks/use-note-podcast.ts'
import { audioClock } from '@/lib/audio-clock.ts'
import { toggleKeepNoteAudio } from '@/lib/note-podcast-toast.ts'
import { queryKeys } from '@/lib/query-client.ts'
import { cn } from '@/lib/utils.ts'
import { usePodcastPlayer } from '@/providers/podcast-player-provider.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'
import { SidebarSection } from './sidebar-section.tsx'

/** The speeds the speed button steps through. */
const RATES = [1, 1.25, 1.5, 2] as const

const ICON_BUTTON =
  'inline-flex size-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-hover hover:text-text focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none'

function fileName(path: string): string {
  return (path.split('/').at(-1) ?? path).replace(/\.md$/u, '')
}

interface NotePodcastSectionProps {
  /** Graph-relative path of the note the sidebar describes. */
  path: string
}

/**
 * The podcast player as a context-sidebar section. It is there only when
 * there is audio to play: this note's, once it has been generated (Note
 * actions), or another note's while that is playing, so it can always be
 * paused. It plays and pauses, shows and moves the position, steps the speed,
 * and keeps the audio past its expiry; when the note changed since the audio
 * was made, it offers to make it again. Renders nothing where podcasts are
 * unavailable (off macOS).
 */
export function NotePodcastSection({
  path: notePath,
}: NotePodcastSectionProps): ReactElement | null {
  const { noteActions } = useCoreServices()
  const player = usePodcastPlayer()
  const queryClient = useQueryClient()
  const focusedPath = player.available ? notePath : null
  // Audio that is playing stays in reach while the user reads another note.
  const playingElsewhere =
    player.playing && player.path !== null && player.path !== focusedPath ? player.path : null
  // The saved time, not the last keystroke: noticing a change reads the note.
  const savedAt = useNoteMtime(focusedPath) ?? 0
  const focused = useNotePodcast(focusedPath, savedAt)
  const elsewhere = useNotePodcast(playingElsewhere, 0)
  const progress = useSyncExternalStore(player.subscribeProgress, player.getProgress)
  const shown = playingElsewhere === null ? focused : elsewhere
  if (!player.available || shown === null) {
    return null
  }

  const { episode, stale, kept } = shown
  const { path } = episode
  const loaded = player.path === path
  const playing = loaded && player.playing
  const duration = loaded && progress.duration > 0 ? progress.duration : episode.seconds
  const position = loaded ? Math.min(progress.position, duration) : 0
  const nextRate = RATES[(RATES.indexOf(player.rate as (typeof RATES)[number]) + 1) % RATES.length]
  const toggleKept = async (): Promise<void> => {
    await toggleKeepNoteAudio(noteActions, path)
    await queryClient.invalidateQueries({ queryKey: queryKeys.podcast.all })
  }

  return (
    <SidebarSection storageKey="note-audio" title="Audio">
      <div data-testid="podcast-player" className="space-y-1.5 px-2 py-1 text-2xs text-text-muted">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={() => player.listen(path)}
            className={cn(ICON_BUTTON, 'text-text')}
          >
            {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
          </button>
          <span className="min-w-0 flex-1 truncate px-1 text-xs font-medium text-text">
            {episode.title === '' ? fileName(path) : episode.title}
          </span>
          {stale ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Regenerate audio"
                    onClick={() => player.regenerate(path)}
                    className={ICON_BUTTON}
                  />
                }
              >
                <RefreshCw size={13} aria-hidden />
              </TooltipTrigger>
              <TooltipContent>
                The note changed since this audio was made. Make it again.
              </TooltipContent>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={`Playback speed ${player.rate}×`}
                  onClick={() => player.setRate(nextRate ?? 1)}
                  className={cn(ICON_BUTTON, 'w-auto min-w-8 px-1 tabular-nums')}
                />
              }
            >
              {player.rate}×
            </TooltipTrigger>
            <TooltipContent>Playback speed</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={kept ? 'Stop keeping this audio' : 'Keep this audio'}
                  aria-pressed={kept}
                  onClick={() => void toggleKept()}
                  className={cn(ICON_BUTTON, kept && 'text-accent hover:text-accent')}
                />
              }
            >
              {kept ? <BookmarkCheck size={14} aria-hidden /> : <Bookmark size={14} aria-hidden />}
            </TooltipTrigger>
            <TooltipContent>
              {kept
                ? 'This audio is kept and does not expire.'
                : 'Keep this audio: otherwise it is deleted some days after it was last played.'}
            </TooltipContent>
          </Tooltip>
        </div>
        <div className="flex items-center gap-2 px-1 tabular-nums">
          <span data-testid="podcast-position">{audioClock(position)}</span>
          <input
            type="range"
            aria-label="Playback position"
            min={0}
            max={duration}
            step={0.1}
            value={position}
            onChange={(event) => player.seek(path, Number(event.target.value))}
            className="h-1 min-w-0 flex-1 cursor-pointer accent-accent"
          />
          <span>{audioClock(duration)}</span>
        </div>
      </div>
    </SidebarSection>
  )
}
