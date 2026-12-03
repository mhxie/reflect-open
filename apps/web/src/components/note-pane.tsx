import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  deriveNoteState,
  isDaily,
  isLocalOnlyPath,
  isLocalOnlyReadOnlyPath,
  splitFrontmatter,
  splitWikiLinkTarget,
  wikiClaimId,
} from '@reflect/core'
import { KnowledgeLevelLabel } from '@/components/knowledge-level-label.tsx'
import { LocalOnlyNotice } from '@/components/local-only-notice.tsx'
import { WikiBreadcrumb } from '@/components/wiki/wiki-breadcrumb.tsx'
import { toast } from '@/components/ui/toast.tsx'
import { MarkdownPreview } from '@/editor/markdown-preview.tsx'
import { revealPreviewHeading } from '@/editor/reveal-preview-heading.ts'
import { noteProtection } from '@/editor/status/note-protection.ts'
import { useNoteStatusPublisher } from '@/editor/status/use-note-status-publisher.ts'
import { useNoteAttachments } from '@/editor/use-note-attachments.ts'
import { useNoteEmbedRenderer } from '@/editor/note-embed-reader.tsx'
import { useWikiLinkNavigation } from '@/editor/use-wiki-link-navigation.ts'
import { useLocalOnlyFolders } from '@/hooks/use-local-only-folders.ts'
import { usePrivateNoteState } from '@/hooks/use-private-note.ts'
import type { NoteReveal } from '@/lib/note-reveal.ts'
import { useLinkIntentGuard } from '@/lib/windows/use-link-intent-guard.ts'
import { useGraphInfo } from '@/providers/graph-provider.tsx'
import { BacklinksPanel } from '@/components/backlinks-panel.tsx'
import { Loading } from '@/components/loading-screen.tsx'
import { NoteOpenError } from '@/components/note-open-error.tsx'
import { ProtectedNoteView } from '@/components/protected-note-view.tsx'
import { SessionEditorView } from '@/components/session-editor-view.tsx'
import type { NoteEditorHandle } from '@/editor/note-editor.tsx'
import { useNoteSession } from '@/editor/use-note-session.ts'
import { useXPostPreload } from '@/editor/use-x-post-preload.ts'
import { cn } from '@/lib/utils.ts'

interface NotePaneProps {
  /** Graph-relative path of the note to edit. */
  path: string
  /** Focus the editor when it mounts (the navigated-to day/note). */
  autoFocus?: boolean | undefined
  /**
   * Where the caret lands when {@link autoFocus} applies: the editor's
   * initial selection (default — the end of a note's title, or the document
   * start of a daily note) or the end of the note's content (append-style
   * capture, e.g. the mobile daily double-tap).
   */
  autoFocusSelection?: 'start' | 'end' | undefined
  /** Called once the autofocus actually happened (the editor mounted). */
  onAutoFocused?: (() => void) | undefined
  /**
   * Save the editor's selection on the screen's history entry, and start from
   * it when Back or Forward returns to that entry.
   */
  restoreSelection?: boolean | undefined
  /**
   * Extra classes for the pane root in every state (loading, error,
   * protected, editing). The note route uses this to make the pane a
   * stretching flex column so the editor can fill the viewport.
   */
  className?: string | undefined
  /**
   * Extra classes for the editable area (e.g. the daily stream's per-day
   * `min-h-*`). Applied to the contenteditable root, so the reserved space
   * is click-to-focus — and to the loading/error placeholders, so a pane
   * holds the same space in every state instead of collapsing and re-expanding
   * around the stream's scroll anchor while its note arrives.
   */
  editorClassName?: string | undefined
  /**
   * Horizontal gutter applied *inside* the pane's pieces — the contenteditable
   * itself plus the chrome around it (alerts, backlinks, loading/error text) —
   * rather than on the pane root. The daily stream uses this so each day's row
   * spans the pane's full width (dividers run edge to edge) while the gutter
   * stays part of the editor's click-to-focus area.
   */
  gutterClassName?: string | undefined
  /**
   * Render the built-in desktop backlinks panel below the note (default).
   * The mobile surfaces pass `false` and mount their own touch-chrome
   * `IncomingBacklinks` section over the same data layer.
   */
  showBacklinks?: boolean | undefined
  /** Publish the note’s outline for the sidebar and "Jump to Heading…". */
  outline?: boolean | undefined
  /**
   * The daily stream's day key for this pane (omitted by non-daily callers).
   * Required for {@link registerHandle} and {@link onExitBoundary} to identify
   * which day fired.
   */
  dailyDate?: string | undefined
  /**
   * Register (or, with `null`, unregister) this pane's editor handle with the
   * daily stream, so it can move the caret here from an adjacent day. Keyed by
   * {@link dailyDate}.
   */
  registerHandle?: ((date: string, handle: NoteEditorHandle | null) => void) | undefined
  /**
   * The caret tried to leave this pane's top (`'up'`) / bottom (`'down'`) edge.
   * The daily stream moves focus to the adjacent day; returns `true` when it
   * did, so the editor consumes the key.
   */
  onExitBoundary?: ((date: string, direction: 'up' | 'down') => boolean) | undefined
  /** Scroll to a followed link's heading once the note is shown; once per key. */
  reveal?: NoteReveal | undefined
  /** The pane scrolled to the reveal, so a host can stop asking. */
  onRevealed?: ((key: number) => void) | undefined
}

