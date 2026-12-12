import { bindFeedNavigation } from '../lib/agentFeed/controls';
import {
  createContext,
  ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import { type PanelKey, tourUiController } from "../lib/tourUiController";

export type { PanelKey } from "../lib/tourUiController";

export type AgentFeedView = "feed" | "settings";

interface SidePanelContextValue {
  agentFeedView: AgentFeedView;
  setAgentFeedView: (view: AgentFeedView) => void;
  activePanel: PanelKey;
  togglePanel: (panel: Exclude<PanelKey, null>) => void;
  setPanel: (panel: PanelKey) => void;
}

const SidePanelContext = createContext<SidePanelContextValue | undefined>(
  undefined,
);

export function SidePanelProvider({ children }: { children: ReactNode }) {
  // The rail chooses the view even before the workspace tab mounts. Keep its reader mounted across view changes.
  const [agentFeedView, setAgentFeedView] = useState<AgentFeedView>("feed");
  useLayoutEffect(() => bindFeedNavigation(view => {
    setAgentFeedView(view);
    tourUiController.setActivePanel('agent-feed');
  }), []);
  const activePanel = useSyncExternalStore(
    tourUiController.subscribe,
    () => tourUiController.getSnapshot().activePanel,
    () => tourUiController.getSnapshot().activePanel,
  );

  const value = useMemo(
    () => ({
      activePanel,
      agentFeedView,
      setAgentFeedView,
      togglePanel: tourUiController.toggleActivePanel,
      setPanel: tourUiController.setActivePanel,
    }),
    [activePanel, agentFeedView],
  );

  return (
    <SidePanelContext.Provider value={value}>
      {children}
    </SidePanelContext.Provider>
  );
}

export function useSidePanel() {
  const ctx = useContext(SidePanelContext);
  if (!ctx) {
    throw new Error("useSidePanel must be used within a SidePanelProvider");
  }
  return ctx;
}
