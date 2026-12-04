import Actions from '../Actions/Actions'
import {
  DriveCollectionsPanel,
  GoogleReportPreview,
} from '../DriveCollections/DriveCollections'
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
  const { autoOpenKey } = collection
  useEffect(() => {
    if (autoOpenKey) setPanel('collections')
  }, [autoOpenKey, setPanel])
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
            <SidePanelContent
              collections={<DriveCollectionsPanel collection={collection} />}
            />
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
                <p className="p-3 text-sm" role="status">
                  {collection.loading
                    ? 'Loading report…'
                    : 'No report is open.'}
                </p>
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
