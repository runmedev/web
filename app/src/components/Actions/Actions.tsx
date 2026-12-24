import { useCompactLayout } from '../../lib/compactLayout'
import { isAgentDocumentUri } from '../../lib/agentFeed/conversations'
import { CellPageMove, CellPageMoveContext } from './CellPageMove'
import { openLinkedNotebookPage } from '../../lib/openLinkedNotebookPage'
import { NotebookPageTabMenu } from './NotebookPageTabMenu'
import { CELL_PAGE, notebookPages, resolvePage } from '../../lib/notebookPages'
import {
  notebookPageUri,
  parseNotebookPageUri,
} from '../../lib/workspaceDocuments/workspaceDocumentTypes'
import { AGENT_MONITOR_MIME } from '../../lib/agents/types'
import { outputReferenceSource } from '../../lib/outputReferenceRuntime'
import { OutputReferenceCell } from './OutputReferenceCell'
import {
  formatOutputReference,
  parseOutputReference,
  type OutputReference,
  isOutputReferenceCell,
  OUTPUT_REFERENCE_LANGUAGE,
} from '../../lib/outputReference'
import { hasStartupDocumentRequest } from '../../lib/startupNavigation'
import {
  type ChangeEvent,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { create } from '@bufbuild/protobuf'
import { useCommentAuthor } from '../../contexts/GoogleAuthContext'
import { NotebookReviewFlow } from '../OperationLogSuggestions/NotebookReviewFlow'
import {
  projectSourceCommentRange,
  renderedSelectionRange,
} from '../../lib/markdown/sourceCommentProjection'
import type { CommentSourceRange } from '../CommentedSourceRun'
import { captureCommentSnapshot } from '../../lib/captureCommentSnapshot'
import { Button, DropdownMenu, ScrollArea, Tabs, Text, Tooltip } from '@radix-ui/themes'

import { NotebookPropertiesDialog } from '../NotebookPropertiesDialog'
import {
  AUTO_IPYNB_KEY,
  DERIVED_NOTEBOOK_KEY,
  parseDerivedSource,
} from '../../lib/derivedNotebook'

import {
  ArrowPathIcon,
  EllipsisHorizontalIcon,
  ChatBubbleLeftIcon,
  LinkIcon,
  LockClosedIcon,
  PaperClipIcon,
  PhotoIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid'
import { MimeType, RunmeMetadataKey, parser_pb } from '../../runme/client'
import { CellData } from '../../lib/notebookData'
import { useNotebookContext } from '../../contexts/NotebookContext'
import type { OpenNotebookEntry } from '../../lib/notebookDataController'
import type { NotebookOwnershipRecord } from '../../lib/tabCoordination/notebookOwnership'
import { useNotebookStore } from '../../contexts/NotebookStoreContext'
import { useWorkspaceDocumentContext } from '../../contexts/WorkspaceDocumentContext'
import { useOutput } from '../../contexts/OutputContext'
import CellConsole, { fontSettings } from './CellConsole'
import Editor from './Editor'
import HtmlCell from './HtmlCell'
import MarkdownCell from './MarkdownCell'
import ResourceCell from './ResourceCell'
import { appLogger } from '../../lib/logging/runtime'
import {
  createNotebookActiveCellState,
  loadNotebookActiveCellMap,
  persistNotebookActiveCellMap,
  type CellFocusRole,
  type NotebookActiveCellMap,
  type NotebookActiveCellState,
} from '../../lib/notebookActiveCellState'
import {
  copyGoogleColabNotebookUrl,
  copyGoogleColabNotebookMarkdownLink,
  copyNotebookCellMarkdownLink,
  copyNotebookCellShareUrl,
  copyNotebookMarkdownLink,
  copyNotebookShareUrl,
  parseNotebookCellFragment,
  parseNotebookShareLink,
} from '../../lib/shareLinks'
import { detectNotebookFileFormat, encodeIpynbNotebook, encodeRunmeNotebook } from '../../lib/notebookFormat'
import { isHtmlLanguageId, isMarkdownLanguageId } from '../../lib/cellContent'
import { isLinkedResourceCell } from '../../lib/linkedResource'
import { PlayIcon, PlusIcon, SpinnerIcon, TrashIcon } from './icons'
import { useCurrentDoc } from '../../contexts/CurrentDocContext'
import { useRunners } from '../../contexts/RunnersContext'
import { useCommentsPanel } from '../../contexts/CommentsPanelContext'
import { DEFAULT_RUNNER_PLACEHOLDER } from '../../lib/runtime/runnersManager'
import {
  APPKERNEL_RUNNER_NAME,
  APPKERNEL_SANDBOX_RUNNER_NAME,
  isAppKernelRunnerName,
} from '../../lib/runtime/appKernel'
import { getJupyterManager } from '../../lib/runtime/jupyterManager'
import {
  driveLinkCoordinator,
  DRIVE_LINK_STATUS_TAB_URI,
  useDriveLinkCoordinatorSnapshot,
} from '../../lib/driveLinkCoordinator'
import {
  isDriveLinkStatusUri,
  isDriveSyncStatusUri,
  isOidcStatusUri,
  isDocumentationDocumentUri,
  isAppConsoleUri,
  isExcalidrawWorkspaceDocument,
  isLogsUri,
  isOnboardingDocumentUri,
  isNotebookDiffUri,
  isNotebookDocumentUri,
  getOperationLogSuggestionDocumentUri,
  parseOperationLogSuggestionDocumentUri,
  isVersionInfoUri,
  isRunnerStatusUri,
  parseRunnerKernelsDocumentUri,
  type WorkspaceDocument,
} from '../../lib/workspaceDocuments/workspaceDocumentTypes'
import {
  getNotebookDiffDocument,
  NOTEBOOK_DIFF_DOCUMENT_CHANGED,
} from '../../lib/notebookDiff/registry'
import {
  openNotebookConflictDiff,
  openNotebookUpstreamDiff,
} from '../../lib/notebookDiff/conflict'
import {
  isDriveItemUri,
  parseDriveItem,
  type DriveComment,
} from '../../storage/drive'
import type { NotebookSyncState } from '../../storage/local'
import { NotebookStoreItemType } from '../../storage/notebook'
import { showToast } from '../../lib/toast'
import {
  embedImageInNotebook,
  pickImageFromLocalFilesystem,
} from '../../lib/imageEmbedding'
import {
  attachResourceToNotebook,
  pickResourceFromLocalFilesystem,
} from '../../lib/linkedResourceAttachments'
import { appState } from '../../lib/runtime/AppState'
import {
  createCellCommentAnchor,
  createCellTextCommentAnchor,
  groupCommentsByCell,
  toCellCommentThreads,
  type CommentDraftTarget,
  type CommentNavigationTarget,
} from '../../lib/notebookComments'
import {
  buildRenderedMarkdownProjection,
  scrollRenderedMarkdownRangeIntoView,
  sliceByCodePoint,
  sourceRangeForRenderedSelection,
  type RenderedMarkdownSelectionDraft,
} from '../../lib/markdown/renderedMarkdownProjection'
import type { Anchor } from '../../lib/operationLog/records'
import type { RenderedMarkdownCommentRange } from '../../lib/markdown/renderedMarkdownCommentHighlights'
import DriveLinkStatusTab from '../DriveLinkStatusTab'
import OidcStatusTab from '../OidcStatusTab'
import DriveSyncStatusTab from '../DriveSyncStatusTab'
import { FeedStatusIndicator } from '../AgentFeed/FeedStatusIndicator'
import AgentFeedTab from '../AgentFeed/AgentFeedTab'
import RunnerStatusTab from '../RunnerStatusTab'
import KernelStatusTab from '../KernelStatusTab'
import { NotebookDiffContent } from '../NotebookDiff/NotebookDiffView'
import VersionInfoTab from '../VersionInfoTab'
import { ReleaseRecoveryControls } from '../ReleaseRecoveryControls'
import { PIN_RELEASE_DOCUMENT_URI } from '../../lib/workspaceDocuments/workspaceDocumentTypes'
import { NotebookCommentsPanel } from '../NotebookCommentsPanel'
import AppConsole from '../AppConsole/AppConsole'
import LogsPane from '../Logs/LogsPane'
import { ActionOutputItems } from './ActionOutputItems'
import React from 'react'
import ExcalidrawDocument from '../Excalidraw/ExcalidrawDocument'
import RemoteMarkdownDocument from '../Documentation/RemoteMarkdownDocument'
import OnboardingDocument from '../Onboarding/OnboardingDocument'
import { useDriveResourcePicker } from '../Workspace/useDriveResourcePicker'

type ResourceInsertionRecovery = {
  uri: string
  name: string
}

function getResourceInsertionRecovery(
  error: unknown
): ResourceInsertionRecovery | null {
  if (!error || typeof error !== 'object') {
    return null
  }
  const uploadedResource = (
    error as {
      uploadedResource?: { uri?: unknown; name?: unknown }
    }
  ).uploadedResource
  if (
    typeof uploadedResource?.uri !== 'string' ||
    !uploadedResource.uri.trim()
  ) {
    return null
  }
  return {
    uri: uploadedResource.uri,
    name:
      typeof uploadedResource.name === 'string' && uploadedResource.name.trim()
        ? uploadedResource.name
        : 'uploaded Drive file',
  }
}

type TabPanelProps = React.HTMLAttributes<HTMLDivElement> & {
  'data-state'?: 'active' | 'inactive'
  hidden?: boolean
}

const TabPanel = React.forwardRef<HTMLDivElement, TabPanelProps>(
  ({ hidden: _hiddenProp, 'data-state': state, style, ...rest }, ref) => {
    const inactive = state !== 'active'
    return (
      <div
        ref={ref}
        data-state={state}
        style={{
          ...style,
          visibility: inactive ? 'hidden' : 'visible',
          position: inactive ? 'absolute' : 'relative',
          inset: inactive ? 0 : undefined,
          height: '100%',
          pointerEvents: inactive ? 'none' : 'auto',
          zIndex: inactive ? 0 : 1,
          transition: 'none',
        }}
        {...rest}
      />
    )
  }
)
TabPanel.displayName = 'TabPanel'
// TabPanel is used with Tabs.Content + forceMount to keep every tab's DOM alive
// (preserving scroll/Monaco layout) while hiding inactive tabs without stacking
// them. Inactive tabs are taken out of flow via absolute positioning and hidden
// visibility so they don't visually overlap yet retain their state.

function getNotebookDisplayName(uri: string, name?: string): string {
  return name || uri.split('/').filter(Boolean).pop() || uri
}

// Ownership records created before ownerSessionId existed can still be active
// in IndexedDB, so UI reads the explicit field first and falls back to the URL.
function getNotebookOwnerSessionId(
  owner: NotebookOwnershipRecord | null | undefined
): string | null {
  const explicitSession = owner?.ownerSessionId?.trim()
  if (explicitSession) {
    return explicitSession
  }
  const ownerUrl = owner?.ownerUrl?.trim()
  if (!ownerUrl) {
    return null
  }
  try {
    return new URL(ownerUrl).searchParams.get('session')?.trim() || null
  } catch {
    return null
  }
}

function syncIndicatorPresentation(state: NotebookSyncState | null): {
  label: string
  className: string
  clickable: boolean
} {
  switch (state?.status) {
    case 'not-downloaded':
      return {
        label:
          'Notebook has not been downloaded to this browser. Click to download now.',
        className: 'border border-nb-text-faint bg-transparent',
        clickable: true,
      }

    case 'synced':
      return {
        label: 'Notebook is synced',
        className: 'bg-emerald-500',
        clickable: false,
      }
    case 'pending':
      return {
        label:
          'Notebook has local changes pending upstream sync. Click to sync now.',
        className: 'bg-red-500',
        clickable: true,
      }
    case 'pending-upstream-create':
      return {
        label:
          'Notebook is waiting for its upstream file to be created. Click to sync now.',
        className: 'bg-amber-500',
        clickable: true,
      }
    case 'syncing':
      return {
        label: 'Notebook is syncing',
        className: 'bg-sky-500 animate-pulse',
        clickable: false,
      }
    case 'conflicted':
      return {
        label: 'Notebook has a sync conflict. Click to review differences.',
        className: 'bg-amber-600',
        clickable: true,
      }
    case 'error':
      return {
        label: state.lastError
          ? `Notebook sync failed: ${state.lastError}. Click to retry.`
          : 'Notebook sync failed. Click to retry.',
        className: 'bg-red-700',
        clickable: true,
      }
    case 'local-only':
      return {
        label: 'Notebook is stored only in this browser',
        className: 'border border-nb-text-faint bg-transparent',
        clickable: false,
      }
    default:
      return {
        label: 'Notebook sync state is loading',
        className: 'border border-nb-text-faint bg-transparent',
        clickable: false,
      }
  }
}

function useNotebookSyncState(docUri: string): NotebookSyncState | null {
  const { store } = useNotebookStore()
  const [syncState, setSyncState] = useState<NotebookSyncState | null>(null)

  useEffect(() => {
    if (!store || !docUri.startsWith('local://file/')) {
      setSyncState(null)
      return
    }

    let cancelled = false
    const refresh = () => {
      void (async () => {
        try {
          const next = await store.getSyncState(docUri)
          if (!cancelled) {
            setSyncState(next)
          }
        } catch (error) {
          if (!cancelled) {
            setSyncState({
              status: 'error',
              localUri: docUri,
              remoteId: '',
              lastError: String(error),
            })
          }
        }
      })()
    }

    refresh()
    const unsubscribe = store.subscribeSync(docUri, refresh)
    const onSyncUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ uri?: string }>).detail
      if (detail?.uri === docUri) {
        refresh()
      }
    }
    window.addEventListener('local-notebook-sync-updated', onSyncUpdated)
    window.addEventListener('local-notebook-updated', onSyncUpdated)
    return () => {
      cancelled = true
      unsubscribe()
      window.removeEventListener('local-notebook-sync-updated', onSyncUpdated)
      window.removeEventListener('local-notebook-updated', onSyncUpdated)
    }
  }, [docUri, store])

  return syncState
}

function NotebookSyncIndicator({ docUri }: { docUri: string }) {
  const { store } = useNotebookStore()
  const { getNotebookData } = useNotebookContext()
  const stored = useNotebookSyncState(docUri)
  const [saving, setSaving] = useState<'syncing' | 'error' | null>(null)
  // The store only knows about edits already committed to the local mirror.
  // Keep a failed local save retryable until the draft is saved.
  let syncState = stored
  if (stored && stored.status !== 'conflicted') {
    if (saving === 'syncing') {
      syncState = { ...stored, status: 'syncing' }
    } else if (saving === 'error' && getNotebookData(docUri)?.hasUnsavedEdits()) {
      syncState = { ...stored, status: 'error', lastError: 'Local save failed' }
    }
  }

  const presentation = syncIndicatorPresentation(syncState)
  const canSyncDrive = isDriveItemUri(syncState?.remoteId)
  const syncDestination = canSyncDrive ? 'Google Drive' : syncState?.remoteId.startsWith('fs://') ? 'the local folder' : null
  const clickable =
    presentation.clickable || (syncDestination !== null && syncState?.status === 'synced')
  const label =
    syncState?.status === 'synced' && syncDestination
      ? `Notebook is synced with ${syncDestination}. Click to sync now.`
      : presentation.label
  const handleClick = useCallback(
    async (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      event.stopPropagation()
      if (!store || !clickable) {
        return
      }
      if (syncState?.status === 'conflicted') {
        void openNotebookConflictDiff(store, docUri).catch((error) => {
          appLogger.warn('Notebook conflict diff failed to open', {
            attrs: {
              scope: 'storage.local.sync',
              localUri: docUri,
              error: String(error),
            },
          })
          showToast({
            message: 'Unable to open conflict diff. Please try again.',
            tone: 'error',
          })
        })
        return
      }
      // Preview → Sync can beat the editor's autosave timer. Flush just this
      // tab's pending edits before syncing, never an unchanged or unloaded tab.
      const model = getNotebookData(docUri)
      if (model?.hasUnsavedEdits()) {
        setSaving('syncing')
        try {
          await model.flushPendingPersist()
        } catch (error) {
          setSaving('error')
          appLogger.warn('Notebook save before sync failed', {
            attrs: { scope: 'storage.local.sync', localUri: docUri, error: String(error) },
          })
          showToast({
            message: 'Could not save the latest edits. Keep this tab open and retry sync.',
            tone: 'error',
          })
          return
        }
      }
      try {
        await store.sync(docUri)
      } catch (error) {
        appLogger.warn('Notebook tab immediate sync failed', {
          attrs: {
            scope: 'storage.local.sync',
            localUri: docUri,
            error: String(error),
          },
        })
      } finally {
        setSaving(null)
      }
    },
    [clickable, docUri, getNotebookData, store, syncState?.status]
  )

  if (!store || !docUri.startsWith('local://file/')) {
    return null
  }

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="inline-flex h-5 w-5 items-center justify-center rounded-full"
      onClick={handleClick}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <span
        className={`block h-2.5 w-2.5 rounded-full ${presentation.className}`}
      />
    </button>
  )
}

function OperationLogRefreshButton({
  docUri,
  displayName,
}: {
  docUri: string
  displayName: string
}) {
  const { refreshReadOnlyNotebook } = useNotebookContext()
  const label = `Refresh ${displayName} from local operation log`

  return (
    <button
      type="button"
      aria-label={label}
      title="Refresh from local operation log"
      className="inline-flex h-5 w-5 items-center justify-center rounded-nb-xs text-nb-text-faint transition-all duration-150 hover:bg-nb-surface-2 hover:text-nb-text"
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void refreshReadOnlyNotebook(docUri)
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <ArrowPathIcon className="h-3.5 w-3.5" />
    </button>
  )
}

function NotebookDriveLoadingState() {
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-sm text-nb-text-muted"
      data-testid="notebook-drive-loading-state"
    >
      <Text size="3" weight="bold" as="p" className="text-nb-text">
        Loading notebook from Google Drive
      </Text>
      <Text size="2" as="p">
        Syncing the latest Drive copy before showing cells.
      </Text>
    </div>
  )
}

function isDriveBackedNotebook(
  entry: OpenNotebookEntry,
  syncState: NotebookSyncState | null
): boolean {
  return (
    isDriveItemUri(entry.requestedUri) || isDriveItemUri(syncState?.remoteId)
  )
}

function ReadOnlyTabIndicator({ uri }: { uri: string }) {
  const { useNotebookSnapshot } = useNotebookContext()
  const snapshot = useNotebookSnapshot(uri)
  const derived = Boolean(
    parseDerivedSource(snapshot?.notebook.metadata[DERIVED_NOTEBOOK_KEY])
  )
  return (
    <Tooltip
      content={
        derived
          ? 'Read-only generated copy. Edit the source .runme notebook.'
          : 'Read-only. This notebook is open for editing in another browser tab.'
      }
      side="bottom"
    >
      <span
        className="inline-flex h-4 w-4 items-center justify-center text-nb-text-muted"
        role="img"
        aria-label="Read-only notebook"
      >
        <LockClosedIcon className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
    </Tooltip>
  )
}

/** Compact icon-only run button that sits in the cell toolbar.
 *  Shows a spinner while running, otherwise always shows the play icon. */
function RunActionButton({
  isRunning,
  onClick,
  disabled = false,
}: {
  isRunning: boolean
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={isRunning ? 'Running...' : 'Run code'}
      className="icon-btn h-7 w-7"
    >
      {isRunning ? (
        <div className="animate-spin">
          <SpinnerIcon />
        </div>
      ) : (
        <PlayIcon />
      )}
    </button>
  )
}

/** Expose the existing keyboard and context-menu commands without requiring
 * hover or a long press. Removing a cell always takes a second tap. */
function TouchCellActions({
  cellData,
  onRemove,
  isResource,
}: {
  cellData: CellData
  onRemove: () => void
  isResource: boolean
}) {
  const moveCell = useContext(CellPageMoveContext)
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        <button type="button" className="icon-btn" aria-label="Cell actions">
          <EllipsisHorizontalIcon className="h-5 w-5" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" size="2">
        <DropdownMenu.Item className="min-h-11" onSelect={() => cellData.addBefore()}>
          Insert cell above
        </DropdownMenu.Item>
        <DropdownMenu.Item className="min-h-11" onSelect={() => cellData.addAfter()}>
          Insert cell below
        </DropdownMenu.Item>
        {moveCell && (
          <DropdownMenu.Item className="min-h-11" onSelect={moveCell}>
            Move to page…
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item className="min-h-11" color="red" onSelect={onRemove}>
          {isResource ? 'Remove cell (keep file)' : 'Delete cell'}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  )
}

function CellCommentButton({
  count,
  available,
  onClick,
  className = '',
}: {
  count: number
  available: boolean
  onClick: () => void
  className?: string
}) {
  const label =
    count > 0
      ? `${count} open comments`
      : available
        ? 'Add comment'
        : 'Comments unavailable'
  const stateClass = available
    ? 'text-nb-accent hover:bg-nb-accent-muted hover:text-nb-accent focus-visible:bg-nb-accent-muted focus-visible:text-nb-accent'
    : 'text-nb-text-faint'

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!available}
      aria-label={label}
      title={label}
      className={`icon-btn disabled:cursor-not-allowed disabled:opacity-100 ${stateClass} ${className}`}
    >
      <ChatBubbleLeftIcon className="h-4 w-4" />
      {count > 0 && (
        <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-nb-accent px-1 text-[10px] font-semibold leading-4 text-white">
          {count}
        </span>
      )}
    </button>
  )
}

function CellLinkButton({
  onClick,
  className = '',
}: {
  onClick: () => void
  className?: string
}) {
  const label = 'Copy link to cell'
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`icon-btn text-nb-text-muted hover:bg-nb-accent-muted hover:text-nb-accent focus-visible:bg-nb-accent-muted focus-visible:text-nb-accent ${className}`}
    >
      <LinkIcon className="h-4 w-4" />
    </button>
  )
}

// Action is an editor and an optional Runme console
const LANGUAGE_OPTIONS = [
  { label: 'Markdown', value: 'markdown' },
  { label: 'HTML', value: 'html' },
  { label: 'Output reference', value: 'runme-reference' },
  { label: 'Bash', value: 'bash' },
  { label: 'Jupyter', value: 'jupyter' },
  { label: 'Python', value: 'python' },
  { label: 'JS', value: 'javascript' },
] as const

