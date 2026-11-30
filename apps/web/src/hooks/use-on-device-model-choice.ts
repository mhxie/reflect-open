import {
  OLLAMA_BASE_URL,
  withOnDeviceModel,
  type AiProviderConfig,
  type AiSummariesModel,
  type OnDeviceServerKind,
  type Settings,
} from '@reflect/core'
import { useSettingsService } from '@/providers/settings-provider.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'

/** A setting that names the model on this Mac that a feature uses. */
export type OnDeviceModelSetting = 'aiSummariesLocalModel' | 'podcastScriptModel'

/** The writes behind a picker of a model on this Mac. */
export interface OnDeviceModelChoice {
  /** Use `config`, an entry attested for its model. */
  chooseEntry: (config: AiProviderConfig) => void
  /**
   * Use `model` from Ollama, once the user confirmed that it runs here: an
   * entry already attested for it is reused, else one is attested or added.
   * No other entry changes.
   */
  chooseOllamaModel: (model: string, server: OnDeviceServerKind) => void
}

function chosen(setting: OnDeviceModelSetting, choice: AiSummariesModel): Partial<Settings> {
  return setting === 'podcastScriptModel'
    ? { podcastScriptModel: choice }
    : { aiSummariesLocalModel: choice }
}

/**
 * Settings writes for choosing the model on this Mac that `setting` names.
 * Each is one update built from the settings as they are when it applies.
 */
export function useOnDeviceModelChoice(setting: OnDeviceModelSetting): OnDeviceModelChoice {
  const settingsService = useSettingsService()
  const { id: ids } = useCoreServices()
  return {
    chooseEntry: (config) => {
      settingsService.update(chosen(setting, { configId: config.id, modelId: config.model }))
    },
    chooseOllamaModel: (model, server) => {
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
          ...chosen(setting, { configId: id, modelId: model }),
        }
      })
    },
  }
}
