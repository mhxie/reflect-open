import type { ReactElement } from 'react'
import { useSummaryModelChoice } from '@/hooks/use-summary-model-choice.ts'
import { useSettingsStore } from '@/providers/settings-provider.tsx'
import { OnDeviceModelPicker } from './on-device-model-picker.tsx'

/**
 * Settings → All Notes → AI summaries, On this Mac: the model that summarizes.
 */
export function LocalSummaryModelPicker(): ReactElement {
  const settings = useSettingsStore()
  const { chooseLocal, chooseOllamaModel } = useSummaryModelChoice()
  return (
    <OnDeviceModelPicker
      label="Summary model"
      choice={settings.aiSummariesLocalModel}
      unchosenHint="Choose a model to start summarizing."
      staleHint="The model chosen for summaries no longer runs on this Mac. Choose another."
      onChooseEntry={chooseLocal}
      onChooseOllamaModel={chooseOllamaModel}
    />
  )
}