/**
 * One open note: the editor bound to its on-disk document via the Plan 05 save
 * pipeline (debounced atomic writes, and watcher-driven external reload that
 * merges an external change into unsaved edits on the next write).
 * Notes the editor can't faithfully round-trip open **protected** (read-only)
 * so a converter gap can never silently rewrite a file. Plan 06 mounts one of
 * these per day in the daily stream.
 *
 * The pane is composition only: document semantics live in core's
 * `NoteSessionService`, and the editor of one session, with
 * everything addressed by its path, is `SessionEditorView`.
 */
export function NotePaneComponent({
  path,
  autoFocus = false,
  autoFocusSelection = 'start',
  onAutoFocused,
  restoreSelection = false,
  className,
  editorClassName,
  gutterClassName,
  showBacklinks = true,
  outline = false,
  dailyDate,
  registerHandle,
  onExitBoundary,
  reveal,
  onRevealed,
}: NotePaneProps): ReactElement {
  const localOnlyFolders = useLocalOnlyFolders()
  const [session, snapshot] = useNoteSession(path)

  // Path-addressed features always follow the session, including the render
  // before a route change rebinds the pane.
  const shownPath = snapshot.path
  const shownLocalOnly = isLocalOnlyPath(localOnlyFolders, shownPath)
  const shownReadOnly = isLocalOnlyReadOnlyPath(localOnlyFolders, shownPath)
  const previewOnly = shownReadOnly || (shownLocalOnly && snapshot.protected)
  const { privateNote, pending: privacyPending } = usePrivateNoteState(shownPath, {
    sessionEpoch: session.id,
    privateHeader: snapshot.privateHeader || snapshot.isPrivate,
  })
  const editorContent =
    snapshot.status === 'ready' && !snapshot.protected && !shownReadOnly
      ? snapshot.loadedContent
      : null
  // A privacy change must never remount a session's already-visible editor.
  const [shownEpoch, setShownEpoch] = useState<number | null>(null)
  const editorShown = shownEpoch === session.id
  const xPostsReady = useXPostPreload(
    editorContent === null || editorShown ? null : editorContent,
    privacyPending ? 'pending' : privateNote ? 'private' : 'public',
  )
  const awaitingFirstFrame = editorContent !== null && !editorShown && !xPostsReady
  if (editorContent !== null && !editorShown && !awaitingFirstFrame) {
    setShownEpoch(session.id)
  }

  const paneRef = useRef<HTMLDivElement>(null)
  const graph = useGraphInfo()
  const generation = graph?.generation ?? null
  const { resolveImageUrl, resolveWikiEmbed } = useNoteAttachments(shownPath)
  const renderNoteEmbed = useNoteEmbedRenderer({
    sourcePath: shownPath,
    generation,
    graphKey: graph?.root ?? null,
    remoteEmbeds: false,
  })
  const retrySave = useCallback(() => {
    void session.flush()
  }, [session])
  const protection = useMemo(
    () => noteProtection({ ...snapshot, retrySave }),
    [snapshot, retrySave],
  )
  useNoteStatusPublisher(
    generation !== null && (previewOnly || snapshot.protected)
      ? { generation, path: shownPath }
      : null,
    snapshot.status === 'ready' ? snapshot.loadedContent : null,
    deriveNoteState(localOnlyFolders, {
      path: shownPath,
      isPrivate: privateNote,
      readOnly: shownReadOnly,
      protected: snapshot.protected || snapshot.saveBlocked,
    }),
    { protection },
  )
  const revealInPreview = useCallback(
    (fragment: string): void => {
      if (paneRef.current === null) return
      const found = revealPreviewHeading(paneRef.current, snapshot.loadedContent, fragment)
      if (!found && wikiClaimId(fragment) !== null) {
        toast.add({
          type: 'error',
          title: `Claim ${wikiClaimId(fragment)?.toUpperCase()} is missing or has invalid boundaries.`,
        })
      }
    },
    [snapshot.loadedContent],
  )
  const revealedKeyRef = useRef<number | null>(null)
  useEffect(() => {
    if (
      !previewOnly ||
      snapshot.status !== 'ready' ||
      reveal === undefined ||
      revealedKeyRef.current === reveal.key
    ) {
      return
    }
    const frame = requestAnimationFrame(() => {
      revealedKeyRef.current = reveal.key
      revealInPreview(reveal.fragment)
      onRevealed?.(reveal.key)
    })
    return () => cancelAnimationFrame(frame)
  }, [previewOnly, snapshot.status, reveal, revealInPreview, onRevealed])
  const beginLinkIntent = useLinkIntentGuard()
  const followWikiLink = useWikiLinkNavigation({ readOnly: true })
  const onWikiLinkClick = useCallback(
    (options: { target: string; openInNewWindow: boolean; peek?: boolean }) => {
      const { name, fragment } = splitWikiLinkTarget(options.target)
      if (name.trim() === '' && fragment !== null) {
        beginLinkIntent()
        revealInPreview(fragment)
        return
      }
      followWikiLink(options)
    },
    [beginLinkIntent, followWikiLink, revealInPreview],
  )

  if (snapshot.status === 'loading' || awaitingFirstFrame) {
    return <Loading className={cn('px-1 py-2', gutterClassName, editorClassName, className)} />
  }

  if (snapshot.status === 'error') {
    return (
      <NoteOpenError
        path={shownPath}
        message={snapshot.error}
        className={cn(gutterClassName, editorClassName, className)}
      />
    )
  }

  if (previewOnly) {
    const body = snapshot.protected
      ? splitFrontmatter(snapshot.loadedContent).body
      : snapshot.loadedContent
    return (
      <div
        ref={paneRef}
        className={cn(gutterClassName, className)}
        aria-label={`Reading ${shownPath}`}
      >
        <WikiBreadcrumb path={shownPath} className="mb-1" />
        <KnowledgeLevelLabel path={shownPath} className="mb-2 block" />
        <div
          data-testid="local-only-sheet"
          className="rounded-xl border border-dashed border-border bg-surface-sunken/40 px-5 py-4"
        >
          <LocalOnlyNotice className="mb-3" />
          <MarkdownPreview
            content={body}
            sourcePath={shownPath}
            titleMetadata={snapshot.titleMetadata}
            resolveImageUrl={resolveImageUrl}
            resolveWikiEmbed={resolveWikiEmbed}
            renderNoteEmbed={renderNoteEmbed}
            onWikiLinkClick={onWikiLinkClick}
            remoteEmbeds={false}
            className={cn('reflect-note-surface', editorClassName)}
          />
        </div>
        {showBacklinks ? <BacklinksPanel path={shownPath} /> : null}
      </div>
    )
  }

  if (snapshot.protected) {
    return (
      <div ref={paneRef} className={cn(gutterClassName, className)}>
        <WikiBreadcrumb path={shownPath} className="mb-1" />
        <KnowledgeLevelLabel path={shownPath} className="mb-2 block" />
        <ProtectedNoteView content={snapshot.loadedContent} />
        {showBacklinks ? (
          <div className="print:hidden">
            <BacklinksPanel path={shownPath} />
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div ref={paneRef} className={cn('relative', className)} aria-label={`Editing ${shownPath}`}>
      <SessionEditorView
        // Keyed on the session, not the path: a rename moves the session
        // to a new filename (Plan 17), and remounting the editor
        // for that would throw away the cursor mid-thought.
        key={session.id}
        path={snapshot.path}
        session={session}
        snapshot={snapshot}
        isPrivate={privateNote}
        paneRef={paneRef}
        outline={outline}
        reveal={reveal}
        onRevealed={onRevealed}
        dailyNote={isDaily(shownPath)}
        autoFocus={autoFocus}
        autoFocusSelection={autoFocusSelection}
        onAutoFocused={onAutoFocused}
        restoreSelection={restoreSelection}
        gutterClassName={gutterClassName}
        editorClassName={editorClassName}
        dailyDate={dailyDate}
        registerHandle={registerHandle}
        onExitBoundary={onExitBoundary}
      />

      {showBacklinks ? (
        <div className={cn(gutterClassName, 'print:hidden')}>
          <BacklinksPanel path={shownPath} />
        </div>
      ) : null}
    </div>
  )
}

export const NotePane = memo(NotePaneComponent)
