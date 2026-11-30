import { useId, useState, type ReactElement } from 'react'
import { Input } from '@/components/ui/input.tsx'

const MIN_DAYS = 1
const MAX_DAYS = 365

interface PodcastRetentionFieldProps {
  /** The stored number of days. Re-key the field when it changes. */
  value: number
  /** Store a new number of days. */
  onCommit: (days: number) => void
}

/**
 * How many days a note's podcast audio is kept after its last play: edits
 * stay local until Enter or blur, and only a whole number of days from 1 to
 * 365 is committed.
 */
export function PodcastRetentionField({
  value,
  onCommit,
}: PodcastRetentionFieldProps): ReactElement {
  const [draft, setDraft] = useState(String(value))
  const [invalid, setInvalid] = useState(false)
  const errorId = useId()

  const commit = (): void => {
    const text = draft.trim()
    const days = Number(text)
    if (!/^\d+$/.test(text) || days < MIN_DAYS || days > MAX_DAYS) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    if (days !== value) {
      onCommit(days)
    }
  }

  return (
    <div className="mt-3 flex flex-col gap-1">
      <label className="flex items-center gap-2">
        <Input
          inputMode="numeric"
          autoComplete="off"
          className="h-7 w-20 text-xs"
          value={draft}
          aria-label="Days to keep podcast audio"
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
          }}
        />
        <span className="text-xs text-text-secondary">days</span>
      </label>
      {invalid ? (
        <p id={errorId} className="text-xs text-destructive">
          Enter a whole number of days from {MIN_DAYS} to {MAX_DAYS}.
        </p>
      ) : null}
    </div>
  )
}
