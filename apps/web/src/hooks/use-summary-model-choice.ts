import type { AiProviderConfig, AiSummariesModel, OnDeviceServerKind } from '@reflect/core'
import { useOnDeviceModelChoice } from '@/hooks/use-on-device-model-choice.ts'
import { useSettingsService } from '@/providers/settings-provider.tsx'

/** The writes behind the AI summaries model picker (Settings → All Notes). */
export interface SummaryModelChoice {
  /** Summarize on this Mac with `config`, an entry attested for its model. */
  chooseLocal: (config: AiProviderConfig) => void
  /**
   * Summarize on this Mac with `model` from Ollama, once the user confirmed
   * that it runs here: an entry already attested for it is reused, else one
   * is attested or added. No other entry changes.
   */
  chooseOllamaModel: (model: string, server: OnDeviceServerKind) => void
  /** Summarize in the cloud with `choice`; anything but the agreed model asks again. */
  chooseCloud: (choice: AiSummariesModel) => void
  /** Agree to send public notes to exactly `choice`, and summarize with it. */
  startCloud: (choice: AiSummariesModel) => void
}

/** The settings a cloud go-ahead writes: the model it names, chosen and agreed to. */
export function cloudGoAhead(choice: AiSummariesModel): {
  aiSummariesCloudModel: AiSummariesModel
  aiSummariesCloudConsent: AiSummariesModel
} {
  return { aiSummariesCloudModel: choice, aiSummariesCloudConsent: choice }
}

/**
 * Settings writes for choosing the model AI summaries use. Each is one
 * update built from the settings as they are when it applies.
 */
export function useSummaryModelChoice(): SummaryModelChoice {
  const settingsService = useSettingsService()
  const { chooseEntry, chooseOllamaModel } = useOnDeviceModelChoice('aiSummariesLocalModel')
  return {
    chooseLocal: chooseEntry,
    chooseOllamaModel,
    chooseCloud: (choice) => settingsService.update({ aiSummariesCloudModel: choice }),
    startCloud: (choice) => settingsService.update(cloudGoAhead(choice)),
  }
}
