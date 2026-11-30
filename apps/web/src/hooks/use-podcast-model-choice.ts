import type { AiProviderConfig, OnDeviceServerKind } from '@reflect/core'
import { useOnDeviceModelChoice } from '@/hooks/use-on-device-model-choice.ts'
import { useSettingsService } from '@/providers/settings-provider.tsx'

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
  const { chooseEntry, chooseOllamaModel } = useOnDeviceModelChoice('podcastScriptModel')
  return {
    chooseScriptEntry: chooseEntry,
    chooseScriptOllamaModel: chooseOllamaModel,
    chooseSpeechModel: (model) => {
      settingsService.update({ podcastSpeechModel: model })
    },
  }
}