const JAVASCRIPT_RUNNER_OPTIONS = [
  { label: 'browser', value: APPKERNEL_RUNNER_NAME },
  { label: 'sandbox', value: APPKERNEL_SANDBOX_RUNNER_NAME },
] as const

type SupportedLanguage =
  | 'bash'
  | 'html'
  | 'jupyter'
  | 'javascript'
  | 'markdown'
  | 'python'
  | 'runme-reference'

function isGoogleDriveFileUri(uri: string | null | undefined): uri is string {
  if (!uri) {
    return false
  }
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }
  if (!/(^|\.)drive\.google\.com$/i.test(url.hostname)) {
    return false
  }
  try {
    return parseDriveItem(uri).type === NotebookStoreItemType.File
  } catch {
    return false
  }
}

function normalizeLanguageId(
  kind: parser_pb.CellKind,
  languageId?: string | null
): SupportedLanguage {
  if (isOutputReferenceCell({ languageId: languageId ?? '' }))
    return 'runme-reference'
  switch (kind) {
    case parser_pb.CellKind.CODE:
      const normalized = (languageId ?? '').toLowerCase()
      if (isMarkdownLanguageId(normalized)) {
        return 'markdown'
      }
      if (isHtmlLanguageId(normalized)) {
        return 'html'
      }
      if (normalized === 'python' || normalized === 'py') {
        return 'python'
      }
      if (normalized === 'jupyter' || normalized === 'ipython') {
        return 'jupyter'
      }
      if (
        normalized === 'javascript' ||
        normalized === 'typescript' ||
        normalized === 'js' ||
        normalized === 'ts' ||
        normalized === 'observable' ||
        normalized === 'd3'
      ) {
        return 'javascript'
      }
      return 'bash'
    case parser_pb.CellKind.MARKUP:
      return 'markdown'
    default:
      return 'bash'
  }
}

