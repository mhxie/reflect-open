import { noop } from '@ocavue/utils'
import { z } from 'zod'
import { errorMessage } from '../errors.ts'
import type { FileChangeService } from '../indexing/file-change-service.ts'
import { listenNow, type IpcBridgeService } from '../ipc/ipc-service.ts'
import type { ClockService } from '../ports/clock-service.ts'
import type { LoggerService } from '../ports/logger-service.ts'
import type { PlatformFacts } from '../ports/platform-facts.ts'
import type { ProgressPort } from '../ports/progress-port.ts'
import type { Unlisten } from '../unlisten.ts'
import type { GraphSession, GraphSessionSource } from './graph-session.ts'

/**
 * Event name the desktop shell emits when files the system opened are waiting.
 */
export const FILES_OPENED_EVENT = 'files:opened'

/**
 * What became of each opened file (mirrors the Rust `OpenedFile`).
 */
const openedFilesSchema = z.array(
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('existing'), path: z.string() }),
    z.object({
      kind: z.literal('copied'),
      path: z.string(),
      modifiedMs: z.number().nullable(),
    }),
    z.object({ kind: z.literal('failed'), name: z.string(), message: z.string() }),
  ]),
)

/**
 * Markdown files the system asks Reflect to open (a double-click in Finder,
 * "Open With"). Each is copied into the open graph's `inbox/` folder, where it
 * is an ordinary note; the original is never written. A file that is already
 * a note of the graph opens in place, and one whose identical copy is in the
 * inbox opens that copy.
 */
export interface OpenedFileService {
  /**
   * Take the opened files into the graph that is open now, until the returned
   * function is called. Files that arrived before, such as the one that
   * launched the app, are taken at once: the shell holds them until a graph
   * asks. `open` hears the note to show, the last one when several files
   * arrive together. Only the main window serves.
   */
  serve(open: (path: string) => void): Unlisten
}

export interface OpenedFileServiceDeps {
  readonly ipc: IpcBridgeService
  readonly platform: PlatformFacts
  readonly fileChanges: FileChangeService
  readonly graphSession: GraphSessionSource
  readonly progress: ProgressPort
  readonly clock: ClockService
  readonly logger: LoggerService
}

/**
 * Who shows the files of one graph session.
 */
interface OpenedFileServer {
  readonly session: GraphSession
  readonly open: (path: string) => void
}

class OpenedFileServiceImpl implements OpenedFileService {
  readonly #deps: OpenedFileServiceDeps
  #server: OpenedFileServer | null = null
  /**
   * A note whose files were taken while nobody served. The shell hands each
   * file out once, so the next `serve` of the session shows it.
   */
  #unshown: { readonly session: GraphSession; readonly path: string } | null = null

  constructor(deps: OpenedFileServiceDeps) {
    this.#deps = deps
  }

  serve(open: (path: string) => void): Unlisten {
    const { ipc, platform, graphSession, logger } = this.#deps
    const { session } = graphSession.get()
    // Only macOS hands opened files to the app.
    if (!platform.isMacosDesktop || session === null) {
      return noop
    }
    const server: OpenedFileServer = { session, open }
    this.#server = server
    const unshown = this.#unshown
    this.#unshown = null
    if (unshown?.session === session) {
      open(unshown.path)
    }
    // Listen first, then take what was already waiting, so a file that lands
    // in between is not left behind.
    const unlisten = listenNow(
      async () => {
        const stop = await ipc.listen(FILES_OPENED_EVENT, () => {
          void this.#take(session)
        })
        if (this.#server === server) {
          void this.#take(session)
        }
        return stop
      },
      (cause) => {
        logger.error(`${FILES_OPENED_EVENT} subscription failed:`, cause)
      },
    )
    return () => {
      unlisten()
      if (this.#server === server) {
        this.#server = null
      }
    }
  }

  async #take(session: GraphSession): Promise<void> {
    const { ipc, fileChanges, progress, clock } = this.#deps
    let files: z.infer<typeof openedFilesSchema>
    try {
      files = await ipc.call(
        'opened_files_import',
        { generation: session.generation },
        openedFilesSchema,
      )
    } catch (cause) {
      // The shell refuses a graph that closed meanwhile and keeps the files
      // for the next one.
      if (!session.signal.aborted) {
        progress.fail('Opening file', errorMessage(cause))
      }
      return
    }
    for (const file of files) {
      if (file.kind === 'failed') {
        progress.fail(`Opening ${file.name}`, file.message)
      }
    }
    // The paths are relative to the session's graph: another one may be open now.
    if (session.signal.aborted) {
      return
    }
    const copied = files.filter((file) => file.kind === 'copied')
    if (copied.length > 0) {
      fileChanges.reportOwnWrite(
        copied.map((file) => ({
          path: file.path,
          kind: 'upsert',
          modifiedMs: file.modifiedMs ?? clock.now(),
        })),
      )
      progress
        .start(`Copied to ${copied.map((file) => file.path).join(', ')}`)
        .warn('Edits here don’t change the original file.')
    }
    const shown = files.findLast((file) => file.kind !== 'failed')
    if (shown === undefined) {
      return
    }
    if (this.#server?.session === session) {
      this.#server.open(shown.path)
    } else {
      this.#unshown = { session, path: shown.path }
    }
  }
}

export function createOpenedFileService(deps: OpenedFileServiceDeps): OpenedFileService {
  return new OpenedFileServiceImpl(deps)
}
