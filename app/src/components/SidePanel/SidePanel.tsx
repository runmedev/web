import { openFeedSettings, type FeedView } from '../../lib/agentFeed/controls'
import { AgentFeedHost } from '../AgentFeed/AgentFeedTab'
import {
  ChatBubbleLeftIcon,
  BookOpenIcon,
  RssIcon,
  CommandLineIcon,
  FolderIcon,
  DocumentTextIcon,
  InformationCircleIcon,
  Bars3Icon,
  EllipsisHorizontalIcon,
  QueueListIcon,
  ServerStackIcon,
  UserCircleIcon,
  Cog6ToothIcon,
  SparklesIcon,
} from '@heroicons/react/24/outline'
import { XMarkIcon } from '@heroicons/react/20/solid'
import { CloudIcon as CloudSolidIcon, KeyIcon } from '@heroicons/react/24/solid'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from 'react'

import OpenNotebookLink from './OpenNotebookLink'
import NotebookOutlinePanel from './NotebookOutlinePanel'
import WorkspaceExplorer, { type WorkspaceReportNavigation } from '../Workspace/WorkspaceExplorer'
import DocumentationExplorer from '../Documentation/DocumentationExplorer'
import {
  getBrowserAdapter,
  useBrowserAuthData,
} from '../../browserAdapter.client'
import { useGoogleAuth } from '../../contexts/GoogleAuthContext'
import { useCurrentDoc } from '../../contexts/CurrentDocContext'
import { useRunners } from '../../contexts/RunnersContext'
import { useSidePanel, type PanelKey } from '../../contexts/SidePanelContext'
import { useCommentsPanel } from '../../contexts/CommentsPanelContext'
import { useWorkspaceDocumentContext } from '../../contexts/WorkspaceDocumentContext'
import {
  isDriveLinkStatusUri,
  isDriveSyncStatusUri,
  isDocumentationDocumentUri,
  DRIVE_SYNC_STATUS_DOCUMENT_URI,
  OIDC_STATUS_DOCUMENT_URI,
  isExcalidrawWorkspaceDocument,
  isNotebookDiffUri,
  isNotebookDocumentUri,
  isVersionInfoUri,
  VERSION_INFO_DOCUMENT_URI,
  isRunnerStatusUri,
  RUNNER_STATUS_DOCUMENT_URI,
  isAppConsoleUri,
  APP_CONSOLE_DOCUMENT_URI,
  isLogsUri,
  LOGS_DOCUMENT_URI,
} from '../../lib/workspaceDocuments/workspaceDocumentTypes'
import {
  readAppLoginConfiguration,
  resolveDriveLoginConfiguration,
} from '../../auth/appLoginConfiguration'
import { getServiceAccountCredentialStatusError } from '../../auth/googleServiceAccountImpersonation'
import KeyVaultPanel from '../KeyVault/KeyVaultPanel'
import { keyVault } from '../../lib/keyvault/store'
import AuthenticationSettingsPanel from '../AuthenticationSettings/AuthenticationSettingsPanel'
import { SuggestionGraderSettings } from '../SuggestionGraderSettings/SuggestionGraderSettings'
import { useCompactLayout } from '../../lib/compactLayout'
import { tourUiController } from '../../lib/tourUiController'
import { showToast } from '../../lib/toast'

import { useReleaseAttention } from '../../releases/useReleaseAttention'
import { adoptLegacyVersionUi } from '../../releases/runtime'

const sideButtonBase = 'group side-btn'

const sideButtonInactive = 'side-btn-inactive'

const sideButtonActive = 'side-btn-active'

const tooltipBase = 'side-tooltip'

function getNotebookDisplayName(uri: string, name?: string): string {
  return name || uri.split('/').filter(Boolean).pop() || uri
}

