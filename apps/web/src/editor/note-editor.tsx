import type { MaybePromise } from '@reflect/utils'
import { shouldEmbedFile } from '@/editor/embed-file.ts'
import { noteTitleFromFile } from '@/editor/file-title.ts'
import { FormattingToolbarBridge } from '@/editor/formatting-toolbar-bridge.tsx'
import {
  localImagesOnly,
  resolveNoXPost,
  resolveNoYouTubeVideo,
} from '@/editor/local-only-render.ts'
import { MediaLightbox } from '@/editor/media-lightbox.tsx'
import { MenuBoundaryContext } from '@/editor/menu-boundary.ts'
import { useWikilinkResolver } from '@/editor/resolve-wikilink.ts'
import { useXPostResolver, X_MEDIA_URL_PROTOCOLS } from '@/editor/use-x-post-resolver.ts'
import { lightboxItemFromXPostMedia } from '@/editor/x-post-media-lightbox-item.ts'
import { useYouTubeVideoResolver } from '@/editor/youtube-video-resolver.ts'
import { useCoreServices } from '@/services/services-provider.tsx'
import { cn } from '@/lib/utils.ts'
import type {
  AcceptPendingReplacementOptions,
  EmbedResolver,
  ExitBoundaryHandler,
  FileInfoResolver,
  FileLinkResolver,
  ImageClickHandler,
  ImageUrlResolver,
  LinkClickHandler,
  LinkPreviewResolver,
  MarkMode,
  SearchStatus,
  StartPendingReplacementOptions,
  WikiEmbedResolver,
  WikilinkHoverHit,
  XPostMediaClickHandler,
  XPostResolver,
  YouTubeVideoClickHandler,
  YouTubeVideoResolver,
} from '@meowdown/core'
import {
  MarkdownEditor,
  useLightbox,
  WikilinkHoverCard,
  type EditorHandle,
  type NoteEmbedRenderer,
  type PendingReplacementResolveHandler,
  type SelectionHint,
  type SelectionJSON,
  type SelectionMenuSearchHandler,
  type SlashMenuSearchHandler,
  type TagSearchHandler,
  type WikilinkSearchHandler,
} from '@meowdown/react'
import { createMarkdownSourceMap } from '@meowdown/core'
import { TextSelection } from '@prosekit/pm/state'
import { errorMessage, isPdfAttachmentPath, type TimeFormat } from '@reflect/core'
import {
  use,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'

type WikilinkHoverRenderer = (hit: WikilinkHoverHit) => MaybePromise<ReactNode>

// See apps/youtube-relay/README.md.
const YOUTUBE_RELAY_URL = 'https://youtube-relay-reflect.vercel.app/'

/**
 * Reflect's note editor: a thin wrapper over `@meowdown/react`'s
 * `<MarkdownEditor>`. meowdown owns the editing surface (wiki-link clicks,
 * image rendering/persistence, headings, placeholder, the `[[` menu); this
 * wrapper only adapts Reflect's prop shapes and exposes the imperative handle
 * the document pipeline binds to.
 *
 * The component is **uncontrolled**: `initialContent` is read once. Showing a
 * different note or reloading after an external change goes through the
 * imperative {@link NoteEditorHandle} (or a remount via `key`), never a prop
 * change. `setMarkdown` is silent (meowdown does not fire `onDocChange` for a
 * programmatic replacement), so an external reload never loops back as an edit.
 */

/** Imperative surface for note switching, reload, and save flushes. */
export interface NoteEditorHandle {
  /**
   * Reconcile pending native input, then serialize the current document to
   * Markdown. If reconciliation changes the document, `onDocChange` may run
   * synchronously before this method returns.
   */
  getMarkdown(this: void): string
  /** Replace the document (note switch / external reload). */
  setMarkdown(markdown: string): void
  /**
   * Insert a parsed markdown fragment at the cursor as one undoable edit —
   * how commands add content to the focused note (Insert template…,
   * Attach file…). An active selection collapses first and is never deleted:
   * these are host-initiated inserts, not pastes. Unlike {@link setMarkdown},
   * this fires `onDocChange`, so the insertion flows into the save pipeline like
   * typing. Empty/whitespace-only markdown is a no-op.
   */
  insertMarkdown(this: void, markdown: string): void
  focus(this: void): void
  /**
   * Move the caret to a document edge and scroll it into view. Used for
   * cross-note arrow navigation in the daily stream (jump to the end of the
   * previous day / the start of the next day).
   */
  setSelection(position: 'start' | 'end'): void
  /** The current selection, or `undefined` once the editor is gone. */
  getSelection(): SelectionJSON | undefined
  /** The current selection's text (blocks separated by blank lines). */
  getSelectedText(): string
  /** Open the selection AI menu (no-op on an empty selection). */
  openSelectionMenu(): void
  /** Stage a pending replacement over a range; false when the range is invalid. */
  startPendingReplacement(options: StartPendingReplacementOptions): boolean
  /** Append streamed text to the staged replacement's preview. */
  appendPendingReplacementText(text: string): void
  /** Apply the staged replacement as one edit; `mode` overrides its placement. */
  acceptPendingReplacement(options?: AcceptPendingReplacementOptions): void
  /** Clear the staged replacement without touching the document. */
  discardPendingReplacement(): void
  /** Select the next find match, wrapping at the document end. */
  findNext(this: void): void
  /** Select the previous find match, wrapping at the document start. */
  findPrevious(this: void): void
  /**
   * Move the caret to the heading a link's `#fragment` names — by its text
   * (case-insensitive, whitespace collapsed) or its GitHub-style slug, repeats
   * numbered `-1`, `-2` — and scroll it into view; false when none matches.
   */
  revealHeading(fragment: string): boolean
  /** Select and reveal an exact UTF-16 range in the current Markdown snapshot. */
  revealSourceRange?(from: number, to: number): boolean
}

interface NoteEditorProps {
  /** Initial markdown, read only on first render (uncontrolled). */
  initialContent: string
  /** Initial selection, read only on first render like `initialContent`. */
  initialSelection?: SelectionHint | undefined
  /**
   * Whether the note's content must stay off the network (`usePrivateNote`):
   * no X post or YouTube lookups (so no X archive write), only graph
   * attachments as images (the lightbox included), no link previews, no
   * auto-embedded pastes, and embeds shown as their source URLs. Required, so
   * a new host can't forget it. Live: a Lock toggle switches the policy in
   * place, re-rendering images and embeds without remounting the editor.
   */
  privateNote: boolean
  /**
   * Stop taking input, without remounting: the document, selection, and undo
   * history stay, and editing resumes when this turns off. The note pane sets
   * it while a local-only note's saves are blocked, so no more text piles up
   * unsaved. Default off.
   */
  readOnly?: boolean
  /**
   * Called on each document change, except one made by
   * {@link NoteEditorHandle.setMarkdown}. Read the Markdown with
   * {@link NoteEditorHandle.getMarkdown}.
   */
  onDocChange?: () => void
  /**
   * Edit one paragraph of inline Markdown (the task editors). A typed block
   * prefix (`+ [ ] `, `# `, `- `, a fence) stays text, pasted blocks flatten
   * into the paragraph, and the document serializes to paragraph Markdown. Off by
   * default: a note is a whole document.
   */
  singleParagraph?: boolean
  /** How markdown syntax characters are shown. */
  markMode?: MarkMode
  /** Whether the browser underlines misspelled words (default on). */
  spellCheck?: boolean
  /** Whether the caret animates between positions (default on). */
  smoothCaretAnimation?: boolean
  /**
   * Clock format for the time the `/now` slash command inserts (the
   * `timeFormat` setting). Defaults to `12h`.
   */
  timeFormat?: TimeFormat
  /**
   * Whether Enter at the end of a heading starts a bullet on the next line
   * (the `editorBulletAfterHeading` setting). Off by default.
   */
  bulletAfterHeading?: boolean
  /**
   * Whether Backspace in an empty first paragraph deletes that paragraph, so
   * the rest of the note moves up one line. Off by default. Daily notes opt
   * in on every surface: the day's heading sits outside the editor, so nothing
   * else can remove a leading empty line.
   */
  backspaceDeletesEmptyFirstBlock?: boolean
  /**
   * Whether to show meowdown's per-block gutter handle: a grip to drag-reorder
   * blocks and a "+" to insert a paragraph below. Off by default. The main note
   * editor opts in; one-line surfaces like the inline task editor leave it off so
   * no stray grip appears beside them. Always off on the touch surface, which
   * has no hover to reveal the grip.
   */
  blockHandle?: boolean
  /**
   * Resolve an image `![…](…)` source to a displayable URL, possibly later;
   * unresolved images are skipped.
   */
  resolveImageUrl?: ImageUrlResolver
  /**
   * Render an embed source as host content (an inline PDF preview) instead of
   * an image; `undefined` defers to {@link resolveImageUrl}.
   */
  resolveEmbed?: EmbedResolver
  /**
   * Classify Obsidian `![[target]]` embeds as images, file pills, or note
   * chips; `undefined` leaves the source literal.
   */
  resolveWikiEmbed?: WikiEmbedResolver
  /** Source-backed readers for standalone `![[note]]` paragraphs. */
  renderNoteEmbed?: NoteEmbedRenderer
  /**
   * Vet an image `src` as a graph-relative asset path for {@link openAsset}.
   * Returns null for remote or unsafe sources.
   */
  resolveAssetOpenPath?: (src: string) => string | null
  /** Open a vetted graph-relative asset path in the OS default application. */
  openAsset?: (path: string) => MaybePromise<void>
  /**
   * Persist a pasted/dropped file (any kind) and return its markdown
   * destination, or null to decline. meowdown inserts `![](dest)` for images
   * and PDFs and `[name](dest)` for everything else.
   */
  saveFile?: ((file: File) => Promise<string | null>) | undefined
  /**
   * Claim a `[label](url)` link as a file attachment, rendered as an inline
   * file pill instead of a plain link. Clicking a pill routes through the
   * same href handling as a link click (asset opener, deep links, OS
   * opener). Must be pure; read once on first render, like `initialContent`.
   */
  resolveFileLink?: FileLinkResolver
  /** Resolve the file size a rendered file pill shows next to its name. */
  resolveFileInfo?: FileInfoResolver
  /**
   * Click on a `[[wiki link]]`. `event` is the originating click (or the
   * Mod-Enter key press that followed the link) — handlers read its
   * modifiers, e.g. ⌘-click opens the target in a new window.
   */
  onWikiLinkClick?: (options: {
    target: string
    openInNewWindow: boolean
    /** ⌥-click: peek the note over the editor rather than navigate. */
    peek?: boolean
  }) => void
  /**
   * Click or Mod-Enter on a rendered Markdown link or file pill. Omitted,
   * links do nothing.
   */
  onLinkClick?: LinkClickHandler
  /** Resolve privacy-gated metadata for an HTTP(S) link popup; unused while `privateNote`. */
  readonly resolveLinkPreview?: LinkPreviewResolver | undefined
  /**
   * Resolve the passive body of Meowdown's editor-scoped wiki-link hover
   * card. Resolving `null` (missing, ambiguous, or unavailable targets)
   * renders no card. Must be a stable function: a new identity re-runs the
   * resolution for the currently hovered link.
   */
  renderWikilinkHoverCard?: WikilinkHoverRenderer | undefined
  /** Click on an inline `#tag`. The tag name arrives without the leading `#`. */
  onTagClick?: (tag: string) => void
  /** Search notes for the `[[` autocomplete menu. */
  onWikilinkSearch?: WikilinkSearchHandler
  /** Search tags for the `#` autocomplete menu. */
  onTagSearch?: TagSearchHandler
  /**
   * Search prompts for the selection AI menu. Omitting it disables the menu
   * and its selection affordance entirely (e.g. for `private: true` notes).
   */
  onSelectionMenuSearch?: SelectionMenuSearchHandler | undefined
  /** Extra controls in the pending-replacement preview footer (e.g. Retry). */
  pendingReplacementActions?: ReactNode
  /** Called when a staged replacement is accepted or discarded. */
  onPendingReplacementResolve?: PendingReplacementResolveHandler
  /** Host rows for the `/` insert menu (note templates). */
  onSlashMenuSearch?: SlashMenuSearchHandler
  /** Handler when pressing ArrowUp/ArrowDown at the document edge. */
  onExitBoundary?: ExitBoundaryHandler | undefined
  /**
   * Ghost text over a leading empty H1 (the new-note flow's "Untitled");
   * omitted for documents without title semantics (the daily stream).
   */
  titlePlaceholder?: string
  /**
   * Extra classes for the editable root. The contenteditable is the editor's
   * root, so e.g. a `min-h-*` here makes the whole reserved area
   * click-to-focus (the daily stream uses this for per-day sizing).
   */
  className?: string
  /**
   * Text to find in this note. Every match is highlighted and the first one at
   * or after the caret is selected; an empty string (the default) clears the
   * highlights and leaves the caret alone.
   */
  searchQuery?: string
  /** Called when this note's match count or selected match changes. */
  onSearchChange?: (status: SearchStatus) => void
  /** Imperative handle (React 19 ref-as-prop). */
  handleRef?: Ref<NoteEditorHandle>
  /**
   * Extra nodes rendered inside meowdown's ProseKit context (rich modes) — e.g.
   * a feature keymap via `useKeymap`. They mount alongside the always-on
   * bullet-after-heading keymap.
   */
  children?: ReactNode
}

export function NoteEditor({
  initialContent,
  initialSelection,
  privateNote,
  readOnly = false,
  singleParagraph = false,
  onDocChange,
  markMode = 'hide',
  spellCheck = true,
  smoothCaretAnimation = true,
  timeFormat = '12h',
  bulletAfterHeading = false,
  backspaceDeletesEmptyFirstBlock = false,
  blockHandle = false,
  resolveImageUrl,
  resolveEmbed,
  resolveWikiEmbed,
  renderNoteEmbed,
  resolveAssetOpenPath,
  openAsset,
  saveFile,
  resolveFileLink,
  resolveFileInfo,
  onWikiLinkClick,
  onLinkClick,
  resolveLinkPreview,
  renderWikilinkHoverCard,
  onTagClick,
  onWikilinkSearch,
  onTagSearch,
  onSelectionMenuSearch,
  pendingReplacementActions,
  onPendingReplacementResolve,
  onSlashMenuSearch,
  onExitBoundary,
  children,
  titlePlaceholder,
  className,
  searchQuery,
  onSearchChange,
  handleRef,
}: NoteEditorProps): ReactElement {
  const { platform, logger } = useCoreServices()
  const touchEditor = platform.surface.touchEditor
  const menuBoundary = use(MenuBoundaryContext)
  const graphXPostResolver = useXPostResolver()
  const graphYouTubeVideoResolver = useYouTubeVideoResolver()
  const resolveWikilink = useWikilinkResolver()
  const innerRef = useRef<EditorHandle>(null)

  // Latest callbacks, read through refs so a changing prop identity never
  // rebuilds meowdown's extensions (the uncontrolled-editor contract).
  // TODO: This violates "Rule of hooks". Refactor this later.
  const onDocChangeRef = useRef(onDocChange)
  // The privacy policy is read at call time too: a resolver that runs after a
  // Lock toggle, even one held by a card that has not re-rendered yet, sees
  // the new policy.
  const privateNoteRef = useRef(privateNote)
  const graphXPostResolverRef = useRef(graphXPostResolver)
  const graphYouTubeVideoResolverRef = useRef(graphYouTubeVideoResolver)
  const onWikiLinkClickRef = useRef(onWikiLinkClick)
  const onTagClickRef = useRef(onTagClick)
  const resolveImageUrlRef = useRef(resolveImageUrl)
  const resolveEmbedRef = useRef(resolveEmbed)
  const resolveWikiEmbedRef = useRef(resolveWikiEmbed)
  const resolveAssetOpenPathRef = useRef(resolveAssetOpenPath)
  const openAssetRef = useRef(openAsset)
  const saveFileRef = useRef(saveFile)
  const resolveFileInfoRef = useRef(resolveFileInfo)
  const onExitBoundaryRef = useRef(onExitBoundary)
  useLayoutEffect(() => {
    onDocChangeRef.current = onDocChange
    privateNoteRef.current = privateNote
    graphXPostResolverRef.current = graphXPostResolver
    graphYouTubeVideoResolverRef.current = graphYouTubeVideoResolver
    onWikiLinkClickRef.current = onWikiLinkClick
    onTagClickRef.current = onTagClick
    resolveImageUrlRef.current = resolveImageUrl
    resolveEmbedRef.current = resolveEmbed
    resolveWikiEmbedRef.current = resolveWikiEmbed
    resolveAssetOpenPathRef.current = resolveAssetOpenPath
    openAssetRef.current = openAsset
    saveFileRef.current = saveFile
    resolveFileInfoRef.current = resolveFileInfo
    onExitBoundaryRef.current = onExitBoundary
  })

  const lightbox = useLightbox()
  const openLightbox = lightbox.open
  // Captured when the lightbox opens, so a later graph switch cannot retarget it.
  const [openLightboxImage, setOpenLightboxImage] = useState<(() => void) | null>(null)

  useImperativeHandle(
    handleRef,
    (): NoteEditorHandle => ({
      getMarkdown: () => innerRef.current?.getMarkdown() ?? '',
      setMarkdown: (markdown) => innerRef.current?.setMarkdown(markdown),
      // meowdown ≥0.33 collapses an active selection itself, so an insert
      // can never delete selected text — plain delegation is the whole story.
      insertMarkdown: (markdown) => innerRef.current?.insertMarkdown(markdown),
      focus: () => innerRef.current?.focus(),
      setSelection: (position) => innerRef.current?.setSelection(position),
      getSelection: () => innerRef.current?.getSelection(),
      getSelectedText: () => innerRef.current?.getSelectedText() ?? '',
      openSelectionMenu: () => innerRef.current?.openSelectionMenu(),
      startPendingReplacement: (options) => {
        return innerRef.current?.startPendingReplacement(options) ?? false
      },
      appendPendingReplacementText: (text) => innerRef.current?.appendPendingReplacementText(text),
      acceptPendingReplacement: (options) => innerRef.current?.acceptPendingReplacement(options),
      discardPendingReplacement: () => innerRef.current?.discardPendingReplacement(),
      findNext: () => innerRef.current?.findNext(),
      findPrevious: () => innerRef.current?.findPrevious(),
      revealHeading: (fragment) => innerRef.current?.revealHeading(fragment) ?? false,
      revealSourceRange: (from, to) => {
        const editor = innerRef.current?.getEditor()
        if (editor === undefined || !editor.mounted) return false
        const map = createMarkdownSourceMap(editor.state.doc)
        const first = map.sourceToEditor(from, 1)
        const last = map.sourceToEditor(to, -1)
        if (first === null || last === null) return false
        const anchor = TextSelection.near(editor.state.doc.resolve(first), 1).from
        const head = TextSelection.near(editor.state.doc.resolve(last), -1).to
        editor.view.dispatch(
          editor.state.tr
            .setSelection(TextSelection.create(editor.state.doc, anchor, head))
            .scrollIntoView(),
        )
        editor.focus()
        return true
      },
    }),
    [],
  )

  const handleDocChange = useCallback(() => {
    onDocChangeRef.current?.()
  }, [])

  const handleExitBoundary: ExitBoundaryHandler = useCallback(
    (options) => onExitBoundaryRef.current?.(options) ?? false,
    [],
  )

  const handleWikilinkClick = useCallback(
    (payload: { target: string; event: MouseEvent | KeyboardEvent; mod: boolean }) => {
      return onWikiLinkClickRef.current?.({
        target: payload.target,
        openInNewWindow: payload.mod,
        peek: !payload.mod && payload.event.altKey,
      })
    },
    [],
  )
  const handleTagClick = useCallback(
    (payload: { tag: string }) => onTagClickRef.current?.(payload.tag),
    [],
  )
  // A private note shows graph attachments only; this also covers hosts that
  // pass no resolver.
  const handleResolveImageUrl: ImageUrlResolver = useCallback((src) => {
    const resolver = resolveImageUrlRef.current
    return privateNoteRef.current ? localImagesOnly(resolver)(src) : resolver?.(src)
  }, [])
  const handleResolveXPost: XPostResolver = useCallback(
    (url) => (privateNoteRef.current ? resolveNoXPost : graphXPostResolverRef.current)(url),
    [],
  )
  const handleResolveYouTubeVideo: YouTubeVideoResolver = useCallback((url) => {
    return (privateNoteRef.current ? resolveNoYouTubeVideo : graphYouTubeVideoResolverRef.current)(
      url,
    )
  }, [])
  const handleResolveEmbed: EmbedResolver = useCallback((src) => resolveEmbedRef.current?.(src), [])
  const handleResolveWikiEmbed: WikiEmbedResolver = useCallback(
    (embed) => resolveWikiEmbedRef.current?.(embed),
    [],
  )
  const handleFilePaste = useCallback(
    async (file: File) => (await saveFileRef.current?.(file)) ?? undefined,
    [],
  )
  const handleResolveFileInfo: FileInfoResolver = useCallback(
    (href) => resolveFileInfoRef.current?.(href),
    [],
  )
  const handleImageClick: ImageClickHandler = useCallback(
    // Touch surfaces deliver the tap's `touchend` instead of a click —
    // meowdown cancels it so iOS WebKit can't focus the editor (and raise
    // the keyboard) under the opening lightbox.
    ({ src, alt, element, event }) => {
      if (isPdfAttachmentPath(src)) {
        // A click on a PDF embed's page does nothing (the box scrolls).
        // Enter on the embed, selected with the arrow keys, opens the PDF in
        // the default app, as a double-click does through the embed itself.
        if (event instanceof KeyboardEvent) {
          const openPath = resolveAssetOpenPathRef.current?.(src) ?? null
          if (openPath !== null) {
            void Promise.resolve(openAssetRef.current?.(openPath)).catch((cause) => {
              logger.error('open PDF failed:', errorMessage(cause))
            })
          }
        }
        return
      }
      // The lightbox loads what the preview may load, through the same policy.
      void Promise.resolve(handleResolveImageUrl(src)).then((displayUrl) => {
        if (displayUrl === undefined) {
          return
        }
        const openPath = resolveAssetOpenPathRef.current?.(src) ?? null
        const openImage = openAssetRef.current ?? null
        setOpenLightboxImage(() => {
          return openPath !== null && openImage !== null
            ? () => {
                void Promise.resolve(openImage(openPath)).catch((cause) => {
                  logger.error('open image failed:', errorMessage(cause))
                })
              }
            : null
        })
        openLightbox({ type: 'image', src: displayUrl, alt }, element)
      })
    },
    [handleResolveImageUrl, logger, openLightbox],
  )

  const handleXPostMediaClick: XPostMediaClickHandler = useCallback(
    (event) => {
      // Without this the card opens the photo URL or plays the video in place.
      event.preventDefault()
      setOpenLightboxImage(null)
      openLightbox(lightboxItemFromXPostMedia(event.detail.media), event.detail.element)
    },
    [openLightbox],
  )

  const handleYouTubeVideoClick: YouTubeVideoClickHandler = useCallback(
    (event) => {
      // Without this the card plays the video in place.
      event.preventDefault()
      setOpenLightboxImage(null)
      const { video, short, videoId, element } = event.detail
      openLightbox(
        {
          type: 'frame',
          src: `${YOUTUBE_RELAY_URL}#v=${videoId}`,
          title: video.title || 'YouTube video',
          poster: video.thumbnail_url,
          width: short ? 9 : 16,
          height: short ? 16 : 9,
        },
        element,
      )
    },
    [openLightbox],
  )

  return (
    <>
      <MarkdownEditor
        resolveXPost={handleResolveXPost}
        resolveYouTubeVideo={handleResolveYouTubeVideo}
        mediaUrlProtocols={X_MEDIA_URL_PROTOCOLS}
        remoteMedia={!privateNote}
        embedPaste={!privateNote}
        readOnly={readOnly}
        handleRef={innerRef}
        mode={markMode}
        initialMarkdown={initialContent}
        initialSelection={initialSelection}
        singleParagraph={singleParagraph}
        // On the touch surface spellcheck is pinned off regardless of the
        // setting: iOS derives the keyboard's smart-quotes/smart-dashes traits
        // from it at focus time, and smart punctuation corrupts markdown
        // syntax ([[ wiki links, code spans, --- fences) — Plan 19 gate.
        // Autocorrect is independent and stays on.
        spellCheck={touchEditor ? false : spellCheck}
        autoCorrect={touchEditor ? true : undefined}
        autoCapitalize={touchEditor ? 'sentences' : undefined}
        // Hides system writing suggestions such as the macOS "Write with Siri" prompt.
        writingSuggestions={false}
        searchQuery={searchQuery ?? ''}
        onSearchChange={onSearchChange}
        // Reflect's implementation-neutral `12h`/`24h` maps to meowdown's
        // `12`/`24` here at the boundary, like `markModeFromSyntax`.
        timeFormat={timeFormat === '24h' ? '24' : '12'}
        caretGlide={smoothCaretAnimation}
        bulletAfterHeading={bulletAfterHeading}
        backspaceDeletesEmptyFirstBlock={backspaceDeletesEmptyFirstBlock}
        // Pinned off on the touch surface regardless of the caller: the grip is
        // revealed on hover and drag-reorders blocks with a pointer, neither of
        // which a touch webview can express. Turning it off also drops the drop
        // indicator, which meowdown gates on the same prop.
        blockHandle={touchEditor ? false : blockHandle}
        editorClassName={cn('reflect-editor', className)}
        placeholder={titlePlaceholder}
        onDocChange={handleDocChange}
        onWikilinkClick={handleWikilinkClick}
        onTagClick={handleTagClick}
        onLinkClick={onLinkClick}
        onFileClick={onLinkClick}
        resolveLinkPreview={privateNote ? undefined : resolveLinkPreview}
        onImageClick={handleImageClick}
        onXPostMediaClick={handleXPostMediaClick}
        onYouTubeVideoClick={handleYouTubeVideoClick}
        onWikilinkSearch={onWikilinkSearch}
        onTagSearch={onTagSearch}
        onSelectionMenuSearch={onSelectionMenuSearch}
        collisionBoundary={menuBoundary}
        pendingReplacementActions={pendingReplacementActions}
        onPendingReplacementResolve={onPendingReplacementResolve}
        onSlashMenuSearch={onSlashMenuSearch}
        resolveImageUrl={handleResolveImageUrl}
        resolveEmbed={handleResolveEmbed}
        resolveWikiEmbed={handleResolveWikiEmbed}
        {...(renderNoteEmbed !== undefined ? { renderNoteEmbed } : {})}
        resolveWikilink={resolveWikilink}
        onFilePaste={handleFilePaste}
        shouldEmbedFile={shouldEmbedFile}
        titleFromFile={noteTitleFromFile}
        resolveFileLink={resolveFileLink}
        resolveFileInfo={handleResolveFileInfo}
        onExitBoundary={handleExitBoundary}
      >
        {/* Only a pane that persists files gets the toolbar's attach button;
            `handleFilePaste` is the same handler meowdown pastes through. */}
        <FormattingToolbarBridge saveFile={saveFile !== undefined ? handleFilePaste : undefined} />
        {renderWikilinkHoverCard !== undefined ? (
          <WikilinkHoverCard>{renderWikilinkHoverCard}</WikilinkHoverCard>
        ) : null}
        {children}
      </MarkdownEditor>
      <MediaLightbox lightbox={lightbox} onOpenImage={openLightboxImage} />
    </>
  )
}
