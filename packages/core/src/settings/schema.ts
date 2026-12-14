import { getWeekStart, type Weekday } from '@reflect/utils'
import { z } from 'zod'
import {
  DEFAULT_LOCAL_TRANSCRIPTION_MODEL,
  LOCAL_TRANSCRIPTION_MODEL_IDS,
} from '../ai/local-transcription-models.ts'
import { NOTE_ATTACHMENT_TYPES } from '../graph/attachment-types.ts'
import {
  DEFAULT_NOTE_LIST_SORT,
  NOTE_LIST_SORT_KEYS,
  SORT_DIRECTIONS,
} from '../indexing/note-list-sort.ts'
import { TEXT_CAPTURE_PARENT_MAX_LENGTH } from '../capture/text-capture-limits.ts'
import { isHttpBaseUrl, normalizeOpenAICompatibleBaseUrl } from '../lib/http-url.ts'
import { isMobilePlatform, type AppPlatform } from '../ports/platform-facts.ts'
import { normalizeWikiLanguages } from '../wiki/languages.ts'
import {
  DEFAULT_WIKI_TRUST_REPORT_PATH,
  normalizeWikiTrustReportPath,
  WIKI_TRUST_DISPLAYS,
} from '../wiki/trust-report.ts'
import { DEFAULT_WIKI_SORT, WIKI_SORT_KEYS } from '../wiki/sort-keys.ts'

/**
 * The user-settings schema. Rust persists an opaque JSON object in the OS
 * config dir; this schema owns the known keys, their defaults, and their
 * validation.
 *
 * A missing or invalid value degrades to its default (`.catch`) instead of
 * failing the whole load. Unknown keys are preserved (`looseObject`), so a
 * document from a newer app version round-trips through an older one.
 */

/**
 * How the editor renders markdown syntax characters. `hybrid` reveals them
 * only around the caret.
 *
 * The persisted name is editor-neutral on purpose: it maps to meowdown's
 * "mark mode" at the editor boundary (`hybrid` becomes `focus`), but the
 * settings document must outlive any one editor library.
 */
export const editorMarkdownSyntaxSchema = z.enum(['hide', 'show', 'hybrid']).catch('hide')

export type EditorMarkdownSyntax = z.infer<typeof editorMarkdownSyntaxSchema>

/**
 * Whether the editor shows the platform's native spell-check underlines on
 * the contenteditable.
 */
export const editorSpellCheckSchema = z.boolean().catch(true)

/**
 * Whether a note with an empty body starts the editor on a single empty
 * bullet (old Reflect's default).
 *
 * The bullet is an editor affordance only. An empty list item serializes to
 * nothing (`docToMarkdown` drops it), so an unedited note still writes an
 * empty file, and a daily-note placeholder stays uncreated until the first
 * keystroke. The seam lives in the editor, not the save pipeline, because a
 * literal `- ` in the document model would classify lossy and open read-only.
 */
export const editorDefaultBulletSchema = z.boolean().catch(true)

/**
 * Whether Return at the end of a heading starts a new bullet on the next line
 * (old Reflect's "type a title, then bullet" flow). A separate key from
 * {@link editorDefaultBulletSchema} so each can be turned off on its own.
 */
export const editorBulletAfterHeadingSchema = z.boolean().catch(true)

/**
 * Whether the caret animates smoothly between positions. Display-only.
 */
export const editorSmoothCaretAnimationSchema = z.boolean().catch(true)

/**
 * Whether selecting text shows the floating AI button. The keyboard shortcut
 * opens the AI menu either way.
 */
export const editorSelectionAiButtonSchema = z.boolean().catch(true)

/**
 * The editor's reading text size, in design-system steps around the prose
 * size. Display-only: it scales the editor body through the
 * `--editor-font-size` CSS variable on the document root.
 */
export const editorTextSizeSchema = z.enum(['small', 'medium', 'large']).catch('small')

export type EditorTextSize = z.infer<typeof editorTextSizeSchema>

/**
 * Whether note content stretches across the desktop pane instead of the
 * centered reading column.
 */
export const editorFullWidthSchema = z.boolean().catch(false)

/**
 * The clamp range for a user-adjustable sidebar width, in CSS pixels. One
 * range clamps both the stored value and the drag handle, so they agree.
 */
export interface SidebarWidthRange {
  readonly min: number
  readonly max: number
  /**
   * The width a fresh install starts from.
   */
  readonly fallback: number
}

