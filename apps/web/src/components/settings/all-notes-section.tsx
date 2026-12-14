import type { ReactElement } from 'react'
import { PinnedTagFiltersEditor } from '@/components/tag-filters/pinned-tag-filters-editor.tsx'
import { AiSummariesField } from './ai-summaries-field.tsx'
import { AllNotesAttachmentFiltersField } from './all-notes-attachment-filters-field.tsx'
import { useAllNotesPinnedFirst } from '@/hooks/use-all-notes-pinned-first.ts'
import { useSettingsService } from '@/providers/settings-provider.tsx'
import { SettingsField } from './field.tsx'
import { SettingsSection } from './section.tsx'
import { SettingsSwitchField } from './switch-field.tsx'

/** Configure the shared All Notes tag order, attachment filters, and AI summaries. */
export function AllNotesSection(): ReactElement {
  const settingsService = useSettingsService()
  const pinnedFirst = useAllNotesPinnedFirst()
  return (
    <SettingsSection id="all-notes">
      <SettingsSwitchField
        legend="List pinned notes first"
        checked={pinnedFirst}
        onCheckedChange={(checked) => {
          settingsService.update({ allNotesPinnedFirst: checked ? 'on' : 'off' })
        }}
      />
      <SettingsField
        legend="Filter tags"
        description="Tags shown as one-click filters at the top of the All Notes screen."
      >
        <div className="mt-3 max-w-md">
          <PinnedTagFiltersEditor />
        </div>
      </SettingsField>
      <AllNotesAttachmentFiltersField />
      <AiSummariesField />
    </SettingsSection>
  )
}
