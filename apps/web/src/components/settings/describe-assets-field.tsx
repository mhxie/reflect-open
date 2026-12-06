import { useCallback, useState, type ReactElement } from 'react'
import { resolveOnDeviceTarget, type AiProviderConfig } from '@reflect/core'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select.tsx'
import { Button } from '@/components/ui/button.tsx'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog.tsx'
import { Switch } from '@/components/ui/switch.tsx'
import { useAsyncAction } from '@/hooks/use-async-action.ts'
import { useGraphInfo } from '@/providers/graph-provider.tsx'
import {
  useAiProvidersSetting,
  useDescribeAssets,
  useSettingsService,
  useSettingsStore,
} from '@/providers/settings-provider.tsx'
import { useCoreServices } from '@/services/services-provider.tsx'
import { SettingsField } from './field.tsx'

/** The OCR model select's value for "use the default AI provider". */
const DEFAULT_OCR_MODEL = 'default'

interface OcrModelOption {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean
}

/**
 * The OCR model choices, in menu order. The same list labels the closed
 * select (its `items`), so it shows a model's name rather than its entry id.
 */
function ocrModelOptions(
  localModels: readonly AiProviderConfig[],
  selectedId: string | null,
): OcrModelOption[] {
  const options: OcrModelOption[] = [
    { value: DEFAULT_OCR_MODEL, label: 'Default AI · public attachments only' },
    ...localModels.map((config) => ({ value: config.id, label: `${config.model} · on this Mac` })),
  ]
  if (selectedId !== null && !localModels.some((config) => config.id === selectedId)) {
    options.push({ value: selectedId, label: 'Selected local model unavailable', disabled: true })
  }
  return options
}

/**
 * Settings → Search → OCR assets: a toggle for the automatic path (read new
 * images and PDFs as they are added) plus an explicit backfill. The backfill
 * needs a cost-warning confirmation because an existing graph can hold many
 * large or costly assets. Progress and final state surface through the
 * operations status UI.
 */
export function DescribeAssetsField(): ReactElement {
  const { localOcrProviderId } = useSettingsStore()
  const graph = useGraphInfo()
  const aiProviders = useAiProvidersSetting()
  const describeAssets = useDescribeAssets()
  const settingsService = useSettingsService()
  const { assetDescription } = useCoreServices()
  const [confirming, setConfirming] = useState(false)
  const backfill = useAsyncAction()

  const hasProvider = aiProviders.length > 0
  const localModels = aiProviders.filter((config) => {
    return (
      config.provider === 'openai-compatible' &&
      config.supportsImages &&
      resolveOnDeviceTarget(config) !== null
    )
  })
  const options = ocrModelOptions(localModels, localOcrProviderId ?? null)

  const { run: runAction } = backfill
  const runBackfill = useCallback((): void => {
    setConfirming(false)
    // `error` is intentionally not rendered: the operations UI owns failures.
    void runAction(async () => {
      await assetDescription.backfillVisibly()
    })
  }, [runAction, assetDescription])

  return (
    <SettingsField
      legend="OCR assets"
      description={
        localOcrProviderId
          ? 'Recognize images and PDFs on this Mac, including private and local-only notes. OCR text stays on this device.'
          : 'Make text in public images and PDFs searchable, or select a local vision model to include private notes.'
      }
    >
      <div className="mt-3">
        <Select
          value={localOcrProviderId ?? DEFAULT_OCR_MODEL}
          items={options}
          onValueChange={(value) => {
            settingsService.update({
              localOcrProviderId: value === DEFAULT_OCR_MODEL ? null : value,
            })
          }}
        >
          <SelectTrigger aria-label="OCR model">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <Switch
          aria-label="OCR new assets automatically"
          checked={describeAssets}
          onCheckedChange={(checked) => settingsService.update({ describeAssets: checked })}
        />
        <span className="text-xs text-text-muted">OCR new assets automatically</span>
      </div>
      <div className="mt-3 flex flex-col items-start">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={graph === null || !hasProvider || backfill.pending}
          onClick={() => setConfirming(true)}
          className="text-text-secondary"
        >
          {backfill.pending ? 'Scanning…' : 'Scan existing files'}
        </Button>
        {!hasProvider ? (
          <p className="mt-2 text-xs text-text-muted">Add an AI provider to enable this.</p>
        ) : null}
      </div>
      {confirming ? (
        <Dialog
          open
          onOpenChange={(isOpen) => {
            if (!isOpen) setConfirming(false)
          }}
        >
          <DialogContent showCloseButton={false} className="max-w-sm">
            <DialogHeader>
              <DialogTitle>Scan existing files?</DialogTitle>
              <DialogDescription>
                {`${
                  localOcrProviderId
                    ? 'Images and PDFs, including those in private notes, will be read by your selected local vision model. OCR text stays on this Mac. PDF OCR is supported on macOS.'
                    : 'Images and PDFs in non-private notes will be sent to your AI provider so their text can appear in search.'
                } Assets that already have matching OCR are skipped.`}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button type="button" size="sm" onClick={runBackfill}>
                Scan existing files
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </SettingsField>
  )
}