/**
 * The workspace (left) sidebar's range. The minimum leaves room for its
 * navigation and macOS window controls; the maximum protects the note pane.
 */
export const SIDEBAR_WIDTH_RANGE: SidebarWidthRange = { min: 160, max: 480, fallback: 260 }

/**
 * The contextual (right) panel's range. Its minimum is higher than the
 * workspace sidebar's because the panel's month calendar needs the room.
 */
export const CONTEXT_SIDEBAR_WIDTH_RANGE: SidebarWidthRange = {
  min: 240,
  max: 480,
  fallback: 320,
}

export function clampSidebarWidth(range: SidebarWidthRange, width: number): number {
  return Math.min(range.max, Math.max(range.min, Math.round(width)))
}

function sidebarWidthValueSchema(range: SidebarWidthRange) {
  return z
    .number()
    .catch(range.fallback)
    .transform((width) => clampSidebarWidth(range, width))
}

/**
 * The workspace (left) sidebar's width in CSS pixels. Desktop-only. A
 * non-number degrades to the default; an out-of-range number clamps instead
 * of resetting, so a near-miss hand-edit keeps its intent.
 */
export const sidebarWidthSchema = sidebarWidthValueSchema(SIDEBAR_WIDTH_RANGE)

export const contextSidebarWidthSchema = sidebarWidthValueSchema(CONTEXT_SIDEBAR_WIDTH_RANGE)

export const themePreferenceSchema = z.enum(['system', 'light', 'dark']).catch('system')

export type ThemePreference = z.infer<typeof themePreferenceSchema>

export const TIME_FORMATS = ['12h', '24h'] as const

/**
 * How times of day are displayed: `12h` renders `8:22pm`, `24h` renders
 * `20:22`. Display-only; stored timestamps and daily-note keys are unaffected.
 */
export const timeFormatSchema = z.enum(TIME_FORMATS).catch('12h')

export type TimeFormat = z.infer<typeof timeFormatSchema>

export const DATE_FORMATS = ['mdy', 'dmy', 'iso'] as const

/**
 * How calendar dates are displayed: `mdy` renders `June 10th, 2026`, `dmy`
 * renders `10th June 2026`, and `iso` renders `2026-06-10`. Display-only;
 * daily-note filenames and stored dates stay ISO `YYYY-MM-DD`.
 */
export const dateFormatSchema = z.enum(DATE_FORMATS).catch('mdy')

export type DateFormat = z.infer<typeof dateFormatSchema>

export const weekStartDaySchema = z.enum(['monday', 'sunday', 'saturday']).catch('monday')

export type WeekStartDay = z.infer<typeof weekStartDaySchema>

const WEEK_START_WEEKDAYS: Record<WeekStartDay, Weekday> = { sunday: 0, monday: 1, saturday: 6 }

export function getWeekStartWeekday(weekStartDay: WeekStartDay): Weekday {
  return WEEK_START_WEEKDAYS[weekStartDay]
}

export function getUserWeekStart(date: string, weekStartDay: WeekStartDay): string {
  return getWeekStart(date, getWeekStartWeekday(weekStartDay))
}

/**
 * Tags pinned as one-click filters on the All Notes screen, in display order.
 * The defaults mirror the original app's built-in filter tabs (book/link/
 * person); the screen offers every other tag through its Custom menu, so an
 * empty list still filters fine. Readers and writers go through
 * `normalizePinnedTags`, so edits store folded, deduplicated, valid tag names
 * and drop any hand-edited entry that can never match a tag.
 */
export const allNotesFilterTagsSchema = z.array(z.string()).catch(['book', 'link', 'person'])

export type AllNotesFilterTags = z.infer<typeof allNotesFilterTagsSchema>

/**
 * Whether All Notes lists pinned notes before the others. `auto` lists them
 * first on mobile only.
 */
export const allNotesPinnedFirstSchema = z.enum(['auto', 'on', 'off']).catch('auto')

export type AllNotesPinnedFirst = z.infer<typeof allNotesPinnedFirstSchema>

export function resolveAllNotesPinnedFirst(
  setting: AllNotesPinnedFirst,
  platform: AppPlatform,
): boolean {
  return setting === 'auto' ? isMobilePlatform(platform) : setting === 'on'
}

/**
 * The All Notes order. An unknown value (a key from a newer build) reads as
 * the default.
 */
export const allNotesSortSchema = z
  .object({ key: z.enum(NOTE_LIST_SORT_KEYS), direction: z.enum(SORT_DIRECTIONS) })
  .catch({ ...DEFAULT_NOTE_LIST_SORT })

