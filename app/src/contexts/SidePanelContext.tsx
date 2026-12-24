import {
  createContext,
  ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from 'react'

import { useCompactLayout } from '../lib/compactLayout'
import { type PanelKey, tourUiController } from '../lib/tourUiController'

export type { PanelKey } from '../lib/tourUiController'

interface SidePanelContextValue {
  compact: boolean
  activePanel: PanelKey
  togglePanel: (panel: Exclude<PanelKey, null>) => void
  setPanel: (panel: PanelKey) => void
}

const SidePanelContext = createContext<SidePanelContextValue | undefined>(
  undefined
)

export function SidePanelProvider({ children }: { children: ReactNode }) {
  const compact = useCompactLayout()
  // Publish the layout and selection together. If the toolbar saw a new
  // breakpoint with the previous desktop panel, it would open a modal and
  // steal focus from the editor for one frame.
  const activePanel = useSyncExternalStore(
    tourUiController.subscribe,
    () => tourUiController.getPanelForLayout(compact),
    () => tourUiController.getPanelForLayout(false)
  )
  useLayoutEffect(() => tourUiController.syncLayout(compact), [compact])

  const value = useMemo(
    () => ({
      compact,
      activePanel,
      togglePanel: tourUiController.toggleActivePanel,
      setPanel: tourUiController.setActivePanel,
    }),
    [compact, activePanel]
  )

  return (
    <SidePanelContext.Provider value={value}>
      {children}
    </SidePanelContext.Provider>
  )
}

export function useSidePanel() {
  const ctx = useContext(SidePanelContext)
  if (!ctx) {
    throw new Error('useSidePanel must be used within a SidePanelProvider')
  }
  return ctx
}
