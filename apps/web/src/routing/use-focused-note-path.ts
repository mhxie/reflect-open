import { focusedNotePathForRoute } from '@reflect/app'
import { usePeekedNotePath } from '@/components/peek/peek-provider.tsx'
import { useToday } from '@/lib/use-today.ts'
import { useFocusedDailyDate } from '@/providers/focused-daily-provider.tsx'
import { useRouterState } from './router.tsx'

/**
 * The note that note-scoped commands act on, or null on screens that edit no
 * note: a peeked note first, since that is the one being worked on. Otherwise,
 * in the daily stream it is the focused day, the same note the context
 * sidebar describes.
 */
export function useFocusedNotePath(): string | null {
  const { route } = useRouterState()
  const today = useToday()
  const focusedDailyDate = useFocusedDailyDate()
  const peekedPath = usePeekedNotePath()
  return peekedPath ?? focusedNotePathForRoute(route, today, focusedDailyDate)
}
