import type { AiCredentialService } from '../ai/ai-credential-service.ts'
import { base64ByteLength, base64ToUtf8, sha256Hex } from '@reflect/utils'
import type { AiProviderConfigService } from '../ai/ai-provider-config-service.ts'
import {
  isAssetDescriptionRejected,
  type AssetDescriberService,
} from '../ai/asset-describer-service.ts'
import type { LanguageModelService } from '../ai/language-model-service.ts'
import type { OnDeviceModelService } from '../ai/on-device-model-service.ts'
import type {
  BackgroundReconciler,
  BackgroundReconcilerFactory,
} from '../reconcile/background-reconciler.ts'
import type { ActivityPort } from '../ports/activity-port.ts'
import type { ClockService } from '../ports/clock-service.ts'
import type { GraphSession, GraphSessionSource } from '../graph/graph-session.ts'
import type { LoggerService } from '../ports/logger-service.ts'
import type { ProgressPort } from '../ports/progress-port.ts'
import { isSilentStop, type ReconcileStop } from '../reconcile/reconcile.ts'
import { errorMessage, isAppError, toAppError } from '../errors.ts'
import type { AssetStoreService } from '../graph/asset-store-service.ts'
import type { NoteFileService, WritableNoteFileService } from '../graph/note-file-service.ts'
import { ASSETS_DIR, descriptionPathFor, isNotePath } from '../graph/paths.ts'
import type { FileMeta } from '../graph/schemas.ts'
import type { DatabaseService } from '../indexing/database-service.ts'
import type { IndexLifecycleService } from '../indexing/index-lifecycle-service.ts'
import type { Unlisten } from '../unlisten.ts'
import { parseNote } from '../markdown/extract.ts'
import type { AiProviderConfig } from '../settings/schema.ts'
import type { SettingsService } from '../settings/settings-service.ts'
import {
  assetTypeFor,
  buildDescriptionSource,
  isEligibleAssetPath,
  localOcrAssetTypeFor,
  readManagedDescription,
  type ManagedDescription,
} from './asset-description-helpers.ts'
import type {
  ReconcileAssetDescriptionsInput,
  ReconcileAssetDescriptionsOutcome,
} from './asset-description-types.ts'
import {
  createAssetOcrMaintenanceService,
  type AssetOcrMaintenanceService,
  type AssetOcrMaintenanceSession,
} from './asset-ocr-maintenance-service.ts'
import type { AssetPrivacyService } from './asset-privacy-service.ts'
import { createLocalAssetOcrService, type LocalAssetOcrService } from './local-asset-ocr-service.ts'
import { returnNull } from '@ocavue/utils'

/**
 * Largest source sent to a provider. Bigger assets are skipped.
 */
const MAX_ASSET_BYTES = 20 * 1024 * 1024

type AssetSkipReason =
  | 'up-to-date'
  | 'unreferenced'
  | 'private'
  | 'user-authored'
  | 'changed'
  | 'oversize'
  | 'gone'

/**
 * Per-asset result. `stop` ends the whole pass, everything else is a tally.
 */
type AssetStep =
  | { kind: 'described' }
  | { kind: 'skipped'; reason: AssetSkipReason }
  | { kind: 'refused' }
  | { kind: 'stop'; stopped: ReconcileStop }

interface AssetTally {
  described: number
  skippedUpToDate: number
  skippedUnreferenced: number
  skippedPrivate: number
  skippedUserAuthored: number
  skippedChanged: number
  skippedOversize: number
  refused: number
}

/**
 * `gone` (the asset vanished since it was observed, or an ineligible path
 * slipped in) counts as unreferenced: nothing was read, hashed, or sent.
 */
const SKIP_COUNTER: Readonly<Record<AssetSkipReason, keyof AssetTally>> = {
  'up-to-date': 'skippedUpToDate',
  unreferenced: 'skippedUnreferenced',
  gone: 'skippedUnreferenced',
  private: 'skippedPrivate',
  'user-authored': 'skippedUserAuthored',
  changed: 'skippedChanged',
  oversize: 'skippedOversize',
}

