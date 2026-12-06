import type { ClockService } from '../ports/clock-service.ts'
import {
  writeGenerationFor,
  type GraphSession,
  type GraphSessionSource,
} from '../graph/graph-session.ts'
import type { LocalOnlyFolders } from '../graph/local-only.ts'
import type { LoggerService } from '../ports/logger-service.ts'
import type { ProgressPort } from '../ports/progress-port.ts'
import { errorMessage } from '../errors.ts'
import { isReflectManagedNote } from '../graph/note-management.ts'
import type { BacklinkService } from '../indexing/backlink-service.ts'
import type { NotePathService } from '../indexing/note-path-service.ts'
import {
  rewriteLinksForTitleChange,
  rewritePathLinksForMove,
  type RenameBacklink,
} from '../indexing/rename.ts'
import type { WikiResolverService } from '../indexing/wiki-resolver-service.ts'
import { parseNote } from '../markdown/extract.ts'
import { foldKey } from '../markdown/keys.ts'
import { wikiLinkTargetForTitle } from '../markdown/note-title.ts'
import type { Resolution } from '../markdown/resolve.ts'
import { moveDeclaredTitle, placeOldTitleAlias } from './alias-placement.ts'
import type { NoteDocumentService } from './note-document-service.ts'
import type { NoteMoveService } from './note-move-service.ts'
import type { SessionCoordinator } from './note-session-service.ts'
import type { NoteContentOrigin } from './note-session-types.ts'
import {
  composeRenameFailure,
  keptInBackupNote,
  type RenamePhaseFailures,
} from './rename-failure.ts'
import {
  createTitleRenameTracker,
  type TitleRename,
  type TitleRenameTracker,
} from './title-rename-tracker.ts'

/**
 * One note's auto-rename lifecycle: the settled-title tracker, serialized
 * link maintenance, old-title alias placement, and the optional **file move**
 * that keeps a Reflect-managed filename a projection of the title
 * (`docs/readable-filenames.md`). Adopted and stable-path notes get link
 * maintenance but keep their paths.
 *
 * A settled rename first moves a declared frontmatter `title:` to the new
 * title (`moveDeclaredTitle`); if that fails, or the title changed elsewhere
 * meanwhile, nothing else runs. Then three phases, each failing independently
 * with an honest report (see `rename-failure.ts`):
 *
 * 1. **Rewrite** inbound title targets and title-mirroring displays.
 * 2. **Alias** the old title onto this note (`alias-placement.ts`), the
 *    safety net for links the rewrite missed.
 * 3. **Move** the file onto the new title's slug (`note-move-service.ts`).
 *
 * A *birth* (the first authored title on an untitled note) runs phase 3 alone
 * for Reflect-managed notes.
 *
 * The rename path holds no session of its own: it reads and writes through
 * `NoteDocumentService`, and reports status through the global operations
 * store, because a rename is app-level background work.
 *
 * A move, in-app or healed by id, retargets the coordinator in place, so a
 * follow-up rename continues the alias chain against the right file.
 */

export interface RenameCoordinatorOptions {
  path: string
}

/**
 * Keeps inbound links, aliases and filenames following each note's settled title.
 */
export interface TitleRenameService {
  /**
   * The auto-rename lifecycle of one note on the open graph; the caller
   * disposes it. Each rename writes with that graph's generation as of when it
   * fires.
   */
  createCoordinator(options: RenameCoordinatorOptions): SessionCoordinator
}

export interface TitleRenameServiceDeps {
  readonly noteDocuments: NoteDocumentService
  readonly wikiResolver: WikiResolverService
  readonly backlinks: BacklinkService
  readonly notePath: NotePathService
  readonly noteMove: NoteMoveService
  readonly progress: ProgressPort
  readonly clock: ClockService
  readonly logger: LoggerService
  readonly graphSession: GraphSessionSource
}

class TitleRenameServiceImpl implements TitleRenameService {
  readonly #deps: TitleRenameServiceDeps

  constructor(deps: TitleRenameServiceDeps) {
    this.#deps = deps
  }