export type AllNotesSort = z.infer<typeof allNotesSortSchema>

/**
 * The wiki's languages, source first (see `wiki/languages.ts`): English in
 * `wiki/` and Simplified Chinese in `wiki-cn/` by default. Global across
 * graphs. Invalid or overlapping entries are dropped and an empty list reads
 * as the default, so every reader can rely on a usable, non-empty list.
 */
export const wikiLanguagesSchema = z
  .array(z.unknown())
  .catch([])
  .transform((entries) => normalizeWikiLanguages(entries))

/** The Wiki screen's order. An unknown value reads as the default (title, A–Z). */
export const wikiSortSchema = z
  .object({ key: z.enum(WIKI_SORT_KEYS), direction: z.enum(SORT_DIRECTIONS) })
  .catch({ ...DEFAULT_WIKI_SORT })

/** Group the Wiki screen by topic folder (on) or list every entry flat. Flat by default. */
export const wikiGroupByTopicSchema = z.boolean().catch(false)

/** Topic folders folded on the Wiki screen's grouped view. */
export const wikiFoldedTopicsSchema = z.array(z.string()).catch([])

/**
 * How claim trust from the harness's report shows while reading a wiki
 * article: a mark after each claim to check, marks in the margin, only on demand, or
 * off. Inline by default.
 */
export const wikiTrustDisplaySchema = z.enum(WIKI_TRUST_DISPLAYS).catch('inline')

/** Where the agent harness writes the wiki trust report, graph-relative. */
export const wikiTrustReportPathSchema = z
  .string()
  .catch(DEFAULT_WIKI_TRUST_REPORT_PATH)
  .transform((path) => normalizeWikiTrustReportPath(path) ?? DEFAULT_WIKI_TRUST_REPORT_PATH)

/** Show the journaling heatmap in the daily sidebar. On by default. */
export const activityHeatmapEnabledSchema = z.boolean().catch(true)

/** Show the status bar (character count) along the editor's bottom. On by default. */
export const statusBarEnabledSchema = z.boolean().catch(true)

/**
 * Attachment types offered as one-click filters on the All Notes screen, after
 * the pinned tags: all four by default. Stored entries are normalized to the
 * fixed {@link NOTE_ATTACHMENT_TYPES} order, and an unknown entry (a type from
 * a newer build) is dropped rather than resetting the list.
 */
export const allNotesFilterAttachmentsSchema = z
  .array(z.unknown())
  .transform((values) => NOTE_ATTACHMENT_TYPES.filter((type) => values.includes(type)))
  .catch([...NOTE_ATTACHMENT_TYPES])

export type AllNotesFilterAttachments = z.infer<typeof allNotesFilterAttachmentsSchema>

/**
 * Whether semantic search is on. Off by default because turning it on
 * downloads the embedding model, and that first network fetch is the user's
 * call (Plan 09).
 */
export const semanticSearchEnabledSchema = z.boolean().catch(false)

/**
 * Whether new eligible images and PDFs under `assets/` are described by the
 * configured AI provider into a managed `.reflect.md` description (Plan 20).
 * Only new assets referenced by public notes qualify; existing assets go
 * through the Settings backfill action instead.
 */
export const describeAssetsSchema = z.boolean().catch(true)

/** Which engine writes a note's AI summary (see {@link aiSummariesSchema}). */
export const AI_SUMMARY_MODES = ['local', 'cloud', 'off'] as const
export type AiSummaryMode = (typeof AI_SUMMARY_MODES)[number]

/**
 * AI note summaries — the All Notes row preview of a long note, written into
 * its `aiSummary` frontmatter. `local` (the default) uses an attested
 * on-device model only; `cloud` sends public notes to a cloud provider once
 * the user agrees; `off` keeps the plain snippet. Earlier builds'
 * `local-and-cloud` reads as `cloud`.
 */
export const aiSummariesSchema = z
  .enum([...AI_SUMMARY_MODES, 'local-and-cloud'])
  .transform((mode) => (mode === 'local-and-cloud' ? 'cloud' : mode))
  .catch('local')

/**
 * A configured provider entry and a model within it, for AI summaries. As
 * `aiSummariesLocalModel` and `aiSummariesCloudModel` it is the model each
 * mode uses, where `null` picks one: in `local` mode the default entry, then
 * the first, that runs on this Mac; in `cloud` mode the default provider's
 * small model. As `aiSummariesCloudConsent` it is the cloud entry and model
 * the user agreed to send public notes to: a cloud pass sends only while it
 * would use exactly these, and otherwise asks, naming them. Earlier builds'
 * go-ahead, `aiSummariesCloudConfirmed`, names no model: this build never
 * reads it and never sets it.
 */
