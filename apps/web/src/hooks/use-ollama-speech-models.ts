import { useQuery } from '@tanstack/react-query'
import type { OllamaSpeechModels } from '@reflect/core'
import { queryKeys } from '@/lib/query-client.ts'
import { useCoreServices } from '@/services/services-provider.tsx'

/** What the speech model picker knows about the Ollama server on this Mac. */
export interface OllamaSpeechModelsLookup {
  /** The last answer; `undefined` until the first look returns. */
  models: OllamaSpeechModels | undefined
  /** A look is in flight. */
  checking: boolean
  /** Look again (after the user started Ollama or pulled a model). */
  refresh: () => void
}

/**
 * The speech models installed in the Ollama server on this Mac. Not retried:
 * a server that isn't running answers at once, and the picker offers to check
 * again.
 */
export function useOllamaSpeechModels(): OllamaSpeechModelsLookup {
  const { onDeviceModels } = useCoreServices()
  const query = useQuery({
    queryKey: queryKeys.ollamaSpeechModels,
    queryFn: ({ signal }) => onDeviceModels.listOllamaSpeechModels({ signal }),
    retry: false,
  })
  return {
    models: query.data,
    checking: query.isFetching,
    refresh: () => {
      void query.refetch()
    },
  }
}
