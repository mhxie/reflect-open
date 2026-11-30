import { useQuery } from '@tanstack/react-query'
import type { PodcastEpisode } from '@reflect/core'
import { queryKeys } from '@/lib/query-client.ts'
import { useStore } from '@/lib/use-store.ts'
import { useGraphInfo } from '@/providers/graph-provider.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'

/**
 * A note's cached podcast episode, as Note actions shows it.
 */
export interface NotePodcast {
  readonly episode: PodcastEpisode
  /**
   * The note changed since the audio was made.
   */
  readonly stale: boolean
  /**
   * The note carries `podcast: true`: its audio does not expire.
   */
  readonly kept: boolean
}

/**
 * The cached episode of the note at `path`, or `null` when there is none (or
 * while it loads, or for a `null` path). Asked again when the podcast cache
 * changes and when the note is saved (`savedAt`).
 */
export function useNotePodcast(path: string | null, savedAt: number): NotePodcast | null {
  const graph = useGraphInfo()
  const { podcasts } = useCoreServices()
  const { revision } = useStore(podcasts)
  const generation = graph?.generation ?? null
  const { data } = useQuery({
    queryKey: queryKeys.podcast.episode(generation, path, revision, savedAt),
    queryFn: async (): Promise<NotePodcast | null> => {
      const episode = path === null ? null : await podcasts.episode(path)
      if (episode === null) {
        return null
      }
      const [stale, kept] = await Promise.all([
        podcasts.isStale(episode),
        podcasts.isKept(episode.path),
      ])
      return { episode, stale, kept }
    },
    enabled: path !== null && generation !== null,
  })
  return data ?? null
}