interface AssetContext {
  config: AiProviderConfig
  apiKey: string
  generation: number
  isStale: () => boolean
  /**
   * `assets/` file stats, for the size cap before a read.
   */
  statByPath: Map<string, FileMeta>
}

const STALE: ReconcileStop = { reason: 'stale', message: 'the graph session ended mid-pass' }

function basename(path: string): string {
  return path.split('/').pop() ?? path
}

interface AssetCandidates {
  paths: string[]
  /**
   * The `assets/` listing when the mode already fetched it (backfill), else null.
   */
  listing: FileMeta[] | null
}

/**
 * The automatic asset-description lifecycle for one graph session, built on
 * `BackgroundReconcilerFactory`.
 *
 * Triggers fire off `IndexLifecycleService.onApplied`, not the raw watcher
 * stream, so the privacy gate reads a settled index and cannot race the
 * indexing of a just-written private note. It describes new eligible assets
 * only. {@link AssetDescriptionService.backfillVisibly} handles existing ones.
 * A transient (auth/network) stop keeps the dirty set so the next trigger
 * retries. A clean pass clears it.
 *
 * With an on-device OCR model selected (`localOcrProviderId`), the same loop
 * recognizes text into the device-only OCR cache instead, over every visible
 * image and PDF (local-only folders included). The selection and the provider
 * configuration are read at the start of every pass; a pass whose selection
 * changes underneath it stops and keeps its batch for the next pass.
 */
export interface AssetDescriptionSession {
  /**
   * Attach the triggers (index-applied, focus, online). No launch backfill.
   */
  start(): void
  /**
   * Request a pass. Coalesces while one runs (at most one follow-up).
   */
  schedule(): void
  /**
   * Tear down triggers and abort an in-flight pass at its next gate.
   */
  dispose(): void
}

export interface AssetDescriptionSessionOptions {
  generation: number
  /**
   * The open graph's index generation, or `null` when its index failed to open.
   */
  indexGeneration: number | null
}

/**
 * Asset descriptions (Plan 20). For each eligible image/PDF under `assets/`
 * that is safely associated with public notes, generate a managed markdown
 * description file (`<asset>.reflect.md`) holding an AI description + OCR,
 * then fold the new text into the referencing notes' search rows. With an
 * on-device vision model selected, recognize the text of every referenced
 * image and PDF into the device-only OCR cache instead, and keep that cache
 * in step with its sources.
 *
 * Privacy is a hard block: an asset referenced by any private note is never
 * sent.
 */
export interface AssetDescriptionService {
  /**
   * Idempotent: a managed description whose source hash still matches is
   * skipped. Never throws. Auth and network failures stop the pass, and the
   * next trigger re-runs it. The caller serializes passes. The default
   * provider and its key are read at the start of every pass, so a provider
   * added in Settings mid-session takes effect on the next pass.
   *
   * A description is written over exactly the bytes the user-authored check
   * saw: created while no file exists, or replacing only the managed
   * description that was read. A file that appeared or changed during the
   * provider call is kept and the asset skipped as `changed`.
   *
   * With `localOcrProviderId` set the pass is the device-only local OCR
   * instead (`LocalAssetOcrService`), with the same outcome shape.
   */
  reconcile(input: ReconcileAssetDescriptionsInput): Promise<ReconcileAssetDescriptionsOutcome>
  /**
   * `dispose()` on the returned session is terminal.
   */
  openSession(options: AssetDescriptionSessionOptions): AssetDescriptionSession
  /**
   * Build the local OCR maintenance lifecycle for one graph session: it checks
   * cached OCR against its sources on open, on wake and on attachment changes,
   * invalidates what no longer matches, and re-indexes the referencing notes.
   * It generates nothing, so it runs even while automatic descriptions are
   * off. `dispose()` is terminal.
   */
  openOcrMaintenance(options: AssetDescriptionSessionOptions): AssetOcrMaintenanceSession
  /**
   * Describe every existing eligible asset with user-visible status (Plan 20):
   * the explicit backfill behind the Settings button + cost warning. Unlike the
   * automatic path it enumerates all of `assets/`, but obeys the same privacy and
   * idempotency rules — already-described assets are skipped, and private or
   * unreferenced ones are never sent. With an on-device OCR model selected it
   * recognizes every referenced image and PDF locally instead. Pinned to the
   * open graph; coalesces while a run for that graph is in flight. Without an
   * open graph it stops at once with a `noGraph` stop and no operation.
   */
  backfillVisibly(): Promise<ReconcileAssetDescriptionsOutcome>
  /**
   * Fires after a pass re-indexed the notes referencing the assets it
   * described (or whose local OCR it invalidated), even when that re-index
   * failed partway. The re-index writes search rows directly (not via the
   * watcher), so holders of index-backed caches refresh off this.
   */
  onDescriptionsIndexed(listener: () => void): Unlisten
}

