import type { ReactElement } from 'react'
import { podcastSectionStart } from '@reflect/core'
import { outlineDepths, outlineHeadingKey } from '@/editor/outline/outline-headings.ts'
import { useNoteOutline, type NoteOutline } from '@/editor/outline/outline-store.ts'
import { useNoteMtime } from '@/hooks/use-note-mtime.ts'
import { useNotePodcast } from '@/hooks/use-note-podcast.ts'
import { audioClock } from '@/lib/audio-clock.ts'
import { cn } from '@/lib/utils.ts'
import { usePodcastPlayer } from '@/providers/podcast-player-provider.tsx'
import { SidebarSection } from './sidebar-section.tsx'

interface OutlineSectionProps {
  /** Graph-relative path of the open note whose headings to list. */
  path: string
}

/** Left padding per indent depth; index = depth. */
const DEPTH_PADDING = ['pl-3', 'pl-6', 'pl-9', 'pl-12'] as const

interface OutlineRowsProps {
  outline: NoteOutline
  /**
   * Where the note's audio reaches each heading, in seconds, by heading
   * index; `null` for a heading the audio has no start for. Left out while
   * the note's audio is not the one loaded.
   */
  starts?: readonly (number | null)[]
  /** Move the note's audio to `seconds`. */
  onSeek?: (seconds: number) => void
}

function OutlineRows({ outline, starts, onSeek }: OutlineRowsProps): ReactElement {
  const depths = outlineDepths(outline.headings)
  return (
    <SidebarSection storageKey="outline" title="Outline">
      <ul className="space-y-0.5">
        {outline.headings.map((heading, index) => {
          const active = index === outline.activeIndex
          const start = starts?.[index] ?? null
          return (
            <li key={outlineHeadingKey(heading)}>
              <button
                type="button"
                aria-current={active ? 'location' : undefined}
                onClick={() => {
                  outline.reveal(index)
                  if (start !== null) {
                    onSeek?.(start)
                  }
                }}
                className={cn(
                  'flex w-full rounded-md py-1 pr-3 leading-5 hover:bg-surface-hover hover:text-text',
                  DEPTH_PADDING[depths[index] ?? 0],
                  active
                    ? 'bg-surface-hover text-text dark:bg-transparent dark:text-accent'
                    : 'text-text-secondary',
                )}
              >
                <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
                  {heading.text}
                </span>
                {start === null ? null : (
                  <span
                    data-testid="outline-audio-time"
                    className="flex-none pl-2 text-2xs text-text-muted tabular-nums"
                  >
                    {audioClock(start)}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    </SidebarSection>
  )
}

interface ListeningOutlineProps {
  path: string
  outline: NoteOutline
}

/**
 * The outline of the note whose audio is loaded in the player: each heading
 * the audio has a start for shows it, and a row also moves the audio there.
 */
function ListeningOutline({ path, outline }: ListeningOutlineProps): ReactElement {
  const player = usePodcastPlayer()
  const savedAt = useNoteMtime(path) ?? 0
  const cached = useNotePodcast(path, savedAt)
  if (cached === null) {
    return <OutlineRows outline={outline} />
  }
  const headings = outline.headings.map((heading) => heading.text)
  const starts = headings.map((_, index) => {
    return podcastSectionStart(cached.episode.sections, headings, index)
  })
  return (
    <OutlineRows
      outline={outline}
      starts={starts}
      onSeek={(seconds) => player.seek(path, seconds)}
    />
  )
}

/**
 * The open note's section headings, indented by level, with the section being
 * read highlighted; a row jumps to its heading. While the note's podcast
 * audio is the one loaded in the player, a row also moves the audio to where
 * it reaches that heading, and shows that time. Renders nothing until the
 * editor publishes an outline with section headings.
 */
export function OutlineSection({ path }: OutlineSectionProps): ReactElement | null {
  const outline = useNoteOutline(path)
  const player = usePodcastPlayer()
  if (outline === null || outline.headings.length === 0) {
    return null
  }
  return player.path === path ? (
    <ListeningOutline path={path} outline={outline} />
  ) : (
    <OutlineRows outline={outline} />
  )
}
