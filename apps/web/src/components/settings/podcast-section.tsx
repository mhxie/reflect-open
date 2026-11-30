import type { ReactElement } from 'react'
import { localSummaryTarget } from '@reflect/core'
import { useOllamaSpeechModels } from '@/hooks/use-ollama-speech-models.ts'
import { usePodcastModelChoice } from '@/hooks/use-podcast-model-choice.ts'
import { useSettingsService, useSettingsStore } from '@/providers/settings-provider.tsx'
import { SettingsField } from './field.tsx'
import { OnDeviceModelPicker } from './on-device-model-picker.tsx'
import { PodcastRetentionField } from './podcast-retention-field.tsx'
import { PodcastSpeechModelPicker } from './podcast-speech-model-picker.tsx'
import { SettingsSection } from './section.tsx'

/**
 * Settings → Podcast (macOS): the two models on this Mac that turn a note
 * into a conversation between two hosts, and how long the audio is kept.
 * Nothing here needs choosing once a model runs on this Mac: the script model
 * defaults to it, and the speech model is automatic.
 */
export function PodcastSection(): ReactElement {
  const settings = useSettingsStore()
  const settingsService = useSettingsService()
  const { chooseScriptEntry, chooseScriptOllamaModel } = usePodcastModelChoice()
  const speech = useOllamaSpeechModels()
  // A speech model also answers as a text model, but writes a poor script.
  const speechModels = speech.models?.kind === 'ok' ? speech.models.models.map((m) => m.name) : []
  const scriptModel = localSummaryTarget(
    { providers: settings.aiProviders, defaultProviderId: settings.defaultAiProviderId },
    settings.podcastScriptModel,
  )?.config.model

  return (
    <SettingsSection id="podcast">
      <SettingsField
        legend="Script model"
        description="The model on this Mac that rewrites a note as a conversation between two hosts. It defaults to the model already set up on this Mac. Private notes are included: nothing leaves this Mac."
      >
        <OnDeviceModelPicker
          label="Podcast script model"
          choice={settings.podcastScriptModel}
          unchosenHint="Choose a model to write podcast scripts."
          staleHint="The model chosen for podcast scripts no longer runs on this Mac. Choose another."
          onChooseEntry={chooseScriptEntry}
          onChooseOllamaModel={chooseScriptOllamaModel}
          hiddenOllamaModels={speechModels}
        />
        {scriptModel !== undefined && speechModels.includes(scriptModel) ? (
          <p className="mt-2 text-xs text-text-muted">
            {scriptModel} is a speech model and writes short, weak scripts. Choose a text model here
            for better episodes.
          </p>
        ) : null}
      </SettingsField>
      <SettingsField
        legend="Speech model"
        description="The Ollama model that reads the script aloud, in the same Ollama as the script model. The two hosts’ voices are picked by the note’s language."
      >
        <PodcastSpeechModelPicker />
      </SettingsField>
      <SettingsField
        legend="Keep audio for"
        description="A note’s audio is deleted this long after it was last played. Notes marked with “Keep or stop keeping note audio” keep theirs."
      >
        <PodcastRetentionField
          key={settings.podcastRetentionDays}
          value={settings.podcastRetentionDays}
          onCommit={(podcastRetentionDays) => settingsService.update({ podcastRetentionDays })}
        />
      </SettingsField>
    </SettingsSection>
  )
}