export const aiSummariesModelSchema = z
  .object({
    configId: z.string().min(1),
    modelId: z.string().min(1),
  })
  .nullable()
  .catch(null)

/** A summary model choice: a configured provider entry and a model within it. */
export type AiSummariesModel = NonNullable<z.infer<typeof aiSummariesModelSchema>>

/** Whether two summary model choices name the same entry and model; `null` matches nothing. */
export function sameSummariesModel(
  left: AiSummariesModel | null,
  right: AiSummariesModel | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.configId === right.configId &&
    left.modelId === right.modelId
  )
}

/**
 * Whether audio-memo transcripts get a best-effort AI formatting pass before
 * they are written as Markdown. Off keeps the provider's raw body; title
 * generation stays on either way.
 */
export const transcriptionFormatSchema = z.boolean().catch(true)

/**
 * Maximum stored transcription hint. `whisper-1` (the OpenAI fallback model)
 * reads only the last 224 prompt tokens, so a longer hint would be cut from
 * the front.
 */
export const TRANSCRIPTION_PROMPT_MAX_LENGTH = 500

export function normalizeTranscriptionPrompt(value: string): string {
  return value.trim().slice(0, TRANSCRIPTION_PROMPT_MAX_LENGTH)
}

/**
 * Free-text context for audio-memo transcription (for example names the
 * provider tends to misspell). Sent verbatim with every segment as the
 * provider's prompt (OpenAI) or appended to the instruction (Gemini); the
 * on-device model takes it as its initial prompt. Empty (the default) sends
 * nothing.
 */
export const transcriptionPromptSchema = z
  .string()
  .catch('')
  .transform(normalizeTranscriptionPrompt)

export function normalizeQuickNoteParent(value: string): string {
  return value.replaceAll(/\s+/g, ' ').trim().slice(0, TEXT_CAPTURE_PARENT_MAX_LENGTH)
}

/**
 * The top-level daily-note bullet that quick notes from Siri, Shortcuts, and
 * the Action button nest under, as the user typed it (`Inbox` or
 * `[[Inbox]]`). Empty appends them at the end of the note. Mobile-only.
 */
export const quickNoteParentSchema = z.string().catch('').transform(normalizeQuickNoteParent)

/**
 * Which engine transcribes audio memos: the configured cloud provider (the
 * default) or the on-device model (macOS only), which keeps the
 * recording on this device and downloads its model once from Settings.
 */
export const transcriptionEngineSchema = z.enum(['cloud', 'local']).catch('cloud')

export type TranscriptionEngine = z.infer<typeof transcriptionEngineSchema>

/** The on-device model; choosing another one downloads it on demand. */
export const localTranscriptionModelSchema = z
  .enum(LOCAL_TRANSCRIPTION_MODEL_IDS)
  .catch(DEFAULT_LOCAL_TRANSCRIPTION_MODEL)

/** Canonicalize a spoken-language choice: an ISO 639-1/2/3 code, or empty. */
export function normalizeTranscriptionLanguage(value: string): string {
  const code = value.trim().toLowerCase()
  return /^[a-z]{2,3}$/.test(code) ? code : ''
}

/** Canonicalize spoken-language choices: valid ISO 639 codes, each once, in order. */
export function normalizeTranscriptionLanguages(entries: readonly unknown[]): string[] {
  const codes = entries
    .map((entry) => (typeof entry === 'string' ? normalizeTranscriptionLanguage(entry) : ''))
    .filter((code) => code !== '')
  return [...new Set(codes)]
}

/**
 * The languages spoken in audio memos and recordings, as ISO 639 codes. None
 * (the default) detects any language; one is always used; several limit
 * detection to themselves, except on OpenAI, which takes only one.
 */
export const transcriptionLanguagesSchema = z
  .array(z.unknown())
  .catch([])
  .transform((entries) => normalizeTranscriptionLanguages(entries))

/**
 * Whether the recorder (macOS 14.2+) shows its item in the menu bar,
 * where a recording is started and stopped while another app has focus.
 */
export const recordingMenuBarSchema = z.boolean().catch(true)

/** The global shortcut that starts and stops a recording. */
export const DEFAULT_RECORDING_SHORTCUT = 'Control+Option+Command+M'

/**
 * The recording shortcut, an accelerator the OS registers globally
 * (validated natively when applied). Empty turns the shortcut off.
 */