  createCoordinator(options: RenameCoordinatorOptions): SessionCoordinator {
    return new RenameCoordinatorImpl(this.#deps, options)
  }
}

export function createTitleRenameService(deps: TitleRenameServiceDeps): TitleRenameService {
  return new TitleRenameServiceImpl(deps)
}

/**
 * The graph as it stood before a declared `title:` moved, which re-projects
 * the note: where the old title's link target resolved, and what linked here.
 */
interface PinnedRenameView {
  readonly target: string
  readonly from: Resolution
  readonly backlinks: RenameBacklink[]
}

class RenameCoordinatorImpl implements SessionCoordinator {
  readonly #deps: TitleRenameServiceDeps
  readonly #graph: GraphSession | null
  readonly #tracker: TitleRenameTracker
  /**
   * A landed move advances it.
   */
  #currentPath: string
  /**
   * Serializes rewrites: a second settle waits for the first.
   */
  #chain: Promise<void> = Promise.resolve()
  /**
   * Latest source saved or adopted by this session: move ownership and declared titles.
   */
  #latestSource = ''
  /**
   * Aliases the previous rename in this session added, for the next one to prune.
   */
  #autoAliases: string[] = []

  constructor(deps: TitleRenameServiceDeps, options: RenameCoordinatorOptions) {
    this.#deps = deps
    this.#graph = deps.graphSession.get().session
    this.#currentPath = options.path
    this.#tracker = createTitleRenameTracker({
      path: options.path,
      onRename: (rename) => {
        this.#runRename(rename)
      },
      clock: deps.clock,
    })
  }

  content(content: string, origin: NoteContentOrigin): void {
    this.#latestSource = content
    if (origin === 'saved') {
      this.#tracker.saved(content)
    } else {
      this.#tracker.baseline(content) // a load or external change is a new baseline, no rewrite
    }
  }

  settle(): void {
    this.#tracker.settle()
  }

  settled(): Promise<void> {
    return this.#chain
  }

  retarget(path: string): void {
    this.#currentPath = path
  }

  dispose(): void {
    this.#tracker.dispose()
  }

  /**
   * Move the file onto its title's slug path. A failed move leaves the
   * filename drifting until the next settled rename. That is cosmetic, because
   * resolution never reads filenames.
   */
  async #runMove(
    title: string,
    gen: number,
    localOnly: LocalOnlyFolders,
    options?: { rewriteInboundPathLinks?: boolean | undefined },
  ): Promise<void> {
    const { noteDocuments, wikiResolver, notePath, noteMove, logger } = this.#deps
    const target = await notePath.slugPathForTitle(this.#currentPath, title)
    if (target === this.#currentPath) {
      return
    }
    const from = this.#currentPath
    await noteMove.moveNote(from, target, gen)
    this.#currentPath = target
    // Retarget inbound `[[notes/…]]` path links only after the move landed,
    // so a refused move touches nothing. The source query still works after
    // the move: the sources' index rows keep the old target key until they
    // reproject. Births skip this, because nothing links to a placeholder path.
    if (options?.rewriteInboundPathLinks === true) {
      try {
        await rewritePathLinksForMove(
          from,
          target,
          {
            pathLinkSources: (targetPathKey) => wikiResolver.getPathLinkSources(targetPathKey),
            edit: async (forPath, transform) => {
              await noteDocuments.commitSourceEdit(forPath, transform, { generation: gen })
            },
          },
          localOnly,
        )
      } catch (cause) {
        logger.error('path link rewrite failed:', cause)
      }
    }
  }

  /**
   * The local-only folders of the graph the rename writes to: the open
   * session's when it is the coordinator's graph reopened, as
   * {@link writeGenerationFor} picks the generation.
   */
  #localOnly(graph: GraphSession): LocalOnlyFolders {
    const { session } = this.#deps.graphSession.get()
    return session !== null && session.root === graph.root ? session.localOnly : graph.localOnly
  }

  // Every write carries the generation read at run time, and Rust rejects a
  // stale one. A rename pending across a graph switch is dropped.
  #runRename(rename: TitleRename): void {
    const { noteDocuments, wikiResolver, backlinks, progress, logger, graphSession } = this.#deps
    this.#chain = this.#chain.then(async () => {
      const graph = this.#graph
      if (graph === null) {
        // A rename arms only after a save, which needs an open graph. The
        // tracker's baseline has already advanced, so log the drop.
        logger.error(
          `rename dropped (no graph generation): "${rename.from ?? ''}" → "${rename.to}" on ${this.#currentPath}`,
        )
        return
      }
      const gen = writeGenerationFor(graphSession, graph)
      const localOnly = this.#localOnly(graph)
      if (rename.from === null) {
        if (!isReflectManagedNote(this.#currentPath, this.#latestSource)) {
          return
        }
        // A birth: nothing links to a title that never existed, so it skips
        // the rewrite and the alias and only moves the file.
        const operation = progress.start(`Naming "${rename.to}"`)
        try {
          await this.#runMove(rename.to, gen, localOnly)
          operation.done()
        } catch (cause) {
          logger.error('note file move failed:', cause)
          operation.fail(
            `${errorMessage(cause)} — the note keeps its placeholder filename; the title and its links are unaffected`,
          )
        }
        return
      }
      const from = rename.from
      const operation = progress.start(`Renaming "${from}" → "${rename.to}"`)
      // A declared `title:` outranks the H1, so it takes the new title before
      // any link is rewritten to it; if it can't, nothing else changes and the
      // tracker goes back to the note as it stands.
      const declared = parseNote({ path: this.#currentPath, source: this.#latestSource })
        .frontmatter['title']
      // Moving `title:` re-projects the note, so the rewrite reads the graph
      // as it stood before: where the old title resolved and what linked here.
      let view: PinnedRenameView | null = null
      if (typeof declared === 'string' && declared.trim() !== '') {
        let moved: boolean
        try {
          const target = wikiLinkTargetForTitle(from)
          view = {
            target,
            from: await wikiResolver.resolveWikiTarget(target),
            backlinks: await backlinks.getBacklinks(this.#currentPath),
          }
          moved = await moveDeclaredTitle(
            noteDocuments,
            this.#currentPath,
            { from, to: rename.to, previousAutoAliases: [] },
            gen,
          )
        } catch (cause) {
          logger.error('rename title update failed:', cause)
          this.#tracker.restore()
          operation.fail(
            `${errorMessage(cause)} — the note keeps the title "${from}", so no links were changed`,
          )
          return
        }
        if (!moved) {
          // Retitled elsewhere meanwhile: that title stands, and links to it
          // must not be rewritten to this rename's.
          operation.warn(`"${from}" was retitled elsewhere meanwhile; no links were changed`)
          return
        }
      }
      const pinned = view
      const failures: RenamePhaseFailures = { rewrite: null, alias: null, move: null }
      // Backed-up notes a local-only note's rename left on the old title.
      let keptInBackup = 0
      try {
        let collision = false
        try {
          const result = await rewriteLinksForTitleChange({
            path: this.#currentPath,
            from,
            to: rename.to,
            localOnly,
            io: {
              sources: (targetKey) => wikiResolver.getLinkSources(targetKey),
              backlinks: (forPath) => {
                return pinned === null
                  ? backlinks.getBacklinks(forPath)
                  : Promise.resolve(pinned.backlinks)
              },
              edit: async (forPath, transform) => {
                await noteDocuments.commitSourceEdit(forPath, transform, { generation: gen })
              },
              resolve: (target) => {
                return pinned !== null && target === pinned.target
                  ? Promise.resolve(pinned.from)
                  : wikiResolver.resolveWikiTarget(target)
              },
            },
            onProgress: (done, total) => {
              operation.progress(done, total)
            },
          })
          collision = result.collision
          keptInBackup = result.keptInBackup.length
        } catch (cause) {
          // The alias still runs after a failed rewrite: the tracker's baseline
          // has already advanced, so the alias keeps un-rewritten links resolving.
          failures.rewrite = errorMessage(cause)
          logger.error('rename link rewrite failed:', cause)
        }
        // The tracker only marks a continuing chain. This coordinator remembers
        // what the previous rename added, so a chained rename never prunes an
        // alias the user authored.
        const previousAutoAliases = rename.previousAutoAlias === null ? [] : this.#autoAliases
        this.#autoAliases = []
        if (!collision) {
          try {
            const added = await placeOldTitleAlias(
              noteDocuments,
              this.#currentPath,
              { from, to: rename.to, previousAutoAliases },
              gen,
            )
            // The title the person wrote into `title:` is theirs: a chained
            // rename may prune intermediate titles, never that one.
            const authored = pinned !== null && rename.previousAutoAlias === null
            this.#autoAliases = authored
              ? added.filter((alias) => foldKey(alias) !== foldKey(from))
              : added
          } catch (cause) {
            failures.alias = errorMessage(cause)
            logger.error('rename alias placement failed:', cause)
          }
        }
        // Stable-path and adopted notes get link maintenance but keep their path.
        if (isReflectManagedNote(this.#currentPath, this.#latestSource)) {
          try {
            await this.#runMove(rename.to, gen, localOnly, { rewriteInboundPathLinks: true })
          } catch (cause) {
            failures.move = errorMessage(cause)
            logger.error('note file move failed:', cause)
          }
        }
      } finally {
        const failure = composeRenameFailure(from, failures)
        const kept = keptInBackupNote(keptInBackup, failures.alias === null)
        if (failure !== null) {
          operation.fail(kept === null ? failure : `${failure}; ${kept}`)
        } else if (kept !== null) {
          operation.warn(kept)
        } else {
          operation.done()
        }
      }
    })
  }
}