function getNotebookStatusLabel(
  state?: string,
  readOnly?: boolean
): string | null {
  if (readOnly) {
    return 'Read-only'
  }
  if (state === 'blocked') {
    return 'Blocked'
  }
  if (state === 'error') {
    return 'Error'
  }
  if (state === 'loading' || state === 'resolving') {
    return 'Loading'
  }
  return null
}

/**
 * OpenDocumentsPanel renders a lightweight "open editors" style list driven by
 * WorkspaceDocumentContext. It shares the same open-document state as the tab strip so
 * the sidebar remains a secondary view over the exact same source of truth.
 * Status labels come from OpenNotebookEntry metadata; blocked entries do not
 * have editable NotebookData models in this tab.
 */
function OpenDocumentsPanel() {
  const { useWorkspaceDocuments, closeWorkspaceDocument } =
    useWorkspaceDocumentContext()
  const { getCurrentDoc, setCurrentDoc } = useCurrentDoc()
  const openDocuments = useWorkspaceDocuments()
  const currentDocUri = getCurrentDoc()

  const handleCloseDocument = useCallback(
    (uri: string) => {
      closeWorkspaceDocument(uri)
    },
    [closeWorkspaceDocument]
  )

  return (
    <div
      id="open-documents-panel"
      className="flex h-full min-h-0 w-full flex-col bg-nb-surface"
    >
      <div
        id="open-documents-panel-header"
        className="border-b border-nb-border px-4 py-3"
      >
        <p className="text-xs font-semibold tracking-[0.18em] text-nb-text-faint uppercase">
          Open Documents
        </p>
        <p className="mt-1 text-sm text-nb-text-muted">
          {openDocuments.length}{' '}
          {openDocuments.length === 1 ? 'document' : 'documents'}
        </p>
      </div>
      <div
        id="open-documents-panel-list"
        className="flex-1 min-h-0 overflow-y-auto px-2 py-2"
      >
        {openDocuments.length === 0 ? (
          <div
            id="open-documents-panel-empty"
            className="rounded-nb-sm border border-dashed border-nb-border bg-white/60 px-3 py-4 text-sm text-nb-text-muted"
          >
            No open documents yet.
          </div>
        ) : (
          <ul id="open-documents-list" className="space-y-1">
            {openDocuments.map((doc) => {
              const displayName = getNotebookDisplayName(doc.uri, doc.title)
              const isActive = doc.uri === currentDocUri
              const statusLabel = getNotebookStatusLabel(
                doc.state,
                doc.readOnly
              )
              const kind = isExcalidrawWorkspaceDocument(doc)
                ? 'Excalidraw'
                : isNotebookDocumentUri(doc.uri)
                  ? 'Notebook'
                  : isDocumentationDocumentUri(doc.uri)
                    ? 'Documentation'
                    : isNotebookDiffUri(doc.uri)
                      ? 'Diff'
                      : isDriveLinkStatusUri(doc.uri)
                        ? 'Status'
                        : isDriveSyncStatusUri(doc.uri)
                          ? 'Drive Sync'
                          : isVersionInfoUri(doc.uri)
                            ? 'Version'
                            : isRunnerStatusUri(doc.uri)
                              ? 'Runner Status'
                              : isAppConsoleUri(doc.uri)
                                ? 'App Console'
                                : isLogsUri(doc.uri)
                                  ? 'Logs'
                                  : 'Document'
              return (
                <li key={doc.uri}>
                  <div
                    id={`open-document-row-${encodeURIComponent(doc.uri)}`}
                    className={`group flex items-center gap-2 rounded-nb-sm border px-2 py-2 transition-colors ${
                      isActive
                        ? 'border-nb-accent bg-nb-accent-soft text-nb-text'
                        : 'border-transparent bg-transparent text-nb-text-muted hover:border-nb-border hover:bg-white/80 hover:text-nb-text'
                    }`}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => {
                        setCurrentDoc(doc.uri)
                        tourUiController.finishNavigation('open-documents')
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <div className="truncate text-sm font-medium">
                          {displayName}
                        </div>
                        {statusLabel ? (
                          <span
                            id={`open-notebook-status-${encodeURIComponent(doc.uri)}`}
                            data-testid={
                              doc.readOnly
                                ? 'open-notebook-status-readonly'
                                : `open-notebook-status-${doc.state}`
                            }
                            className="shrink-0 rounded-nb-xs border border-nb-border bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-nb-text-muted"
                          >
                            {statusLabel}
                          </span>
                        ) : null}
                      </div>
                      <div className="truncate text-xs text-nb-text-faint">
                        {kind} · {doc.uri}
                      </div>
                    </button>
                    <button
                      type="button"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-nb-xs text-nb-text-faint transition-colors hover:bg-black/5 hover:text-nb-text"
                      aria-label={`Close ${displayName}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        handleCloseDocument(doc.uri)
                      }}
                      onMouseDown={(event) => event.stopPropagation()}
                    >
                      <XMarkIcon className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

export function SidePanelToolbar() {
  const compact = useCompactLayout()
  const versionAttention = useReleaseAttention()
  // This mounted toolbar provides the Information entry point and update badge
  // even when notebook storage is unavailable. Release its UI ownership on
  // unmount; the notebook provider alone reports healthy storage/model startup.
  useEffect(() => adoptLegacyVersionUi(), [])
  // Keep the indicator current even while the vault panel is closed.
  const vaultSnapshot = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot)
  const vaultUnlocked = vaultSnapshot.status === 'unlocked'
  const vaultStatus = vaultUnlocked ? 'Unlocked' : 'Locked'
  const { activePanel, togglePanel, setPanel } = useSidePanel()
  // Remember the selected view while the shared context marks the panel closed.
  const lastActivePanel = useRef<Exclude<PanelKey, null>>('explorer')
  useEffect(() => {
    if (activePanel) {
      lastActivePanel.current = activePanel
    }
  }, [activePanel])
  const panelToggleLabel = activePanel ? 'Collapse side panel' : 'Expand side panel'
  const { commentsPanelOpen, toggleCommentsPanel } = useCommentsPanel()
  const { showDocument } = useWorkspaceDocumentContext()
  const { getCurrentDoc, setCurrentDoc } = useCurrentDoc()
  const authData = useBrowserAuthData()
  const browserAdapter = getBrowserAdapter()
  const {
    getServiceAccountCredentials,
    isDriveSyncing,
    logoutGoogleDrive,
    startGoogleDriveOAuth,
  } = useGoogleAuth()
  const { listRunners } = useRunners()
  const [railContextMenu, setRailContextMenu] = useState<{
    target: 'drive' | 'feed'
    x: number
    y: number
  } | null>(null)
  const railContextMenuItemRef = useRef<HTMLButtonElement | null>(null)

  const driveStatus = isDriveSyncing ? 'Syncing' : 'Not syncing'
  const versionInfoSelected = getCurrentDoc() === VERSION_INFO_DOCUMENT_URI
  const appConsoleSelected = getCurrentDoc() === APP_CONSOLE_DOCUMENT_URI
  const logsSelected = getCurrentDoc() === LOGS_DOCUMENT_URI
  const authenticationSettingsSelected = activePanel === 'authentication'
  const driveSyncStatusSelected =
    getCurrentDoc() === DRIVE_SYNC_STATUS_DOCUMENT_URI
  const hasAvailableRunner = listRunners().some((runner) =>
    Boolean(runner.endpoint.trim())
  )
  const runnerStatus = hasAvailableRunner ? 'Available' : 'Unavailable'
  useEffect(() => {
    if (!railContextMenu) {
      return
    }
    railContextMenuItemRef.current?.focus()
    const handlePointerDown = () => setRailContextMenu(null)
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setRailContextMenu(null)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [railContextMenu])

  const handleOpenDriveSyncStatus = useCallback(() => {
    showDocument(DRIVE_SYNC_STATUS_DOCUMENT_URI, {
      title: 'Google Drive Sync Status',
    })
    setCurrentDoc(DRIVE_SYNC_STATUS_DOCUMENT_URI)
  }, [setCurrentDoc, showDocument])

  const handleDriveStatusClick = useCallback(async () => {
    setRailContextMenu(null)
    try {
      const configuration = readAppLoginConfiguration()
      const usesSharedIdentity = configuration.identitySharing === 'shared'
      const driveConfiguration = resolveDriveLoginConfiguration(configuration)
      if (driveConfiguration.mode === 'service_account') {
        const status = await getServiceAccountCredentials(
          driveConfiguration.serviceAccount,
          {
            ...(driveConfiguration.humanAccount
              ? { humanAccount: driveConfiguration.humanAccount }
              : {}),
            prompt: driveConfiguration.humanAccount ? '' : 'select_account',
            targets: usesSharedIdentity ? ['drive', 'app'] : ['drive'],
            authorizationLeaseSeconds: 24 * 60 * 60,
          }
        )
        const error = getServiceAccountCredentialStatusError(status)
        if (error) {
          throw new Error(error)
        }
      } else {
        await startGoogleDriveOAuth()
      }
    } catch (error) {
      showToast({
        message:
          error instanceof Error
            ? error.message
            : 'Google Drive authorization failed.',
        tone: 'error',
      })
    }
  }, [getServiceAccountCredentials, startGoogleDriveOAuth])

  const handleDriveLogout = useCallback(async () => {
    setRailContextMenu(null)
    await logoutGoogleDrive()
  }, [logoutGoogleDrive])

  const openAgentFeed = (view: FeedView) => {
    setRailContextMenu(null)
    if (view === 'settings') openFeedSettings()
    else if (activePanel === 'agent-feed') togglePanel('agent-feed')
    else setPanel('agent-feed')
  }

  const openRailContextMenu = useCallback((target: 'drive' | 'feed', x: number, y: number) => {
    const menuWidth = 140
    const menuHeight = 80
    const maxX =
      typeof window === 'undefined' ? x : window.innerWidth - menuWidth
    const maxY =
      typeof window === 'undefined' ? y : window.innerHeight - menuHeight
    setRailContextMenu({
      target,
      x: Math.max(0, Math.min(x, maxX)),
      y: Math.max(0, Math.min(y, maxY)),
    })
  }, [])

  const handleRailContextMenu = useCallback(
    (event: MouseEvent<HTMLButtonElement>, target: 'drive' | 'feed') => {
      event.preventDefault()
      openRailContextMenu(target, event.clientX, event.clientY)
    },
    [openRailContextMenu]
  )

  const handleRailMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, target: 'drive' | 'feed') => {
      if (
        !(
          event.key === 'ContextMenu' ||
          (event.shiftKey && event.key === 'F10')
        )
      ) {
        return
      }
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      openRailContextMenu(target, rect.left + rect.width / 2, rect.bottom + 4)
    },
    [openRailContextMenu]
  )

  const handleAccountClick = useCallback(() => {
    if (authData) {
      browserAdapter.logout()
      return
    }
    const configuration = readAppLoginConfiguration()
    void (async () => {
      if (configuration.mode === 'service_account') {
        const status = await getServiceAccountCredentials(
          configuration.serviceAccount,
          {
            ...(configuration.humanAccount
              ? { humanAccount: configuration.humanAccount }
              : {}),
            prompt: 'select_account',
            targets:
              configuration.identitySharing === 'shared'
                ? ['drive', 'app']
                : ['app'],
            authorizationLeaseSeconds: 24 * 60 * 60,
          }
        )
        const error = getServiceAccountCredentialStatusError(status)
        if (error) {
          throw new Error(error)
        }
        return
      }
      await browserAdapter.loginWithRedirect({
        loginHint: configuration.humanAccount || undefined,
      })
    })().catch((error) => {
      showToast({
        message: error instanceof Error ? error.message : String(error),
        tone: 'error',
      })
    })
  }, [authData, browserAdapter, getServiceAccountCredentials])

  const handleVersionInfoClick = useCallback(() => {
    showDocument(VERSION_INFO_DOCUMENT_URI, {
      title: 'Version Information',
    })
    setCurrentDoc(VERSION_INFO_DOCUMENT_URI)
  }, [setCurrentDoc, showDocument])

  const handleRunnerStatusClick = useCallback(() => {
    showDocument(RUNNER_STATUS_DOCUMENT_URI, {
      title: 'Notebook Runner Status',
    })
    setCurrentDoc(RUNNER_STATUS_DOCUMENT_URI)
  }, [setCurrentDoc, showDocument])

  const handleAppConsoleClick = useCallback(() => {
    showDocument(APP_CONSOLE_DOCUMENT_URI, {
      title: 'App Console',
    })
    setCurrentDoc(APP_CONSOLE_DOCUMENT_URI)
  }, [setCurrentDoc, showDocument])

  const handleLogsClick = useCallback(() => {
    showDocument(LOGS_DOCUMENT_URI, {
      title: 'Logs',
    })
    setCurrentDoc(LOGS_DOCUMENT_URI)
  }, [setCurrentDoc, showDocument])

  return (
    <div
      id="workspace-tools"
      className="flex h-full w-12 flex-col items-center justify-between"
    >
      <div id="primary-tools" className="flex flex-col items-center gap-2 pt-2">
        <button
          type="button"
          data-tour-id="left-nav.toggle-panel"
          className={`${sideButtonBase} ${sideButtonInactive} focus-visible:ring-2 focus-visible:ring-nb-accent`}
          aria-label={panelToggleLabel}
          aria-expanded={Boolean(activePanel)}
          aria-controls="sidepanel-column"
          onClick={() => togglePanel(activePanel ?? lastActivePanel.current)}
        >
          <Bars3Icon className="h-5 w-5" aria-hidden="true" />
          <span className={tooltipBase}>{panelToggleLabel}</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.explorer"
          className={`${sideButtonBase} ${
            activePanel === 'explorer' ? sideButtonActive : sideButtonInactive
          }`}
          aria-pressed={activePanel === 'explorer'}
          aria-label={compact ? 'Files' : 'Toggle Explorer panel'}
          aria-haspopup={compact ? 'dialog' : undefined}
          aria-controls="sidepanel-column"
          onClick={() => togglePanel('explorer')}
        >
          <FolderIcon className="h-5 w-5" />
          <span className="compact-tool-label">Files</span>
          <span className={tooltipBase}>File Explorer</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.open-documents"
          className={`${sideButtonBase} ${
            activePanel === 'open-documents'
              ? sideButtonActive
              : sideButtonInactive
          }`}
          aria-pressed={activePanel === 'open-documents'}
          aria-label={compact ? 'Open documents' : 'Toggle Open Documents panel'}
          aria-haspopup={compact ? 'dialog' : undefined}
          aria-controls="sidepanel-column"
          onClick={() => togglePanel('open-documents')}
        >
          <QueueListIcon className="h-5 w-5" />
          <span className="compact-tool-label">Open</span>
          <span className={tooltipBase}>Open Documents</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.outline"
          className={`${sideButtonBase} ${
            activePanel === 'outline' ? sideButtonActive : sideButtonInactive
          }`}
          aria-pressed={activePanel === 'outline'}
          aria-label={compact ? 'Outline' : 'Toggle Outline panel'}
          aria-haspopup={compact ? 'dialog' : undefined}
          aria-controls="sidepanel-column"
          onClick={() => togglePanel('outline')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5">
            <circle cx="4" cy="5" r="2" />
            <circle cx="4" cy="12" r="2" />
            <circle cx="4" cy="19" r="2" />
            <path d="M9 4h13v2H9zM9 11h13v2H9zM9 18h13v2H9z" />
          </svg>
          <span className="compact-tool-label">Outline</span>
          <span className={tooltipBase}>Outline</span>
        </button>
        {compact && (
          <button
            type="button"
            className="side-btn side-btn-inactive"
            popoverTarget="secondary-tools"
          >
            <EllipsisHorizontalIcon className="h-5 w-5" aria-hidden="true" />
            <span className="compact-tool-label">More</span>
          </button>
        )}
      </div>
      <div
        id="secondary-tools"
        popover={compact ? 'auto' : undefined}
        className="flex-1 flex-col items-center gap-2 py-2"
        onClick={(event) => {
          if (
            compact &&
            event.target instanceof Element &&
            event.target.closest('.side-btn')
          ) {
            event.currentTarget.hidePopover()
          }
        }}
      >
        <button
          type="button"
          className={`${sideButtonBase} ${activePanel === 'agent-feed' ? sideButtonActive : sideButtonInactive}`}
          aria-pressed={activePanel === 'agent-feed'}
          aria-label="Open agent feed"
          title="Toggle agents panel. Right-click for Settings."
          aria-haspopup="menu"
          aria-expanded={railContextMenu?.target === 'feed'}
          onContextMenu={(event) => handleRailContextMenu(event, 'feed')}
          onKeyDown={(event) => handleRailMenuKeyDown(event, 'feed')}
          onClick={() => openAgentFeed('feed')}
        >
          <RssIcon className="h-5 w-5" aria-hidden="true" />
          <span className={tooltipBase}>Agent feed</span>
        </button>
        <OpenNotebookLink />
        <button
          type="button"
          data-tour-id="left-nav.comments"
          className={`${sideButtonBase} ${
            commentsPanelOpen ? sideButtonActive : sideButtonInactive
          }`}
          aria-pressed={commentsPanelOpen}
          aria-label="Toggle Comments panel"
          onClick={toggleCommentsPanel}
        >
          <ChatBubbleLeftIcon className="h-5 w-5" />
          <span className={tooltipBase}>Comments</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.app-console"
          className={`${sideButtonBase} ${
            appConsoleSelected ? sideButtonActive : sideButtonInactive
          }`}
          aria-pressed={appConsoleSelected}
          aria-label="Open App Console"
          onClick={handleAppConsoleClick}
        >
          <CommandLineIcon className="h-5 w-5" />
          <span className={tooltipBase}>App Console</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.logs"
          className={`${sideButtonBase} ${
            logsSelected ? sideButtonActive : sideButtonInactive
          }`}
          aria-pressed={logsSelected}
          aria-label="Open Logs"
          onClick={handleLogsClick}
        >
          <DocumentTextIcon className="h-5 w-5" />
          <span className={tooltipBase}>Logs</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.runner-status"
          className={`${sideButtonBase} ${
            getCurrentDoc() === RUNNER_STATUS_DOCUMENT_URI
              ? sideButtonActive
              : sideButtonInactive
          }`}
          aria-label={`Runner status: ${runnerStatus}`}
          onClick={handleRunnerStatusClick}
        >
          <span className="relative inline-flex h-5 w-5 items-center justify-center">
            <ServerStackIcon
              className={`h-5 w-5 ${
                hasAvailableRunner ? 'text-emerald-500' : 'text-red-500'
              }`}
            />
            {!hasAvailableRunner && (
              <span className="pointer-events-none absolute h-0.5 w-6 -rotate-45 rounded bg-red-600" />
            )}
          </span>
          <span className={tooltipBase}>{`Runner: ${runnerStatus}`}</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.google-drive"
          className={`${sideButtonBase} ${
            driveSyncStatusSelected ? sideButtonActive : sideButtonInactive
          }`}
          aria-label={`Google Drive status: ${driveStatus}`}
          aria-haspopup="menu"
          aria-expanded={railContextMenu?.target === 'drive'}
          onClick={() => {
            void handleDriveStatusClick()
          }}
          onContextMenu={(event) => handleRailContextMenu(event, 'drive')}
          onKeyDown={(event) => handleRailMenuKeyDown(event, 'drive')}
        >
          <span className="relative inline-flex h-5 w-5 items-center justify-center">
            <CloudSolidIcon
              className={`h-5 w-5 ${
                isDriveSyncing ? 'text-emerald-500' : 'text-red-500'
              }`}
            />
            {!isDriveSyncing && (
              <span className="pointer-events-none absolute h-0.5 w-6 -rotate-45 rounded bg-red-600" />
            )}
          </span>
          <span className={tooltipBase}>{`Google Drive: ${driveStatus}`}</span>
        </button>
        {railContextMenu ? (
          <div
            role="menu"
            id="rail-context-menu"
            aria-label={railContextMenu.target === 'feed' ? 'Agent feed actions' : 'Google Drive status actions'}
            className="fixed z-50 min-w-32 rounded-nb-sm border border-nb-border bg-white py-1 text-sm shadow-nb-md"
            style={{
              top: railContextMenu.y,
              left: railContextMenu.x,
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.preventDefault()}
          >
            <button
              ref={railContextMenuItemRef}
              type="button"
              role="menuitem"
              className="block w-full px-3 py-1.5 text-left text-nb-text hover:bg-nb-surface-2"
              onClick={() => {
                if (railContextMenu.target === 'feed') openAgentFeed('settings')
                else {
                  setRailContextMenu(null)
                  handleOpenDriveSyncStatus()
                }
              }}
            >
              {railContextMenu.target === 'feed' ? 'Settings' : 'Status'}
            </button>
            {railContextMenu.target === 'drive' && <button
              type="button"
              role="menuitem"
              className="block w-full px-3 py-1.5 text-left text-nb-text hover:bg-nb-surface-2"
              onClick={() => {
                void handleDriveLogout()
              }}
            >
              Logout
            </button>}
          </div>
        ) : null}
        <button
          type="button"
          data-tour-id="left-nav.account"
          className={`${sideButtonBase} ${sideButtonInactive}`}
          aria-label={authData ? 'Logout' : 'Login'}
          title="Click to sign in or out. Right-click for authentication information."
          onContextMenu={(event) => {
            event.preventDefault()
            showDocument(OIDC_STATUS_DOCUMENT_URI, {
              title: 'Runme authentication',
            })
            setCurrentDoc(OIDC_STATUS_DOCUMENT_URI)
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'ContextMenu' ||
              (event.shiftKey && event.key === 'F10')
            ) {
              event.preventDefault()
              showDocument(OIDC_STATUS_DOCUMENT_URI, {
                title: 'Runme authentication',
              })
              setCurrentDoc(OIDC_STATUS_DOCUMENT_URI)
            }
          }}
          onClick={handleAccountClick}
        >
          <UserCircleIcon className="h-5 w-5" />
          <span className={tooltipBase}>{authData ? 'Logout' : 'Login'}</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.authentication-settings"
          className={`${sideButtonBase} ${
            authenticationSettingsSelected
              ? sideButtonActive
              : sideButtonInactive
          }`}
          aria-pressed={authenticationSettingsSelected}
          aria-label="Toggle Authentication Settings panel"
          onClick={() => togglePanel('authentication')}
        >
          <Cog6ToothIcon className="h-5 w-5" />
          <span className={tooltipBase}>Authentication Settings</span>
        </button>
        <button type="button" data-tour-id="left-nav.key-vault"
          className={`${sideButtonBase} ${activePanel === 'keyvault' ? sideButtonActive : sideButtonInactive}`}
          aria-pressed={activePanel === 'keyvault'} aria-label="Toggle Key Vault panel"
          aria-description={`Key Vault: ${vaultStatus}`}
          onClick={() => togglePanel('keyvault')}>
          <KeyIcon className={`h-5 w-5 ${vaultUnlocked ? 'text-emerald-500' : 'text-red-500'}`} />
          <span className={tooltipBase}>Key Vault: {vaultStatus}</span>
        </button>
        <button type="button" data-tour-id="left-nav.grader-settings"
          className={`${sideButtonBase} ${activePanel === 'grader' ? sideButtonActive : sideButtonInactive}`}
          aria-pressed={activePanel === 'grader'} aria-label="Toggle AI grader settings panel"
          onClick={() => togglePanel('grader')}>
          <SparklesIcon className="h-5 w-5" />
          <span className={tooltipBase}>AI grader</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.documentation"
          className={`${sideButtonBase} ${
            activePanel === 'documentation'
              ? sideButtonActive
              : sideButtonInactive
          }`}
          aria-pressed={activePanel === 'documentation'}
          aria-label="Toggle Documentation panel"
          onClick={() => togglePanel('documentation')}
        >
          <BookOpenIcon className="h-5 w-5" />
          <span className={tooltipBase}>Documentation</span>
        </button>
        <button
          type="button"
          data-tour-id="left-nav.version"
          className={`${sideButtonBase} ${
            versionInfoSelected ? sideButtonActive : sideButtonInactive
          }`}
          aria-pressed={versionInfoSelected}
          aria-label="Open Version Information"
          aria-description={versionAttention?.message}
          onClick={handleVersionInfoClick}
        >
          <span className="relative inline-flex">
            <InformationCircleIcon className="h-5 w-5" />
            {versionAttention && (
              <span
                data-testid="version-attention-badge"
                data-kind={versionAttention.kind}
                aria-hidden="true"
                className={`absolute -right-1 -top-1 flex h-3 w-3 items-center justify-center rounded-full border border-white text-[9px] font-bold text-white ${versionAttention.kind === 'error' || versionAttention.kind === 'reload' ? 'bg-amber-600' : 'bg-blue-600'}`}
              >
                !
              </span>
            )}
          </span>
          <span className={tooltipBase}>
            {versionAttention ? `Version Information — ${versionAttention.message}` : 'Version Information'}
          </span>
        </button>
      </div>
    </div>
  )
}

export function SidePanelContent({
  reportNavigation,
}: {
  reportNavigation?: WorkspaceReportNavigation
} = {}) {
  const { activePanel } = useSidePanel()

  return (
    <div id="sidepanel-content" className="relative h-full min-h-0 w-full">
      <AgentFeedHost />
      {activePanel === 'keyvault' && <KeyVaultPanel />}
      {activePanel === 'grader' && <SuggestionGraderSettings />}
      <div
        className={`h-full min-h-0 w-full ${activePanel === 'explorer' ? 'flex' : 'hidden'}`}
        aria-hidden={activePanel !== 'explorer'}
      >
        <WorkspaceExplorer reportNavigation={reportNavigation} />
      </div>
      <div
        className={`h-full min-h-0 w-full ${activePanel === 'documentation' ? 'flex' : 'hidden'}`}
        aria-hidden={activePanel !== 'documentation'}
      >
        <DocumentationExplorer />
      </div>
      <div
        className={`h-full min-h-0 w-full ${activePanel === 'authentication' ? 'flex' : 'hidden'}`}
        aria-hidden={activePanel !== 'authentication'}
      >
        <AuthenticationSettingsPanel />
      </div>
      <div
        className={`h-full min-h-0 w-full ${activePanel === 'open-documents' ? 'flex' : 'hidden'}`}
        aria-hidden={activePanel !== 'open-documents'}
      >
        <OpenDocumentsPanel />
      </div>
      {activePanel === 'outline' ? (
        <div className="flex h-full min-h-0 w-full">
          <NotebookOutlinePanel />
        </div>
      ) : null}
    </div>
  )
}