export const recordingShortcutSchema = z
  .string()
  .catch(DEFAULT_RECORDING_SHORTCUT)
  .transform((value) => value.trim())

/**
 * Absolute folder that transcribed recordings are archived to as
 * m4a. Empty (the default) keeps them in the app's data folder.
 */
export const recordingsFolderSchema = z
  .string()
  .catch('')
  .transform((value) => {
    const folder = value.trim()
    return folder.startsWith('/') ? folder : ''
  })

/**
 * Whether the user has finished the mobile onboarding choice between iCloud
 * Drive and this device (Plan 19, step 6). Mobile-only.
 */
export const mobileOnboardedSchema = z.boolean().catch(false)

/**
 * Which storage root the mobile graph lives in (Plan 21): the iCloud Drive
 * container or the app-sandbox Documents directory (also the home of
 * GitHub-cloned graphs). Defaults to `'local'` so installs onboarded before
 * this key existed keep their root. Only the kind is persisted, because
 * container paths change across restore and update. Mobile-only.
 */
export const mobileStorageKindSchema = z.enum(['icloud', 'local']).catch('local')

/**
 * The name of the open iCloud graph (a container `Documents/` subdirectory).
 * A name, never a path, because container paths change across restore and
 * update. Empty means "not chosen yet": launch falls back to the first graph
 * in the container. Read only when `mobileStorage` is `'icloud'`.
 */
export const mobileGraphNameSchema = z.string().catch('')

export const autoInstallUpdatesSchema = z.boolean().catch(true)

/**
 * Whether the Apple Contacts integration is on. Turning it on triggers the OS
 * permission prompt. Lookups are live `CNContactStore` queries; nothing is
 * mirrored into the index and nothing leaves the device.
 */
export const contactsEnabledSchema = z.boolean().catch(false)

/**
 * Whether the Apple Calendar integration is on. Turning it on triggers the
 * macOS permission prompt. Access is read-only and local (EventKit); see
 * docs/porting/calendar-meetings-integration.md.
 */
export const calendarEnabledSchema = z.boolean().catch(false)

/**
 * EventKit identifiers of the calendars whose events appear beside the daily
 * note. Empty shows nothing. The Rust side skips identifiers it cannot
 * resolve, so ids of removed accounts are harmless.
 */
export const calendarIdsSchema = z.array(z.string()).catch([])

export type CalendarIds = z.infer<typeof calendarIdsSchema>

/**
 * The preset palette for a graph's identity color. Named ids instead of raw
 * hex, so the UI can map each id to values that read well in light and dark.
 */
export const graphColorSchema = z.enum([
  'indigo',
  'blue',
  'teal',
  'green',
  'amber',
  'orange',
  'red',
  'pink',
  'purple',
])

export type GraphColor = z.infer<typeof graphColorSchema>

export const GRAPH_COLOR_IDS = graphColorSchema.options

export type GraphColors = Record<string, GraphColor>

/**
 * Identity colors per graph, keyed by the graph's absolute root path. An
 * absent key means the app accent. Entries for forgotten graphs stay, so
 * re-opening a graph restores its color. A corrupt entry is dropped while the
 * rest load.
 */
export const graphColorsSchema = z
  .record(z.string(), z.unknown())
  .catch({})
  .transform((entries) => {
    const colors: GraphColors = {}
    for (const [root, value] of Object.entries(entries)) {
      const parsed = graphColorSchema.safeParse(value)
      if (parsed.success) {
        colors[root] = parsed.data
      }
    }
    return colors
  })

/*
 * `localOnlyFolders`, `backupMaxFileMiB`, and `acceptedHistoryRoots` are
 * deliberately absent: Rust owns them (`fs/local_only.rs`,
 * `git/max_file_size.rs`, `git/history_roots.rs`), and `settings_save` keeps
 * the copy on disk whatever this document holds.
 */

/**
 * The AI providers Reflect calls directly with the user's own keys (BYOK, no
 * Reflect-hosted proxy).
 */
export const aiProviderIdSchema = z.enum([
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'openai-compatible',
  'chatgpt',
])

export type AiProviderId = z.infer<typeof aiProviderIdSchema>

export type ApiKeyAiProviderId = Exclude<AiProviderId, 'chatgpt'>

export type HostedAiProviderId = Exclude<AiProviderId, 'openai-compatible' | 'chatgpt'>

export const openAiCompatibleBaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine(isHttpBaseUrl)
  .transform(normalizeOpenAICompatibleBaseUrl)

