import {
  OLLAMA_BASE_URL,
  withOnDeviceModel,
  type AiProviderConfig,
  type OnDeviceServerKind,
} from '@reflect/core'
import { useSettingsService } from '@/providers/settings-provider.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'

/** The writes behind the podcast model pickers (Settings → Podcast). */
export interface PodcastModelChoice {
  /** Write scripts with `config`, an entry attested for its model. */
  chooseScriptEntry: (config: AiProviderConfig) => void
  /**
   * Write scripts with `model` from Ollama, once the user confirmed that it
   * runs here: an entry already attested for it is reused, else one is
   * attested or added. No other entry changes.
   */
  chooseScriptOllamaModel: (model: string, server: OnDeviceServerKind) => void
  /**
   * Read scripts aloud with the Ollama speech model `model`, or pick one
   * automatically (`null`). The choice is its own setting, never an AI
   * provider entry.
   */
  chooseSpeechModel: (model: string | null) => void
}

/**
 * Settings writes for choosing the models note podcasts use. Each is one
 * update built from the settings as they are when it applies.
 */
export function usePodcastModelChoice(): PodcastModelChoice {
  const settingsService = useSettingsService()
  const { id: ids } = useCoreServices()
  return {
    chooseScriptEntry: (config) => {
      settingsService.update({
        podcastScriptModel: { configId: config.id, modelId: config.model },
      })
    },
    chooseScriptOllamaModel: (model, server) => {
      settingsService.updateWith((current) => {
        const { state, id } = withOnDeviceModel(
          { providers: current.aiProviders, defaultProviderId: current.defaultAiProviderId },
          OLLAMA_BASE_URL,
          model,
          server,
          () => ids.uuid(),
        )
        return {
          aiProviders: state.providers,
          defaultAiProviderId: state.defaultProviderId,
          podcastScriptModel: { configId: id, modelId: model },
        }
      })
    },
    chooseSpeechModel: (model) => {
      settingsService.update({ podcastSpeechModel: model })
    },
  }
}
