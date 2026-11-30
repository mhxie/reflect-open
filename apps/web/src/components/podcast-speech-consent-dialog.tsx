import type { ReactElement } from 'react'
import { Button } from '@/components/ui/button.tsx'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog.tsx'
import { useStore } from '@/lib/use-store.ts'
import { useCoreServices } from '@/services/services-provider.tsx'

/**
 * The question a note's audio waits on before a speech model first reads a
 * note aloud: it names the exact model and endpoint the go-ahead will cover.
 * Shown while the running job is at its `consent` stage. Cancel stops the job;
 * nothing was sent.
 */
export function PodcastSpeechConsentDialog(): ReactElement | null {
  const { podcasts } = useCoreServices()
  const { job } = useStore(podcasts)
  if (job?.stage.kind !== 'consent') {
    return null
  }
  const { model, baseUrl } = job.stage
  return (
    <Dialog
      open
      onOpenChange={(isOpen) => {
        if (!isOpen) {
          podcasts.cancel()
        }
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Read notes aloud with this model?</DialogTitle>
          <DialogDescription>
            To make a note’s audio, Reflect sends the note’s script to{' '}
            <span className="font-medium text-text">{model}</span> at{' '}
            <span className="font-mono text-text">{baseUrl}</span>, in the Ollama that writes the
            script. That includes private notes. Reflect connects only to this Mac and checks that
            Ollama runs the model here. It asks again before it uses any other speech model.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              podcasts.cancel()
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              podcasts.allowSpeechModel()
            }}
          >
            Turn on
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