/**
 * One configured AI provider: the provider, its default model id, and a key
 * hint. The API key itself lives in the OS keychain (addressed by `id` — see
 * `aiKeySecretName`) and **never** in this document; `keyHint` keeps only the
 * key's trailing characters so the settings UI can identify it. Which entry
 * is the app-wide default is a sibling scalar (`defaultAiProviderId`), not a
 * per-entry flag, so "at most one default" holds by construction.
 * OpenAI-compatible entries additionally carry their API base URL, because it
 * is user configuration rather than a fixed catalog endpoint, plus the
 * optional on-device attestation, context window and image capability.
 */
const aiProviderConfigBaseSchema = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
  keyHint: z.string().catch(''),
})

const openAiProviderConfigSchema = aiProviderConfigBaseSchema.extend({
  provider: z.literal('openai'),
})

const anthropicProviderConfigSchema = aiProviderConfigBaseSchema.extend({
  provider: z.literal('anthropic'),
})

const googleProviderConfigSchema = aiProviderConfigBaseSchema.extend({
  provider: z.literal('google'),
})

const openRouterProviderConfigSchema = aiProviderConfigBaseSchema.extend({
  provider: z.literal('openrouter'),
})

/**
 * The user's statement that an OpenAI-compatible entry runs its model on this
 * Mac. It names the exact endpoint and model it was given for and counts only
 * while both still match the resolved config (`resolveOnDeviceTarget` in
 * `privacy/on-device.ts`), so it never carries over to another model.
 */
export const onDeviceAttestationSchema = z.object({
  baseUrl: openAiCompatibleBaseUrlSchema,
  model: z.string().min(1),
  /** The server the user confirmed; older attestations must identify it before private access. */
  server: z.enum(['ollama', 'openai-compatible']).optional(),
})

/** The local inference server explicitly confirmed by the user. */
export type OnDeviceServerKind = NonNullable<z.infer<typeof onDeviceAttestationSchema>['server']>

export type OnDeviceAttestation = z.infer<typeof onDeviceAttestationSchema>

/** The smallest context window, in tokens, an OpenAI-compatible entry may declare. */
export const MIN_CONTEXT_WINDOW = 2048

const openAiCompatibleProviderConfigSchema = aiProviderConfigBaseSchema.extend({
  provider: z.literal('openai-compatible'),
  baseUrl: openAiCompatibleBaseUrlSchema,
  /** The on-device attestation; absent, null and malformed all mean "not attested". */
  onDevice: onDeviceAttestationSchema.nullable().catch(null).optional(),
  /**
   * The context window the server runs the model with, when the user set
   * one. A malformed value is dropped rather than the whole entry, whose
   * keychain key would otherwise be orphaned.
   */
  contextWindow: z.number().int().min(MIN_CONTEXT_WINDOW).optional().catch(undefined),
  /** Whether the model accepts image input; absent or malformed means no. */
  supportsImages: z.boolean().catch(false).optional(),
})

export type OpenAiCompatibleProviderConfig = z.infer<typeof openAiCompatibleProviderConfigSchema>

export const chatGptModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
})

export type ChatGptModel = z.infer<typeof chatGptModelSchema>

/**
 * An entry that uses the user's ChatGPT plan. Its tokens live in the keychain
 * (owned by the Rust core), so `keyHint` stays empty. `accountLabel` is for
 * display only. `models` is the account's model list from the last
 * successful fetch.
 */
const chatGptProviderConfigSchema = aiProviderConfigBaseSchema.extend({
  provider: z.literal('chatgpt'),
  accountLabel: z.string().catch(''),
  models: z.array(chatGptModelSchema).catch([]),
})

export type ChatGptProviderConfig = z.infer<typeof chatGptProviderConfigSchema>

export const aiProviderConfigSchema = z.discriminatedUnion('provider', [
  openAiProviderConfigSchema,
  anthropicProviderConfigSchema,
  googleProviderConfigSchema,
  openRouterProviderConfigSchema,
  openAiCompatibleProviderConfigSchema,
  chatGptProviderConfigSchema,
])

export type AiProviderConfig = z.infer<typeof aiProviderConfigSchema>

export type HostedAiProviderConfig = Extract<AiProviderConfig, { provider: HostedAiProviderId }>

/**
 * The Ollama model that reads a note's podcast script aloud, by name. `null`
 * (the default) is automatic: the first speech model installed in the Ollama
 * server that runs the script model. It is a name, kept apart from
 * `aiProviders` on purpose: an entry there is offered as a chat model, and
 * features with no model chosen take the first on-device entry, so a speech
 * model listed there could end up writing summaries.
 */