export interface AssetDescriptionServiceDeps {
  readonly assetStore: AssetStoreService
  readonly noteFile: WritableNoteFileService
  readonly database: DatabaseService
  readonly assetPrivacy: AssetPrivacyService
  readonly assetDescriber: AssetDescriberService
  readonly aiProviderConfig: AiProviderConfigService
  readonly aiCredentials: AiCredentialService
  readonly onDeviceModels: OnDeviceModelService
  readonly languageModel: LanguageModelService
  readonly settings: SettingsService
  readonly clock: ClockService
  readonly reconcilers: BackgroundReconcilerFactory
  readonly indexLifecycle: IndexLifecycleService
  readonly activity: ActivityPort
  readonly progress: ProgressPort
  readonly graphSession: GraphSessionSource
  readonly logger: LoggerService
}

/**
 * What a pass describes with: the local OCR selection and, as a key, the
 * whole provider configuration it was read with.
 */
interface DescriptionChoice {
  readonly localOcrProviderId: string | null
  readonly key: string
}

interface AssetDescriptionSessionDeps {
  readonly noteFile: NoteFileService
  readonly indexLifecycle: IndexLifecycleService
  readonly reconcilers: BackgroundReconcilerFactory
  readonly aiProviderConfig: AiProviderConfigService
  readonly settings: SettingsService
  readonly logger: LoggerService
  readonly reconcile: (
    input: ReconcileAssetDescriptionsInput,
  ) => Promise<ReconcileAssetDescriptionsOutcome>
  readonly emitDescriptionsIndexed: () => void
}

class AssetDescriptionSessionImpl implements AssetDescriptionSession {
  readonly #deps: AssetDescriptionSessionDeps
  readonly #options: AssetDescriptionSessionOptions
  readonly #loop: BackgroundReconciler
  /**
   * Eligible assets observed changed and not yet successfully reconciled.
   */
  readonly #dirty = new Set<string>()
  /**
   * Assets described by a pass whose notes are not yet re-indexed: a failed
   * re-index is retried by the next pass, even one that describes nothing.
   */
  readonly #pendingReindex = new Set<string>()
  #started = false
  /**
   * Last logged stop message — retries must not re-log it.
   */
  #loggedStop: string | null = null

  constructor(deps: AssetDescriptionSessionDeps, options: AssetDescriptionSessionOptions) {
    this.#deps = deps
    this.#options = options
    this.#loop = deps.reconcilers.create({ pass: this.#pass })
  }