export function Action({
  cellData,
  docUri = '',
  docTitle = '',
  isFirst,
  isActiveCell = false,
  activeFocusRole = 'editor',
  isWindowFocused = false,
  onFocusStateChange,
  readOnly = false,
  commentsAvailable = false,
  sourceCommentsAvailable = false,
  commentCount = 0,
  commentRanges = [],
  commentSourceRanges = [],
  onSelectComment,
  onStartComment,
  isDeepLinkTarget = false,
}: {
  cellData: CellData
  docUri?: string
  docTitle?: string
  isFirst: boolean
  isActiveCell?: boolean
  activeFocusRole?: CellFocusRole
  isWindowFocused?: boolean
  onFocusStateChange?: (state: NotebookActiveCellState) => void
  readOnly?: boolean
  commentsAvailable?: boolean
  sourceCommentsAvailable?: boolean
  commentCount?: number
  commentRanges?: readonly RenderedMarkdownCommentRange[]
  commentSourceRanges?: CommentSourceRange[]
  onSelectComment?: (id: string) => void
  onStartComment?: (target: CommentDraftTarget) => void
  isDeepLinkTarget?: boolean
}) {
  const compact = useCompactLayout()
  const moveCell = useContext(CellPageMoveContext)
  const { store } = useNotebookStore()
  const { openNotebook, getNotebookData } = useNotebookContext()
  const { showDocument } = useWorkspaceDocumentContext()
  const { setCurrentDoc } = useCurrentDoc()
  const { listRunners, defaultRunnerName } = useRunners()
  const jupyterManager = useMemo(() => getJupyterManager(), [])
  const jupyterVersion = useSyncExternalStore(
    useCallback(
      (listener) => jupyterManager.subscribe(listener),
      [jupyterManager]
    ),
    useCallback(() => jupyterManager.getVersion(), [jupyterManager]),
    useCallback(() => jupyterManager.getVersion(), [jupyterManager])
  )
  const cell = useSyncExternalStore(
    useCallback(
      (listener) => cellData.subscribeToContentChange(listener),
      [cellData]
    ),
    useCallback(() => cellData.snapshot, [cellData]),
    useCallback(() => cellData.snapshot, [cellData])
  )
  // Derive runID from the current cell snapshot so clear/reset operations
  // immediately repaint output visibility without requiring a separate listener.
  const runID = cellData.getRunID()

  const updateCellLocal = useCallback(
    (nextCell: parser_pb.Cell) => {
      if (readOnly) {
        return
      }
      cellData.update(nextCell)
    },
    [cellData, readOnly]
  )

  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    selectedText?: string
    captureRenderedSelection?: () => RenderedMarkdownSelectionDraft | null
  } | null>(null)
  const [shareTarget, setShareTarget] = useState<{
    docUri: string
    targetUri: string | null
  }>(() => {
    const fallbackUri = docUri.trim() || null
    return {
      docUri,
      targetUri: store && docUri.startsWith('local://') ? null : fallbackUri,
    }
  })
  const shareTargetUri =
    shareTarget.docUri === docUri ? shareTarget.targetUri : null
  const [widgetEditing, setWidgetEditing] = useState(false)
  const hasWidgetOutput =
    cell?.outputs?.some((output) =>
      output.items.some((item) => item.mime === AGENT_MONITOR_MIME)
    ) ?? false
  const [widgetSourceChanged, setWidgetSourceChanged] = useState(false)
  const [htmlEditRequest, setHtmlEditRequest] = useState(0)
  const [markdownEditRequest, setMarkdownEditRequest] = useState(0)
  const [pid, setPid] = useState<number | null>(null)
  const [exitCode, setExitCode] = useState<number | null>(null)

  useEffect(() => {
    const rawPid = cell?.metadata?.[RunmeMetadataKey.Pid]
    const parsedPid =
      typeof rawPid === 'string' ? Number.parseInt(rawPid, 10) : Number.NaN
    setPid(Number.isNaN(parsedPid) ? null : parsedPid)

    const rawExitCode = cell?.metadata?.[RunmeMetadataKey.ExitCode]
    const parsedExitCode =
      typeof rawExitCode === 'string'
        ? Number.parseInt(rawExitCode, 10)
        : Number.NaN
    setExitCode(Number.isNaN(parsedExitCode) ? null : parsedExitCode)
  }, [
    cell?.metadata?.[RunmeMetadataKey.ExitCode],
    cell?.metadata?.[RunmeMetadataKey.Pid],
  ])

  // Runner streams report a PID, but Jupyter and AppKernel executions do not.
  // Ask the model whether it still owns a live execution so the run button
  // spins for every backend. This is derived during render rather than kept
  // in state: starting a run and every way a run ends update the cell
  // metadata, and that content change is what re-renders this component.
  const isRunning = pid !== null || cellData.isExecuting()

  useEffect(() => {
    const fallbackUri = docUri.trim() || null
    if (!store || !docUri.startsWith('local://')) {
      setShareTarget({ docUri, targetUri: fallbackUri })
      return
    }

    let cancelled = false
    setShareTarget({ docUri, targetUri: null })
    void (async () => {
      try {
        const metadata = await store.getMetadata(docUri)
        if (!cancelled) {
          setShareTarget({
            docUri,
            targetUri: metadata?.remoteUri?.trim() || fallbackUri,
          })
        }
      } catch {
        if (!cancelled) {
          setShareTarget({ docUri, targetUri: fallbackUri })
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [docUri, store])

  // When an exit code arrives, clear the pid so the spinner stops.
  const handleExitCode = useCallback((code: number | null) => {
    setExitCode(code)
    if (code !== null) {
      setPid(null)
    }
  }, [])

  useEffect(() => {
    if (!contextMenu) {
      return
    }

    const handleClick = () => setContextMenu(null)
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setContextMenu(null)
      }
    }

    window.addEventListener('click', handleClick)
    window.addEventListener('keydown', handleKey)

    return () => {
      window.removeEventListener('click', handleClick)
      window.removeEventListener('keydown', handleKey)
    }
  }, [contextMenu])

  const adjustedContextMenu = useMemo(() => {
    if (!contextMenu) {
      return null
    }

    if (typeof window === 'undefined') {
      return contextMenu
    }

    const menuWidth = 200
    const menuHeight =
      (shareTargetUri && cell?.refId.trim() ? 164 : 88) +
      (contextMenu.captureRenderedSelection ? 38 : 0) +
      (moveCell ? 38 : 0)
    const left = Math.max(
      0,
      Math.min(contextMenu.x, window.innerWidth - menuWidth)
    )
    const top = Math.max(
      0,
      Math.min(contextMenu.y, window.innerHeight - menuHeight)
    )
    return { x: left, y: top }
  }, [cell?.refId, contextMenu, shareTargetUri, moveCell])

  const runCode = useCallback(() => {
    if (readOnly) {
      return
    }
    setWidgetEditing(false)
    setWidgetSourceChanged(false)
    cellData.run()
  }, [cellData, readOnly])

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      setContextMenu({ x: event.clientX, y: event.clientY })
    },
    []
  )

  const handleEditorComment = useCallback(
    (selection: { source: string; range: { start: number; end: number } }) => {
      if (!cell?.refId || !sourceCommentsAvailable) return
      setContextMenu(null)
      onStartComment?.({
        type: 'cell-source',
        cellId: cell.refId,
        ...selection,
      })
    },
    [cell?.refId, sourceCommentsAvailable, onStartComment]
  )

  const handleRenderedSelectionContextMenu = useCallback(
    (request: {
      x: number
      y: number
      selectedText: string
      captureSelection: () => RenderedMarkdownSelectionDraft | null
    }) => {
      setContextMenu({
        x: request.x,
        y: request.y,
        selectedText: request.selectedText,
        captureRenderedSelection: request.captureSelection,
      })
    },
    []
  )

  const handleFocusCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (!cell?.refId || !onFocusStateChange) {
        return
      }
      const target = event.target
      if (!(target instanceof HTMLElement)) {
        return
      }
      const focusRoleElement = target.closest<HTMLElement>(
        '[data-cell-focus-role]'
      )
      if (!focusRoleElement) {
        return
      }
      const focusRole =
        focusRoleElement.dataset.cellFocusRole === 'rendered'
          ? 'rendered'
          : 'editor'
      const nextState = createNotebookActiveCellState(cell.refId, focusRole)
      if (!nextState) {
        return
      }
      onFocusStateChange(nextState)
    },
    [cell?.refId, onFocusStateChange]
  )

  const handleMarkdownFocusRoleChange = useCallback(
    (focusRole: CellFocusRole) => {
      if (!cell?.refId || !onFocusStateChange) {
        return
      }
      const nextState = createNotebookActiveCellState(cell.refId, focusRole)
      if (!nextState) {
        return
      }
      onFocusStateChange(nextState)
    },
    [cell?.refId, onFocusStateChange]
  )

  const handleMarkdownLinkClick = useCallback(
    (href: string): boolean => {
      const target = parseNotebookShareLink(href)
      if (!target) {
        return false
      }
      const isLocalNotebook =
        target.notebookUri.startsWith('local://file/') ||
        target.notebookUri.startsWith('fs://')
      if (!isLocalNotebook && !isDriveItemUri(target.notebookUri)) {
        return false
      }

      void (async () => {
        try {
          let localUri: string
          if (isLocalNotebook) {
            const result = await openNotebook(target.notebookUri)
            localUri = result.localUri
            showDocument(result.localUri, {
              title: result.entry.name,
            })
            setCurrentDoc(result.localUri)
            openLinkedNotebookPage(result.localUri, target.pageId)
          } else {
            const result = await driveLinkCoordinator.openWithStatus(
              target.notebookUri,
              'manual',
              { pageId: target.pageId }
            )
            if (result.status !== 'opened' || !result.localUri) return
            localUri = result.localUri
          }

          const nextUrl = new URL(window.location.href)
          nextUrl.hash = target.cellRefId
            ? `cell=${encodeURIComponent(target.cellRefId)}`
            : ''
          // React may still have the source tab selected when popstate fires.
          // Keep the destination with this history entry, including on Back.
          const uri = target.pageId
            ? notebookPageUri(localUri, target.pageId)
            : localUri
          window.history.pushState(
            target.cellRefId
              ? { runmeCellLink: { uri, hash: nextUrl.hash } }
              : null,
            '',
            `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`
          )
          window.dispatchEvent(new PopStateEvent('popstate'))
        } catch (error) {
          appLogger.error('Failed to open rendered Markdown notebook link', {
            attrs: {
              scope: 'notebook.markdown-link',
              code: 'MARKDOWN_NOTEBOOK_LINK_OPEN_FAILED',
              href,
              notebookUri: target.notebookUri,
              error: String(error),
            },
          })
          showToast({
            message: 'Could not open the linked notebook.',
            tone: 'error',
          })
        }
      })()

      return true
    },
    [openNotebook, setCurrentDoc, showDocument]
  )

  const handleRemoveCell = useCallback(() => {
    if (readOnly) {
      setContextMenu(null)
      return
    }
    cellData.remove()
    setContextMenu(null)
  }, [cellData, readOnly])

  const handleCopyShareLink = useCallback(async () => {
    if (!shareTargetUri || !cell?.refId) {
      setContextMenu(null)
      return
    }

    try {
      await copyNotebookCellShareUrl(shareTargetUri, cell.refId)
      showToast({ message: 'Link to cell copied', tone: 'success' })
    } catch (error) {
      appLogger.error('Failed to copy notebook cell link from cell menu', {
        attrs: {
          scope: 'notebook.share',
          code: 'NOTEBOOK_CELL_LINK_COPY_FAILED',
          notebookUri: shareTargetUri,
          cellRefId: cell.refId,
          error: String(error),
        },
      })
      showToast({
        message:
          'Could not copy the cell link. Check clipboard permissions and try again.',
        tone: 'error',
      })
    } finally {
      setContextMenu(null)
    }
  }, [cell?.refId, shareTargetUri])

  const handleCopyMarkdownLink = useCallback(async () => {
    if (!shareTargetUri || !cell?.refId) {
      setContextMenu(null)
      return
    }

    const notebookTitle =
      docTitle.trim() || getNotebookDisplayName(docUri || shareTargetUri)
    try {
      await copyNotebookCellMarkdownLink(
        notebookTitle,
        cell.value,
        shareTargetUri,
        cell.refId
      )
      showToast({ message: 'Markdown link to cell copied', tone: 'success' })
    } catch (error) {
      appLogger.error(
        'Failed to copy notebook cell Markdown link from cell menu',
        {
          attrs: {
            scope: 'notebook.share',
            code: 'NOTEBOOK_CELL_MARKDOWN_LINK_COPY_FAILED',
            notebookUri: shareTargetUri,
            cellRefId: cell.refId,
            error: String(error),
          },
        }
      )
      showToast({
        message:
          'Could not copy the cell Markdown link. Check clipboard permissions and try again.',
        tone: 'error',
      })
    } finally {
      setContextMenu(null)
    }
  }, [cell?.refId, cell?.value, docTitle, docUri, shareTargetUri])

  const handleStartComment = useCallback(() => {
    if (!cell?.refId || !onStartComment) {
      setContextMenu(null)
      return
    }
    onStartComment({ type: 'cell', cellId: cell.refId })
    setContextMenu(null)
  }, [cell?.refId, onStartComment])

  const handleContextMenuComment = useCallback(() => {
    if (!contextMenu?.captureRenderedSelection) {
      handleStartComment()
      return
    }
    if (!onStartComment) {
      setContextMenu(null)
      return
    }
    const target = contextMenu.captureRenderedSelection()
    if (!target) {
      setContextMenu(null)
      showToast({
        message: 'The text selection changed. Select it again to comment.',
        tone: 'error',
      })
      return
    }
    onStartComment(target)
    setContextMenu(null)
  }, [contextMenu, handleStartComment, onStartComment])

  const handleCopySelectedText = useCallback(async () => {
    const selectedText = contextMenu?.selectedText
    if (selectedText === undefined) {
      setContextMenu(null)
      return
    }

    try {
      await window.navigator.clipboard.writeText(selectedText)
      showToast({ message: 'Selected text copied', tone: 'success' })
    } catch (error) {
      appLogger.error('Failed to copy selected Markdown text', {
        attrs: {
          scope: 'notebook.markdown-selection',
          code: 'MARKDOWN_SELECTION_COPY_FAILED',
          cellRefId: cell?.refId,
          error: String(error),
        },
      })
      showToast({
        message:
          'Could not copy the selected text. Check clipboard permissions and try again.',
        tone: 'error',
      })
    } finally {
      setContextMenu(null)
    }
  }, [cell?.refId, contextMenu?.selectedText])

  const sequenceLabel = useMemo(() => {
    if (!cell) {
      return ' '
    }
    const seq = Number(cell.metadata[RunmeMetadataKey.Sequence])
    if (!seq) {
      return ' '
    }
    return seq.toString()
  }, [cell, pid, exitCode])

  const selectedLanguage = useMemo(() => {
    if (!cell) {
      return 'bash'
    }
    return normalizeLanguageId(cell.kind, cell.languageId)
  }, [cell])

  const editorLanguage = useMemo(() => {
    switch (selectedLanguage) {
      case 'html':
        return 'html'
      case 'markdown':
        return 'markdown'
      case 'javascript':
        return 'javascript'
      case 'jupyter':
        return 'python'
      case 'python':
        return 'python'
      default:
        return 'shellscript'
    }
  }, [selectedLanguage])

  const languageSelectId = useMemo(
    () => `language-select-${cell?.refId ?? 'unknown'}`,
    [cell?.refId]
  )
  const runnerSelectId = useMemo(
    () => `runner-select-${cell?.refId ?? 'unknown'}`,
    [cell?.refId]
  )
  const kernelSelectId = useMemo(
    () => `kernel-select-${cell?.refId ?? 'unknown'}`,
    [cell?.refId]
  )

  var initialRunnerName = cellData.getRunnerName()
  if (!initialRunnerName) {
    initialRunnerName = DEFAULT_RUNNER_PLACEHOLDER
  }
  const isJavascriptLanguage = selectedLanguage === 'javascript'
  const runnerSelectionName =
    selectedLanguage === 'jupyter' && isAppKernelRunnerName(initialRunnerName)
      ? DEFAULT_RUNNER_PLACEHOLDER
      : initialRunnerName
  const resolvedRunnerName =
    runnerSelectionName === DEFAULT_RUNNER_PLACEHOLDER
      ? (defaultRunnerName ?? '')
      : runnerSelectionName
  const showRunnerSelector =
    selectedLanguage === 'bash' ||
    selectedLanguage === 'python' ||
    isJavascriptLanguage
  const showKernelSelector = selectedLanguage === 'jupyter'
  const runnerSelectValue = isJavascriptLanguage
    ? initialRunnerName === APPKERNEL_SANDBOX_RUNNER_NAME
      ? APPKERNEL_SANDBOX_RUNNER_NAME
      : APPKERNEL_RUNNER_NAME
    : isAppKernelRunnerName(initialRunnerName)
      ? DEFAULT_RUNNER_PLACEHOLDER
      : initialRunnerName
  const hasJupyterSelection =
    Boolean(cell?.metadata?.[RunmeMetadataKey.JupyterServerName]) ||
    Boolean(cell?.metadata?.[RunmeMetadataKey.JupyterKernelID]) ||
    Boolean(cell?.metadata?.[RunmeMetadataKey.JupyterKernelName])
  const availableRunnerNames = useMemo(
    () =>
      listRunners()
        .map((runner) => runner.name)
        .filter((name) => !isAppKernelRunnerName(name)),
    [listRunners]
  )
  const jupyterRunnerNames = useMemo(() => {
    const names = new Set<string>()
    if (resolvedRunnerName) {
      names.add(resolvedRunnerName)
    }
    availableRunnerNames.forEach((name) => names.add(name))
    return [...names]
  }, [availableRunnerNames, resolvedRunnerName])

  useEffect(() => {
    if (selectedLanguage !== 'jupyter') {
      return
    }
    if (jupyterRunnerNames.length === 0) {
      return
    }
    void Promise.all(
      jupyterRunnerNames.map((runnerName) =>
        jupyterManager.ensureRunnerData(runnerName).catch((error) => {
          console.error('Failed to load Jupyter kernels for runner', {
            runner: runnerName,
            error,
          })
        })
      )
    )
  }, [jupyterManager, jupyterRunnerNames, resolvedRunnerName, selectedLanguage])

  useEffect(() => {
    if (readOnly) {
      return
    }
    if (
      selectedLanguage === 'javascript' &&
      !isAppKernelRunnerName(initialRunnerName)
    ) {
      cellData.setRunner(APPKERNEL_RUNNER_NAME)
      if (hasJupyterSelection) {
        cellData.clearJupyterKernel()
      }
      return
    }
    if (selectedLanguage === 'markdown') {
      if (initialRunnerName !== DEFAULT_RUNNER_PLACEHOLDER) {
        cellData.setRunner(DEFAULT_RUNNER_PLACEHOLDER)
      }
      if (hasJupyterSelection) {
        cellData.clearJupyterKernel()
      }
      return
    }
    if (selectedLanguage === 'html') {
      if (initialRunnerName !== DEFAULT_RUNNER_PLACEHOLDER) {
        cellData.setRunner(DEFAULT_RUNNER_PLACEHOLDER)
      }
      if (hasJupyterSelection) {
        cellData.clearJupyterKernel()
      }
      return
    }
    if (
      selectedLanguage === 'jupyter' &&
      isAppKernelRunnerName(initialRunnerName)
    ) {
      cellData.setRunner(DEFAULT_RUNNER_PLACEHOLDER)
      if (hasJupyterSelection) {
        cellData.clearJupyterKernel()
      }
    }
  }, [
    cellData,
    hasJupyterSelection,
    initialRunnerName,
    readOnly,
    selectedLanguage,
  ])

  const kernelOptions = useMemo(() => {
    if (!showKernelSelector || jupyterRunnerNames.length === 0) {
      return []
    }
    const deduped = new Map<
      string,
      ReturnType<typeof jupyterManager.getKernelOptionsForRunner>[number]
    >()
    jupyterRunnerNames.forEach((runnerName) => {
      try {
        const options = jupyterManager.getKernelOptionsForRunner(runnerName)
        options.forEach((option) => {
          deduped.set(option.key, option)
        })
      } catch (error) {
        console.error('Failed to build Jupyter kernel options for runner', {
          runner: runnerName,
          error,
        })
      }
    })
    return [...deduped.values()].sort(
      (a, b) =>
        a.label.localeCompare(b.label) ||
        a.runnerName.localeCompare(b.runnerName)
    )
  }, [jupyterManager, jupyterRunnerNames, jupyterVersion, showKernelSelector])
  const selectedKernelKey = useMemo(() => {
    const kernelID =
      (cell?.metadata?.[RunmeMetadataKey.JupyterKernelID] as
        | string
        | undefined) ?? ''
    if (!kernelID) {
      return ''
    }
    const runnerName =
      (cell?.metadata?.[RunmeMetadataKey.RunnerName] as string | undefined) ??
      ''
    if (runnerName && !isAppKernelRunnerName(runnerName)) {
      return jupyterManager.getKernelOptionKey(runnerName, kernelID)
    }
    if (resolvedRunnerName) {
      return jupyterManager.getKernelOptionKey(resolvedRunnerName, kernelID)
    }
    return ''
  }, [cell, jupyterManager, resolvedRunnerName])

  useEffect(() => {
    if (readOnly) {
      return
    }
    if (selectedLanguage !== 'jupyter') {
      return
    }
    if (selectedKernelKey) {
      return
    }
    if (kernelOptions.length !== 1) {
      return
    }
    const option = kernelOptions[0]
    const parsed = jupyterManager.parseKernelOptionKey(option.key)
    if (!parsed) {
      return
    }
    cellData.setJupyterKernel({
      runnerName: option.runnerName,
      kernelId: parsed.kernelId,
      kernelName: option.label,
    })
  }, [
    cellData,
    jupyterManager,
    kernelOptions,
    readOnly,
    selectedKernelKey,
    selectedLanguage,
  ])

  const renderedOutputs = useMemo(() => {
    const hasTerminalOutput = (cell?.outputs ?? []).some((output) =>
      (output.items ?? []).some(
        (item) => item.mime === MimeType.StatefulRunmeTerminal
      )
    )
    const hasActiveStream = Boolean(cellData.getStreams())
    if (!hasTerminalOutput && !hasActiveStream) {
      return null
    }

    return (
      <CellConsole
        key={`console-${cell?.refId ?? 'cell'}-${runID}`}
        cellData={cellData}
        onPid={setPid}
        onExitCode={handleExitCode}
      />
    )
  }, [cell, cellData, handleExitCode, runID])

  const handleCopyOutputReference = useCallback(
    async (outputIndex: number, itemIndex: number) => {
      try {
        if (!store || !cell) throw new Error('Notebook storage is unavailable.')
        const model = getNotebookData(docUri)
        if (!model) throw new Error('Notebook is not loaded.')
        const source = await outputReferenceSource(
          store,
          model,
          cell.refId,
          outputIndex,
          itemIndex
        )
        await navigator.clipboard.writeText(source)
        showToast({
          message:
            'Output link copied. Paste it into an Output reference cell.',
          tone: 'success',
        })
      } catch (error) {
        showToast({
          message: `Could not copy output link: ${String(error)}`,
          tone: 'error',
        })
      }
    },
    [cell, cellData, docUri, getNotebookData, store]
  )

  const renderedOutputItems = useMemo(() => {
    if (!cell?.outputs || cell.outputs.length === 0) {
      return null
    }
    return (
      <ActionOutputItems
        onComment={
          docTitle.endsWith('.runme') && commentsAvailable && store
            ? async (oi, ii) => {
                try {
                  const model = getNotebookData(docUri)
                  if (!model) throw new Error('Notebook unavailable.')
                  const output = parseOutputReference(
                    await outputReferenceSource(
                      store,
                      model,
                      cell.refId,
                      oi,
                      ii
                    )
                  )
                  onStartComment?.({
                    type: 'output',
                    cellId: output.cellId,
                    output,
                  })
                } catch (error) {
                  showToast({ tone: 'error', message: String(error) })
                }
              }
            : undefined
        }
        outputs={cell.outputs}
        suppressStdText={Boolean(cellData.getStreams())}
        onCopyReference={
          docTitle.endsWith('.runme')
            ? (outputIndex, itemIndex) =>
                void handleCopyOutputReference(outputIndex, itemIndex)
            : undefined
        }
      />
    )
  }, [
    cell?.outputs,
    cellData,
    docTitle,
    handleCopyOutputReference,
    commentsAvailable,
    store,
    getNotebookData,
    docUri,
    onStartComment,
    cell,
  ])

  const handleLanguageChange = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => {
      if (!cell) {
        return
      }
      if (readOnly) {
        return
      }
      const nextValue = event.target
        .value as (typeof LANGUAGE_OPTIONS)[number]['value']
      if (nextValue === selectedLanguage) {
        return
      }

      const updatedCell = create(parser_pb.CellSchema, cell)
      updatedCell.metadata ??= {}
      const clearRuntimeMetadata = () => {
        delete updatedCell.metadata[RunmeMetadataKey.RunnerName]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterServerName]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelID]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelName]
      }
      if (nextValue === OUTPUT_REFERENCE_LANGUAGE) {
        updatedCell.kind = parser_pb.CellKind.MARKUP
        updatedCell.languageId = OUTPUT_REFERENCE_LANGUAGE
        updatedCell.outputs = []
        clearRuntimeMetadata()
      } else if (nextValue === 'markdown') {
        setMarkdownEditRequest((request) => request + 1)
        updatedCell.kind = parser_pb.CellKind.MARKUP
        updatedCell.languageId = 'markdown'
        clearRuntimeMetadata()
      } else if (nextValue === 'html') {
        setHtmlEditRequest((request) => request + 1)
        updatedCell.kind = parser_pb.CellKind.CODE
        updatedCell.languageId = 'html'
        clearRuntimeMetadata()
      } else if (nextValue === 'jupyter') {
        updatedCell.kind = parser_pb.CellKind.CODE
        updatedCell.languageId = 'jupyter'
        clearRuntimeMetadata()
      } else if (nextValue === 'javascript') {
        updatedCell.kind = parser_pb.CellKind.CODE
        updatedCell.languageId = 'javascript'
        updatedCell.metadata[RunmeMetadataKey.RunnerName] =
          APPKERNEL_RUNNER_NAME
        delete updatedCell.metadata[RunmeMetadataKey.JupyterServerName]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelID]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelName]
      } else if (nextValue === 'python') {
        updatedCell.kind = parser_pb.CellKind.CODE
        updatedCell.languageId = 'python'
        if (
          isAppKernelRunnerName(
            updatedCell.metadata[RunmeMetadataKey.RunnerName]
          )
        ) {
          delete updatedCell.metadata[RunmeMetadataKey.RunnerName]
        }
        delete updatedCell.metadata[RunmeMetadataKey.JupyterServerName]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelID]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelName]
      } else {
        updatedCell.kind = parser_pb.CellKind.CODE
        updatedCell.languageId = 'bash'
        if (
          isAppKernelRunnerName(
            updatedCell.metadata[RunmeMetadataKey.RunnerName]
          )
        ) {
          delete updatedCell.metadata[RunmeMetadataKey.RunnerName]
        }
        delete updatedCell.metadata[RunmeMetadataKey.JupyterServerName]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelID]
        delete updatedCell.metadata[RunmeMetadataKey.JupyterKernelName]
      }

      updateCellLocal(updatedCell)
      setPid(null)
      setExitCode(null)
    },
    [cell, readOnly, selectedLanguage, updateCellLocal]
  )

  // Determine if this cell is a markdown cell (either MARKUP kind or CODE with markdown language)
  const isMarkdownCell = useMemo(() => {
    if (!cell) return false
    if (cell.kind === parser_pb.CellKind.MARKUP) return true
    return isMarkdownLanguageId(cell.languageId)
  }, [cell])
  const isHtmlCell = useMemo(() => {
    if (!cell) return false
    return (
      cell.kind === parser_pb.CellKind.CODE && isHtmlLanguageId(cell.languageId)
    )
  }, [cell])
  const isResourceCell = useMemo(() => isLinkedResourceCell(cell), [cell])

  if (!cell) {
    return null
  }

  const cellCommentVisibilityClass =
    commentCount > 0 || (isActiveCell && isWindowFocused)
      ? 'opacity-100'
      : 'pointer-events-none opacity-0 transition-opacity duration-150 group-hover/cell:pointer-events-auto group-hover/cell:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'
  const cellLinkVisibilityClass = isActiveCell
    ? 'opacity-100'
    : 'pointer-events-none opacity-0 transition-opacity duration-150 group-hover/cell:pointer-events-auto group-hover/cell:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'
  const deepLinkTargetClass = isDeepLinkTarget
    ? 'rounded-nb-md outline outline-2 outline-offset-2 outline-nb-accent'
    : ''
  const contextMenuLinkLabel = isDriveItemUri(shareTargetUri ?? undefined)
    ? 'Copy link to cell'
    : 'Copy local link to cell'
  const canCopyCellLink = Boolean(shareTargetUri && cell.refId.trim())

  const moveMenuItem = moveCell && (
    <button
      type="button"
      className="ctx-menu-item"
      onClick={(event) => {
        event.stopPropagation()
        setContextMenu(null)
        moveCell()
      }}
    >
      Move to page…
    </button>
  )

  const isReference = isOutputReferenceCell(cell)
  const cellActions = compact ? (
    !readOnly && (
      <TouchCellActions
        cellData={cellData}
        onRemove={handleRemoveCell}
        isResource={isResourceCell}
      />
    )
  ) : (
    <button
      type="button"
      aria-label={
        isReference ? 'Delete reference cell'
          : isResourceCell ? 'Delete linked resource cell'
            : 'Delete cell'
      }
      title={isResourceCell ? 'Remove cell (the Drive file is kept)' : undefined}
      className={isReference ? 'icon-btn' :
        `icon-btn opacity-0 transition-opacity duration-150 group-hover/cell:opacity-100 ${
          isMarkdownCell || isHtmlCell || isResourceCell
            ? 'absolute right-2 top-2 h-6 w-6'
            : 'h-7 w-7'
        }`}
      disabled={readOnly}
      onClick={handleRemoveCell}
    >
      <TrashIcon />
    </button>
  )

  if (isReference) {
    return (
      <div
        id={`reference-action-${cell.refId}`}
        className={`group/cell relative flex min-w-0 ${deepLinkTargetClass}`}
        onContextMenu={moveCell ? handleContextMenu : undefined}
        onFocusCapture={handleFocusCapture}
        data-cell-ref-id={cell.refId}
      >
        <div
          id={`reference-body-${cell.refId}`}
          className="relative min-w-0 flex-1"
        >
          <OutputReferenceCell
            cell={cell}
            onCommentOutput={
              commentsAvailable && sourceCommentsAvailable
                ? (source) => {
                    const output = parseOutputReference(source)
                    onStartComment?.({
                      type: 'output',
                      cellId: output.cellId,
                      output,
                    })
                  }
                : undefined
            }
            store={store}
            uri={docUri}
            readOnly={readOnly}
            onChange={(value) => {
              const updated = create(parser_pb.CellSchema, cell)
              updated.value = value
              updateCellLocal(updated)
            }}
          >
            <div className="reference-actions flex gap-2 py-1">
              <select
                aria-label="Reference cell type"
                value={selectedLanguage}
                disabled={readOnly}
                onChange={handleLanguageChange}
                className="toolbar-select"
              >
                {LANGUAGE_OPTIONS.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                    disabled={
                      option.value === OUTPUT_REFERENCE_LANGUAGE &&
                      !docTitle.endsWith('.runme')
                    }
                  >
                    {option.label}
                  </option>
                ))}
              </select>
              {cellActions}
            </div>
          </OutputReferenceCell>
        </div>
        {adjustedContextMenu && moveCell && (
          <div
            className="ctx-menu"
            style={{ top: adjustedContextMenu.y, left: adjustedContextMenu.x }}
          >
            {moveMenuItem}
          </div>
        )}
      </div>
    )
  }

  if (isResourceCell) {
    return (
      <div
        id={`resource-action-${cell.refId}`}
        className={`group/cell relative flex min-w-0 ${deepLinkTargetClass}`}
        onContextMenu={handleContextMenu}
        onFocusCapture={handleFocusCapture}
        data-testid="resource-action"
        data-cell-ref-id={cell.refId}
      >
        <div className="preview-cell relative min-w-0 flex-1">
          <ResourceCell cell={cell} />
          {canCopyCellLink && (
            <CellLinkButton
              onClick={() => void handleCopyShareLink()}
              className={`absolute right-10 top-2 h-6 w-6 ${cellLinkVisibilityClass}`}
            />
          )}
          {cellActions}
        </div>
        {adjustedContextMenu && (
          <div
            className="ctx-menu"
            style={{
              top: adjustedContextMenu.y,
              left: adjustedContextMenu.x,
            }}
            onContextMenu={(event) => event.preventDefault()}
          >
            {canCopyCellLink && (
              <button
                type="button"
                className="ctx-menu-item"
                onClick={(event) => {
                  event.stopPropagation()
                  void handleCopyShareLink()
                }}
              >
                {contextMenuLinkLabel}
              </button>
            )}
            {moveMenuItem}
            <button
              type="button"
              className="ctx-menu-item text-red-600"
              disabled={readOnly}
              onClick={(event) => {
                event.stopPropagation()
                handleRemoveCell()
              }}
            >
              Remove Cell (keep Drive file)
            </button>
          </div>
        )}
      </div>
    )
  }

  // Render markdown cells with in-place rendering (Jupyter-style)
  // No run button, no output area - just the markdown rendered in-place
  if (isMarkdownCell) {
    return (
      <div
        id={`markdown-action-${cell.refId}`}
        className={`group/cell relative flex min-w-0 ${deepLinkTargetClass}`}
        onContextMenu={handleContextMenu}
        onFocusCapture={handleFocusCapture}
        data-testid="markdown-action"
        data-cell-ref-id={cell.refId}
      >
        {/* Cell content */}
        <div className="min-w-0 flex-1">
          <div className="preview-cell relative w-full min-w-0 max-w-full overflow-hidden">
            <MarkdownCell
              cellData={cellData}
              selectedLanguage={selectedLanguage}
              languageSelectId={languageSelectId}
              languageOptions={LANGUAGE_OPTIONS}
              onLanguageChange={handleLanguageChange}
              forceEditRequest={markdownEditRequest}
              readOnly={readOnly}
              isActiveCell={isActiveCell}
              activeFocusRole={activeFocusRole}
              isWindowFocused={isWindowFocused}
              onFocusRoleChange={handleMarkdownFocusRoleChange}
              onLinkClick={handleMarkdownLinkClick}
              commentRanges={commentRanges}
              commentSourceRanges={commentSourceRanges}
              onSelectComment={onSelectComment}
              onCommentSelection={
                sourceCommentsAvailable ? handleEditorComment : undefined
              }
              onRenderedSelectionContextMenu={
                handleRenderedSelectionContextMenu
              }
            />
            <CellCommentButton
              count={commentCount}
              available={commentsAvailable}
              onClick={handleStartComment}
              className={`absolute right-10 top-2 h-6 w-6 ${cellCommentVisibilityClass}`}
            />
            {canCopyCellLink && (
              <CellLinkButton
                onClick={() => void handleCopyShareLink()}
                className={`absolute right-[4.5rem] top-2 h-6 w-6 ${cellLinkVisibilityClass}`}
              />
            )}
            {cellActions}
          </div>
        </div>
        {adjustedContextMenu && (
          <div
            className="ctx-menu"
            data-runme-context-menu-cell-id={cell.refId}
            data-runme-context-menu-kind={
              contextMenu?.captureRenderedSelection
                ? 'rendered-selection'
                : 'cell'
            }
            style={{
              top: adjustedContextMenu.y,
              left: adjustedContextMenu.x,
            }}
            onContextMenu={(event) => event.preventDefault()}
          >
            {contextMenu?.captureRenderedSelection && (
              <button
                type="button"
                className="ctx-menu-item"
                data-runme-context-menu-action="copy-selection"
                onClick={(event) => {
                  event.stopPropagation()
                  void handleCopySelectedText()
                }}
              >
                Copy
              </button>
            )}
            {canCopyCellLink && (
              <>
                <button
                  type="button"
                  className="ctx-menu-item"
                  onClick={(event) => {
                    event.stopPropagation()
                    void handleCopyShareLink()
                  }}
                >
                  {contextMenuLinkLabel}
                </button>
                <button
                  type="button"
                  className="ctx-menu-item"
                  onClick={(event) => {
                    event.stopPropagation()
                    void handleCopyMarkdownLink()
                  }}
                >
                  Copy Markdown Link
                </button>
              </>
            )}
            <button
              type="button"
              className="ctx-menu-item"
              data-runme-context-menu-action={
                contextMenu?.captureRenderedSelection
                  ? 'comment-selection'
                  : 'comment-cell'
              }
              disabled={!commentsAvailable}
              onClick={(event) => {
                event.stopPropagation()
                handleContextMenuComment()
              }}
            >
              {contextMenu?.captureRenderedSelection
                ? 'Comment on selected text'
                : 'Add Comment'}
            </button>
            {moveMenuItem}
            <button
              type="button"
              className="ctx-menu-item text-red-600"
              disabled={readOnly}
              onClick={(event) => {
                event.stopPropagation()
                handleRemoveCell()
              }}
            >
              Remove Cell
            </button>
          </div>
        )}
      </div>
    )
  }

  if (isHtmlCell) {
    return (
      <div
        id={`html-action-${cell.refId}`}
        className={`group/cell relative flex min-w-0 ${deepLinkTargetClass}`}
        onContextMenu={handleContextMenu}
        data-testid="html-action"
        data-cell-ref-id={cell.refId}
      >
        <div className="min-w-0 flex-1">
          <div className="preview-cell relative w-full min-w-0 max-w-full overflow-hidden">
            <HtmlCell
              cellData={cellData}
              selectedLanguage={selectedLanguage}
              languageSelectId={languageSelectId}
              languageOptions={LANGUAGE_OPTIONS}
              onLanguageChange={handleLanguageChange}
              forceEditRequest={htmlEditRequest}
              readOnly={readOnly}
            />
            <CellCommentButton
              count={commentCount}
              available={commentsAvailable}
              onClick={handleStartComment}
              className={`absolute right-10 top-2 h-6 w-6 ${cellCommentVisibilityClass}`}
            />
            {canCopyCellLink && (
              <CellLinkButton
                onClick={() => void handleCopyShareLink()}
                className={`absolute right-[4.5rem] top-2 h-6 w-6 ${cellLinkVisibilityClass}`}
              />
            )}
            {cellActions}
          </div>
        </div>
        {adjustedContextMenu && (
          <div
            className="ctx-menu"
            style={{
              top: adjustedContextMenu.y,
              left: adjustedContextMenu.x,
            }}
            onContextMenu={(event) => event.preventDefault()}
          >
            {canCopyCellLink && (
              <>
                <button
                  type="button"
                  className="ctx-menu-item"
                  onClick={(event) => {
                    event.stopPropagation()
                    void handleCopyShareLink()
                  }}
                >
                  {contextMenuLinkLabel}
                </button>
                <button
                  type="button"
                  className="ctx-menu-item"
                  onClick={(event) => {
                    event.stopPropagation()
                    void handleCopyMarkdownLink()
                  }}
                >
                  Copy Markdown Link
                </button>
              </>
            )}
            <button
              type="button"
              className="ctx-menu-item"
              disabled={!commentsAvailable}
              onClick={(event) => {
                event.stopPropagation()
                handleStartComment()
              }}
            >
              Add Comment
            </button>
            {moveMenuItem}
            <button
              type="button"
              className="ctx-menu-item text-red-600"
              disabled={readOnly}
              onClick={(event) => {
                event.stopPropagation()
                handleRemoveCell()
              }}
            >
              Remove Cell
            </button>
          </div>
        )}
      </div>
    )
  }

  // Input and output items are full-width sibling surfaces. The transparent
  // group owns hover/focus highlighting so they still read as one code cell.
  return (
    <div
      id={`code-action-${cell.refId}`}
      className={`group/cell relative flex ${deepLinkTargetClass}`}
      onContextMenu={handleContextMenu}
      onFocusCapture={handleFocusCapture}
      data-testid="code-action"
      data-cell-ref-id={cell.refId}
    >
      {/* One interaction group, with no padded output tray or enclosing card. */}
      <div
        id={`cell-group-${cell.refId}`}
        className="code-cell-group min-w-0 flex-1 space-y-2"
      >
        <div id={`cell-card-${cell.refId}`} className="cell-card">
          {/* Code editor section — overflow-hidden keeps border-radius clipping on the editor */}
          <div
            className="overflow-hidden rounded-t-nb-md"
            data-cell-focus-role="editor"
            data-code-cell-source=""
            hidden={hasWidgetOutput && !widgetEditing}
          >
            <Editor
              commentRanges={commentSourceRanges}
              onSelectComment={onSelectComment}
              onCommentSelection={
                sourceCommentsAvailable ? handleEditorComment : undefined
              }
              key={`editor-${cell.refId}-${selectedLanguage}`}
              id={cell.refId}
              value={cell.value}
              language={editorLanguage}
              fontSize={fontSettings.fontSize}
              fontFamily={fontSettings.fontFamily}
              shouldFocus={isActiveCell && isWindowFocused}
              readOnly={readOnly}
              onChange={(v) => {
                if (hasWidgetOutput) setWidgetSourceChanged(true)
                const updated = create(parser_pb.CellSchema, cell)
                updated.value = v
                updateCellLocal(updated)
              }}
              onEnter={runCode}
            />
          </div>

          {/* Minimal toolbar: language + runner selectors + run/trash buttons */}
          {hasWidgetOutput && (
            <div
              id={`widget-mode-${cell.refId}`}
              className="flex items-center gap-2 border-b px-3 py-2 text-xs"
            >
              <button
                type="button"
                aria-pressed={widgetEditing}
                onClick={() => setWidgetEditing(true)}
              >
                Edit
              </button>
              <button
                type="button"
                aria-pressed={!widgetEditing}
                onClick={() => setWidgetEditing(false)}
              >
                Render
              </button>
              {widgetSourceChanged && (
                <span>Source changed — Run to update the monitor.</span>
              )}
            </div>
          )}
          <div id={`cell-toolbar-${cell.refId}`} className="cell-toolbar">
            <div className="flex items-center gap-3">
              <select
                id={languageSelectId}
                value={selectedLanguage}
                onChange={handleLanguageChange}
                disabled={readOnly}
                className="toolbar-select"
              >
                {LANGUAGE_OPTIONS.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                    disabled={
                      option.value === OUTPUT_REFERENCE_LANGUAGE &&
                      !docTitle.endsWith('.runme')
                    }
                  >
                    {option.label}
                  </option>
                ))}
              </select>
              {showRunnerSelector && (
                <select
                  id={runnerSelectId}
                  value={runnerSelectValue}
                  onChange={(event) => {
                    if (readOnly) {
                      return
                    }
                    const nextName = event.target.value
                    if (isJavascriptLanguage) {
                      const validJsRunner = JAVASCRIPT_RUNNER_OPTIONS.some(
                        (option) => option.value === nextName
                      )
                      if (!validJsRunner) {
                        return
                      }
                      cellData.setRunner(nextName)
                      return
                    }
                    const names = new Set(listRunners().map((r) => r.name))
                    if (
                      !names.has(nextName) &&
                      nextName !== DEFAULT_RUNNER_PLACEHOLDER
                    ) {
                      return
                    }
                    cellData.setRunner(nextName)
                  }}
                  disabled={readOnly}
                  className="toolbar-select"
                >
                  {isJavascriptLanguage ? (
                    JAVASCRIPT_RUNNER_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))
                  ) : (
                    <>
                      <option value={DEFAULT_RUNNER_PLACEHOLDER}>
                        {defaultRunnerName && !(compact && defaultRunnerName === 'default')
                          ? `default (${defaultRunnerName})`
                          : 'default'}
                      </option>
                      {listRunners()
                        .filter((runner) => !isAppKernelRunnerName(runner.name))
                        .map((runner) => (
                          <option key={runner.name} value={runner.name}>
                            {runner.name}
                          </option>
                        ))}
                    </>
                  )}
                </select>
              )}
              {showKernelSelector && (
                <select
                  id={kernelSelectId}
                  value={selectedKernelKey}
                  onChange={(event) => {
                    if (readOnly) {
                      return
                    }
                    const nextKey = event.target.value
                    if (!nextKey) {
                      cellData.clearJupyterKernel()
                      return
                    }
                    const parsed = jupyterManager.parseKernelOptionKey(nextKey)
                    if (!parsed) {
                      return
                    }
                    const option = kernelOptions.find(
                      (item) => item.key === nextKey
                    )
                    if (!option) {
                      return
                    }
                    cellData.setJupyterKernel({
                      runnerName: option.runnerName,
                      kernelId: parsed.kernelId,
                      kernelName: option.label,
                    })
                  }}
                  disabled={readOnly}
                  className="toolbar-select"
                >
                  <option value="">Select kernel</option>
                  {kernelOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )}
              {sequenceLabel.trim() && (
                <span className="text-[11px] font-mono text-nb-text-faint">
                  [{sequenceLabel}]
                </span>
              )}
            </div>
            <div className="flex items-center gap-1">
              {canCopyCellLink && (
                <CellLinkButton
                  onClick={() => void handleCopyShareLink()}
                  className={`h-7 w-7 ${cellLinkVisibilityClass}`}
                />
              )}
              <CellCommentButton
                count={commentCount}
                available={commentsAvailable}
                onClick={handleStartComment}
                className={`relative h-7 w-7 ${cellCommentVisibilityClass}`}
              />
              <RunActionButton
                isRunning={isRunning}
                onClick={runCode}
                disabled={readOnly}
              />
              {cellActions}
            </div>
          </div>
        </div>
        {renderedOutputs && (
          <div
            id={`cell-output-${cell.refId}`}
            className="min-w-0 overflow-auto rounded-nb-md border border-nb-border-strong"
          >
            {renderedOutputs}
          </div>
        )}
        <div
          id={`widget-output-${cell.refId}`}
          hidden={hasWidgetOutput && widgetEditing}
        >
          {renderedOutputItems}
        </div>
      </div>

      {/* Context menu */}
      {adjustedContextMenu && (
        <div
          className="ctx-menu"
          style={{
            top: adjustedContextMenu.y,
            left: adjustedContextMenu.x,
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {canCopyCellLink && (
            <>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={(event) => {
                  event.stopPropagation()
                  void handleCopyShareLink()
                }}
              >
                {contextMenuLinkLabel}
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={(event) => {
                  event.stopPropagation()
                  void handleCopyMarkdownLink()
                }}
              >
                Copy Markdown Link
              </button>
            </>
          )}
          <button
            type="button"
            className="ctx-menu-item"
            disabled={!commentsAvailable}
            onClick={(event) => {
              event.stopPropagation()
              handleStartComment()
            }}
          >
            Add Comment
          </button>
          {moveMenuItem}
          <button
            type="button"
            className="ctx-menu-item text-red-600"
            disabled={readOnly}
            onClick={(event) => {
              event.stopPropagation()
              handleRemoveCell()
            }}
          >
            Remove Cell
          </button>
        </div>
      )}
    </div>
  )
}

function NotebookTabContent({
  docUri,
  initialPage,
  entry,
  activeCell,
  deepLinkCellId,
  isSelected,
  isWindowFocused,
  onCellFocus,
}: {
  initialPage?: string
  docUri: string
  entry: OpenNotebookEntry
  activeCell: NotebookActiveCellState | null
  deepLinkCellId: string | null
  isSelected: boolean
  isWindowFocused: boolean
  onCellFocus: (docUri: string, state: NotebookActiveCellState) => void
}) {
  const {
    getNotebookData,
    refreshReadOnlyNotebook,
    requestWriteAccess,
    useNotebookSnapshot,
  } = useNotebookContext()
  const { store } = useNotebookStore()
  const notebookSnapshot = useNotebookSnapshot(docUri)
  const getCommentAuthor = useCommentAuthor()
  const notebookData = notebookSnapshot
    ? getNotebookData(notebookSnapshot.uri)
    : null
  const notebookRootRef = useRef<HTMLDivElement | null>(null)
  const appliedDeepLinkRef = useRef<string | null>(null)
  const reportedMissingDeepLinkRef = useRef<string | null>(null)
  const highlightTimeoutRef = useRef<number | null>(null)
  const [highlightedDeepLinkCellId, setHighlightedDeepLinkCellId] = useState<
    string | null
  >(null)
  const [embeddingImage, setEmbeddingImage] = useState(false)
  const [attachingResource, setAttachingResource] = useState(false)
  const [resourceUploadProgress, setResourceUploadProgress] = useState<
    number | null
  >(null)
  const [resourceInsertionRecovery, setResourceInsertionRecovery] =
    useState<ResourceInsertionRecovery | null>(null)
  const [imageDragActive, setImageDragActive] = useState(false)
  const { pickDriveFile, pickDriveFolder, driveResourcePickerDialog } =
    useDriveResourcePicker()
  const syncState = useNotebookSyncState(docUri)
  const releasePending = Boolean(
    entry.releasePending || notebookSnapshot?.releasePending
  )
  const reviewPending = Boolean(notebookSnapshot?.reviewPending)
  const derivedSource = parseDerivedSource(
    notebookSnapshot?.notebook.metadata[DERIVED_NOTEBOOK_KEY]
  )
  const readOnly = Boolean(
    entry.readOnly ||
      notebookSnapshot?.readOnly ||
      releasePending ||
      reviewPending
  )
  const isDriveBacked = isDriveBackedNotebook(entry, syncState)
  const operationLogComments = Boolean(
    entry.operationLog && docUri.startsWith('local://')
  )
  const { showDocument } = useWorkspaceDocumentContext()
  const { setCurrentDoc } = useCurrentDoc()
  const { commentsPanelOpen, openCommentsPanel, setCommentsPanelOpen } =
    useCommentsPanel()
  const shouldRenderCells = !readOnly || isSelected
  const pages = useMemo(
    () => notebookPages(notebookSnapshot?.notebook.metadata ?? {}),
    [notebookSnapshot?.notebook.metadata]
  )
  const linkedCell = deepLinkCellId
    ? notebookSnapshot?.notebook.cells.find((c) => c.refId === deepLinkCellId)
    : undefined
  // A page tab always renders its own page. An unscoped notebook link can
  // select a cell on any page, including before that page has mounted.
  const currentPage = resolvePage(
    initialPage ?? (linkedCell ? linkedCell.metadata[CELL_PAGE] : pages[0]?.id),
    pages
  )
  const moveDestinations = readOnly
    ? []
    : pages.filter((page) => page.id !== currentPage)
  const pageTitle = pages.find((page) => page.id === initialPage)?.name
  useEffect(() => {
    if (initialPage && pageTitle)
      showDocument(notebookPageUri(docUri, initialPage), { title: pageTitle })
  }, [docUri, initialPage, pageTitle, showDocument])
  const cellDatas = useMemo(() => {
    if (!shouldRenderCells) {
      return []
    }
    if (!notebookSnapshot) {
      return []
    }
    if (!notebookData) {
      return []
    }
    return (notebookSnapshot.notebook.cells ?? [])
      .filter(
        (c) => resolvePage(c?.metadata?.[CELL_PAGE], pages) === currentPage
      )
      .map((c) => (c?.refId ? notebookData.getCell(c.refId) : null))
      .filter((c): c is CellData => Boolean(c))
  }, [notebookData, notebookSnapshot, shouldRenderCells, pages, currentPage])
  const cellDatasRef = useRef(cellDatas)
  cellDatasRef.current = cellDatas
  const [commentsRemoteUri, setCommentsRemoteUri] = useState<string | null>(
    null
  )
  const [commentsStatus, setCommentsStatus] = useState<
    'loading' | 'available' | 'unavailable' | 'error'
  >('loading')
  const [commentsErrorMessage, setCommentsErrorMessage] = useState<
    string | undefined
  >()
  const [commentsSyncErrorMessage, setCommentsSyncErrorMessage] = useState<
    string | undefined
  >()
  const [comments, setComments] = useState<DriveComment[]>([])
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
  const openComment = useCallback(
    (id: string) => {
      setActiveCommentId(id)
      openCommentsPanel()
      requestAnimationFrame(() =>
        Array.from(
          notebookRootRef.current?.querySelectorAll<HTMLElement>('[id]') ?? []
        )
          .find((element) => element.id === `editor-comment-${id}`)
          ?.scrollIntoView?.({ block: 'nearest' })
      )
    },
    [openCommentsPanel]
  )
  const [commentsBusy, setCommentsBusy] = useState(false)
  const [pendingCommentCount, setPendingCommentCount] = useState(0)
  const [failedCommentCount, setFailedCommentCount] = useState(0)
  const [draftTarget, setDraftTarget] = useState<CommentDraftTarget | null>(
    null
  )
  const [activeCommentRange, setActiveCommentRange] = useState<{
    cellId: string
    start: number
    end: number
  } | null>(null)
  const [draftContent, setDraftContent] = useState('')
  const commentsSyncInFlightRef = useRef<Promise<void> | null>(null)
  const commentsSyncRerunRequestedRef = useRef(false)
  // Suggestion review is a virtual workspace document. Giving it a distinct
  // URI lets the editor and review projection stay mounted in separate tabs
  // while both continue to reference the same notebook operation log.
  const openSuggestionView = useCallback(() => {
    const suggestionUri = getOperationLogSuggestionDocumentUri(docUri)
    showDocument(suggestionUri, {
      title: `Suggestions · ${entry.name}`,
      afterUri: docUri,
    })
    setCurrentDoc(suggestionUri)
  }, [docUri, entry.name, setCurrentDoc, showDocument])
  const cellLabels = useMemo(() => {
    const labels = new Map<string, string>()
    cellDatas.forEach((cellData, index) => {
      const refId = cellData.snapshot?.refId
      if (refId) {
        labels.set(refId, `Cell ${index + 1}`)
      }
    })
    return labels
  }, [cellDatas])
  const commentCellIdentities = useMemo(
    () =>
      cellDatas.flatMap((cellData) => {
        const cell = cellData.snapshot
        return cell?.refId
          ? [
              {
                refId: cell.refId,
                value: cell.value,
              },
            ]
          : []
      }),
    [cellDatas]
  )
  const commentsByCell = useMemo(
    () => groupCommentsByCell(comments, commentCellIdentities),
    [commentCellIdentities, comments]
  )
  const commentThreads = useMemo(
    () => toCellCommentThreads(comments, commentCellIdentities),
    [commentCellIdentities, comments]
  )
  const commentRangesByCell = useMemo(() => {
    const ranges = new Map<string, RenderedMarkdownCommentRange[]>()
    const addRange = (
      cellId: string,
      start: number,
      end: number,
      commentId?: string
    ) => {
      const values = ranges.get(cellId) ?? []
      const active =
        activeCommentRange?.cellId === cellId &&
        activeCommentRange.start === start &&
        activeCommentRange.end === end
      const existing = values.find(
        (value) => value.start === start && value.end === end
      )
      if (existing) {
        existing.active ||= active
      } else {
        values.push({
          start,
          end,
          active,
          ...(commentId ? { onSelect: () => openComment(commentId) } : {}),
        })
        ranges.set(cellId, values)
      }
    }
    commentThreads.forEach((thread) => {
      if (!thread.comment.resolved && thread.locations?.length) {
        for (const entry of thread.locations)
          if (entry.anchor.kind === 'cell' && 'start' in entry.location) {
            const id = entry.anchor.cell_id
            const source =
              commentCellIdentities.find((c) => c.refId === id)?.value ?? ''
            for (const range of projectSourceCommentRange(
              source,
              entry.location.start,
              entry.location.end
            ))
              addRange(id, range.start, range.end, thread.comment.id)
          }
        return
      }
      if (
        thread.comment.resolved ||
        !thread.cellId ||
        (thread.location?.status !== 'exact' &&
          thread.location?.status !== 'moved')
      ) {
        return
      }
      addRange(thread.cellId, thread.location.start, thread.location.end)
    })
    if (draftTarget?.type === 'cell-text') {
      const { start, end } = draftTarget.selectors[0]
      addRange(draftTarget.cellId, start, end)
    }
    return ranges
  }, [
    activeCommentRange,
    commentThreads,
    draftTarget,
    commentCellIdentities,
    openComment,
  ])
  const sourceRangesByCell = useMemo(() => {
    const ranges = new Map<string, CommentSourceRange[]>()
    for (const thread of commentThreads)
      if (!thread.comment.resolved)
        for (const entry of thread.locations ?? []) {
          if (entry.anchor.kind !== 'cell' || !('start' in entry.location))
            continue
          const id = entry.anchor.cell_id,
            source = Array.from(
              commentCellIdentities.find((c) => c.refId === id)?.value ?? ''
            )
          ranges.set(id, [
            ...(ranges.get(id) ?? []),
            {
              threadId: thread.comment.id!,
              start: source.slice(0, entry.location.start).join('').length,
              end: source.slice(0, entry.location.end).join('').length,
            },
          ])
        }
    return ranges
  }, [commentThreads, commentCellIdentities])

  const findCellElement = useCallback((cellId: string) => {
    const elements =
      notebookRootRef.current?.querySelectorAll<HTMLElement>(
        '[data-cell-ref-id]'
      ) ?? []
    return (
      Array.from(elements).find(
        (element) => element.dataset.cellRefId === cellId
      ) ?? null
    )
  }, [])

  const focusCommentCell = useCallback(
    (cellId: string, originatingRole?: CellFocusRole) => {
      const element = findCellElement(cellId)
      // Source drafts originate in Monaco even inside a Markdown wrapper.
      // Preserve that mode when notebook/window focus is restored later.
      const focusRole =
        originatingRole ??
        (element?.id.startsWith('markdown-action-') ? 'rendered' : 'editor')
      const nextState = createNotebookActiveCellState(cellId, focusRole)
      if (nextState) {
        onCellFocus(docUri, nextState)
      }
    },
    [docUri, findCellElement, onCellFocus]
  )

  const [savedOutput, setSavedOutput] = useState<OutputReference | null>(null)
  const selectCommentTarget = useCallback(
    (target: CommentNavigationTarget) => {
      setSavedOutput(target.output ?? null)
      if (target.output) return
      focusCommentCell(
        target.cellId,
        target.surface === 'source' ? 'editor' : undefined
      )
      const source =
        commentCellIdentities.find((cell) => cell.refId === target.cellId)
          ?.value ?? ''
      const range = target.sourceRange
        ? renderedSelectionRange(
            source,
            target.sourceRange.start,
            target.sourceRange.end
          )
        : target.range
      setActiveCommentRange(range ? { cellId: target.cellId, ...range } : null)

      const scrollCellIntoView = () => {
        const element = findCellElement(target.cellId)
        if (!element) {
          return false
        }
        element.scrollIntoView({
          block: 'center',
          inline: 'nearest',
          behavior: 'smooth',
        })
        return true
      }

      const scrollToTarget = () => {
        const element = findCellElement(target.cellId)
        if (!element) {
          return false
        }
        if (range) {
          const root = element.querySelector<HTMLElement>(
            '[data-runme-surface="rendered-markdown"]'
          )
          if (
            root &&
            scrollRenderedMarkdownRangeIntoView(root, range.start, range.end)
          ) {
            return true
          }
          return false
        }
        return scrollCellIntoView()
      }

      if (scrollToTarget()) {
        return
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (!scrollToTarget()) {
            scrollCellIntoView()
          }
        })
      } else {
        scrollCellIntoView()
      }
    },
    [findCellElement, focusCommentCell, commentCellIdentities]
  )

  useEffect(() => {
    if (!commentsPanelOpen) {
      setActiveCommentRange(null)
    }
  }, [commentsPanelOpen])

  const embedImageFiles = useCallback(
    async (files: File[]) => {
      if (readOnly || !notebookData || files.length === 0) {
        return
      }
      setEmbeddingImage(true)
      try {
        for (const file of files) {
          await (currentPage
            ? embedImageInNotebook(notebookData, file, { pageId: currentPage })
            : embedImageInNotebook(notebookData, file))
        }
        showToast({
          message:
            files.length === 1
              ? `Embedded ${files[0]?.name || 'image'}.`
              : `Embedded ${files.length} images.`,
          tone: 'success',
        })
      } catch (error) {
        showToast({
          message: `Failed to embed image: ${String(error)}`,
          tone: 'error',
        })
      } finally {
        setEmbeddingImage(false)
      }
    },
    [currentPage, notebookData, readOnly]
  )

  const handleEmbedImage = useCallback(async () => {
    try {
      const file = await pickImageFromLocalFilesystem()
      if (file) {
        await embedImageFiles([file])
      }
    } catch (error) {
      showToast({
        message: `Failed to select image: ${String(error)}`,
        tone: 'error',
      })
    }
  }, [embedImageFiles])

  const attachFiles = useCallback(
    async (files: File[]) => {
      if (readOnly || !notebookData || files.length === 0) {
        return
      }
      setAttachingResource(true)
      setResourceUploadProgress(null)
      try {
        let folderUri: string | undefined
        if (!isDriveBacked) {
          const folder = await pickDriveFolder()
          if (!folder) {
            return
          }
          folderUri = folder.uri
        }
        for (const file of files) {
          await attachResourceToNotebook(
            notebookData,
            { kind: 'file', value: file, name: file.name },
            {
              target: { uri: docUri },
              ...(currentPage ? { pageId: currentPage } : {}),
              folderUri,
              onProgress: (uploaded, total) => {
                setResourceUploadProgress(total > 0 ? uploaded / total : null)
              },
            }
          )
        }
        showToast({
          message:
            files.length === 1
              ? `Attached ${files[0]?.name || 'file'}. People need access to both this notebook and its Drive assets folder.`
              : `Attached ${files.length} files. People need access to both this notebook and its Drive assets folder.`,
          tone: 'success',
        })
        setResourceInsertionRecovery(null)
      } catch (error) {
        const recovery = getResourceInsertionRecovery(error)
        if (recovery) {
          setResourceInsertionRecovery(recovery)
        }
        showToast({
          message: `Failed to attach resource: ${error instanceof Error ? error.message : String(error)}`,
          tone: 'error',
        })
      } finally {
        setAttachingResource(false)
        setResourceUploadProgress(null)
      }
    },
    [
      currentPage,
      docUri,
      isDriveBacked,
      notebookData,
      pickDriveFolder,
      readOnly,
    ]
  )

  const retryResourceInsertion = useCallback(async () => {
    if (readOnly || !notebookData || !resourceInsertionRecovery) {
      return
    }
    setAttachingResource(true)
    try {
      await attachResourceToNotebook(
        notebookData,
        { kind: 'drive', uri: resourceInsertionRecovery.uri },
        {
          target: { uri: docUri },
          ...(currentPage ? { pageId: currentPage } : {}),
          title: resourceInsertionRecovery.name,
        }
      )
      setResourceInsertionRecovery(null)
      showToast({
        message: `Inserted ${resourceInsertionRecovery.name}.`,
        tone: 'success',
      })
    } catch (error) {
      showToast({
        message: `Failed to retry resource insertion: ${error instanceof Error ? error.message : String(error)}`,
        tone: 'error',
      })
    } finally {
      setAttachingResource(false)
    }
  }, [currentPage, docUri, notebookData, readOnly, resourceInsertionRecovery])

  const handleAttachFile = useCallback(async () => {
    try {
      const file = await pickResourceFromLocalFilesystem()
      if (file) {
        await attachFiles([file])
      }
    } catch (error) {
      showToast({
        message: `Failed to select attachment: ${String(error)}`,
        tone: 'error',
      })
    }
  }, [attachFiles])

  const handleAttachDriveFile = useCallback(async () => {
    if (readOnly || !notebookData) {
      return
    }
    setAttachingResource(true)
    try {
      const picked = await pickDriveFile()
      if (!picked) {
        return
      }
      await attachResourceToNotebook(
        notebookData,
        { kind: 'drive', uri: picked.uri },
        {
          target: { uri: docUri },
          ...(currentPage ? { pageId: currentPage } : {}),
          title: picked.name,
        }
      )
      showToast({
        message: `Attached ${picked.name} from Google Drive.`,
        tone: 'success',
      })
    } catch (error) {
      showToast({
        message: `Failed to attach Drive file: ${error instanceof Error ? error.message : String(error)}`,
        tone: 'error',
      })
    } finally {
      setAttachingResource(false)
    }
  }, [currentPage, docUri, notebookData, pickDriveFile, readOnly])

  const handleImageDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      const hasFile = Array.from(event.dataTransfer.items).some(
        (item) => item.kind === 'file'
      )
      if (!hasFile) {
        return
      }
      event.preventDefault()
      if (readOnly) {
        event.dataTransfer.dropEffect = 'none'
        setImageDragActive(false)
        return
      }
      event.dataTransfer.dropEffect = 'copy'
      setImageDragActive(true)
    },
    [readOnly]
  )

  const handleImageDragLeave = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return
      }
      setImageDragActive(false)
    },
    []
  )

  const handleImageDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      const files = Array.from(event.dataTransfer.files)
      if (files.length > 0) {
        event.preventDefault()
      }
      setImageDragActive(false)
      if (readOnly) {
        return
      }
      void attachFiles(files)
    },
    [attachFiles, readOnly]
  )

  const operationCommentsRead = useRef(0)
  const loadLocalComments = useCallback(async () => {
    if (operationLogComments && store) {
      const read = ++operationCommentsRead.current
      const next = await store.listOperationLogComments(docUri)
      // Several API writes may notify while an older OPFS read is in flight.
      if (read !== operationCommentsRead.current) return true
      setComments(next)
      setPendingCommentCount(0)
      setFailedCommentCount(0)
      return true
    }
    const localComments = appState.localComments
    if (!commentsRemoteUri || !localComments) {
      return false
    }
    const [nextComments, records] = await Promise.all([
      localComments.list(commentsRemoteUri),
      localComments.listPendingRecords(commentsRemoteUri),
    ])
    setComments(nextComments)
    setPendingCommentCount(
      records.filter(
        (record) =>
          record.status === 'pending' ||
          record.status === 'syncing' ||
          record.status === 'uncertain'
      ).length
    )
    setFailedCommentCount(
      records.filter((record) => record.status === 'failed').length
    )
    return true
  }, [commentsRemoteUri, docUri, operationLogComments, store])

  const preparePendingCommentCreates = useCallback(async () => {
    if (operationLogComments) {
      return
    }
    const localComments = appState.localComments
    const driveStore = appState.driveNotebookStore
    if (
      !commentsRemoteUri ||
      !localComments ||
      !driveStore ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return
    }
    const creates = (
      await localComments.listPendingRecords(commentsRemoteUri)
    ).filter(
      (record) =>
        record.recordType === 'desired-comment' && !record.remoteAnchor
    )
    if (creates.length === 0) {
      return
    }

    try {
      if (store && docUri.startsWith('local://')) {
        await notebookData?.flushPendingPersist?.()
        await store.sync(docUri)
        const state = await store.getSyncState(docUri)
        if (state.status !== 'synced') {
          throw new Error(
            `The notebook could not be synchronized before commenting (${state.status}).`
          )
        }
      }
    } catch (error) {
      await Promise.all(
        creates.map((operation) =>
          localComments.markDesiredPreparationFailed(operation.id, error)
        )
      )
      return
    }

    const needsRevision = creates.some(
      (operation) => operation.target.type === 'cell-text'
    )
    const driveRevisionId = needsRevision
      ? (await driveStore.getVersionMetadata(commentsRemoteUri))?.headRevisionId
      : undefined

    for (const operation of creates) {
      try {
        if (operation.target.type === 'cell-text') {
          const currentCell = cellDatasRef.current
            .map((cellData) => cellData.snapshot)
            .find((cell) => cell?.refId === operation.target.cellId)
          if (!currentCell || currentCell.value !== operation.target.source) {
            throw new Error(
              'The Markdown cell changed before this locally saved comment could sync. Reselect the text to publish it.'
            )
          }
          const currentProjection = buildRenderedMarkdownProjection(
            currentCell.value
          )
          if (currentProjection.text !== operation.target.projection.text) {
            throw new Error(
              'The rendered Markdown changed before this locally saved comment could sync. Reselect the text to publish it.'
            )
          }
          if (!driveRevisionId) {
            throw new Error(
              'Google Drive did not return a revision for the selected notebook state.'
            )
          }
          await localComments.prepareDesiredComment(
            operation.id,
            await createCellTextCommentAnchor(
              operation.target,
              driveRevisionId,
              operation.id
            ),
            {
              mimeType: 'text/plain',
              value: operation.target.selectors[1].exact,
            }
          )
        } else {
          await localComments.prepareDesiredComment(
            operation.id,
            createCellCommentAnchor(operation.target.cellId, operation.id)
          )
        }
      } catch (error) {
        await localComments.markDesiredPreparationFailed(operation.id, error)
      }
    }
  }, [commentsRemoteUri, docUri, notebookData, operationLogComments, store])

  const syncPendingComments = useCallback(() => {
    if (operationLogComments) {
      return loadLocalComments().then(() => undefined)
    }
    const localComments = appState.localComments
    if (!commentsRemoteUri || !localComments) {
      return Promise.resolve()
    }
    if (commentsSyncInFlightRef.current) {
      // A new local operation may have been saved after the in-flight pass took
      // its snapshot. Coalesce callers, but always run one follow-up pass.
      commentsSyncRerunRequestedRef.current = true
      return commentsSyncInFlightRef.current
    }
    const pending = (async () => {
      do {
        commentsSyncRerunRequestedRef.current = false
        await preparePendingCommentCreates()
        await localComments.reconcile(commentsRemoteUri)
        await loadLocalComments()
      } while (commentsSyncRerunRequestedRef.current)
    })()
      .catch((error) => {
        setCommentsSyncErrorMessage(String(error))
      })
      .finally(() => {
        if (commentsSyncInFlightRef.current === pending) {
          commentsSyncInFlightRef.current = null
        }
      })
    commentsSyncInFlightRef.current = pending
    return pending
  }, [
    commentsRemoteUri,
    loadLocalComments,
    operationLogComments,
    preparePendingCommentCreates,
  ])

  const refreshComments = useCallback(async () => {
    if (operationLogComments && store) {
      setCommentsStatus('available')
      setCommentsErrorMessage(undefined)
      try {
        await loadLocalComments()
      } catch (error) {
        setCommentsStatus('error')
        setCommentsErrorMessage(String(error))
      }
      return
    }
    const driveStore = appState.driveNotebookStore
    if (!commentsRemoteUri || !driveStore) {
      setComments([])
      setCommentsStatus('unavailable')
      setCommentsErrorMessage(undefined)
      return
    }

    setCommentsStatus('available')
    setCommentsErrorMessage(undefined)
    const localComments = appState.localComments
    if (!localComments) {
      setCommentsStatus('loading')
      try {
        setComments(await driveStore.listComments(commentsRemoteUri))
        setCommentsStatus('available')
      } catch (error) {
        setCommentsStatus('error')
        setCommentsErrorMessage(String(error))
      }
      return
    }

    await loadLocalComments()
    setCommentsSyncErrorMessage(undefined)
    await syncPendingComments()
  }, [
    commentsRemoteUri,
    loadLocalComments,
    operationLogComments,
    store,
    syncPendingComments,
  ])

  useEffect(() => {
    let cancelled = false
    setDraftTarget(null)
    setDraftContent('')
    setActiveCommentRange(null)
    setCommentsErrorMessage(undefined)

    void (async () => {
      if (!notebookSnapshot?.loaded) {
        if (!cancelled) {
          setCommentsRemoteUri(null)
          setCommentsStatus('loading')
        }
        return
      }

      if (operationLogComments) {
        if (!cancelled) {
          setCommentsRemoteUri(docUri)
          setCommentsStatus('available')
        }
        return
      }

      if (isDriveItemUri(docUri)) {
        if (!cancelled) {
          setCommentsRemoteUri(docUri)
          setCommentsStatus('available')
        }
        return
      }

      if (!store || !docUri.startsWith('local://')) {
        if (!cancelled) {
          setCommentsRemoteUri(null)
          setComments([])
          setCommentsStatus('unavailable')
        }
        return
      }

      try {
        const metadata = await store.getMetadata(docUri)
        const remoteUri = metadata?.remoteUri
        if (!cancelled) {
          if (remoteUri && isDriveItemUri(remoteUri)) {
            setCommentsRemoteUri(remoteUri)
            setCommentsStatus('available')
          } else {
            setCommentsRemoteUri(null)
            setComments([])
            setCommentsStatus('unavailable')
          }
        }
      } catch {
        if (!cancelled) {
          setCommentsRemoteUri(null)
          setComments([])
          setCommentsStatus('unavailable')
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [docUri, notebookSnapshot?.loaded, operationLogComments, store])

  const refreshCommentsRef = useRef(refreshComments)
  refreshCommentsRef.current = refreshComments
  useEffect(() => {
    void refreshCommentsRef.current()
  }, [commentsRemoteUri])

  // The journal is shared by the editor, diff view, and API. Content snapshots
  // need not change for replies/feedback, so listen to journal notifications
  // directly instead of waiting for a cell edit or manual Comments refresh.
  useEffect(() => {
    if (!operationLogComments) return
    const changed = (event: Event) => {
      if ((event as CustomEvent).detail?.uri === docUri)
        void refreshCommentsRef.current()
    }
    window.addEventListener('local-notebook-sync-updated', changed)
    return () =>
      window.removeEventListener('local-notebook-sync-updated', changed)
  }, [docUri, operationLogComments])

  useEffect(() => {
    const localComments = appState.localComments
    if (operationLogComments || !commentsRemoteUri || !localComments) {
      return
    }
    return localComments.subscribe(commentsRemoteUri, () => {
      void loadLocalComments()
    })
  }, [commentsRemoteUri, loadLocalComments, operationLogComments])

  useEffect(() => {
    const localComments = appState.localComments
    if (operationLogComments || !commentsRemoteUri || !localComments) {
      return
    }
    let cancelled = false
    void localComments.getDraft(docUri).then((draft) => {
      if (cancelled || !draft || draft.remoteUri !== commentsRemoteUri) {
        return
      }
      setDraftTarget(draft.target)
      setDraftContent(draft.content)
      setActiveCommentRange(
        draft.target.type === 'cell-text'
          ? { cellId: draft.target.cellId, ...draft.target.selectors[0] }
          : null
      )
      openCommentsPanel()
    })
    return () => {
      cancelled = true
    }
  }, [commentsRemoteUri, docUri, openCommentsPanel, operationLogComments])

  useEffect(() => {
    const sync = () => void syncPendingComments()
    window.addEventListener('online', sync)
    window.addEventListener('focus', sync)
    return () => {
      window.removeEventListener('online', sync)
      window.removeEventListener('focus', sync)
    }
  }, [syncPendingComments])

  // Bind the selection to immutable source while its displayed model
  // and revision are still available. Sending later does not inspect the editor.
  const draftAnchors = useRef(
    new WeakMap<
      CommentDraftTarget,
      Promise<{ anchors?: Anchor[]; error?: unknown }>
    >()
  )
  const startCommentDraft = useCallback(
    (target: CommentDraftTarget) => {
      if ((operationLogComments && readOnly) || commentsBusy) return
      if (target.type === 'output') {
        if (!operationLogComments) return
        const { cellId, version, outputIndex, itemIndex } = target.output
        draftAnchors.current.set(
          target,
          Promise.resolve({
            anchors: [
              {
                kind: 'cell',
                cell_id: cellId,
                version,
                surface: 'source',
                output_item: {
                  output_index: outputIndex,
                  item_index: itemIndex,
                },
              },
            ],
          })
        )
      } else if (target.type === 'document') {
        if (!operationLogComments || !notebookData || !store) return
        // Freeze the whole-document target when the composer opens, so later
        // edits cannot silently move the comment to a different revision.
        const binding = captureCommentSnapshot(notebookData).then(
          async (heads): Promise<Anchor[]> => [
            {
              kind: 'notebook',
              version: await store.checkpointNotebookRevision(docUri, {
                snapshot_heads: heads,
              }),
            },
          ]
        )
        draftAnchors.current.set(
          target,
          binding.then(
            (anchors) => ({ anchors }),
            (error) => ({ error })
          )
        )
      } else if (operationLogComments && notebookData && store) {
        // Capture source and mapping synchronously, before the flush yields to
        // another edit or a remote sync. The store verifies that same source
        // against the captured causal revision before creating typed anchors.
        const visible = notebookData
          .getNotebook()
          .cells.find((cell) => cell.refId === target.cellId)
        const source = visible?.value
        const projection =
          target.type === 'cell-text'
            ? buildRenderedMarkdownProjection(target.source)
            : undefined
        const selectionRange =
          target.type === 'cell-text' && projection
            ? sourceRangeForRenderedSelection(
                projection,
                target.source,
                target.selectors[0].start,
                target.selectors[0].end
              )
            : target.type === 'cell-source'
              ? target.range
              : undefined
        const binding = (async () => {
          if (
            typeof source !== 'string' ||
            (target.type !== 'cell' && source !== target.source)
          )
            throw new Error(
              'The displayed selection changed. Select the text again.'
            )
          if (target.type === 'cell-text') {
            const [position, quote] = target.selectors
            if (
              projection?.text !== target.projection.text ||
              !Number.isSafeInteger(position.start) ||
              !Number.isSafeInteger(position.end) ||
              position.start < 0 ||
              position.end > Array.from(projection.text).length ||
              position.end <= position.start ||
              sliceByCodePoint(
                target.projection.text,
                position.start,
                position.end
              ) !== quote.exact ||
              !selectionRange
            )
              throw new Error(
                'The rendered selection changed. Select the text again.'
              )
          }
          const heads = await captureCommentSnapshot(notebookData)
          return store.bindOperationLogCommentAnchors(docUri, {
            snapshot_heads: heads,
            cellId: target.cellId,
            source,
            ranges: selectionRange ? [selectionRange] : undefined,
            selectionSurface:
              target.type === 'cell-source' ? 'source' : 'rendered-markdown',
          })
        })()
        draftAnchors.current.set(
          target,
          binding.then(
            (anchors) => ({ anchors }),
            (error) => ({ error })
          )
        )
      }
      openCommentsPanel()
      setDraftTarget(target)
      setDraftContent('')
      if (target.type !== 'document' && target.type !== 'output')
        focusCommentCell(
          target.cellId,
          target.type === 'cell-source' ? 'editor' : undefined
        )
      setActiveCommentRange(
        target.type === 'cell-text'
          ? { cellId: target.cellId, ...target.selectors[0] }
          : null
      )
      if (commentsRemoteUri && !operationLogComments) {
        void appState.localComments
          ?.saveDraft({
            notebookUri: docUri,
            remoteUri: commentsRemoteUri,
            target,
            content: '',
          })
          .catch((error) => {
            setCommentsSyncErrorMessage(
              `Could not save the comment draft locally: ${String(error)}`
            )
          })
      }
    },
    [
      commentsRemoteUri,
      commentsBusy,
      readOnly,
      docUri,
      focusCommentCell,
      openCommentsPanel,
      operationLogComments,
      notebookData,
      store,
    ]
  )

  const handleDraftContentChange = useCallback(
    (content: string) => {
      setDraftContent(content)
      if (operationLogComments || !commentsRemoteUri || !draftTarget) {
        return
      }
      if (!content) {
        void appState.localComments?.deleteDraft(docUri)
        return
      }
      void appState.localComments
        ?.saveDraft({
          notebookUri: docUri,
          remoteUri: commentsRemoteUri,
          target: draftTarget,
          content,
        })
        .catch((error) => {
          setCommentsSyncErrorMessage(
            `Could not save the comment draft locally: ${String(error)}`
          )
        })
    },
    [commentsRemoteUri, docUri, draftTarget, operationLogComments]
  )

  const handleCancelCommentDraft = useCallback(() => {
    setDraftTarget(null)
    setDraftContent('')
    setActiveCommentRange(null)
    if (!operationLogComments) {
      void appState.localComments?.deleteDraft(docUri).catch((error) => {
        setCommentsSyncErrorMessage(
          `Could not discard the saved comment draft: ${String(error)}`
        )
      })
    }
  }, [docUri, operationLogComments])

  const handleCreateComment = useCallback(
    async (target: CommentDraftTarget, content: string) => {
      if (operationLogComments && readOnly)
        throw new Error('This notebook is read-only.')
      if (operationLogComments && store) {
        setCommentsBusy(true)
        try {
          const bound = draftAnchors.current.get(target)
          if (!bound)
            throw new Error(
              'The comment selection is unavailable. Select it again.'
            )
          const { anchors, error } = await bound
          if (error) throw error
          if (!anchors) throw new Error('The comment selection is unavailable.')
          await store.addAnchoredComment(docUri, {
            content,
            anchors,
            author: await getCommentAuthor(),
          })
          setDraftTarget(null)
          setDraftContent('')
          await loadLocalComments()
          return
        } catch (error) {
          showToast({
            tone: 'error',
            message: `Failed to create comment: ${String(error)}`,
          })
          throw error
        } finally {
          setCommentsBusy(false)
        }
      }
      const localComments = appState.localComments
      if (!commentsRemoteUri || !localComments) {
        showToast({
          tone: 'error',
          message: 'Comments are only available for Google Drive notebooks.',
        })
        throw new Error(
          'Comments are only available for Google Drive notebooks.'
        )
      }
      setCommentsBusy(true)
      try {
        if (target.type === 'cell-text') {
          const currentCell = cellDatas
            .map((cellData) => cellData.snapshot)
            .find((cell) => cell?.refId === target.cellId)
          if (!currentCell || currentCell.value !== target.source) {
            throw new Error(
              'The Markdown cell changed after the selection was captured. Reselect the text before commenting.'
            )
          }
          const currentProjection = buildRenderedMarkdownProjection(
            currentCell.value
          )
          if (currentProjection.text !== target.projection.text) {
            throw new Error(
              'The rendered Markdown changed after the selection was captured. Reselect the text before commenting.'
            )
          }
        }
        await localComments.saveDesiredComment({
          notebookUri: docUri,
          remoteUri: commentsRemoteUri,
          content,
          target,
        })
        setDraftTarget(null)
        setDraftContent('')
        await loadLocalComments()
        void syncPendingComments()
      } catch (error) {
        showToast({
          tone: 'error',
          message: `Failed to create comment: ${String(error)}`,
        })
        throw error
      } finally {
        setCommentsBusy(false)
      }
    },
    [
      cellDatas,
      readOnly,
      getCommentAuthor,
      notebookData,
      commentsRemoteUri,
      docUri,
      loadLocalComments,
      operationLogComments,
      store,
      syncPendingComments,
    ]
  )

  const handleReplyToComment = useCallback(
    async (commentId: string, content: string) => {
      if (operationLogComments && store) {
        setCommentsBusy(true)
        try {
          await store.replyToOperationLogComment(docUri, commentId, content, {
            author: await getCommentAuthor(),
          })
          await loadLocalComments()
        } finally {
          setCommentsBusy(false)
        }
        return
      }
      const localComments = appState.localComments
      if (!commentsRemoteUri || !localComments) {
        return
      }
      setCommentsBusy(true)
      try {
        await localComments.saveDesiredReply({
          notebookUri: docUri,
          remoteUri: commentsRemoteUri,
          commentId,
          content,
        })
        await loadLocalComments()
        void syncPendingComments()
      } catch (error) {
        showToast({
          tone: 'error',
          message: `Failed to reply to comment: ${String(error)}`,
        })
        throw error
      } finally {
        setCommentsBusy(false)
      }
    },
    [
      commentsRemoteUri,
      docUri,
      loadLocalComments,
      operationLogComments,
      store,
      syncPendingComments,
      getCommentAuthor,
    ]
  )

  const handleResolveComment = useCallback(
    async (commentId: string) => {
      if (operationLogComments && store) {
        setCommentsBusy(true)
        try {
          await store.setOperationLogCommentResolved(docUri, commentId, true)
          await loadLocalComments()
        } finally {
          setCommentsBusy(false)
        }
        return
      }
      const localComments = appState.localComments
      if (!commentsRemoteUri || !localComments) {
        return
      }
      setCommentsBusy(true)
      try {
        await localComments.setThreadIntent(
          {
            notebookUri: docUri,
            remoteUri: commentsRemoteUri,
            commentId,
          },
          true
        )
        await loadLocalComments()
        void syncPendingComments()
      } catch (error) {
        showToast({
          tone: 'error',
          message: `Failed to resolve comment: ${String(error)}`,
        })
        throw error
      } finally {
        setCommentsBusy(false)
      }
    },
    [
      commentsRemoteUri,
      docUri,
      loadLocalComments,
      operationLogComments,
      store,
      syncPendingComments,
    ]
  )

  const handleReopenComment = useCallback(
    async (commentId: string) => {
      if (operationLogComments && store) {
        setCommentsBusy(true)
        try {
          await store.setOperationLogCommentResolved(docUri, commentId, false)
          await loadLocalComments()
        } finally {
          setCommentsBusy(false)
        }
        return
      }
      const localComments = appState.localComments
      if (!commentsRemoteUri || !localComments) {
        return
      }
      setCommentsBusy(true)
      try {
        await localComments.setThreadIntent(
          {
            notebookUri: docUri,
            remoteUri: commentsRemoteUri,
            commentId,
          },
          false
        )
        await loadLocalComments()
        void syncPendingComments()
      } catch (error) {
        showToast({
          tone: 'error',
          message: `Failed to reopen comment: ${String(error)}`,
        })
        throw error
      } finally {
        setCommentsBusy(false)
      }
    },
    [
      commentsRemoteUri,
      docUri,
      loadLocalComments,
      operationLogComments,
      store,
      syncPendingComments,
    ]
  )

  const handleRetryFailedComments = useCallback(() => {
    if (operationLogComments) {
      void loadLocalComments()
      return
    }
    const localComments = appState.localComments
    if (!commentsRemoteUri || !localComments) {
      return
    }
    void localComments
      .retryNeedsAttention(commentsRemoteUri)
      .then(() => syncPendingComments())
  }, [
    commentsRemoteUri,
    loadLocalComments,
    operationLogComments,
    syncPendingComments,
  ])

  useEffect(() => {
    if (!deepLinkCellId) {
      appliedDeepLinkRef.current = null
      reportedMissingDeepLinkRef.current = null
      setHighlightedDeepLinkCellId(null)
      return
    }
    if (!isSelected || !notebookSnapshot?.loaded) {
      return
    }

    const applicationKey = JSON.stringify([docUri, deepLinkCellId])
    if (appliedDeepLinkRef.current === applicationKey) {
      return
    }

    const element = findCellElement(deepLinkCellId)
    if (!element) {
      if (
        !linkedCell &&
        syncState?.status !== 'syncing' &&
        reportedMissingDeepLinkRef.current !== applicationKey
      ) {
        showToast({
          message: 'The linked cell no longer exists in this notebook.',
          tone: 'error',
        })
        reportedMissingDeepLinkRef.current = applicationKey
      }
      return
    }

    element.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: 'auto',
    })
    appliedDeepLinkRef.current = applicationKey
    reportedMissingDeepLinkRef.current = null
    setHighlightedDeepLinkCellId(deepLinkCellId)
    if (highlightTimeoutRef.current !== null) {
      window.clearTimeout(highlightTimeoutRef.current)
    }
    highlightTimeoutRef.current = window.setTimeout(() => {
      setHighlightedDeepLinkCellId(null)
      highlightTimeoutRef.current = null
    }, 2_000)
  }, [
    cellDatas,
    deepLinkCellId,
    docUri,
    findCellElement,
    isSelected,
    linkedCell,
    notebookSnapshot?.loaded,
    syncState?.status,
  ])

  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current !== null) {
        window.clearTimeout(highlightTimeoutRef.current)
      }
    }
  }, [])

  // A tab identifies a particular page. Never redirect edits from a removed
  // page to the default page, even when another client deleted it.
  if (initialPage && notebookSnapshot?.loaded && pageTitle === undefined) {
    return (
      <div
        data-testid="missing-notebook-page"
        className="p-4 text-sm text-nb-text-muted"
      >
        <p>
          This page is no longer in the notebook. Its cells are on the first
          page.
        </p>
        <Button
          variant="soft"
          onClick={() => {
            const first = pages[0]
            const uri = first ? notebookPageUri(docUri, first.id) : docUri
            showDocument(uri, { title: first?.name ?? entry.name })
            setCurrentDoc(uri)
          }}
        >
          Open first page
        </Button>
      </div>
    )
  }

  if (readOnly && !isSelected) {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-sm text-nb-text-muted"
        data-testid="notebook-readonly-inactive-state"
      >
        <LockClosedIcon className="h-4 w-4 text-nb-text-muted" />
        <span>Read-only notebook content will load when selected.</span>
      </div>
    )
  }

  if (entry.state === 'blocked') {
    const ownerSessionId = getNotebookOwnerSessionId(entry.owner)
    const ownerText = entry.owner?.ownerStartedAt
      ? `Tab opened at ${new Date(entry.owner.ownerStartedAt).toLocaleTimeString()}`
      : 'Another browser tab'
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center text-sm text-nb-text-muted"
        data-testid="notebook-blocked-state"
      >
        <div className="space-y-2">
          <Text size="4" weight="bold" as="p" className="text-nb-text">
            Notebook is already open in another browser tab
          </Text>
          <Text size="2" as="p">
            {entry.name}
          </Text>
          <Text size="2" as="p">
            Owned by: {ownerText}
          </Text>
          {ownerSessionId && (
            <Text size="2" as="p">
              Open in session: {ownerSessionId}
            </Text>
          )}
          <Text size="2" as="p">
            Request write access to save the other tab and switch it to
            read-only.
          </Text>
          {entry.writeAccessErrorMessage && (
            <Text size="2" as="p" color="red">
              {entry.writeAccessErrorMessage}
            </Text>
          )}
        </div>
        <Button
          variant="soft"
          disabled={entry.writeAccessRequestState === 'pending'}
          onClick={() => {
            void requestWriteAccess(docUri)
          }}
        >
          {entry.writeAccessRequestState === 'pending'
            ? 'Requesting write access...'
            : 'Request write access'}
        </Button>
      </div>
    )
  }

  if (entry.state === 'error') {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center text-sm text-nb-text-muted"
        data-testid="notebook-error-state"
      >
        <Text size="4" weight="bold" as="p" className="text-nb-text">
          Notebook could not be opened
        </Text>
        <Text size="2" as="p">
          {entry.errorMessage ?? 'An unknown error occurred.'}
        </Text>
      </div>
    )
  }

  if (!notebookSnapshot || !notebookSnapshot.loaded) {
    if (isDriveBacked) {
      return <NotebookDriveLoadingState />
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-nb-text-muted">
        <span>Loading…</span>
      </div>
    )
  }

  const data = notebookData
  const ownerSessionId = getNotebookOwnerSessionId(entry.owner)

  if (
    notebookSnapshot.notebook.cells.length === 0 &&
    isDriveBacked &&
    syncState?.status === 'syncing'
  ) {
    return <NotebookDriveLoadingState />
  }

  return (
    <div
      ref={notebookRootRef}
      className="relative flex h-full min-w-0"
      data-testid="notebook-content"
      onDragOver={handleImageDragOver}
      onDragLeave={handleImageDragLeave}
      onDrop={handleImageDrop}
    >
      {imageDragActive && (
        <div
          className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-nb-md border-2 border-dashed border-nb-accent bg-nb-accent-muted/90 text-sm font-medium text-nb-accent"
          data-testid="resource-drop-target"
        >
          Drop file to attach from Google Drive
        </div>
      )}
      <ScrollArea
        key={`scroll-${docUri}`}
        type="auto"
        scrollbars="vertical"
        className="notebook-scroll-area h-full min-w-0 max-w-full flex-1"
        data-document-id={docUri}
      >
        {/* Full-width notebook column with horizontal padding for breathing room.
            Cells expand to fill the available width of the tab content area. */}
        <div id="notebook-column" className="w-full px-2 py-2 sm:px-3">
          {derivedSource && (
            <div
              id="derived-notebook-notice"
              role="note"
              className="mb-3 rounded-nb-sm border border-nb-border bg-nb-surface-2 p-3 text-sm"
            >
              <strong>Generated notebook · Read-only</strong>
              <p>
                This file is derived from a .runme notebook and will be
                overwritten on the next source save while automatic export is
                enabled. Make changes in the{' '}
                <a
                  className="text-nb-accent underline"
                  href={`?doc=${encodeURIComponent(derivedSource.uri)}`}
                >
                  source notebook
                </a>
                .
              </p>
            </div>
          )}
          {entry.operationLog &&
          !readOnly &&
          !releasePending &&
          entry.refreshErrorMessage ? (
            <div
              className="mb-3 rounded-nb-sm border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600"
              role="alert"
              data-testid="notebook-operation-log-refresh-error"
            >
              {entry.refreshErrorMessage}
            </div>
          ) : derivedSource ? null : reviewPending ? (
            <div
              className="mb-3 flex items-center gap-2 rounded-nb-sm border border-nb-border bg-nb-surface-2 px-3 py-2 text-xs text-nb-text-muted"
              data-testid="notebook-suggestion-review-pending-banner"
            >
              <LockClosedIcon className="h-4 w-4 text-nb-text-muted" />
              <span>Applying suggestion review…</span>
            </div>
          ) : releasePending ? (
            <div
              className="mb-3 flex items-center gap-2 rounded-nb-sm border border-nb-border bg-nb-surface-2 px-3 py-2 text-xs text-nb-text-muted"
              data-testid="notebook-owner-locked-banner"
            >
              <LockClosedIcon className="h-4 w-4 text-nb-text-muted" />
              <span>
                Another session requested write access. Saving changes and
                switching this notebook to read-only.
              </span>
            </div>
          ) : readOnly ? (
            <div
              className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-nb-sm border border-nb-border bg-nb-surface-2 px-3 py-2 text-xs text-nb-text-muted"
              data-testid="notebook-readonly-banner"
            >
              <div className="flex min-w-0 items-center gap-2">
                <LockClosedIcon className="h-4 w-4 shrink-0 text-nb-text-muted" />
                <div className="min-w-0">
                  <p>
                    {ownerSessionId
                      ? `Read-only. This notebook is open for editing in session ${ownerSessionId}.`
                      : 'Read-only. This notebook is open for editing in another browser tab.'}
                  </p>
                  {entry.writeAccessErrorMessage && (
                    <p className="mt-1 text-red-600">
                      {entry.writeAccessErrorMessage}
                    </p>
                  )}
                  {entry.refreshErrorMessage && (
                    <p className="mt-1 text-red-600">
                      {entry.refreshErrorMessage}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {entry.refreshErrorMessage && (
                  <Button
                    size="1"
                    variant="soft"
                    onClick={() => void refreshReadOnlyNotebook(docUri)}
                  >
                    Refresh
                  </Button>
                )}
                <Button
                  size="1"
                  variant="soft"
                  disabled={entry.writeAccessRequestState === 'pending'}
                  onClick={() => void requestWriteAccess(docUri)}
                >
                  {entry.writeAccessRequestState === 'pending'
                    ? 'Requesting...'
                    : 'Request write access'}
                </Button>
              </div>
            </div>
          ) : null}
          {resourceInsertionRecovery ? (
            <div
              className="mx-3 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950"
              role="alert"
            >
              <span>
                {resourceInsertionRecovery.name} was uploaded to Drive, but its
                notebook cell was not saved.
              </span>
              <div className="flex items-center gap-2">
                <a
                  className="underline"
                  href={resourceInsertionRecovery.uri}
                  rel="noreferrer"
                  target="_blank"
                >
                  Open uploaded file
                </a>
                <Button
                  size="1"
                  variant="soft"
                  disabled={attachingResource || readOnly}
                  onClick={() => void retryResourceInsertion()}
                >
                  {attachingResource ? 'Retrying…' : 'Retry insertion'}
                </Button>
              </div>
            </div>
          ) : null}
          {entry.operationLog && store && (
            <div
              id="notebook-comment-review-actions"
              className="mb-3 flex items-center justify-end gap-2"
            >
              {operationLogComments && (
                <button
                  type="button"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-nb-sm text-nb-text-muted hover:bg-nb-accent-muted hover:text-nb-accent disabled:opacity-40"
                  aria-label="Comment on notebook"
                  title="Comment on notebook"
                  disabled={readOnly || commentsBusy || Boolean(draftTarget)}
                  onClick={() => startCommentDraft({ type: 'document' })}
                >
                  <ChatBubbleLeftIcon className="h-5 w-5" />
                </button>
              )}
              <Button size="1" variant="soft" onClick={openSuggestionView}>
                Review suggestions
              </Button>
            </div>
          )}
          {cellDatas.length === 0 ? (
            <div
              id="empty-notebook-prompt"
              className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-nb-text-muted"
            >
              <p>
                {readOnly
                  ? 'This read-only notebook has no cells.'
                  : pages.length
                    ? 'This page has no cells yet.'
                    : 'This notebook has no cells yet.'}
              </p>
              {!readOnly && (
                <div className="notebook-add-actions flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    className="cell-add-btn h-8 w-8"
                    aria-label="Add first cell"
                    onClick={() =>
                      data?.appendCell(
                        parser_pb.CellKind.MARKUP,
                        undefined,
                        currentPage
                      )
                    }
                  >
                    <PlusIcon className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted disabled:cursor-wait disabled:opacity-60"
                    aria-label="Attach file as first cell"
                    disabled={attachingResource}
                    onClick={() => void handleAttachFile()}
                  >
                    <PaperClipIcon className="h-3.5 w-3.5" />
                    <span>
                      {attachingResource
                        ? resourceUploadProgress === null
                          ? 'Attaching…'
                          : `Uploading ${Math.round(resourceUploadProgress * 100)}%`
                        : 'Attach'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted disabled:cursor-wait disabled:opacity-60"
                    aria-label="Attach Google Drive file as first cell"
                    disabled={attachingResource}
                    onClick={() => void handleAttachDriveFile()}
                  >
                    <LinkIcon className="h-3.5 w-3.5" />
                    <span>Attach from Drive</span>
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted disabled:cursor-wait disabled:opacity-60"
                    aria-label="Embed image as first cell"
                    disabled={embeddingImage}
                    onClick={() => void handleEmbedImage()}
                  >
                    <PhotoIcon className="h-3.5 w-3.5" />
                    <span>{embeddingImage ? 'Embedding…' : 'Embed image'}</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div data-testid="notebook-cell-list" className="space-y-1">
              {cellDatas.map((cellData, index) => {
                const refId = cellData.snapshot?.refId ?? `cell-${index}`
                return (
                  <div
                    key={`commented-cell-${refId}`}
                    id={`commented-cell-${refId}`}
                    className="relative focus-visible:outline-nb-accent"
                    tabIndex={readOnly ? undefined : 0}
                    role="group"
                    aria-label={`Cell ${index + 1}`}
                    aria-keyshortcuts={readOnly ? undefined : 'A B'}
                    onKeyDown={(event) => {
                      if (
                        readOnly ||
                        !isSelected ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.shiftKey ||
                        event.repeat ||
                        event.nativeEvent.isComposing
                      )
                        return
                      const target = event.target
                      if (!(target instanceof HTMLElement)) return
                      // Monaco prevents default on every Escape, and stops propagation
                      // when an editor command handles it (e.g. dismiss suggestions).
                      if (
                        event.key === 'Escape' &&
                        target.closest('[data-code-cell-source]')
                      ) {
                        event.stopPropagation()
                        event.currentTarget.focus()
                        return
                      }
                      if (event.defaultPrevented) return
                      // Only the frame and preview itself accept letter commands.
                      // Nested editors, links, terminals and controls own their keys.
                      if (
                        target !== event.currentTarget &&
                        target.id !== `markdown-rendered-${refId}` &&
                        target.id !== `html-rendered-${refId}`
                      )
                        return
                      const key = event.key.toLowerCase()
                      if (key !== 'a' && key !== 'b') return
                      event.preventDefault()
                      event.stopPropagation()
                      if (key === 'a') cellData.addBefore()
                      else cellData.addAfter()
                    }}
                  >
                    <CellPageMove
                      destinations={moveDestinations}
                      move={(pageId) => {
                        const cell = cellData.snapshot
                        if (cell && !readOnly)
                          data?.updateCell({
                            ...cell,
                            metadata: { ...cell.metadata, [CELL_PAGE]: pageId },
                          })
                      }}
                    >
                      <Action
                        key={`action-${refId}`}
                        cellData={cellData}
                        docUri={docUri}
                        docTitle={entry.name}
                        isFirst={index === 0}
                        isActiveCell={activeCell?.refId === refId}
                        activeFocusRole={activeCell?.focusRole ?? 'editor'}
                        isWindowFocused={isWindowFocused}
                        isDeepLinkTarget={highlightedDeepLinkCellId === refId}
                        onFocusStateChange={(state) =>
                          onCellFocus(docUri, state)
                        }
                        readOnly={readOnly}
                        commentsAvailable={Boolean(commentsRemoteUri)}
                        sourceCommentsAvailable={operationLogComments}
                        commentCount={commentsByCell.get(refId)?.length ?? 0}
                        commentRanges={commentRangesByCell.get(refId) ?? []}
                        commentSourceRanges={
                          sourceRangesByCell.get(refId) ?? []
                        }
                        onSelectComment={openComment}
                        onStartComment={startCommentDraft}
                      />
                    </CellPageMove>
                    {!!commentsByCell.get(refId)?.length && (
                      <button
                        type="button"
                        aria-label={`Open comments for cell ${index + 1}`}
                        className="absolute inset-y-2 right-0 w-2 border-r-4 border-nb-accent rounded-r hover:bg-blue-100"
                        onClick={() =>
                          openComment(commentsByCell.get(refId)![0]!.id!)
                        }
                      />
                    )}
                  </div>
                )
              })}
              {!readOnly && (
                <div className="notebook-add-actions flex flex-wrap justify-center gap-2 py-3">
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted"
                    aria-label="Add cell at end"
                    onClick={() =>
                      data?.appendCell(
                        parser_pb.CellKind.CODE,
                        undefined,
                        currentPage
                      )
                    }
                  >
                    <PlusIcon width={10} height={10} />
                    <span>Add cell</span>
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted disabled:cursor-wait disabled:opacity-60"
                    aria-label="Attach file at end"
                    disabled={attachingResource}
                    onClick={() => void handleAttachFile()}
                  >
                    <PaperClipIcon className="h-3.5 w-3.5" />
                    <span>
                      {attachingResource
                        ? resourceUploadProgress === null
                          ? 'Attaching…'
                          : `Uploading ${Math.round(resourceUploadProgress * 100)}%`
                        : 'Attach'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted disabled:cursor-wait disabled:opacity-60"
                    aria-label="Attach Google Drive file at end"
                    disabled={attachingResource}
                    onClick={() => void handleAttachDriveFile()}
                  >
                    <LinkIcon className="h-3.5 w-3.5" />
                    <span>Attach from Drive</span>
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1.5 rounded-full border border-nb-border-strong bg-white px-3 py-1 text-xs text-nb-text-muted transition-colors duration-150 hover:border-nb-accent hover:text-nb-accent hover:bg-nb-accent-muted disabled:cursor-wait disabled:opacity-60"
                    aria-label="Embed image at end"
                    disabled={embeddingImage}
                    onClick={() => void handleEmbedImage()}
                  >
                    <PhotoIcon className="h-3.5 w-3.5" />
                    <span>{embeddingImage ? 'Embedding…' : 'Embed image'}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </ScrollArea>
      <div
        id="editor-comments-gutter"
        hidden={!commentsPanelOpen}
        className="h-full shrink-0"
      >
        {savedOutput && (
          <dialog
            aria-label="Saved output"
            ref={(node) => {
              if (node && !node.open) node.showModal()
            }}
            onClose={() => setSavedOutput(null)}
            className="m-auto max-w-[90vw] rounded p-4"
          >
            <button autoFocus onClick={() => setSavedOutput(null)}>
              Close saved output
            </button>
            <OutputReferenceCell
              readOnly
              uri={docUri}
              store={store}
              cell={create(parser_pb.CellSchema, {
                refId: 'comment-preview',
                value: formatOutputReference(savedOutput),
              })}
              onChange={() => {}}
            />
          </dialog>
        )}
        <NotebookCommentsPanel
          activeCommentId={activeCommentId}
          storage={
            operationLogComments ? 'runme-operation-log' : 'google-drive'
          }
          status={commentsStatus}
          errorMessage={commentsErrorMessage}
          threads={commentThreads}
          cellLabels={cellLabels}
          activeCellId={activeCell?.refId ?? null}
          draftTarget={draftTarget}
          draftContent={draftContent}
          busy={commentsBusy}
          syncErrorMessage={commentsSyncErrorMessage}
          pendingCount={pendingCommentCount}
          failedCount={failedCommentCount}
          onCancelDraft={handleCancelCommentDraft}
          onDraftContentChange={handleDraftContentChange}
          onCreateComment={handleCreateComment}
          onReply={handleReplyToComment}
          onResolve={handleResolveComment}
          onReopen={handleReopenComment}
          onRefresh={refreshComments}
          onRetryFailed={handleRetryFailedComments}
          onHide={() => {
            setActiveCommentRange(null)
            setCommentsPanelOpen(false)
          }}
          onSelectTarget={selectCommentTarget}
        />
      </div>
      {driveResourcePickerDialog}
    </div>
  )
}

function NotebookDiffTabContent({ diffUri }: { diffUri: string }) {
  const diffId = diffUri.slice('diff://notebook/'.length)
  const decodedDiffId = diffId ? decodeURIComponent(diffId) : ''
  const [, setDiffDocumentVersion] = useState(0)
  useEffect(() => {
    if (!decodedDiffId || typeof window === 'undefined') {
      return
    }
    const onDiffDocumentChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      if (detail?.id === decodedDiffId) {
        setDiffDocumentVersion((version) => version + 1)
      }
    }
    window.addEventListener(
      NOTEBOOK_DIFF_DOCUMENT_CHANGED,
      onDiffDocumentChanged
    )
    return () => {
      window.removeEventListener(
        NOTEBOOK_DIFF_DOCUMENT_CHANGED,
        onDiffDocumentChanged
      )
    }
  }, [decodedDiffId])

  const document = decodedDiffId ? getNotebookDiffDocument(decodedDiffId) : null
  if (document) {
    return <NotebookDiffContent document={document} />
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-nb-text-muted">
      <Text size="3" weight="bold" as="p" className="text-nb-text">
        Diff no longer available
      </Text>
      <Text size="2" as="p">
        Recompute the notebook diff from a browser JavaScript cell, then call
        notebookDiff.openDiffTab(diff) again.
      </Text>
    </div>
  )
}

/** Render a suggestion projection as its own workspace tab. */
function OperationLogSuggestionTabContent({
  suggestionUri,
}: {
  suggestionUri: string
}) {
  const notebookUri = parseOperationLogSuggestionDocumentUri(suggestionUri)
  const { getOpenNotebooks } = useNotebookContext()
  const { store } = useNotebookStore()
  const { closeWorkspaceDocument } = useWorkspaceDocumentContext()
  const { setCurrentDoc, getCurrentDoc } = useCurrentDoc()
  const sourceEntry = notebookUri
    ? getOpenNotebooks().find((entry) => entry.uri === notebookUri)
    : undefined

  const closeSuggestionView = useCallback(() => {
    // "Edit view" is navigation, not closing the comparison. Keep its selected
    // revisions, scope and unfinished feedback mounted beside the editor.
    if (sourceEntry?.uri) {
      setCurrentDoc(sourceEntry.uri)
      return
    }
    const fallback = closeWorkspaceDocument(suggestionUri)
    setCurrentDoc(fallback)
  }, [closeWorkspaceDocument, setCurrentDoc, sourceEntry?.uri, suggestionUri])

  if (!notebookUri) {
    return <UnknownDocumentTab uri={suggestionUri} />
  }

  if (!store) {
    return (
      <div
        id="suggestion-store-unavailable"
        className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-nb-text-muted"
      >
        <Text size="3" weight="bold" as="p" className="text-nb-text">
          Suggestions unavailable
        </Text>
        <Text size="2" as="p">
          The local notebook store is not available.
        </Text>
      </div>
    )
  }

  return (
    <div id="operation-log-suggestion-tab" className="h-full min-w-0">
      <NotebookReviewFlow
        active={getCurrentDoc() === suggestionUri}
        docUri={notebookUri}
        store={store}
        readOnly={Boolean(
          !sourceEntry ||
            sourceEntry.state !== 'loaded' ||
            sourceEntry.readOnly ||
            sourceEntry.releasePending
        )}
        onClose={closeSuggestionView}
      />
    </div>
  )
}

function UnknownDocumentTab({ uri }: { uri: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-nb-text-muted">
      <Text size="3" weight="bold" as="p" className="text-nb-text">
        Unsupported document
      </Text>
      <Text size="2" as="p">
        {uri}
      </Text>
    </div>
  )
}

function renderWorkspaceDocument({
  document,
  sourceEntries,
  activeCell,
  deepLinkCellId,
  isSelected,
  isWindowFocused,
  onCellFocus,
  onDriveLogin,
  onDriveRetry,
}: {
  sourceEntries: OpenNotebookEntry[]
  document: WorkspaceDocument
  activeCell: NotebookActiveCellState | null
  deepLinkCellId: string | null
  isSelected: boolean
  isWindowFocused: boolean
  onCellFocus: (docUri: string, state: NotebookActiveCellState) => void
  onDriveLogin: () => void
  onDriveRetry: () => void
}) {
  if (isExcalidrawWorkspaceDocument(document)) {
    return <ExcalidrawDocument document={document} />
  }

  const pageView = parseNotebookPageUri(document.uri)
  if (isNotebookDocumentUri(document.uri) || pageView) {
    const source =
      pageView &&
      sourceEntries.find((entry) => entry.uri === pageView.notebookUri)
    const entry: OpenNotebookEntry = source || {
      uri: document.uri,
      requestedUri: document.requestedUri ?? document.uri,
      name: document.title,
      state: document.state ?? 'loading',
      readOnly: document.readOnly,
      releasePending: document.releasePending,
      writeAccessRequestState: document.writeAccessRequestState,
      writeAccessErrorMessage: document.writeAccessErrorMessage,
      refreshErrorMessage: document.refreshErrorMessage,
      errorMessage: document.errorMessage,
      operationLog:
        detectNotebookFileFormat(document.title) === 'runme-operation-log' ||
        undefined,
      ...(document.owner !== undefined ? { owner: document.owner } : {}),
    }
    return (
      <NotebookTabContent
        docUri={pageView?.notebookUri ?? document.uri}
        initialPage={pageView?.pageId}
        entry={entry}
        activeCell={activeCell}
        deepLinkCellId={deepLinkCellId}
        isSelected={isSelected}
        isWindowFocused={isWindowFocused}
        onCellFocus={onCellFocus}
      />
    )
  }

  if (isNotebookDiffUri(document.uri)) {
    return <NotebookDiffTabContent diffUri={document.uri} />
  }

  if (parseOperationLogSuggestionDocumentUri(document.uri)) {
    return <OperationLogSuggestionTabContent suggestionUri={document.uri} />
  }

  if (isDocumentationDocumentUri(document.uri)) {
    return <RemoteMarkdownDocument document={document} />
  }

  if (isOnboardingDocumentUri(document.uri)) {
    return <OnboardingDocument />
  }

  if (isDriveLinkStatusUri(document.uri)) {
    return <DriveLinkStatusTab onLogin={onDriveLogin} onRetry={onDriveRetry} />
  }

  if (isDriveSyncStatusUri(document.uri)) {
    return <DriveSyncStatusTab />
  }

  if (isOidcStatusUri(document.uri)) return <OidcStatusTab />

  if (document.uri === PIN_RELEASE_DOCUMENT_URI)
    return <ReleaseRecoveryControls />

  if (isVersionInfoUri(document.uri)) {
    return <VersionInfoTab />
  }

  if (isAgentDocumentUri(document.uri)) return <AgentFeedTab uri={document.uri} selected={isSelected} />

  if (isRunnerStatusUri(document.uri)) {
    return <RunnerStatusTab />
  }

  const runnerKernels = parseRunnerKernelsDocumentUri(document.uri)
  if (runnerKernels) {
    return <KernelStatusTab runnerName={runnerKernels.runnerName} />
  }

  if (isAppConsoleUri(document.uri)) {
    return <AppConsole showHeader={false} selected={isSelected} />
  }

  if (isLogsUri(document.uri)) {
    return <LogsPane />
  }

  return <UnknownDocumentTab uri={document.uri} />
}

/** A fragment alone cannot identify its notebook after a tab switch. */
function cellLinkTargetFromHistory(): string | null {
  if (typeof window === 'undefined') return null
  const target = window.history.state?.runmeCellLink
  return target?.hash === window.location.hash && typeof target.uri === 'string'
    ? target.uri
    : null
}

export default function Actions() {
  const {
    useWorkspaceDocuments,
    showDocument,
    closeWorkspaceDocument,
    moveWorkspaceDocument,
  } = useWorkspaceDocumentContext()
  const { getNotebookData, getOpenNotebooks } = useNotebookContext()
  const { store } = useNotebookStore()
  const openNotebooks = getOpenNotebooks()
  const workspaceDocuments = useWorkspaceDocuments()
  // Only group adjacent siblings: the stored order is also the visible drag order.
  const tabGroups = useMemo(() => {
    const groups: [string, typeof workspaceDocuments][] = []
    for (const doc of workspaceDocuments) {
      const source = parseNotebookPageUri(doc.uri)?.notebookUri ?? doc.uri
      const last = groups.at(-1)
      if (last?.[0] === source) last[1].push(doc)
      else groups.push([source, [doc]])
    }
    return groups
  }, [workspaceDocuments])
  const draggingTab = useRef<string | null>(null)
  const [dropMark, setDropMark] = useState<{
    uri: string
    after: boolean
  } | null>(null)

  const { getCurrentDoc, setCurrentDoc } = useCurrentDoc()
  const currentDocUri = getCurrentDoc()
  const driveLinkSnapshot = useDriveLinkCoordinatorSnapshot()
  const dismissedDriveStatus = useRef<typeof driveLinkSnapshot | null>(null)
  const statusTabVisible =
    driveLinkSnapshot.intents.length > 0 ||
    Boolean(driveLinkSnapshot.lastErrorMessage)
  const [selectedTabUri, setSelectedTabUri] = useState<string | null>(null)
  const [activeCellsByDoc, setActiveCellsByDoc] =
    useState<NotebookActiveCellMap>(() => loadNotebookActiveCellMap())
  const [deepLinkCellId, setDeepLinkCellId] = useState<string | null>(() =>
    typeof window === 'undefined'
      ? null
      : parseNotebookCellFragment(window.location.hash)
  )
  const [deepLinkRequestedDocUri, setDeepLinkRequestedDocUri] = useState<
    string | null
  >(() =>
    typeof window === 'undefined'
      ? null
      : new URLSearchParams(window.location.search).get('doc')?.trim() || null
  )
  const [deepLinkTargetDocUri, setDeepLinkTargetDocUri] = useState<
    string | null
  >(cellLinkTargetFromHistory)
  const [isWindowFocused, setIsWindowFocused] = useState(() => {
    if (typeof document === 'undefined') {
      return false
    }
    return document.visibilityState === 'visible' && document.hasFocus()
  })
  // Empty-state hint visibility is stored locally so the hint panel can be
  // revealed on demand without cluttering the default view.
  const [showConsoleHints, setShowConsoleHints] = useState(false)
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number
    y: number
    docUri: string
    title: string
    shareableUri: string
    googleDriveUri: string | null
    isIpynb: boolean
    autoIpynb: boolean
    colabCopyUri: string | null
    ownerSessionId: string | null
    canOpenUpstreamDiff: boolean
    canReviewSuggestions: boolean
    readOnly?: boolean
  } | null>(null)
  const tabTriggerRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const [propertiesUri, setPropertiesUri] = useState<string | null>(null)
  const pendingSelectedTabUriRef = useRef<string | null>(null)
  // Pending intents restored on an ordinary reload are already acknowledged;
  // only fresh URL navigation should override the user's saved selection.
  const focusedDriveLinkIntentsRef = useRef(
    new Set<string>(
      hasStartupDocumentRequest()
        ? []
        : driveLinkSnapshot.intents.map((intent) => intent.id)
    )
  )
  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }

    const syncCellFragment = () => {
      setDeepLinkCellId(parseNotebookCellFragment(window.location.hash))
      setDeepLinkRequestedDocUri(
        new URLSearchParams(window.location.search).get('doc')?.trim() || null
      )
      setDeepLinkTargetDocUri(cellLinkTargetFromHistory())
    }
    window.addEventListener('hashchange', syncCellFragment)
    window.addEventListener('popstate', syncCellFragment)
    return () => {
      window.removeEventListener('hashchange', syncCellFragment)
      window.removeEventListener('popstate', syncCellFragment)
    }
  }, [])

  const { registerRenderer, unregisterRenderer } = useOutput()
  const workspaceDocumentUris = useMemo(
    () => new Set(workspaceDocuments.map((document) => document.uri)),
    [workspaceDocuments]
  )
  const selectedTabIsOpen = selectedTabUri
    ? workspaceDocumentUris.has(selectedTabUri)
    : false
  const currentDocIsOpen = currentDocUri
    ? workspaceDocumentUris.has(currentDocUri)
    : false
  const currentDocIsRestoring =
    Boolean(currentDocUri && isNotebookDocumentUri(currentDocUri)) &&
    openNotebooks.some(
      (notebook) =>
        notebook.uri === currentDocUri ||
        notebook.requestedUri === currentDocUri
    )
  const resolvedSelectedTabUri =
    (selectedTabIsOpen ? selectedTabUri : null) ??
    (currentDocIsOpen ? currentDocUri : null) ??
    workspaceDocuments[0]?.uri ??
    ''
  const urlHasDocParam =
    typeof window !== 'undefined' &&
    Boolean(new URLSearchParams(window.location.search).get('doc')?.trim())
  const hasPendingUrlDocIntent = driveLinkSnapshot.intents.some(
    (intent) => intent.source === 'url'
  )

  useEffect(() => {
    if (!deepLinkCellId) {
      setDeepLinkTargetDocUri(null)
      return
    }
    const targetDocUri = deepLinkRequestedDocUri
      ? currentDocUri
      : resolvedSelectedTabUri
    if (
      deepLinkTargetDocUri ||
      !targetDocUri ||
      (deepLinkRequestedDocUri && !currentDocIsOpen)
    ) {
      return
    }
    if (
      deepLinkRequestedDocUri &&
      (urlHasDocParam ||
        hasPendingUrlDocIntent ||
        Boolean(driveLinkSnapshot.lastErrorMessage))
    ) {
      return
    }
    // A restored page tab may still have a bare fragment from another
    // notebook. Only a scoped link (doc or history) can target a page tab.
    if (!deepLinkRequestedDocUri && parseNotebookPageUri(targetDocUri)) {
      setDeepLinkCellId(null)
      return
    }
    // URL initialization consumes doc/page. Retain the resolved local tab so
    // reload and Back cannot reinterpret the remaining hash in another tab.
    window.history.replaceState(
      {
        ...window.history.state,
        runmeCellLink: { uri: targetDocUri, hash: window.location.hash },
      },
      ''
    )
    setDeepLinkTargetDocUri(targetDocUri)
  }, [
    currentDocIsOpen,
    currentDocUri,
    deepLinkCellId,
    deepLinkRequestedDocUri,
    deepLinkTargetDocUri,
    driveLinkSnapshot.lastErrorMessage,
    hasPendingUrlDocIntent,
    resolvedSelectedTabUri,
    urlHasDocParam,
  ])

  const handleCellFocus = useCallback(
    (docUri: string, state: NotebookActiveCellState) => {
      setActiveCellsByDoc((prev) => {
        const current = prev[docUri]
        if (
          current?.refId === state.refId &&
          current.focusRole === state.focusRole
        ) {
          return prev
        }
        const next = {
          ...prev,
          [docUri]: state,
        }
        persistNotebookActiveCellMap(next)
        return next
      })
    },
    []
  )

  // Keep Radix tab selection in sync with the shared current document URI.
  // CurrentDocContext may restore a non-restorable URI, such as a diff/status
  // document. Fall back to the first restored workspace document in that case.
  useEffect(() => {
    if (
      statusTabVisible &&
      dismissedDriveStatus.current !== driveLinkSnapshot
    ) {
      return
    }
    const pendingSelectedTabUri = pendingSelectedTabUriRef.current
    if (pendingSelectedTabUri) {
      if (pendingSelectedTabUri === currentDocUri) {
        pendingSelectedTabUriRef.current = null
      } else if (workspaceDocumentUris.has(pendingSelectedTabUri)) {
        if (selectedTabUri !== pendingSelectedTabUri) {
          setSelectedTabUri(pendingSelectedTabUri)
        }
        return
      } else {
        pendingSelectedTabUriRef.current = null
      }
    }
    if (currentDocUri && currentDocIsOpen) {
      setSelectedTabUri(currentDocUri)
      return
    }
    if (selectedTabUri && !selectedTabIsOpen) {
      setSelectedTabUri(null)
    }
    if (currentDocUri && !currentDocIsOpen && !currentDocIsRestoring) {
      setCurrentDoc(workspaceDocuments[0]?.uri ?? null)
    }
  }, [
    currentDocIsOpen,
    currentDocIsRestoring,
    driveLinkSnapshot,
    currentDocUri,
    selectedTabIsOpen,
    selectedTabUri,
    setCurrentDoc,
    statusTabVisible,
    workspaceDocumentUris,
    workspaceDocuments,
  ])

  useEffect(() => {
    if (statusTabVisible) {
      if (dismissedDriveStatus.current === driveLinkSnapshot) return
      showDocument(DRIVE_LINK_STATUS_TAB_URI, {
        title: 'Drive Link Status',
      })
      // An explicit shared URL takes precedence over a restored selection.
      // Focus each URL intent once, so auth/retry updates do not keep pulling
      // the user back after they deliberately select another tab.
      const newUrlIntents = driveLinkSnapshot.intents.filter(
        (intent) =>
          intent.source === 'url' &&
          intent.focus &&
          !focusedDriveLinkIntentsRef.current.has(intent.id)
      )
      newUrlIntents.forEach((intent) =>
        focusedDriveLinkIntentsRef.current.add(intent.id)
      )
      if (newUrlIntents.length > 0) {
        pendingSelectedTabUriRef.current = null
        setSelectedTabUri(DRIVE_LINK_STATUS_TAB_URI)
        setCurrentDoc(DRIVE_LINK_STATUS_TAB_URI)
      } else if (!currentDocUri || !currentDocIsOpen) {
        setCurrentDoc(DRIVE_LINK_STATUS_TAB_URI)
      }
      return
    }

    if (
      workspaceDocuments.some((doc) => doc.uri === DRIVE_LINK_STATUS_TAB_URI)
    ) {
      closeWorkspaceDocument(DRIVE_LINK_STATUS_TAB_URI)
    }
  }, [
    closeWorkspaceDocument,
    currentDocIsOpen,
    currentDocUri,
    driveLinkSnapshot,
    setCurrentDoc,
    showDocument,
    statusTabVisible,
    workspaceDocuments,
  ])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return
    }

    const syncWindowFocus = () => {
      setIsWindowFocused(
        document.visibilityState === 'visible' && document.hasFocus()
      )
    }

    syncWindowFocus()
    window.addEventListener('focus', syncWindowFocus)
    window.addEventListener('blur', syncWindowFocus)
    document.addEventListener('visibilitychange', syncWindowFocus)
    return () => {
      window.removeEventListener('focus', syncWindowFocus)
      window.removeEventListener('blur', syncWindowFocus)
      document.removeEventListener('visibilitychange', syncWindowFocus)
    }
  }, [])

  // Keep the active tab discoverable when the tab rail overflows horizontally.
  // We track each rendered tab node and ask the browser to reveal the selected
  // one so keyboard/mouse tab changes do not leave the active notebook clipped.
  useLayoutEffect(() => {
    if (!resolvedSelectedTabUri) {
      return
    }
    const node = tabTriggerRefs.current.get(resolvedSelectedTabUri)
    node?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    })
  }, [resolvedSelectedTabUri])

  // TODO(jlewi): Does it still make sense to have a registration pattern for renderers? What does that buy us over
  // just hardcoding an "if" statement when rendering the outputs. Is that a legacy of the vscode extension where
  // renderers could be registered via extensions for different mimetypes?
  // Register renderers for code cells
  useEffect(() => {
    registerRenderer(MimeType.StatefulRunmeTerminal, {
      onCellUpdate: () => {},
      component: ({
        cell,
        cellData,
        onPid,
        onExitCode,
      }: {
        cell: parser_pb.Cell
        cellData: CellData
        onPid: (pid: number | null) => void
        onExitCode: (exitCode: number | null) => void
      }) => {
        return (
          // TODO(jlewi): Why do we pass cell which is parser_pb.Cell? Rather than CellData?
          <CellConsole
            key={`console-${cell.refId}`}
            cellData={cellData}
            onPid={onPid}
            onExitCode={onExitCode}
          />
        )
      },
    })

    return () => {
      unregisterRenderer(MimeType.StatefulRunmeTerminal)
    }
  }, [registerRenderer, unregisterRenderer])

  const handleCloseTab = useCallback(
    (uri: string) => {
      if (uri === DRIVE_LINK_STATUS_TAB_URI)
        dismissedDriveStatus.current = driveLinkSnapshot
      closeWorkspaceDocument(uri)
    },
    [closeWorkspaceDocument, driveLinkSnapshot]
  )

  function closeTabs(anchor: string, toRight: boolean) {
    const index = workspaceDocuments.findIndex((doc) => doc.uri === anchor)
    if (index < 0) return
    const closing = workspaceDocuments.slice(toRight ? index + 1 : 0)
    setTabContextMenu(null)
    for (const doc of closing.reverse()) handleCloseTab(doc.uri)
    if (closing.some((doc) => doc.uri === resolvedSelectedTabUri)) {
      pendingSelectedTabUriRef.current = null
      setSelectedTabUri(toRight ? anchor : null)
      setCurrentDoc(toRight ? anchor : null)
    }
  }

  useEffect(() => {
    if (!tabContextMenu) {
      return
    }
    const handleClick = () => setTabContextMenu(null)
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setTabContextMenu(null)
      }
    }
    window.addEventListener('click', handleClick)
    window.addEventListener('keydown', handleKey)
    return () => {
      window.removeEventListener('click', handleClick)
      window.removeEventListener('keydown', handleKey)
    }
  }, [tabContextMenu])

  const adjustedTabContextMenu = useMemo(() => {
    if (!tabContextMenu) {
      return null
    }
    if (typeof window === 'undefined') {
      return tabContextMenu
    }
    const notebookItemCount =
      5 +
      (tabContextMenu.googleDriveUri ? 1 : 0) +
      (tabContextMenu.googleDriveUri && tabContextMenu.isIpynb ? 1 : 0) +
      (tabContextMenu.autoIpynb ? 1 : 0) +
      (tabContextMenu.ownerSessionId ? 1 : 0) +
      (tabContextMenu.canOpenUpstreamDiff ? 1 : 0) +
      (tabContextMenu.canReviewSuggestions ? 1 : 0)
    const menuWidth = 220
    const isNotebook = isNotebookDocumentUri(tabContextMenu.docUri)
    const itemCount = 2 + (isNotebook ? notebookItemCount : 0)
    const menuHeight = itemCount * 36 + 10 + (isNotebook ? 9 : 0)
    return {
      ...tabContextMenu,
      x: Math.max(0, Math.min(tabContextMenu.x, window.innerWidth - menuWidth)),
      y: Math.max(
        0,
        Math.min(tabContextMenu.y, window.innerHeight - menuHeight)
      ),
    }
  }, [tabContextMenu])

  const handleTabContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, docUri: string) => {
      event.preventDefault()
      event.stopPropagation()
      const document = workspaceDocuments.find((doc) => doc.uri === docUri)
      const requestedUri = document?.requestedUri
      const requestedDriveUri = isGoogleDriveFileUri(requestedUri)
        ? requestedUri
        : null
      const title =
        document?.title?.trim() ||
        getNotebookDisplayName(docUri, document?.title ?? docUri)
      const format = detectNotebookFileFormat(title)
      const autoIpynb =
        getNotebookData(docUri)?.getSnapshot?.().notebook?.metadata[
          AUTO_IPYNB_KEY
        ] === 'true'
      const suggestionReviewReady =
        format === 'runme-operation-log' &&
        document?.state === 'loaded' &&
        getNotebookData(docUri)?.getSnapshot().loaded === true
      setTabContextMenu((current) => ({
        x: event.clientX,
        y: event.clientY,
        docUri,
        title,
        shareableUri: docUri,
        googleDriveUri: isGoogleDriveFileUri(docUri)
          ? docUri
          : requestedDriveUri,
        isIpynb: format === 'ipynb',
        autoIpynb,
        colabCopyUri: current?.docUri === docUri ? current.colabCopyUri : null,
        ownerSessionId: getNotebookOwnerSessionId(document?.owner),
        canOpenUpstreamDiff:
          docUri.startsWith('local://') && Boolean(requestedDriveUri),
        canReviewSuggestions: Boolean(store) && suggestionReviewReady,
        readOnly: document?.readOnly,
      }))

      if (!store || !docUri.startsWith('local://')) {
        return
      }

      void (async () => {
        try {
          const metadata = await store.getMetadata(docUri)
          const remoteUri = metadata?.remoteUri?.trim() || null
          setTabContextMenu((current) => {
            if (!current || current.docUri !== docUri) {
              return current
            }
            return {
              ...current,
              title: metadata?.name ?? current.title,
              shareableUri: remoteUri ?? docUri,
              googleDriveUri: isGoogleDriveFileUri(remoteUri)
                ? remoteUri
                : current.googleDriveUri,
              isIpynb:
                detectNotebookFileFormat(metadata?.name ?? current.title) ===
                'ipynb',
              canOpenUpstreamDiff:
                docUri.startsWith('local://') &&
                isGoogleDriveFileUri(remoteUri),
              canReviewSuggestions:
                suggestionReviewReady &&
                detectNotebookFileFormat(metadata?.name ?? current.title) ===
                  'runme-operation-log',
            }
          })
        } catch (error) {
          appLogger.error('Failed to resolve tab metadata for context menu', {
            attrs: {
              scope: 'storage.metadata',
              code: 'TAB_CONTEXT_METADATA_LOOKUP_FAILED',
              docUri,
              error: String(error),
            },
          })
        }
      })()
    },
    [getNotebookData, store, workspaceDocuments]
  )

  // A generated copy can finish saving while the menu is open. Subscribe to
  // its export status, and discard late responses after closing/switching tabs.
  const colabSourceUri = tabContextMenu?.autoIpynb
    ? tabContextMenu.docUri
    : null
  useEffect(() => {
    if (!store || !colabSourceUri?.startsWith('local://')) return
    let active = true
    const refresh = async () => {
      try {
        const status = await store.getIpynbExportState(colabSourceUri)
        if (!active) return
        setTabContextMenu((current) =>
          current?.docUri === colabSourceUri
            ? {
                ...current,
                colabCopyUri: isGoogleDriveFileUri(status.uri)
                  ? (status.uri ?? null)
                  : null,
              }
            : current
        )
      } catch (error) {
        appLogger.error('Failed to resolve Colab copy for context menu', {
          attrs: {
            scope: 'storage.share',
            code: 'TAB_COLAB_COPY_LOOKUP_FAILED',
            docUri: colabSourceUri,
            error: String(error),
          },
        })
      }
    }
    void refresh()
    const unsubscribe = store.subscribeSync(colabSourceUri, () => {
      void refresh()
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [store, colabSourceUri])

  /** Export the committed mirror even when upstream credentials or a mount are unavailable. */
  async function downloadTab() {
    if (!store || !tabContextMenu) return
    const { docUri, title } = tabContextMenu
    setTabContextMenu(null)
    try {
      await getNotebookData(docUri)?.flushPendingPersist()
      let content = await store.loadContent(docUri)
      const format = detectNotebookFileFormat(title)
      if (format === 'runme-json' && !content) content = encodeRunmeNotebook(await store.load(docUri))
      if (format === 'ipynb') {
        const record = await store.getFileRecord(docUri)
        content = encodeIpynbNotebook(await store.load(docUri), content, record?.ipynbPreservation).text
      }
      const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }))
      const link = document.createElement('a')
      link.href = url
      link.download = title
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      showToast({ message: String(error), tone: 'error' })
    }
  }

  const handleRenameTab = useCallback(async () => {
    if (!tabContextMenu) {
      return
    }
    if (tabContextMenu.readOnly) {
      setTabContextMenu(null)
      return
    }
    if (!store) {
      setTabContextMenu(null)
      return
    }

    const nextName = window.prompt('Rename notebook', tabContextMenu.title)
    if (nextName === null) {
      setTabContextMenu(null)
      return
    }

    const trimmed = nextName.trim()
    const renamedName = trimmed === '' ? 'untitled.json' : trimmed
    try {
      const renamed = await store.rename(tabContextMenu.docUri, renamedName)
      const title = renamed.name || renamedName
      getNotebookData(tabContextMenu.docUri)?.setName(title)
      showDocument(tabContextMenu.docUri, { title })
      setTabContextMenu(null)
    } catch (error) {
      appLogger.error('Failed to rename notebook from tab context menu', {
        attrs: {
          scope: 'storage.rename',
          code: 'TAB_RENAME_FAILED',
          uri: tabContextMenu.docUri,
          error: String(error),
        },
      })
      showToast({
        message: 'Unable to rename document. Please try again.',
        tone: 'error',
      })
      setTabContextMenu(null)
    }
  }, [getNotebookData, showDocument, store, tabContextMenu])

  const handleReviewTabSuggestions = useCallback(() => {
    if (!tabContextMenu?.canReviewSuggestions) {
      setTabContextMenu(null)
      return
    }
    const suggestionUri = getOperationLogSuggestionDocumentUri(
      tabContextMenu.docUri
    )
    showDocument(suggestionUri, {
      title: `Suggestions · ${tabContextMenu.title}`,
      afterUri: tabContextMenu.docUri,
    })
    setCurrentDoc(suggestionUri)
    setTabContextMenu(null)
  }, [setCurrentDoc, showDocument, tabContextMenu])

  const handleCopyTabShareableLink = useCallback(async () => {
    if (!tabContextMenu) {
      return
    }
    try {
      await copyNotebookShareUrl(tabContextMenu.shareableUri)
    } catch (error) {
      appLogger.error('Failed to copy shareable link from tab context menu', {
        attrs: {
          scope: 'storage.share',
          code: 'TAB_COPY_SHAREABLE_LINK_FAILED',
          uri: tabContextMenu.shareableUri,
          error: String(error),
        },
      })
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  const handleCopyTabMarkdownLink = useCallback(async () => {
    if (!tabContextMenu) {
      return
    }
    try {
      await copyNotebookMarkdownLink(
        tabContextMenu.title,
        tabContextMenu.shareableUri
      )
    } catch (error) {
      appLogger.error('Failed to copy markdown link from tab context menu', {
        attrs: {
          scope: 'storage.share',
          code: 'TAB_COPY_MARKDOWN_LINK_FAILED',
          uri: tabContextMenu.shareableUri,
          error: String(error),
        },
      })
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  const handleCopyTabLocalUri = useCallback(async () => {
    if (!tabContextMenu) {
      return
    }
    try {
      if (
        typeof window === 'undefined' ||
        !window.navigator?.clipboard?.writeText
      ) {
        throw new Error('Clipboard access is unavailable in this browser')
      }
      await window.navigator.clipboard.writeText(tabContextMenu.docUri)
    } catch (error) {
      appLogger.error('Failed to copy local URI from tab context menu', {
        attrs: {
          scope: 'storage.local',
          code: 'TAB_COPY_LOCAL_URI_FAILED',
          uri: tabContextMenu.docUri,
          error: String(error),
        },
      })
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  const handleCopyTabOwnerSessionId = useCallback(async () => {
    if (!tabContextMenu?.ownerSessionId) {
      setTabContextMenu(null)
      return
    }
    try {
      if (
        typeof window === 'undefined' ||
        !window.navigator?.clipboard?.writeText
      ) {
        throw new Error('Clipboard access is unavailable in this browser')
      }
      await window.navigator.clipboard.writeText(tabContextMenu.ownerSessionId)
    } catch (error) {
      appLogger.error('Failed to copy owner session ID from tab context menu', {
        attrs: {
          scope: 'tab.owner-session',
          code: 'TAB_COPY_OWNER_SESSION_ID_FAILED',
          uri: tabContextMenu.docUri,
          ownerSessionId: tabContextMenu.ownerSessionId,
          error: String(error),
        },
      })
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  const handleCopyTabGoogleDriveLink = useCallback(async () => {
    if (!tabContextMenu?.googleDriveUri) {
      setTabContextMenu(null)
      return
    }
    try {
      if (
        typeof window === 'undefined' ||
        !window.navigator?.clipboard?.writeText
      ) {
        throw new Error('Clipboard access is unavailable in this browser')
      }
      await window.navigator.clipboard.writeText(tabContextMenu.googleDriveUri)
    } catch (error) {
      appLogger.error(
        'Failed to copy Google Drive link from tab context menu',
        {
          attrs: {
            scope: 'storage.drive',
            code: 'TAB_COPY_GOOGLE_DRIVE_LINK_FAILED',
            uri: tabContextMenu.googleDriveUri,
            error: String(error),
          },
        }
      )
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  const handleCopyTabGoogleColabLink = useCallback(async () => {
    if (!tabContextMenu?.googleDriveUri || !tabContextMenu.isIpynb) {
      setTabContextMenu(null)
      return
    }
    try {
      const { id } = parseDriveItem(tabContextMenu.googleDriveUri)
      await copyGoogleColabNotebookUrl(id)
    } catch (error) {
      appLogger.error(
        'Failed to copy Google Colab link from tab context menu',
        {
          attrs: {
            scope: 'storage.share',
            code: 'TAB_COPY_GOOGLE_COLAB_LINK_FAILED',
            uri: tabContextMenu.googleDriveUri,
            error: String(error),
          },
        }
      )
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  // The source tab advertises a Markdown link to its confirmed generated copy.
  const handleCopyTabColabCopyLink = useCallback(async () => {
    if (!tabContextMenu?.colabCopyUri) return
    try {
      const { id } = parseDriveItem(tabContextMenu.colabCopyUri)
      const name = `${tabContextMenu.title.replace(/\.runme$/i, '')}.ipynb`
      await copyGoogleColabNotebookMarkdownLink(name, id)
    } catch (error) {
      appLogger.error('Failed to copy generated Colab notebook link', {
        attrs: {
          scope: 'storage.share',
          code: 'TAB_COPY_COLAB_COPY_LINK_FAILED',
          uri: tabContextMenu.docUri,
          error: String(error),
        },
      })
    } finally {
      setTabContextMenu(null)
    }
  }, [tabContextMenu])

  const handleOpenTabUpstreamDiff = useCallback(async () => {
    if (!tabContextMenu?.canOpenUpstreamDiff) {
      setTabContextMenu(null)
      return
    }
    if (!store) {
      setTabContextMenu(null)
      return
    }
    try {
      await openNotebookUpstreamDiff(store, tabContextMenu.docUri)
    } catch (error) {
      appLogger.error('Failed to open upstream diff from tab context menu', {
        attrs: {
          scope: 'notebook.diff',
          code: 'TAB_OPEN_UPSTREAM_DIFF_FAILED',
          uri: tabContextMenu.docUri,
          error: String(error),
        },
      })
      showToast({
        message: 'Unable to open upstream diff. Please try again.',
        tone: 'error',
      })
    } finally {
      setTabContextMenu(null)
    }
  }, [store, tabContextMenu])

  // Each document gets its own scroll container keyed by URI so the browser
  // does not reuse the previous document's scroll position.

  return (
    <div id="documents" className="flex flex-col h-full">
      {propertiesUri && (
        <NotebookPropertiesDialog
          uri={propertiesUri}
          onClose={() => setPropertiesUri(null)}
        />
      )}
      {workspaceDocuments.length === 0 ? (
        <ScrollArea
          type="auto"
          scrollbars="vertical"
          className="flex-1 p-4"
          data-testid="actions-empty-scroll"
        >
          <div
            id="actions-empty-state"
            className="mx-auto flex h-full max-w-3xl flex-col items-center justify-center gap-6 text-center text-sm text-nb-text-muted"
          >
            <div id="actions-empty-header" className="space-y-2">
              <Text size="5" weight="bold" as="p" className="text-nb-text">
                No open notebooks yet
              </Text>
              <Text size="2" as="p" className="text-nb-text-muted">
                Use the button below to reveal console commands for mounting
                folders or attaching files programmatically.
              </Text>
            </div>

            <div
              id="actions-empty-hints"
              className="flex flex-col items-center"
            >
              <Button
                id="actions-empty-hints-toggle"
                variant="soft"
                onClick={() => setShowConsoleHints((prev) => !prev)}
              >
                {showConsoleHints
                  ? 'Hide Console Commands'
                  : 'Show Console Commands'}
              </Button>
            </div>

            {showConsoleHints && (
              <div
                id="actions-empty-quickstart"
                className="w-full rounded-lg border border-nb-border bg-nb-surface-2 p-4 text-left"
              >
                <Text size="3" weight="bold" as="p" className="text-nb-text">
                  Quick Start Console Commands
                </Text>
                <Text size="2" as="p" className="mt-1 text-nb-text-muted">
                  These commands are available in the app console and map to the
                  Explorer helpers. The File System Access API requires a picker
                  gesture, so addFolder/openPicker always prompt for a folder.
                </Text>
                {/* Console snippets mirror AppConsole helpers so users can copy/paste. */}
                <pre
                  id="actions-empty-quickstart-code"
                  className="quickstart-console-code mt-3 whitespace-pre-wrap rounded-md bg-gray-900 p-3 text-xs text-gray-100 select-text cursor-text"
                  style={{
                    userSelect: 'text',
                    WebkitUserSelect: 'text',
                  }}
                >
                  explorer.addFolder(){'\n'}
                  explorer.mountDrive(driveUrl){'\n'}
                  explorer.openPicker(){'\n'}
                  explorer.editName(uri){'\n'}
                  explorer.renameFolder(uri, name){'\n'}
                  explorer.listFolders(){'\n'}
                  runme.getCurrentNotebook(){'\n'}
                  runme.clear(){'\n'}
                  runme.runAll(){'\n'}
                  runme.rerun(){'\n'}
                  help(){'\n\n'}
                  To attach test notebooks: use the Explorer + button to pick
                  the fixtures folder
                  {'\n'}
                  To mount a local file: use the Explorer + button or
                  explorer.openPicker()
                </pre>
              </div>
            )}
          </div>
        </ScrollArea>
      ) : (
        <Tabs.Root
          value={resolvedSelectedTabUri}
          onValueChange={(nextUri) => {
            pendingSelectedTabUriRef.current = nextUri
            setSelectedTabUri(nextUri)
            if (nextUri !== currentDocUri) {
              setCurrentDoc(nextUri)
            }
          }}
          className="flex flex-col flex-1 min-h-0 overflow-hidden bg-white"
        >
          <div
            id="notebook-tabs-scroll"
            className="notebook-tab-strip overflow-x-auto overflow-y-hidden bg-nb-surface-2"
          >
            <Tabs.List
              id="notebook-tabs-list"
              className="flex min-w-max items-stretch px-1 pt-1"
            >
              {tabGroups.map(([source, members]) => {
                const grouped = members.some((doc) => doc.uri !== source)
                const sourceEntry = openNotebooks.find(
                  (entry) => entry.uri === source
                )
                const title = sourceEntry?.name ?? members[0].title
                return (
                  <div
                    key={members[0].uri}
                    role={grouped ? 'group' : undefined}
                    aria-label={grouped ? title : undefined}
                    className={
                      grouped
                        ? 'workspace-tab-group flex items-stretch'
                        : 'flex'
                    }
                  >
                    {grouped && !members.some((doc) => doc.uri === source) && (
                      <span className="self-center px-2 text-xs font-medium text-nb-text-muted">
                        {title}
                      </span>
                    )}
                    {members.map((doc) => {
                      const displayName = getNotebookDisplayName(
                        doc.uri,
                        doc.title
                      )
                      const isNotebook = isNotebookDocumentUri(doc.uri)
                      const pageView = parseNotebookPageUri(doc.uri)
                      const trigger = (
                        <Tabs.Trigger
                          value={doc.uri}
                          title={doc.title}
                          className="workspace-tab-trigger"
                        >
                          <span className="max-w-[140px] truncate">
                            {displayName}
                          </span>
                          {doc.readOnly && (
                            <ReadOnlyTabIndicator uri={doc.uri} />
                          )}
                        </Tabs.Trigger>
                      )
                      return (
                        <div
                          key={`tab-${doc.uri}`}
                          ref={(node) => {
                            if (node) {
                              tabTriggerRefs.current.set(doc.uri, node)
                            } else {
                              tabTriggerRefs.current.delete(doc.uri)
                            }
                          }}
                          className="workspace-tab relative flex shrink-0 items-center gap-0.5"
                          data-selected={
                            resolvedSelectedTabUri === doc.uri || undefined
                          }
                          data-drop={
                            dropMark?.uri === doc.uri
                              ? dropMark.after
                                ? 'after'
                                : 'before'
                              : undefined
                          }
                          draggable
                          onContextMenu={(e) => {
                            if (!e.defaultPrevented)
                              handleTabContextMenu(e, doc.uri)
                          }}
                          onDragStart={(e) => {
                            draggingTab.current = doc.uri
                            e.dataTransfer.effectAllowed = 'move'
                            // Chromium needs a standard drag flavor. An empty payload
                            // lets the tab travel without inserting its title into editors.
                            e.dataTransfer.setData('text/plain', '')
                          }}
                          onDragOver={(e) => {
                            if (
                              !draggingTab.current ||
                              draggingTab.current === doc.uri
                            )
                              return
                            e.preventDefault()
                            e.dataTransfer.dropEffect = 'move'
                            const r = e.currentTarget.getBoundingClientRect()
                            setDropMark({
                              uri: doc.uri,
                              after: e.clientX >= r.left + r.width / 2,
                            })
                          }}
                          onDragLeave={(e) => {
                            if (
                              !(e.relatedTarget instanceof Node) ||
                              !e.currentTarget.contains(e.relatedTarget)
                            )
                              setDropMark(null)
                          }}
                          onDrop={(e) => {
                            const uri = draggingTab.current
                            if (!uri) return
                            e.preventDefault()
                            const r = e.currentTarget.getBoundingClientRect()
                            moveWorkspaceDocument(
                              uri,
                              doc.uri,
                              e.clientX >= r.left + r.width / 2
                            )
                            draggingTab.current = null
                            setDropMark(null)
                          }}
                          onDragEnd={() => {
                            draggingTab.current = null
                            setDropMark(null)
                          }}
                        >
                          {pageView ? (
                            <NotebookPageTabMenu
                              {...pageView}
                              closeTabs={(right) => closeTabs(doc.uri, right)}
                              hasTabsToRight={
                                workspaceDocuments.at(-1)?.uri !== doc.uri
                              }
                              readOnly={Boolean(
                                sourceEntry?.readOnly ||
                                  sourceEntry?.releasePending
                              )}
                            >
                              {trigger}
                            </NotebookPageTabMenu>
                          ) : (
                            trigger
                          )}
                          {isNotebook &&
                            detectNotebookFileFormat(doc.title) ===
                              'runme-operation-log' && (
                              <OperationLogRefreshButton
                                docUri={doc.uri}
                                displayName={displayName}
                              />
                            )}
                          {isAgentDocumentUri(doc.uri) && <FeedStatusIndicator />}
                          {isNotebook && (
                            <NotebookSyncIndicator docUri={doc.uri} />
                          )}
                          <button
                            type="button"
                            className="ml-1 inline-flex h-5 w-5 items-center justify-center rounded-nb-xs text-nb-text-faint transition-all duration-150 hover:bg-nb-surface-2 hover:text-nb-text"
                            aria-label={`Close ${displayName}`}
                            onClick={(event) => {
                              event.stopPropagation()
                              handleCloseTab(doc.uri)
                            }}
                            onMouseDown={(event) => event.stopPropagation()}
                          >
                            <XMarkIcon className="h-3 w-3" />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </Tabs.List>
          </div>
          {adjustedTabContextMenu && (
            <div
              className="ctx-menu max-h-[100dvh] overflow-y-auto"
              style={{
                top: adjustedTabContextMenu.y,
                left: adjustedTabContextMenu.x,
              }}
              onClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => event.preventDefault()}
            >
              {isNotebookDocumentUri(adjustedTabContextMenu.docUri) && (
                <>
                  <button
                    type="button"
                    className="ctx-menu-item"
                    onClick={() => {
                      setPropertiesUri(adjustedTabContextMenu.docUri)
                      setTabContextMenu(null)
                    }}
                  >
                    Notebook properties
                  </button>
                  <button
                    type="button"
                    className="ctx-menu-item"
                    disabled={adjustedTabContextMenu.readOnly}
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleRenameTab()
                    }}
                  >
                    Rename
                  </button>
                  {detectNotebookFileFormat(adjustedTabContextMenu.title) && (
                    <button type="button" className="ctx-menu-item" onClick={() => void downloadTab()}>
                      Download notebook
                    </button>
                  )}
                  {adjustedTabContextMenu.canReviewSuggestions && (
                    <button
                      type="button"
                      className="ctx-menu-item"
                      onClick={(event) => {
                        event.stopPropagation()
                        handleReviewTabSuggestions()
                      }}
                    >
                      Review suggestions
                    </button>
                  )}
                  <button
                    type="button"
                    className="ctx-menu-item"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleCopyTabShareableLink()
                    }}
                  >
                    Copy Shareable Link
                  </button>
                  <button
                    type="button"
                    className="ctx-menu-item"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleCopyTabMarkdownLink()
                    }}
                  >
                    Copy Markdown Link
                  </button>
                  <button
                    type="button"
                    className="ctx-menu-item"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleCopyTabLocalUri()
                    }}
                  >
                    Copy local URI
                  </button>
                  {adjustedTabContextMenu.ownerSessionId && (
                    <button
                      type="button"
                      className="ctx-menu-item"
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleCopyTabOwnerSessionId()
                      }}
                    >
                      Copy Owner Session ID
                    </button>
                  )}
                  {adjustedTabContextMenu.googleDriveUri && (
                    <button
                      type="button"
                      className="ctx-menu-item"
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleCopyTabGoogleDriveLink()
                      }}
                    >
                      Copy Google Drive Link
                    </button>
                  )}
                  {adjustedTabContextMenu.googleDriveUri &&
                    adjustedTabContextMenu.isIpynb && (
                      <button
                        type="button"
                        className="ctx-menu-item"
                        onClick={(event) => {
                          event.stopPropagation()
                          void handleCopyTabGoogleColabLink()
                        }}
                      >
                        Copy Google Colab Link
                      </button>
                    )}
                  {adjustedTabContextMenu.autoIpynb && (
                    <button
                      type="button"
                      className="ctx-menu-item"
                      disabled={!adjustedTabContextMenu.colabCopyUri}
                      title={
                        adjustedTabContextMenu.colabCopyUri
                          ? undefined
                          : 'Available after the Colab copy is saved to Google Drive'
                      }
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleCopyTabColabCopyLink()
                      }}
                    >
                      Copy Colab link
                    </button>
                  )}
                  {adjustedTabContextMenu.canOpenUpstreamDiff && (
                    <button
                      type="button"
                      className="ctx-menu-item"
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleOpenTabUpstreamDiff()
                      }}
                    >
                      Compare with upstream
                    </button>
                  )}
                  <hr className="my-1 border-0 border-t border-nb-border" />
                </>
              )}
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => closeTabs(adjustedTabContextMenu.docUri, false)}
              >
                Close All Tabs
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                disabled={
                  workspaceDocuments.at(-1)?.uri ===
                  adjustedTabContextMenu.docUri
                }
                onClick={() => closeTabs(adjustedTabContextMenu.docUri, true)}
              >
                Close All Tabs to the Right
              </button>
            </div>
          )}
          <div className="relative flex-1 min-h-0 overflow-hidden">
            {workspaceDocuments.map((doc) => (
              <Tabs.Content
                key={`content-${doc.uri}`}
                value={doc.uri}
                forceMount
                asChild
              >
                <TabPanel className="flex-1 min-h-0" data-document-id={doc.uri}>
                  {renderWorkspaceDocument({
                    document: doc,
                    sourceEntries: openNotebooks,
                    activeCell: activeCellsByDoc[doc.uri] ?? null,
                    deepLinkCellId:
                      deepLinkTargetDocUri === doc.uri ? deepLinkCellId : null,
                    isSelected: resolvedSelectedTabUri === doc.uri,
                    isWindowFocused:
                      isWindowFocused && resolvedSelectedTabUri === doc.uri,
                    onCellFocus: (_, state) => handleCellFocus(doc.uri, state),
                    onDriveLogin: () =>
                      driveLinkCoordinator.loginToDriveAndProcess(),
                    onDriveRetry: () =>
                      driveLinkCoordinator.retryAuthAndProcess(),
                  })}
                </TabPanel>
              </Tabs.Content>
            ))}
          </div>
        </Tabs.Root>
      )}
    </div>
  )
}
