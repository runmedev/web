import { useCompactLayout } from '../../lib/compactLayout'
import { canLoadContentAsset } from '../../lib/externalServices'
/**
 * MarkdownCell - In-place markdown rendering component (Jupyter-style)
 *
 * This component implements Jupyter-style in-place markdown rendering:
 * - When `rendered=true`: Shows rendered markdown HTML
 * - When `rendered=false`: Shows the Monaco editor for editing
 * - Focus the rendered cell and press Escape to open the source
 * - Pressing Escape or running the cell switches back to render mode
 *
 * State Management:
 * - `rendered` boolean controls which view is shown
 * - The component swaps between Editor and rendered markdown in-place
 * - No separate output cell is needed for markdown cells
 *
 * Security Note:
 * - Raw HTML is disabled by default for security (XSS prevention)
 * - Only trusted markdown features are rendered via remark-gfm
 */

import {
  type ChangeEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { create } from '@bufbuild/protobuf'
import { parser_pb } from '../../runme/client'
import type { CellData } from '../../lib/notebookData'
import type { CellFocusRole } from '../../lib/notebookActiveCellState'
import {
  captureRenderedMarkdownRange,
  createRenderedMarkdownProjectionPlugin,
  RENDERED_MARKDOWN_PROJECTION_NAME,
  RENDERED_MARKDOWN_PROJECTION_VERSION,
  type RenderedMarkdownProjection,
  type RenderedMarkdownSelectionDraft,
} from '../../lib/markdown/renderedMarkdownProjection'
import {
  registerRenderedMarkdownCommentHighlights,
  type RenderedMarkdownCommentRange,
} from '../../lib/markdown/renderedMarkdownCommentHighlights'
import type { CommentSourceRange } from '../CommentedSourceRun'
import Editor from './Editor'
import { fontSettings } from './CellConsole'

/**
 * Custom markdown components for consistent styling.
 * These match the styling used elsewhere in the app for markdown rendering.
 */
const markdownComponents: Components = {
  h1: ({ children, ...props }) => (
    <h1 className="text-2xl font-bold mb-4 mt-6 text-nb-text" {...props}>
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2 className="text-xl font-bold mb-3 mt-5 text-nb-text" {...props}>
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3 className="text-lg font-semibold mb-2 mt-4 text-nb-text" {...props}>
      {children}
    </h3>
  ),
  p: ({ children, ...props }) => (
    <p className="mb-3 text-nb-text leading-relaxed" {...props}>
      {children}
    </p>
  ),
  ul: ({ children, ...props }) => (
    <ul className="list-disc list-inside mb-3 ml-4 text-nb-text" {...props}>
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol className="list-decimal list-inside mb-3 ml-4 text-nb-text" {...props}>
      {children}
    </ol>
  ),
  li: ({ children, ...props }) => (
    <li className="mb-1" {...props}>
      {children}
    </li>
  ),
  code: ({ children, className, ...props }) => {
    const isInline = !className
    if (isInline) {
      return (
        <code
          className="bg-nb-surface-2 px-1.5 py-0.5 rounded text-[12.6px] font-mono text-nb-text"
          {...props}
        >
          {children}
        </code>
      )
    }
    return (
      <code className={`block text-[12.6px] font-mono ${className}`} {...props}>
        {children}
      </code>
    )
  },
  pre: ({ children, ...props }) => (
    <pre
      className="bg-nb-surface-2 p-3 rounded-md overflow-x-auto mb-3"
      tabIndex={0}
      aria-label="Scrollable code block"
      {...props}
    >
      {children}
    </pre>
  ),
  blockquote: ({ children, ...props }) => (
    <blockquote
      className="border-l-4 border-nb-border-strong pl-4 italic text-nb-text-muted my-3"
      {...props}
    >
      {children}
    </blockquote>
  ),
  table: ({ children, ...props }) => (
    <div
      className="overflow-x-auto mb-3"
      tabIndex={0}
      role="region"
      aria-label="Scrollable table"
    >
      <table className="min-w-full border border-nb-border-strong" {...props}>
        {children}
      </table>
    </div>
  ),
  th: ({ children, ...props }) => (
    <th
      className="border border-nb-border-strong bg-nb-surface-2 px-3 py-2 text-left font-semibold"
      {...props}
    >
      {children}
    </th>
  ),
  td: ({ children, ...props }) => (
    <td className="border border-nb-border-strong px-3 py-2" {...props}>
      {children}
    </td>
  ),
  hr: (props) => <hr className="my-4 border-nb-border-strong" {...props} />,
  img: ({ src, alt, ...props }) =>
    !canLoadContentAsset(src) ? (
      <span role="note">External image unavailable: {alt || src}</span>
    ) : (
      <img
        src={src}
        alt={alt || ''}
        className="max-w-full h-auto rounded-md my-2"
        {...props}
      />
    ),
}

interface MarkdownCellProps {
  /** The CellData object containing the markdown content and state */
  cellData: CellData
  /** Selected language shown in the footer selector */
  selectedLanguage: string
  /** ID for the language selector element */
  languageSelectId: string
  /** Supported language options for converting markdown/code cells */
  languageOptions: readonly { label: string; value: string }[]
  /** Shared language change handler from parent Action component */
  onLanguageChange: (event: ChangeEvent<HTMLSelectElement>) => void
  /** Incrementing signal to force editor mode after conversion to markdown */
  forceEditRequest?: number
  /** Whether this cell is the persisted active cell for the visible notebook */
  isActiveCell?: boolean
  /** Which markdown surface was last active for this cell */
  activeFocusRole?: CellFocusRole
  /** Whether the visible browser tab is currently focused */
  isWindowFocused?: boolean
  /** Notify parent when markdown focus target changes explicitly */
  onFocusRoleChange?: (focusRole: CellFocusRole) => void
  /** Intercept links that should open inside the current Runme workspace. */
  onLinkClick?: (href: string) => boolean
  /** Allow source inspection, but prevent content and metadata changes. */
  readOnly?: boolean
  /** Resolved open-comment ranges to keep visible in rendered Markdown. */
  commentRanges?: readonly RenderedMarkdownCommentRange[]
  commentSourceRanges?: CommentSourceRange[]
  onCommentSelection?: React.ComponentProps<typeof Editor>['onCommentSelection']
  onSelectComment?: (id: string) => void
  /** Open the cell context menu with a lazily captured rendered selection. */
  onRenderedSelectionContextMenu?: (request: {
    x: number
    y: number
    selectedText: string
    captureSelection: () => RenderedMarkdownSelectionDraft | null
  }) => void
}

function sameCommentRanges(
  left: readonly RenderedMarkdownCommentRange[] | undefined,
  right: readonly RenderedMarkdownCommentRange[] | undefined
): boolean {
  const leftRanges = left ?? []
  const rightRanges = right ?? []
  return (
    leftRanges.length === rightRanges.length &&
    leftRanges.every((range, index) => {
      const other = rightRanges[index]
      return (
        range.start === other?.start &&
        range.end === other?.end &&
        range.onSelect === other?.onSelect &&
        Boolean(range.active) === Boolean(other?.active)
      )
    })
  )
}

/**
 * MarkdownCell renders markdown content in-place with edit/render mode toggle.
 *
 * Interaction patterns (Jupyter-style):
 * - Focus the rendered cell and press Escape to enter edit mode
 * - Press Escape while editing → render markdown (if not empty)
 * - Focusing another notebook cell → render markdown (if not empty)
 * - Empty cells start in edit mode and stay in edit mode
 */
const MarkdownCell = memo(
  ({
    cellData,
    selectedLanguage,
    languageSelectId,
    languageOptions,
    onLanguageChange,
    forceEditRequest = 0,
    isActiveCell = false,
    activeFocusRole = 'editor',
    isWindowFocused = false,
    onFocusRoleChange,
    onLinkClick,
    readOnly = false,
    commentRanges = [],
    commentSourceRanges = [],
    onSelectComment,
    onCommentSelection,
    onRenderedSelectionContextMenu,
  }: MarkdownCellProps) => {
    // Subscribe to cell data changes using useSyncExternalStore for tearing-safe reads
    const compact = useCompactLayout()
    const cell = useSyncExternalStore(
      useCallback(
        (listener) => cellData.subscribeToContentChange(listener),
        [cellData]
      ),
      useCallback(() => cellData.snapshot, [cellData]),
      useCallback(() => cellData.snapshot, [cellData])
    )

    // `rendered` state controls whether we show rendered markdown or the editor
    // Start in rendered mode unless the cell is empty (new cell)
    const [rendered, setRendered] = useState(() => {
      const value = cell?.value ?? ''
      if (readOnly) {
        return true
      }
      if (value.trim() && isActiveCell && activeFocusRole === 'editor') {
        return false
      }
      return value.trim().length > 0
    })
    const cellRef = useRef<HTMLDivElement>(null)
    const renderedRef = useRef<HTMLDivElement | null>(null)
    const projectionRef = useRef<RenderedMarkdownProjection | null>(null)
    const commentHighlightOwnerRef = useRef<object>({})
    const previousShouldOwnFocusRef = useRef(false)
    const previousFocusRoleRef = useRef(activeFocusRole)
    const [editorFocusIntent, setEditorFocusIntent] = useState(false)
    const [renderedFocusIntent, setRenderedFocusIntent] = useState(false)

    // Get the current cell value
    const value = cell?.value ?? ''
    const canOpenSource = !readOnly || Boolean(value.trim())
    const shouldOwnFocus = isActiveCell && isWindowFocused
    const tracksActiveCell = Boolean(onFocusRoleChange)

    /**
     * Activating a cell also runs focus restoration. Preserve focus already
     * inside it, so a newly focused table, code scroller, or link receives
     * the user's next key instead of losing focus to the rendered wrapper.
     */
    const restoreRenderedFocus = useCallback(() => {
      const root = renderedRef.current
      const selection = root?.ownerDocument.getSelection()
      if (
        selection &&
        !selection.isCollapsed &&
        root?.contains(selection.anchorNode)
      )
        return
      if (root && !root.contains(root.ownerDocument.activeElement)) {
        root.focus({ preventScroll: true })
      }
    }, [])

    // Enforce invariant: empty cells must be in edit mode.
    // This handles external changes (undo/redo, sync) that clear the value.
    useEffect(() => {
      if (!readOnly && !value.trim() && rendered) {
        setRendered(false)
      }
    }, [readOnly, value, rendered])

    useEffect(() => {
      if (!readOnly && forceEditRequest > 0) {
        setRendered(false)
        setEditorFocusIntent(true)
      }
    }, [forceEditRequest, readOnly])

    // The Edit button can be a screenful below the start of a long cell.
    // Reveal its source after the swap, without moving on subsequent keystrokes.
    useLayoutEffect(() => {
      if (editorFocusIntent && !rendered && compact) {
        cellRef.current?.scrollIntoView({ block: 'start' })
      }
    }, [compact, editorFocusIntent, rendered])

    useEffect(() => {
      if (!editorFocusIntent || rendered) {
        return
      }
      setEditorFocusIntent(false)
    }, [editorFocusIntent, rendered])

    useEffect(() => {
      if (!renderedFocusIntent || !rendered) {
        return
      }
      renderedRef.current?.focus({ preventScroll: true })
      setRenderedFocusIntent(false)
    }, [rendered, renderedFocusIntent])

    useEffect(() => {
      const previouslyOwnedFocus = previousShouldOwnFocusRef.current
      previousShouldOwnFocusRef.current = shouldOwnFocus
      const previousRole = previousFocusRoleRef.current
      previousFocusRoleRef.current = activeFocusRole
      // Selecting a saved source comment changes the focus role even if this
      // cell already owns focus. Honor that explicit navigation request.
      if (
        !shouldOwnFocus ||
        (previouslyOwnedFocus && previousRole === activeFocusRole)
      ) {
        return
      }
      if (
        (activeFocusRole === 'editor' && canOpenSource) ||
        (!readOnly && !value.trim())
      ) {
        setRendered(false)
        return
      }
      setRendered(true)
      restoreRenderedFocus()
    }, [
      activeFocusRole,
      canOpenSource,
      readOnly,
      restoreRenderedFocus,
      shouldOwnFocus,
      value,
    ])

    useEffect(() => {
      if (!shouldOwnFocus || activeFocusRole !== 'rendered' || !rendered) {
        return
      }
      restoreRenderedFocus()
    }, [activeFocusRole, rendered, restoreRenderedFocus, shouldOwnFocus])

    useEffect(() => {
      if (!tracksActiveCell || isActiveCell || rendered || !value.trim()) {
        return
      }
      setRendered(true)
    }, [isActiveCell, rendered, tracksActiveCell, value])

    /**
     * Open the source and transfer focus to the editor.
     */
    const handleOpenSource = useCallback(() => {
      if (!canOpenSource) {
        return
      }
      setRendered(false)
      setEditorFocusIntent(true)
      onFocusRoleChange?.('editor')
    }, [canOpenSource, onFocusRoleChange])

    const handleRenderedContextMenu = useCallback(
      (event: ReactMouseEvent<HTMLDivElement>) => {
        const root = renderedRef.current
        const projection = projectionRef.current
        const selection = document.getSelection()
        if (
          !root ||
          !projection ||
          !selection ||
          !cell?.refId ||
          !onRenderedSelectionContextMenu ||
          selection.rangeCount !== 1 ||
          selection.isCollapsed
        ) {
          return
        }
        const range = selection.getRangeAt(0)
        if (
          !root.contains(range.startContainer) ||
          !root.contains(range.endContainer)
        ) {
          return
        }

        event.preventDefault()
        event.stopPropagation()
        const rangeSnapshot = range.cloneRange()
        const hasPointerPosition = event.clientX !== 0 || event.clientY !== 0
        const rangeRect = hasPointerPosition
          ? null
          : range.getBoundingClientRect()
        onRenderedSelectionContextMenu({
          x: hasPointerPosition ? event.clientX : (rangeRect?.left ?? 0),
          y: hasPointerPosition ? event.clientY : (rangeRect?.bottom ?? 0),
          selectedText: selection.toString(),
          captureSelection: () =>
            captureRenderedMarkdownRange({
              root,
              range: rangeSnapshot,
              cellId: cell.refId,
              source: value,
              projection,
            }),
        })
      },
      [cell?.refId, onRenderedSelectionContextMenu, value]
    )

    // Escape toggles the focused cell. Enter and Space on nested links and
    // scrollable regions retain their normal activation and scrolling behavior.
    const handleRenderedKeyDown = useCallback(
      (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.repeat) return
        if (
          event.key === 'Escape' ||
          (event.target === event.currentTarget &&
            (event.key === 'Enter' || event.key === ' '))
        ) {
          event.preventDefault()
          event.stopPropagation()
          handleOpenSource()
        }
      },
      [handleOpenSource]
    )

    // The touch action and keyboard paths share the empty-cell and focus rules.
    const showPreview = useCallback(() => {
      if (!value.trim()) return
      setRendered(true)
      setRenderedFocusIntent(true)
      onFocusRoleChange?.('rendered')
    }, [onFocusRoleChange, value])

    /**
     * Handle keyboard events on the editor container.
     * Escape key switches back to rendered mode (if not empty).
     */
    const handleEditorKeyDown = useCallback(
      (event: KeyboardEvent<HTMLDivElement>) => {
        if (
          event.key === 'Escape' &&
          !event.repeat &&
          !event.defaultPrevented
        ) {
          // Only render if there's content; empty cells stay in edit mode
          if (value.trim()) {
            event.preventDefault()
            event.stopPropagation()
            showPreview()
          }
        }
      },
      [showPreview, value]
    )

    /**
     * Handle content changes from the editor.
     * Updates the cell data.
     */
    const handleEditorChange = useCallback(
      (newValue: string) => {
        if (!cell) return
        if (readOnly) return
        const updated = create(parser_pb.CellSchema, cell)
        updated.value = newValue
        cellData.update(updated)
      },
      [cell, cellData, readOnly]
    )

    /**
     * Handle "run" action for markdown cells - just renders the markdown.
     */
    const handleRun = useCallback(() => {
      if (!readOnly) showPreview()
    }, [readOnly, showPreview])

    const renderedMarkdownComponents = useMemo<Components>(
      () => ({
        ...markdownComponents,
        a: ({ children, href, ...props }) => (
          <a
            href={href}
            className="text-blue-600 hover:underline"
            target="_blank"
            rel="noopener noreferrer"
            {...props}
            onClick={(event) => {
              event.stopPropagation()
              event.preventDefault()
              if (href && onLinkClick?.(href)) {
                return
              }
              if (href) {
                window.open(href, '_blank', 'noopener,noreferrer')
              }
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {children}
          </a>
        ),
      }),
      [onLinkClick]
    )

    const projectionPlugin = useMemo(
      () =>
        createRenderedMarkdownProjectionPlugin((projection) => {
          projectionRef.current = projection
        }),
      []
    )

    // Memoize the rendered markdown to avoid unnecessary re-renders
    const renderedMarkdown = useMemo(() => {
      if (!value.trim()) {
        return (
          <div className="text-nb-text-faint italic py-2">
            {readOnly
              ? 'This read-only markdown cell is empty.'
              : 'Edit markdown...'}
          </div>
        )
      }
      return (
        <div className="prose prose-sm max-w-none [&>:first-child]:mt-0 [&>:last-child]:mb-0">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[projectionPlugin]}
            components={renderedMarkdownComponents}
          >
            {value}
          </ReactMarkdown>
        </div>
      )
    }, [projectionPlugin, readOnly, renderedMarkdownComponents, value])

    useLayoutEffect(() => {
      const root = renderedRef.current
      if (!rendered || !root || commentRanges.length === 0) {
        return
      }
      return registerRenderedMarkdownCommentHighlights(
        commentHighlightOwnerRef.current,
        root,
        commentRanges
      )
    }, [commentRanges, rendered, value])

    if (!cell) {
      return null
    }

    return (
      <div
        ref={cellRef}
        id={`markdown-cell-${cell.refId}`}
        className="markdown-cell relative w-full min-w-0"
        data-testid="markdown-cell"
        data-rendered={rendered}
      >
        {rendered ? (
          // Rendered text remains selectable while the cell owns keyboard focus.
          <>
            <div
              id={`markdown-rendered-${cell.refId}`}
              className="notebook-markdown cursor-text rounded-nb-md border border-transparent px-2 py-1.5 transition-[border-color,background-color,box-shadow] duration-200 hover:border-nb-border hover:bg-nb-surface-2/60 hover:shadow-nb-xs"
              onMouseDown={(event) => {
                const selection =
                  event.currentTarget.ownerDocument.getSelection()
                if (
                  event.button === 2 &&
                  selection &&
                  !selection.isCollapsed &&
                  event.currentTarget.contains(selection.anchorNode)
                )
                  event.preventDefault()
              }}
              onKeyDown={canOpenSource ? handleRenderedKeyDown : undefined}
              ref={renderedRef}
              tabIndex={canOpenSource ? 0 : undefined}
              aria-keyshortcuts={
                canOpenSource ? 'Escape Enter Space' : undefined
              }
              role={canOpenSource && !compact ? 'button' : undefined}
              aria-label={
                compact
                  ? undefined
                  : canOpenSource
                    ? readOnly
                      ? 'Press Escape to view read-only markdown source'
                      : 'Press Escape to edit markdown'
                    : undefined
              }
              data-testid="markdown-rendered"
              data-runme-cell-id={cell.refId}
              data-runme-surface="rendered-markdown"
              data-runme-projection={`${RENDERED_MARKDOWN_PROJECTION_NAME}@${RENDERED_MARKDOWN_PROJECTION_VERSION}`}
              data-runme-comment-range-count={commentRanges.length || undefined}
              data-cell-focus-role="rendered"
              aria-describedby={
                commentRanges.length > 0
                  ? `markdown-comment-ranges-${cell.refId}`
                  : undefined
              }
              onFocus={() => onFocusRoleChange?.('rendered')}
              onContextMenu={handleRenderedContextMenu}
            >
              {commentRanges.length > 0 && (
                <span
                  id={`markdown-comment-ranges-${cell.refId}`}
                  className="sr-only"
                >
                  {commentRanges.length} commented text{' '}
                  {commentRanges.length === 1 ? 'range' : 'ranges'} in this
                  cell.
                </span>
              )}
              {renderedMarkdown}
            </div>
            {compact && !readOnly && (
              <button
                type="button"
                className="touch-edit"
                aria-label="Edit Markdown"
                onClick={handleOpenSource}
              >
                Edit
              </button>
            )}
            {readOnly && canOpenSource && (
              <button
                type="button"
                className="view-markdown-source ml-4 mt-1 rounded-nb-sm border border-nb-border px-2 py-1 text-xs text-nb-text-muted hover:bg-nb-surface-2 focus-visible:outline focus-visible:outline-nb-accent"
                onClick={(event) => {
                  event.stopPropagation()
                  handleOpenSource()
                }}
              >
                View Markdown source
              </button>
            )}
          </>
        ) : (
          // Editor view - Escape, run, or focusing another cell renders it
          <div
            id={`markdown-editor-${cell.refId}`}
            className="preview-editor rounded-nb-md border border-nb-accent shadow-nb-sm overflow-hidden w-full min-w-0 max-w-full transition-shadow duration-200"
            onKeyDownCapture={handleEditorKeyDown}
            data-testid="markdown-editor"
            data-cell-focus-role="editor"
          >
            <Editor
              commentRanges={commentSourceRanges}
              onCommentSelection={onCommentSelection}
              onSelectComment={onSelectComment}
              id={`md-editor-${cell.refId}`}
              value={value}
              language="markdown"
              fontSize={fontSettings.fontSize}
              fontFamily={fontSettings.fontFamily}
              shouldFocus={
                !rendered &&
                ((shouldOwnFocus && activeFocusRole === 'editor') ||
                  editorFocusIntent)
              }
              onFocus={() => onFocusRoleChange?.('editor')}
              readOnly={readOnly}
              onChange={handleEditorChange}
              onEnter={handleRun}
            />
            <div className="cell-toolbar">
              <div className="flex items-center gap-3">
                <select
                  id={languageSelectId}
                  value={selectedLanguage}
                  onChange={onLanguageChange}
                  disabled={readOnly}
                  className="toolbar-select"
                >
                  {languageOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              {compact ? (
                <button
                  type="button"
                  className="touch-preview"
                  disabled={!value.trim()}
                  onClick={showPreview}
                >
                  Preview
                </button>
              ) : (
                <div className="text-xs text-nb-text-muted">
                  {readOnly && 'Read-only. '}Press{' '}
                  <kbd className="px-1 py-0.5 bg-nb-surface-3 rounded">Esc</kbd>{' '}
                  {readOnly ? 'to render' : 'or run the cell to render'}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    )
  },
  (prevProps, nextProps) => {
    return (
      prevProps.cellData === nextProps.cellData &&
      prevProps.selectedLanguage === nextProps.selectedLanguage &&
      prevProps.languageSelectId === nextProps.languageSelectId &&
      prevProps.forceEditRequest === nextProps.forceEditRequest &&
      prevProps.isActiveCell === nextProps.isActiveCell &&
      prevProps.activeFocusRole === nextProps.activeFocusRole &&
      prevProps.isWindowFocused === nextProps.isWindowFocused &&
      prevProps.onFocusRoleChange === nextProps.onFocusRoleChange &&
      prevProps.onLinkClick === nextProps.onLinkClick &&
      prevProps.readOnly === nextProps.readOnly &&
      sameCommentRanges(prevProps.commentRanges, nextProps.commentRanges) &&
      prevProps.commentSourceRanges === nextProps.commentSourceRanges &&
      prevProps.onCommentSelection === nextProps.onCommentSelection &&
      prevProps.onSelectComment === nextProps.onSelectComment &&
      prevProps.onRenderedSelectionContextMenu ===
        nextProps.onRenderedSelectionContextMenu
    )
  }
)

MarkdownCell.displayName = 'MarkdownCell'

export default MarkdownCell
