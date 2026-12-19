import { useCallback, useEffect, useSyncExternalStore } from "react";

import { getAppConsoleData } from "./appConsoleController";
import type { AppConsoleSnapshot } from "./AppConsoleData";

export function useAppConsoleSnapshot(visible: boolean): AppConsoleSnapshot {
  const appConsoleData = getAppConsoleData();

  useEffect(() => {
    if (visible) void appConsoleData.showHistory();
  }, [appConsoleData, visible]);

  // Tab panels stay mounted while hidden. Stop observing live output until
  // the panel becomes visible again.
  const subscribe = useCallback(
    (listener: () => void) =>
      visible ? appConsoleData.subscribe(listener) : () => {},
    [appConsoleData, visible]
  );

  return useSyncExternalStore(
    subscribe,
    () => appConsoleData.getSnapshot(),
    () => appConsoleData.getSnapshot()
  );
}
