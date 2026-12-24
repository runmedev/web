import { useCompactLayout, useCompactViewport } from '../../lib/compactLayout'
import { tourUiController } from '../../lib/tourUiController'
import Actions from '../Actions/Actions'
import {
  DriveReportLinkStatus,
  GoogleReportPreview,
} from '../DriveCollections/DriveCollections'
import { isAgentDocumentUri } from '../../lib/agentFeed/conversations'
import {
  WORKSPACE_DOCUMENT_FOCUS_EVENT,
  type WorkspaceDocumentFocusEventDetail,
} from '../../lib/workspaceDocuments/workspaceDocumentController'
import { useDriveCollection } from '../../lib/useDriveCollection'
import { SidePanelContent, SidePanelToolbar } from '../SidePanel/SidePanel'
import { useSidePanel } from '../../contexts/SidePanelContext'
import { CommentsPanelProvider } from '../../contexts/CommentsPanelContext'
import { CurrentDocInitializer } from '../CurrentDocInitializer'
import { DocumentationInitializer } from '../Documentation/DocumentationInitializer'
import { OnboardingInitializer } from '../Onboarding/OnboardingInitializer'
import TourGuideOverlay from '../TourGuide/TourGuideOverlay'
import TourUiStateBridge from '../TourGuide/TourUiStateBridge'
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import StorageRecoveryBanner from '../StorageRecoveryBanner'
import { storageRecovery } from '../../storage/storageRecovery'
import {
  backupNotebookRecoveryDrafts,
  prepareNotebookStorageRestart,
} from '../../lib/storageRecoveryDrafts'
import { useCurrentDoc } from '../../contexts/CurrentDocContext'
import { isDriveSyncStatusUri } from '../../lib/workspaceDocuments/workspaceDocumentTypes'

const SIDE_PANEL_WIDTH = 360
const TOOLBAR_WIDTH = 48 // ~12 tailwind units (12 * 4px)

export default function MainPage() {
  const { getCurrentDoc } = useCurrentDoc()
  const collection = useDriveCollection()
  const { nativeReport, showCollectionScreen, leaveReport } = collection
  useEffect(() => {
    if (!nativeReport && !showCollectionScreen) return
    const onFocus = (event: Event) => {
      if (
        isAgentDocumentUri(
          (event as CustomEvent<WorkspaceDocumentFocusEventDetail>).detail?.uri
        )
      )
        leaveReport()
    }
    window.addEventListener(WORKSPACE_DOCUMENT_FOCUS_EVENT, onFocus)
    return () =>
      window.removeEventListener(WORKSPACE_DOCUMENT_FOCUS_EVENT, onFocus)
  }, [nativeReport, showCollectionScreen, leaveReport])
  const recovery = useSyncExternalStore(
    storageRecovery.subscribe,
    storageRecovery.getSnapshot,
    storageRecovery.getSnapshot
  )
  useEffect(
    () =>
      storageRecovery.registerPreparation(
        prepareNotebookStorageRestart,
        backupNotebookRecoveryDrafts
      ),
    []
  )
  const restarting =
    recovery.phase === 'preparing' || recovery.phase === 'restarting'
  const { activePanel, setPanel } = useSidePanel()
  const compact = useCompactLayout()
  const workspace = useCompactViewport(compact)
  useLayoutEffect(() => tourUiController.syncLayout(compact), [compact])
  const sidePanelVisible = Boolean(activePanel)
  const toolbar = useRef<HTMLDivElement>(null)

  // Only explicit cancellation should restore the launcher. Selecting a
  // heading transfers focus to its cell instead.
  function dismissDrawer() {
    const origin =
      toolbar.current?.querySelector<HTMLButtonElement>(
        '#primary-tools [aria-pressed="true"]'
      ) ?? toolbar.current?.querySelector<HTMLButtonElement>('[popovertarget]')
    setPanel(null)
    requestAnimationFrame(() => origin?.focus({ preventScroll: true }))
  }

  return (
    <CommentsPanelProvider navigationOpen={sidePanelVisible}>
      <div
        id="main-page"
        ref={workspace}
        data-compact={compact}
        className="flex h-dvh w-full bg-nb-bg"
      >
        <CurrentDocInitializer />
        <DocumentationInitializer />
        <OnboardingInitializer />
        <TourUiStateBridge />
        <TourGuideOverlay />
        <div
          id="workspace-layout"
          className="relative flex h-full min-h-0 w-full"
          onKeyDown={(event) => {
            if (
              compact &&
              activePanel &&
              event.key === 'Escape' &&
              !event.defaultPrevented
            ) {
              dismissDrawer()
            }
          }}
        >
          <div
            id="toolbar-column"
            ref={toolbar}
            inert={compact && sidePanelVisible}
            className="flex h-full flex-col bg-nb-surface border-r border-nb-border"
            style={{ width: compact ? '100%' : TOOLBAR_WIDTH }}
          >
            <SidePanelToolbar />
          </div>
          {compact && sidePanelVisible && (
            <button
              type="button"
              aria-label="Dismiss navigation"
              tabIndex={-1}
              className="absolute inset-0 z-30 bg-slate-900/25"
              onClick={dismissDrawer}
            />
          )}
          <div
            id="sidepanel-column"
            role={compact && sidePanelVisible ? 'dialog' : undefined}
            aria-modal={compact && sidePanelVisible ? true : undefined}
            aria-label={compact && sidePanelVisible ? 'Navigation' : undefined}
            inert={!sidePanelVisible}
            className={`h-full transition-[width] duration-200 ease-in-out overflow-hidden bg-nb-surface ${
              sidePanelVisible ? 'border-r border-nb-border' : ''
            }`}
            style={{
              width: sidePanelVisible ? SIDE_PANEL_WIDTH : 0,
            }}
          >
            {compact && sidePanelVisible && (
              <button
                type="button"
                autoFocus
                className="min-h-11 w-full shrink-0 border-b border-nb-border px-4 text-left text-sm font-bold text-nb-text"
                onClick={dismissDrawer}
              >
                ← Back to workspace
              </button>
            )}
            <SidePanelContent reportNavigation={collection} />
          </div>
          <div
            id="content-area"
            inert={compact && sidePanelVisible}
            className={`flex h-full flex-1 min-w-0 flex-col ${
              sidePanelVisible ? 'py-2 pr-2 pl-0' : 'p-2'
            }`}
          >
            {!isDriveSyncStatusUri(getCurrentDoc()) && (
              <StorageRecoveryBanner location="notebook" />
            )}
            <div
              id="notebook-pane"
              inert={restarting}
              className="flex-1 min-h-0 overflow-hidden rounded-nb-md border border-nb-border-strong bg-white"
            >
              {/* Keep notebook tabs mounted while previewing a native report. */}
              <div
                id="workspace-actions"
                className={
                  collection.nativeReport || collection.showCollectionScreen
                    ? 'hidden'
                    : 'h-full'
                }
              >
                <Actions />
              </div>
              {collection.showCollectionScreen && (
                <DriveReportLinkStatus collection={collection} />
              )}
              {collection.nativeReport && (
                <GoogleReportPreview
                  key={JSON.stringify([
                    collection.identity,
                    collection.nativeReport.uri,
                  ])}
                  drive={collection.drive}
                  report={collection.nativeReport}
                  onClose={collection.leaveReport}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </CommentsPanelProvider>
  )
}
