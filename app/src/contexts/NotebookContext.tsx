import {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import { type NotebookData, type NotebookSnapshot } from "../lib/notebookData";
import {
  getNotebookDataController,
  type OpenNotebookOptions,
  type OpenNotebookEntry,
  type OpenNotebookResult,
} from "../lib/notebookDataController";
import { appLogger } from "../lib/logging/runtime";
import { appState } from "../lib/runtime/AppState";
import { isNotebookDocumentUri } from "../lib/workspaceDocuments/workspaceDocumentTypes";
import { prepareRelease } from '../releases/prepare';
import { prepareTabReload } from '../releases/prepareTabReload';
import { useCurrentDoc } from "./CurrentDocContext";
import { useNotebookStore } from "./NotebookStoreContext";

type NotebookContextValue = {
  getNotebookData: (uri: string) => NotebookData | undefined;
  openNotebook: (
    uri: string,
    options?: OpenNotebookOptions,
  ) => Promise<OpenNotebookResult>;
  getOpenNotebooks: () => OpenNotebookEntry[];
  useNotebookSnapshot: (uri: string) => NotebookSnapshot | null;
  useNotebookList: () => OpenNotebookEntry[];
  requestWriteAccess: (uri: string) => Promise<OpenNotebookResult>;
  refreshNotebook: (uri: string) => Promise<void>;
  refreshReadOnlyNotebook: (uri: string) => Promise<void>;
  removeNotebook: (uri: string) => string | null;
};

const NotebookContext = createContext<NotebookContextValue | undefined>(
  undefined,
);

export function useNotebookContext() {
  const ctx = useContext(NotebookContext);
  if (!ctx) {
    throw new Error(
      "useNotebookContext must be used within a NotebookProvider",
    );
  }
  return ctx;
}

export function NotebookProvider({ children }: { children: ReactNode }) {
  const { store } = useNotebookStore();
  const { getCurrentDoc, setCurrentDoc } = useCurrentDoc();
  const controller = getNotebookDataController();
  const restoredCurrentDocRef = useRef(false);

  useEffect(() => {
    controller.configureStores({ localNotebooks: store });
  }, [controller, store]);

  // Publish preparation only after the storage handshake and model restoration.
  // Failed notebook loads remain visible and do not mark the build healthy.
  useEffect(() => {
    if (!store || !window.runmeRelease) return;
    const runtime = window.runmeRelease;
    let disposed = false;
    const check = () => {
      if (disposed) return;
      const entries = controller.getOpenNotebooks();
      if (entries.some(entry => entry.state === 'loading' || entry.state === 'resolving')) return;
      runtime.prepare = prepareRelease;
      runtime.prepareReload = prepareTabReload;
      if (entries.every(entry => entry.state === 'loaded' || entry.state === 'blocked')) {
        runtime.ready?.();
      }
    };
    let unsubscribe: (() => void) | undefined;
    void store.ready.then(() => {
      if (disposed) return;
      unsubscribe = controller.subscribe(check);
      check();
    }).catch(error => appLogger.warn('Release startup did not become healthy', {
      attrs: { scope: 'release.startup', error: String(error) },
    }));
    return () => { disposed = true; unsubscribe?.(); delete runtime.prepare; delete runtime.prepareReload; };
  }, [controller, store]);

  const getNotebookData = useCallback(
    (uri: string) => controller.getNotebookData(uri),
    [controller],
  );

  const openNotebook = useCallback(
    (uri: string, options?: OpenNotebookOptions) =>
      controller.openNotebook(uri, options),
    [controller],
  );

  const getOpenNotebooks = useCallback(
    () => controller.getOpenNotebooks(),
    [controller],
  );

  const removeNotebook = useCallback(
    (uri: string) => controller.closeNotebook(uri),
    [controller],
  );

  const requestWriteAccess = useCallback(
    (uri: string) => controller.requestWriteAccess(uri),
    [controller],
  );

  const refreshNotebook = useCallback(
    (uri: string) => controller.refreshNotebook(uri),
    [controller],
  );

  const refreshReadOnlyNotebook = useCallback(
    (uri: string) => controller.refreshReadOnlyNotebook(uri),
    [controller],
  );

  const useNotebookSnapshot = useCallback(
    (uri: string) => {
      const subscribe = useCallback(
        (listener: () => void) => controller.subscribe(listener),
        [controller],
      );
      const getSnapshot = useCallback(
        () => (uri ? controller.getNotebookSnapshot(uri) : null),
        [controller, uri],
      );
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    },
    [controller],
  );

  const useNotebookList = useCallback(() => {
    const subscribe = useCallback(
      (listener: () => void) => controller.subscribe(listener),
      [controller],
    );
    const getSnapshot = useCallback(
      () => controller.getSnapshot().openNotebooks,
      [controller],
    );
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  }, [controller]);

  const openAndSelectNotebook = useCallback(
    async (uri: string, options?: OpenNotebookOptions) => {
      const result = await controller.openNotebook(uri, options);
      setCurrentDoc(result.localUri);
      return result;
    },
    [controller, setCurrentDoc],
  );

  useEffect(() => {
    appState.setOpenNotebookHandler(async (uri: string) => {
      await openAndSelectNotebook(uri);
    });
    appState.setLoadNotebookHandler(async (uri: string) => {
      const result = await controller.openNotebook(uri);
      return result.localUri;
    });
    appState.setFocusNotebookHandler(async (uri: string) => {
      const localUri = uri.trim();
      if (
        !controller.getOpenNotebooks().some((item) => item.uri === localUri)
      ) {
        throw new Error(
          `Notebook ${localUri} is not open. Call notebooks.open(reference) before notebooks.focus(reference).`,
        );
      }
      setCurrentDoc(localUri);
    });
    return () => {
      appState.setOpenNotebookHandler(null);
      appState.setLoadNotebookHandler(null);
      appState.setFocusNotebookHandler(null);
    };
  }, [controller, openAndSelectNotebook, setCurrentDoc]);

  useEffect(() => {
    const openNotebooks = controller.getOpenNotebooks();
    const currentDoc = getCurrentDoc();
    if (!currentDoc && openNotebooks.length > 0) {
      setCurrentDoc(openNotebooks[0]?.uri ?? null);
      return;
    }
    if (
      currentDoc &&
      isNotebookDocumentUri(currentDoc) &&
      !restoredCurrentDocRef.current &&
      openNotebooks.length === 0
    ) {
      restoredCurrentDocRef.current = true;
      void controller.openNotebook(currentDoc).catch((error) => {
        appLogger.error("Failed to restore selected notebook", {
          attrs: { scope: "notebook-session", error },
        });
      });
    }
  }, [controller, getCurrentDoc, setCurrentDoc, store]);

  const value = useMemo<NotebookContextValue>(
    () => ({
      getNotebookData,
      openNotebook,
      getOpenNotebooks,
      useNotebookSnapshot,
      useNotebookList,
      requestWriteAccess,
      refreshNotebook,
      refreshReadOnlyNotebook,
      removeNotebook,
    }),
    [
      getNotebookData,
      getOpenNotebooks,
      openNotebook,
      refreshNotebook,
      refreshReadOnlyNotebook,
      removeNotebook,
      requestWriteAccess,
      useNotebookList,
      useNotebookSnapshot,
    ],
  );

  return (
    <NotebookContext.Provider value={value}>
      {children}
    </NotebookContext.Provider>
  );
}