export const podcastSpeechModelSchema = z.string().trim().min(1).nullable().catch(null)

/**
 * The speech model the user agreed to send note scripts to: the Ollama
 * endpoint and the model, as the question named them. A job voices only with
 * exactly these, and otherwise asks again. `null` until the first go-ahead.
 */
export const podcastSpeechConsentSchema = z
  .object({ baseUrl: z.string().min(1), model: z.string().min(1) })
  .nullable()
  .catch(null)

export type PodcastSpeechConsent = z.infer<typeof podcastSpeechConsentSchema>

/** How long unplayed podcast audio is kept when nothing was chosen. */
export const DEFAULT_PODCAST_RETENTION_DAYS = 14

/**
 * Days a note's podcast audio is kept after it was last played, before it is
 * deleted to save space. A note marked `podcast: true` keeps its audio.
 */
export const podcastRetentionDaysSchema = z
  .number()
  .int()
  .min(1)
  .max(365)
  .catch(DEFAULT_PODCAST_RETENTION_DAYS)

/**
 * The `aiProviders` entry AI features use by default. A dangling or null id
 * is legal (hand-edits, removed entries); `defaultAiProvider` falls back to
 * the first entry.
 */
export const defaultAiProviderIdSchema = z.string().nullable().catch(null)

/**
 * The model the chat last used: an `aiProviders` entry plus a model id within
 * it. Null means the default entry and its configured model. A dangling
 * reference is legal (the entry may be removed); `resolveChatModel` falls back
 * to the default entry.
 */
export const chatModelSelectionSchema = z
  .object({
    configId: z.string().min(1),
    modelId: z.string().min(1),
  })
  .nullable()
  .catch(null)

export type ChatModelSelection = NonNullable<z.infer<typeof chatModelSelectionSchema>>

export const CHAT_SYSTEM_PROMPT_MAX_LENGTH = 20_000

export function normalizeChatSystemPrompt(value: string): string {
  return value.trim().slice(0, CHAT_SYSTEM_PROMPT_MAX_LENGTH)
}

/**
 * Extra instructions appended after Reflect's built-in grounding and privacy
 * rules in every AI chat system prompt. Oversized hand-edited values are
 * truncated so the prompt cannot fill the model's context window on its own.
 */
export const chatSystemPromptSchema = z.string().catch('').transform(normalizeChatSystemPrompt)

export const chatGptPlanNoticeShownSchema = z.boolean().catch(false)

/**
 * The configured AI providers. A corrupt entry is dropped while the rest
 * load, so one bad hand-edit cannot wipe every provider.
 */
export const aiProvidersSchema = z
  .array(z.unknown())
  .catch([])
  .transform((entries) => {
    return entries.flatMap((entry) => {
      const parsed = aiProviderConfigSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
  })

/**
 * Where an AI selection prompt's accepted result lands: `replace` swaps the
 * selection; `append` inserts the result after the selection's block.
 */
export const aiPromptModeSchema = z.enum(['replace', 'append']).catch('replace')

export type AiPromptMode = z.infer<typeof aiPromptModeSchema>

/**
 * One saved AI selection prompt. The body may reference the selection with
 * `{{selectedText}}` (old Reflect's syntax, so Reflect Classic prompts port
 * over verbatim); a body without the placeholder gets the selection appended.
 */
export const aiPromptSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  body: z.string().min(1),
  mode: aiPromptModeSchema,
})

export type AiPrompt = z.infer<typeof aiPromptSchema>

/**
 * The user's saved AI selection prompts. Global across graphs, because
 * prompts are workflow, not note content. A corrupt entry is dropped while
 * the rest load.
 */
