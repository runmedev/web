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
import { useEffect, useSyncExternalStore } from 'react'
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
  const { activePanel } = useSidePanel()
  const sidePanelVisible = Boolean(activePanel)

  return (
    <CommentsPanelProvider>
      <div id="main-page" className="flex h-screen w-screen bg-nb-bg">
        <CurrentDocInitializer />
        <DocumentationInitializer />
        <OnboardingInitializer />
        <TourUiStateBridge />
        <TourGuideOverlay />
        <div className="flex h-full min-h-0 w-full">
          <div
            id="toolbar-column"
            className="flex h-full flex-col bg-nb-surface border-r border-nb-border"
            style={{ width: TOOLBAR_WIDTH }}
          >
            <SidePanelToolbar />
          </div>
          <div
            id="sidepanel-column"
            className={`h-full transition-[width] duration-200 ease-in-out overflow-hidden bg-nb-surface ${
              sidePanelVisible ? 'border-r border-nb-border' : ''
            }`}
            style={{
              width: sidePanelVisible ? SIDE_PANEL_WIDTH : 0,
            }}
          >
            <SidePanelContent reportNavigation={collection} />
          </div>
          <div
            id="content-area"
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