  start(): void {
    const { indexLifecycle } = this.#deps
    const { indexGeneration } = this.#options
    if (this.#started || this.#loop.isStale()) {
      return
    }
    this.#started = true
    this.#loop.retryOnWake()
    // When this fires, the batch's note rows (privacy flags, `assets`) are
    // already in the index. Note upserts matter too: they may newly
    // reference an asset.
    this.#loop.onDispose(
      indexLifecycle.onApplied((event) => {
        if (event.generation !== indexGeneration || event.changes === null) {
          return // a delayed emit from a previous graph, or a sync pass
        }
        const newAssets: string[] = []
        const changedNotes: string[] = []
        for (const change of event.changes) {
          if (change.kind !== 'upsert') {
            continue
          }
          if (this.#isCandidate(change.path)) {
            newAssets.push(change.path)
          } else if (isNotePath(change.path)) {
            changedNotes.push(change.path)
          }
        }
        if (newAssets.length > 0) {
          this.#markDirty(newAssets)
        }
        if (changedNotes.length > 0) {
          void this.#markAssetsFromNotes(changedNotes)
        }
      }),
    )
  }

  schedule(): void {
    this.#loop.schedule()
  }

  dispose(): void {
    this.#loop.dispose()
  }

  /**
   * The local OCR selection and the provider configuration a pass starts with.
   */
  #choice(): DescriptionChoice {
    const localOcrProviderId = this.#deps.settings.get().localOcrProviderId
    return {
      localOcrProviderId,
      key: JSON.stringify([localOcrProviderId, this.#deps.aiProviderConfig.get()]),
    }
  }

  /**
   * Whether a changed path is something the selected engine reads: any
   * visible image or PDF for local OCR, an eligible `assets/` file otherwise.
   */
  #isCandidate(path: string): boolean {
    return this.#deps.settings.get().localOcrProviderId !== null
      ? localOcrAssetTypeFor(path) !== null
      : isEligibleAssetPath(path)
  }

  #surfaceStop(stopped: ReconcileStop | null): void {
    if (stopped === null) {
      this.#loggedStop = null
      return
    }
    // Background work never toasts. The Settings backfill surfaces errors.
    // Unexpected stops (for example io) are logged once for diagnosis.
    if (isSilentStop(stopped) || this.#loggedStop === stopped.message) {
      return
    }
    this.#loggedStop = stopped.message
    this.#deps.logger.warn(`asset description stopped (${stopped.reason}): ${stopped.message}`)
  }

  /**
   * Returns `'stop'` on a transient or config stop so the loop keeps the
   * batch for the next trigger instead of spinning.
   *
   * The batch leaves the dirty set when the pass takes it, so a change that
   * lands while the pass runs is a fresh entry: a stop or a stale selection
   * puts the batch back without dropping that follow-up, and an asset whose
   * file changed under the pass (`skippedChanged`) is retried at once.
   */
  readonly #pass = async (isStale: () => boolean): Promise<void | 'stop'> => {
    const { indexLifecycle, logger, reconcile, emitDescriptionsIndexed } = this.#deps
    const { generation, indexGeneration } = this.#options
    if (this.#dirty.size === 0) {
      return
    }
    const batch = [...this.#dirty]
    for (const path of batch) {
      this.#dirty.delete(path)
    }
    const restoreBatch = (): void => {
      for (const path of batch) {
        this.#dirty.add(path)
      }
    }
    const choice = this.#choice()
    // A provider or OCR selection changed mid-pass: the rest of the batch must
    // run with the new one, not the configuration this pass started with.
    const passIsStale = (): boolean => isStale() || this.#choice().key !== choice.key
    const outcome = await reconcile({
      generation,
      mode: 'incremental',
      changed: batch,
      localOcrProviderId: choice.localOcrProviderId,
      isStale: passIsStale,
    })
    for (const path of outcome.describedAssetPaths) {
      this.#pendingReindex.add(path)
    }
    this.#surfaceStop(outcome.stopped)
    if (passIsStale()) {
      restoreBatch()
      return 'stop'
    }
    // Runs even on a stop — whatever was described is real. The re-index emits
    // the post-apply signal for the refreshed notes (the embedding sync
    // re-embeds them off it); our own index-applied trigger hears that emit too
    // and re-marks the notes' assets, which the next pass skips as up-to-date —
    // one cheap extra cycle, no loop (a clean pass writes nothing new).
    if (this.#pendingReindex.size > 0 && indexGeneration !== null) {
      const reindexBatch = [...this.#pendingReindex]
      try {
        await indexLifecycle.reindexNotesReferencing(reindexBatch, {
          generation: indexGeneration,
          fileGeneration: generation,
        })
        for (const path of reindexBatch) {
          this.#pendingReindex.delete(path)
        }
      } catch (cause) {
        // The descriptions are written; keep them pending so the next pass
        // re-indexes them, and refresh whatever rows did land.
        logger.warn('asset-description re-index failed:', cause)
        emitDescriptionsIndexed()
        restoreBatch()
        return 'stop'
      }
      // The re-index bypasses the watcher, so index-backed caches need this.
      emitDescriptionsIndexed()
    }
    if (passIsStale()) {
      restoreBatch()
      return 'stop'
    }
    if (outcome.stopped !== null) {
      // A change that landed during the pass is a new trigger: keep looping
      // for it instead of waiting for the next external one.
      const changedWhileRunning = this.#dirty.size > 0
      restoreBatch()
      if (changedWhileRunning) {
        return
      }
      return 'stop' // transient/config stop: keep the batch, wait for the next trigger
    }
    if (outcome.skippedChanged > 0) {
      restoreBatch()
      this.#loop.schedule()
    }
  }

  #markDirty(paths: readonly string[]): void {
    let added = false
    for (const path of paths) {
      if (!this.#dirty.has(path)) {
        this.#dirty.add(path)
        added = true
      }
    }
    if (added) {
      this.#loop.schedule()
    }
  }

  /**
   * A note edit can newly make an existing asset public, so the assets it
   * references get re-marked. Already-described assets pass the hash check.
   */
  async #markAssetsFromNotes(notePaths: readonly string[]): Promise<void> {
    const referenced = new Set<string>()
    for (const notePath of notePaths) {
      if (this.#loop.isStale()) {
        return
      }
      let source: string
      try {
        source = await this.#deps.noteFile.read(notePath, this.#options.generation)
      } catch {
        continue // deleted/unreadable since the change — nothing to re-evaluate
      }
      for (const asset of parseNote({ path: notePath, source }).assets) {
        if (this.#isCandidate(asset.path)) {
          referenced.add(asset.path)
        }
      }
    }
    if (referenced.size > 0 && !this.#loop.isStale()) {
      this.#markDirty([...referenced])
    }
  }
}