export const aiPromptsSchema = z
  .array(z.unknown())
  .catch([])
  .transform((entries) => {
    return entries.flatMap((entry) => {
      const parsed = aiPromptSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
  })

/**
 * Seed `transcriptionLanguages` from the legacy `transcriptionLanguage`, which
 * stays for older builds; see docs/contributing/adding-a-setting.md.
 */
function upgradeLegacyTranscriptionLanguage(input: unknown): unknown {
  if (
    typeof input !== 'object' ||
    input === null ||
    'transcriptionLanguages' in input ||
    !('transcriptionLanguage' in input)
  ) {
    return input
  }
  return { ...input, transcriptionLanguages: [input.transcriptionLanguage] }
}

/** Read a document earlier builds wrote into the current shape, one step per change. */
function upgradeLegacySettings(input: unknown): unknown {
  return upgradeLegacyTranscriptionLanguage(input)
}

const settingsObjectSchema = z.looseObject({
  editorMarkdownSyntax: editorMarkdownSyntaxSchema,
  editorSpellCheck: editorSpellCheckSchema,
  editorDefaultBullet: editorDefaultBulletSchema,
  editorBulletAfterHeading: editorBulletAfterHeadingSchema,
  editorSmoothCaretAnimation: editorSmoothCaretAnimationSchema,
  editorSelectionAiButton: editorSelectionAiButtonSchema,
  editorTextSize: editorTextSizeSchema,
  editorFullWidth: editorFullWidthSchema,
  sidebarWidth: sidebarWidthSchema,
  contextSidebarWidth: contextSidebarWidthSchema,
  semanticSearchEnabled: semanticSearchEnabledSchema,
  autoInstallUpdates: autoInstallUpdatesSchema,
  describeAssets: describeAssetsSchema,
  aiSummaries: aiSummariesSchema,
  /**
   * Earlier builds' cloud go-ahead, kept as they wrote it (`false` on a new
   * document) and never read here. Its presence tells their settings upgrade
   * this document is not one of theirs, which would otherwise move a saved
   * `local` to `cloud`.
   */
  aiSummariesCloudConfirmed: z.boolean().catch(false),
  aiSummariesLocalModel: aiSummariesModelSchema,
  aiSummariesCloudModel: aiSummariesModelSchema,
  aiSummariesCloudConsent: aiSummariesModelSchema,
  /** Explicit local vision provider; null retains public-attachment descriptions via the default provider. */
  localOcrProviderId: z.string().nullable().catch(null),
  /**
   * The on-device model that writes a note's podcast script; `null` picks the
   * default entry, then the first, that runs on this Mac.
   */
  podcastScriptModel: aiSummariesModelSchema,
  podcastSpeechModel: podcastSpeechModelSchema,
  podcastSpeechConsent: podcastSpeechConsentSchema,
  podcastRetentionDays: podcastRetentionDaysSchema,
  transcriptionFormat: transcriptionFormatSchema,
  transcriptionPrompt: transcriptionPromptSchema,
  transcriptionEngine: transcriptionEngineSchema,
  localTranscriptionModel: localTranscriptionModelSchema,
  transcriptionLanguages: transcriptionLanguagesSchema,
  recordingMenuBar: recordingMenuBarSchema,
  recordingShortcut: recordingShortcutSchema,
  recordingsFolder: recordingsFolderSchema,
  quickNoteParent: quickNoteParentSchema,
  contactsEnabled: contactsEnabledSchema,
  mobileOnboarded: mobileOnboardedSchema,
  mobileStorage: mobileStorageKindSchema,
  mobileGraphName: mobileGraphNameSchema,
  theme: themePreferenceSchema,
  timeFormat: timeFormatSchema,
  dateFormat: dateFormatSchema,
  weekStartDay: weekStartDaySchema,
  allNotesFilterTags: allNotesFilterTagsSchema,
  allNotesPinnedFirst: allNotesPinnedFirstSchema,
  allNotesFilterAttachments: allNotesFilterAttachmentsSchema,
  allNotesSort: allNotesSortSchema,
  wikiLanguages: wikiLanguagesSchema,
  wikiSort: wikiSortSchema,
  wikiGroupByTopic: wikiGroupByTopicSchema,
  wikiFoldedTopics: wikiFoldedTopicsSchema,
  wikiTrustDisplay: wikiTrustDisplaySchema,
  wikiTrustReportPath: wikiTrustReportPathSchema,
  activityHeatmapEnabled: activityHeatmapEnabledSchema,
  statusBarEnabled: statusBarEnabledSchema,
  calendarEnabled: calendarEnabledSchema,
  calendarIds: calendarIdsSchema,
  graphColors: graphColorsSchema,
  aiProviders: aiProvidersSchema,
  defaultAiProviderId: defaultAiProviderIdSchema,
  chatModelSelection: chatModelSelectionSchema,
  chatSystemPrompt: chatSystemPromptSchema,
  aiPrompts: aiPromptsSchema,
  chatgptPlanNoticeShown: chatGptPlanNoticeShownSchema,
})

export const settingsSchema = z.preprocess(upgradeLegacySettings, settingsObjectSchema)

export type Settings = z.infer<typeof settingsSchema>

export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({})
