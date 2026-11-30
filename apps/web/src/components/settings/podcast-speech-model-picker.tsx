import type { ReactElement, ReactNode } from 'react'
import { Button } from '@/components/ui/button.tsx'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select.tsx'
import { useOllamaSpeechModels } from '@/hooks/use-ollama-speech-models.ts'
import { usePodcastModelChoice } from '@/hooks/use-podcast-model-choice.ts'
import { useSettingsStore } from '@/providers/settings-provider.tsx'

/** The command the setup hint suggests for getting a first speech model. */
const PULL_EXAMPLE = 'ollama pull lfm3-audio'

/** The select value that stands for "no model chosen". */
const AUTOMATIC = 'automatic'

interface HintProps {
  children: ReactNode
}

function Hint({ children }: HintProps): ReactElement {
  return <p className="mt-2 text-xs text-text-muted">{children}</p>
}

/**
 * Settings → Podcast: the Ollama model that reads a script aloud. Automatic
 * by default, which takes the first speech model Ollama has installed, so the
 * setting needs no attention; the installed speech models are listed for
 * choosing another. With none installed, it says how to get one.
 */
export function PodcastSpeechModelPicker(): ReactElement {
  const settings = useSettingsStore()
  const { chooseSpeechModel } = usePodcastModelChoice()
  const ollama = useOllamaSpeechModels()

  const chosen = settings.podcastSpeechModel
  const installed = ollama.models?.kind === 'ok' ? ollama.models.models : []
  const first = installed[0]?.name
  const items = [
    { value: AUTOMATIC, label: first === undefined ? 'Automatic' : `Automatic · ${first}` },
    ...installed.map((model) => ({ value: model.name, label: model.name })),
  ]
  // The chosen model stays listed while Ollama is closed or the model is gone.
  if (chosen !== null && !installed.some((model) => model.name === chosen)) {
    items.push({ value: chosen, label: chosen })
  }

  const checkAgain = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={ollama.checking}
      onClick={ollama.refresh}
      className="mt-2 text-text-secondary"
    >
      Check again
    </Button>
  )
  const pull = <code className="font-mono">{PULL_EXAMPLE}</code>
  let status: ReactNode = null
  if (ollama.models === undefined) {
    status = null
  } else if (ollama.models.kind !== 'ok') {
    status = (
      <>
        <Hint>Ollama isn’t running on this Mac. Open it to listen to notes.</Hint>
        {checkAgain}
      </>
    )
  } else if (installed.length === 0) {
    status = (
      <>
        <Hint>Ollama has no speech model yet. Pull one in Terminal, for example {pull}.</Hint>
        {checkAgain}
      </>
    )
  } else if (chosen !== null && !installed.some((model) => model.name === chosen)) {
    status = <Hint>{chosen} is no longer installed in Ollama. Choose another.</Hint>
  }

  return (
    <>
      <div className="mt-3 max-w-md">
        <Select
          value={chosen ?? AUTOMATIC}
          items={items}
          onValueChange={(value) => {
            if (typeof value === 'string') {
              chooseSpeechModel(value === AUTOMATIC ? null : value)
            }
          }}
        >
          <SelectTrigger aria-label="Speech model">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {status}
    </>
  )
}