class AssetDescriptionServiceImpl implements AssetDescriptionService {
  readonly #deps: AssetDescriptionServiceDeps
  readonly #localOcr: LocalAssetOcrService
  readonly #ocrMaintenance: AssetOcrMaintenanceService
  readonly #indexedListeners = new Set<() => void>()
  #backfillInFlight: {
    generation: number
    promise: Promise<ReconcileAssetDescriptionsOutcome>
  } | null = null

  constructor(deps: AssetDescriptionServiceDeps) {
    this.#deps = deps
    this.#localOcr = createLocalAssetOcrService({
      assetStore: deps.assetStore,
      noteFile: deps.noteFile,
      database: deps.database,
      aiProviderConfig: deps.aiProviderConfig,
      aiCredentials: deps.aiCredentials,
      onDeviceModels: deps.onDeviceModels,
      languageModel: deps.languageModel,
      assetDescriber: deps.assetDescriber,
      clock: deps.clock,
    })
    this.#ocrMaintenance = createAssetOcrMaintenanceService({
      assetStore: deps.assetStore,
      noteFile: deps.noteFile,
      indexLifecycle: deps.indexLifecycle,
      reconcilers: deps.reconcilers,
      activity: deps.activity,
      clock: deps.clock,
      logger: deps.logger,
      emitIndexed: () => {
        this.#emitDescriptionsIndexed()
      },
    })
  }

  async reconcile(
    input: ReconcileAssetDescriptionsInput,
  ): Promise<ReconcileAssetDescriptionsOutcome> {
    if (input.localOcrProviderId !== undefined && input.localOcrProviderId !== null) {
      return await this.#localOcr.reconcile({
        ...input,
        localOcrProviderId: input.localOcrProviderId,
      })
    }
    const { aiProviderConfig, aiCredentials } = this.#deps
    const tally: AssetTally = {
      described: 0,
      skippedUpToDate: 0,
      skippedUnreferenced: 0,
      skippedPrivate: 0,
      skippedUserAuthored: 0,
      skippedChanged: 0,
      skippedOversize: 0,
      refused: 0,
    }
    const describedAssetPaths: string[] = []
    const outcome = (
      pending: number,
      stopped: ReconcileStop | null,
    ): ReconcileAssetDescriptionsOutcome => ({ pending, ...tally, describedAssetPaths, stopped })

    let candidate: AssetCandidates
    try {
      candidate = await this.#candidateAssets(input)
    } catch (cause) {
      return outcome(0, { reason: toAppError(cause).kind, message: errorMessage(cause) })
    }

    const total = candidate.paths.length
    if (total === 0) {
      return outcome(0, null)
    }

    // Re-resolved every pass so a provider added mid-session takes effect.
    // Unlike capture there is no non-AI fallback, so the pass stops.
    const config = aiProviderConfig.defaultProvider()
    if (config === null) {
      return outcome(total, { reason: 'config', message: 'No AI provider is configured.' })
    }
    const apiKey = await aiCredentials.read(config).catch(returnNull)
    if (apiKey === null) {
      return outcome(total, {
        reason: 'config',
        message: `The API key for the configured ${config.provider} model is missing from the keychain.`,
      })
    }

    const ctx: AssetContext = {
      config,
      apiKey,
      generation: input.generation,
      isStale: () => input.isStale?.() === true,
      statByPath: await this.#statMap(input, candidate.listing),
    }

    let processed = 0
    for (const assetPath of candidate.paths) {
      if (ctx.isStale()) {
        return outcome(total, STALE)
      }
      let step: AssetStep
      try {
        step = await this.#processAsset(assetPath, ctx)
      } catch (cause) {
        return outcome(total, { reason: toAppError(cause).kind, message: errorMessage(cause) })
      }
      if (step.kind === 'stop') {
        return outcome(total, step.stopped)
      }
      if (step.kind === 'described') {
        tally.described += 1
        describedAssetPaths.push(assetPath)
      } else if (step.kind === 'refused') {
        tally.refused += 1
      } else {
        tally[SKIP_COUNTER[step.reason]] += 1
      }
      processed += 1
      input.onProgress?.(processed, total)
    }
    return outcome(total, null)
  }

  openSession(options: AssetDescriptionSessionOptions): AssetDescriptionSession {
    const { noteFile, indexLifecycle, reconcilers, aiProviderConfig, settings, logger } = this.#deps
    return new AssetDescriptionSessionImpl(
      {
        noteFile,
        indexLifecycle,
        reconcilers,
        aiProviderConfig,
        settings,
        logger,
        reconcile: (input) => this.reconcile(input),
        emitDescriptionsIndexed: () => {
          this.#emitDescriptionsIndexed()
        },
      },
      options,
    )
  }

  openOcrMaintenance(options: AssetDescriptionSessionOptions): AssetOcrMaintenanceSession {
    return this.#ocrMaintenance.openSession(options)
  }

  backfillVisibly(): Promise<ReconcileAssetDescriptionsOutcome> {
    const { session } = this.#deps.graphSession.get()
    if (session === null) {
      return Promise.resolve({
        pending: 0,
        described: 0,
        skippedUpToDate: 0,
        skippedUnreferenced: 0,
        skippedPrivate: 0,
        skippedUserAuthored: 0,
        skippedChanged: 0,
        skippedOversize: 0,
        refused: 0,
        describedAssetPaths: [],
        stopped: { reason: 'noGraph', message: 'No graph is open.' },
      })
    }
    const { generation } = session
    if (this.#backfillInFlight !== null && this.#backfillInFlight.generation === generation) {
      return this.#backfillInFlight.promise
    }
    const promise = this.#runBackfill(session).finally(() => {
      if (this.#backfillInFlight !== null && this.#backfillInFlight.promise === promise) {
        this.#backfillInFlight = null
      }
    })
    this.#backfillInFlight = { generation, promise }
    return promise
  }

  onDescriptionsIndexed(listener: () => void): Unlisten {
    const deliver = (): void => {
      listener()
    }
    this.#indexedListeners.add(deliver)
    return () => {
      this.#indexedListeners.delete(deliver)
    }
  }

  #emitDescriptionsIndexed(): void {
    for (const listener of this.#indexedListeners) {
      listener()
    }
  }

  async #readDescriptionSource(path: string, generation: number): Promise<string | null> {
    try {
      return await this.#deps.noteFile.read(path, generation)
    } catch (cause) {
      if (isAppError(cause) && cause.kind === 'notFound') {
        return null
      }
      throw cause
    }
  }

  /**
   * Throws on a transient (auth/network) failure to stop the pass.
   */
  async #processAsset(assetPath: string, ctx: AssetContext): Promise<AssetStep> {
    const { assetStore, assetPrivacy, assetDescriber, clock } = this.#deps
    const assetType = assetTypeFor(assetPath)
    if (assetType === null) {
      return { kind: 'skipped', reason: 'gone' } // an ineligible path slipped in
    }

    // Gate first on the notes index, so private and unreferenced assets are
    // never read, hashed, or sent to a provider.
    const verdict = await assetPrivacy.classifyAsset(assetPath, ctx.generation)
    if (ctx.isStale()) {
      return { kind: 'stop', stopped: STALE }
    }
    if (verdict === 'skip-private') {
      return { kind: 'skipped', reason: 'private' }
    }
    if (verdict === 'skip-unreferenced') {
      return { kind: 'skipped', reason: 'unreferenced' }
    }

    // The up-to-date check uses the content hash below, never mtime or size:
    // an mtime-preserving replacement (`cp -p`, a restore, a sync) would cause
    // a false skip. The stat serves only the pre-read size cap.
    const stat = ctx.statByPath.get(assetPath)
    const descriptionPath = descriptionPathFor(assetPath)
    const existing = await this.#readDescriptionSource(descriptionPath, ctx.generation)
    let managed: ManagedDescription | null = null
    if (existing !== null) {
      managed = readManagedDescription(existing)
      if (managed === null) {
        return { kind: 'skipped', reason: 'user-authored' }
      }
    }

    // Cap before reading so an oversize file never loads into memory.
    if (stat !== undefined && stat.size > MAX_ASSET_BYTES) {
      return { kind: 'skipped', reason: 'oversize' }
    }

    let base64: string
    try {
      base64 = await assetStore.readBase64(assetPath, ctx.generation)
    } catch (cause) {
      if (isAppError(cause) && cause.kind === 'notFound') {
        return { kind: 'skipped', reason: 'gone' }
      }
      throw cause
    }

    const sourceSize = base64ByteLength(base64)
    if (sourceSize > MAX_ASSET_BYTES) {
      return { kind: 'skipped', reason: 'oversize' } // when no stat was available
    }

    const sourceHash = await sha256Hex(base64)
    if (managed !== null && managed.sourceHash === sourceHash) {
      return { kind: 'skipped', reason: 'up-to-date' }
    }

    if (ctx.isStale()) {
      return { kind: 'stop', stopped: STALE }
    }

    let body: string
    try {
      body = await assetDescriber.describe({
        config: ctx.config,
        apiKey: ctx.apiKey,
        kind: assetType.kind,
        mediaType: assetType.mediaType,
        data: assetType.kind === 'svg' ? base64ToUtf8(base64) : base64,
        filename: basename(assetPath),
      })
    } catch (cause) {
      if (isAssetDescriptionRejected(cause)) {
        return { kind: 'refused' }
      }
      throw cause // auth/network: stop the pass, retry on the next trigger
    }
    if (ctx.isStale()) {
      return { kind: 'stop', stopped: STALE }
    }
    if (body === '') {
      return { kind: 'refused' } // an empty description is as useless as a refusal
    }

    const description = buildDescriptionSource(
      {
        source: assetPath,
        sourceHash,
        sourceSize,
        provider: ctx.config.provider,
        model: ctx.config.model,
        generatedAt: new Date(clock.now()).toISOString(),
      },
      body,
    )
    return (await this.#persistDescription(descriptionPath, description, existing, ctx.generation))
      ? { kind: 'described' }
      : { kind: 'skipped', reason: 'changed' }
  }

  /**
   * Write the description over exactly the bytes the user-authored check saw:
   * created only while no file exists, or replacing only the managed
   * description that was read. A slow provider call sits between that check and
   * this write, so a sync pull or the user may have put a file there since; it
   * is kept and the asset skipped (`false`). The replacement keeps the file's
   * modification time (a regenerated description is not an edit), which also
   * makes Rust refuse a moved-on file instead of merging generated text into
   * it. A write refused while the file is unchanged is a real failure: it
   * rethrows and stops the pass.
   */
  async #persistDescription(
    path: string,
    description: string,
    existing: string | null,
    generation: number,
  ): Promise<boolean> {
    const { noteFile } = this.#deps
    if (existing === null) {
      return (await noteFile.create(path, description, generation)).kind === 'created'
    }
    try {
      await noteFile.writeKeepingModified(path, description, generation, existing)
      return true
    } catch (cause) {
      if ((await this.#readDescriptionSource(path, generation)) !== existing) {
        return false
      }
      throw cause
    }
  }

  async #candidateAssets(input: ReconcileAssetDescriptionsInput): Promise<AssetCandidates> {
    const { noteFile } = this.#deps
    if (input.mode === 'backfill') {
      const listing = await noteFile.listDir(ASSETS_DIR, input.generation)
      return {
        // iCloud-evicted assets are unreadable until downloaded, so a later
        // pass describes them.
        paths: listing
          .filter((file) => file.placeholder !== true)
          .map((file) => file.path)
          .filter(isEligibleAssetPath),
        listing,
      }
    }
    const unique = new Set<string>()
    for (const path of input.changed ?? []) {
      if (isEligibleAssetPath(path)) {
        unique.add(path)
      }
    }
    return { paths: [...unique], listing: null }
  }

  /**
   * Reuses the backfill listing. Incremental lists `assets/` best-effort: on
   * failure the size cap runs only after the read.
   */
  async #statMap(
    input: ReconcileAssetDescriptionsInput,
    listing: FileMeta[] | null,
  ): Promise<Map<string, FileMeta>> {
    const files =
      listing ?? (await this.#deps.noteFile.listDir(ASSETS_DIR, input.generation).catch(() => []))
    return new Map(files.map((file) => [file.path, file]))
  }

  async #runBackfill(session: GraphSession): Promise<ReconcileAssetDescriptionsOutcome> {
    const { progress, indexLifecycle, settings, logger } = this.#deps
    const { generation, indexGeneration } = session
    // Long-running background work: the activity tray shows it instead of a toast.
    const operation = progress.start('Describing assets', { background: true })
    let outcome: ReconcileAssetDescriptionsOutcome
    try {
      outcome = await this.reconcile({
        generation,
        mode: 'backfill',
        localOcrProviderId: settings.get().localOcrProviderId,
        onProgress: (done, total) => operation.progress(done, total),
      })
    } catch (cause) {
      // `reconcile` never throws by contract. This keeps an unexpected failure
      // from stranding a "running" entry in the operations UI.
      operation.fail('Failed to describe assets.')
      throw cause
    }
    // A failed re-index does not fail the backfill: the descriptions are
    // written, and search folds them in on the next re-index.
    if (outcome.describedAssetPaths.length > 0 && indexGeneration !== null) {
      try {
        await indexLifecycle.reindexNotesReferencing(outcome.describedAssetPaths, {
          generation: indexGeneration,
          fileGeneration: generation,
        })
      } catch (cause) {
        logger.warn('asset-description re-index failed:', cause)
      }
      // The re-index bypasses the watcher, so index-backed caches need this.
      this.#emitDescriptionsIndexed()
    }
    if (outcome.stopped === null || outcome.stopped.reason === 'stale') {
      operation.done()
    } else if (outcome.stopped.reason === 'config') {
      operation.warn('Add an AI provider in Settings to describe assets.')
    } else if (outcome.stopped.reason === 'network') {
      operation.warn('Some assets could not be described — check your connection and try again.')
    } else {
      operation.fail(outcome.stopped.message)
    }
    return outcome
  }
}

export function createAssetDescriptionService(
  deps: AssetDescriptionServiceDeps,
): AssetDescriptionService {
  return new AssetDescriptionServiceImpl(deps)
}
