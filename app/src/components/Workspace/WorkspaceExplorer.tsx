import { tourUiController } from "../../lib/tourUiController";
import { useCompactLayout } from "../../lib/compactLayout";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
} from "react";
import { ContextMenu } from "@radix-ui/themes";
import {
  getShowOnlyRunmeFiles,
  setShowOnlyRunmeFiles,
  subscribeToExplorerOptions,
} from "../../lib/explorerOptions";
import {
  Tree,
  type NodeApi,
  type NodeRendererProps,
  type TreeApi,
} from "react-arborist";
import { ChevronRightIcon, ChevronDownIcon } from "@heroicons/react/20/solid";
import { ArchiveBoxIcon, ArrowPathIcon, CloudArrowUpIcon, DocumentTextIcon, FolderIcon, FolderPlusIcon } from "@heroicons/react/24/outline";
import useResizeObserver from "use-resize-observer";

import { GoogleDrivePickerButton } from "./GoogleDrivePickerButton";
import {
  workspaceRowId,
  workspaceRows,
  type WorkspaceRow,
  type WorkspaceFolderCandidate,
} from "./workspaceTree";
import {
  projectWorkspaceCollections,
  type TreeNode,
  type TreeNodeType,
} from "./workspaceCollections";
import {
  buildCollectionLink,
  googleDocUrl,
  GOOGLE_DOC_MIME_TYPE,
  isCollectionReport,
  type CollectionSelector,
} from "../../lib/driveCollections";
import { setDriveCollection } from "../../lib/driveTransfer";
import { useWorkspace } from "../../contexts/WorkspaceContext";
import { useNotebookStore } from "../../contexts/NotebookStoreContext";
import { useFilesystemStore } from "../../contexts/FilesystemStoreContext";
import { explorerSync, syncExplorerFolder } from "../../lib/explorerSync";
import { buildListDriveRevisionsSnippet } from "../../lib/appConsole/snippets";
import { useAppConsoleRunner } from "../../lib/appConsole/useAppConsoleRunner";
import { appLogger } from "../../lib/logging/runtime";
import {
  type NotebookFileFormat,
  isLegacyNotebookFileName,
  isNotebookFileName,
  notebookFileExtension,
  runmeFileNameForLegacyNotebook,
  validateNotebookRenameFormat,
} from '../../lib/notebookFormat'
import {
  copyNotebookMarkdownLink,
  copyNotebookShareUrl,
} from "../../lib/shareLinks";
import { showToast } from "../../lib/toast";
import {
  type DriveCollectionMembership,
  NotebookStoreItem,
  NotebookStoreItemType,
} from "../../storage/notebook";
import {
  FilesystemEntryAlreadyExistsError,
  parseFsUri,
  isFileSystemAccessSupported,
} from "../../storage/fs";
import {
  DriveCreateNotCommittedError,
  fetchDriveItemWithParents,
  isDriveItemUri,
  parseDriveItem,
} from "../../storage/drive";
import { LOCAL_FOLDER_URI } from "../../storage/local";
import { useGoogleAuth } from "../../contexts/GoogleAuthContext";
import { useCurrentDoc } from "../../contexts/CurrentDocContext";
import { useNotebookContext } from "../../contexts/NotebookContext";
import { useWorkspaceDocumentContext } from "../../contexts/WorkspaceDocumentContext";
import { driveLinkCoordinator } from "../../lib/driveLinkCoordinator";
import { openNotebookUpstreamDiff } from "../../lib/notebookDiff/conflict";
import { appState } from "../../lib/runtime/AppState";
import {
  getOnboardingState,
  markOnboardingNotebookCreated,
  updateOnboardingNotebookMetadata,
} from "../../lib/onboarding";
import {
  EXCALIDRAW_MIME_TYPE,
  createInitialExcalidrawDocumentJson,
  isExcalidrawFileName,
  isExcalidrawDocumentMetadata,
} from "../../storage/excalidraw";

interface ContextMenuState {
  rowId: string;
  parentRowId: string;
  uri: string;
  name: string;
  type: TreeNodeType;
  remoteUri?: string;
  parentUri?: string;
  mimeType?: string;
  collection?: CollectionSelector;
  collectionLabel?: string;
  position: { x: number; y: number };
}

export type WorkspaceReportNavigation = {
  openGoogleDoc: (uri: string) => void;
  leaveReport: () => void;
};

function createPlaceholderNode(uri: string, label: string): TreeNode {
  return {
    uri,
    name: label,
    type: "placeholder",
  };
}

function driveCreateErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof FilesystemEntryAlreadyExistsError) {
    return error.message
  }
  return error instanceof DriveCreateNotCommittedError
    ? error.message
    : fallback;
}

function isDriveAuthorizationMessage(message: string): boolean {
  return [
    'Google Drive authorization is required',
    'Google Drive service-account authorization is required',
    'Google service-account authorization opened in a new tab',
    'Redirecting to Google OAuth for Drive authorization',
  ].some((prefix) => message.startsWith(prefix))
}

/** Preserve conversion failures that tell the user how to unblock the action. */
function legacyConversionErrorMessage(error: unknown): string {
  const fallback =
    'Unable to save this notebook as a .runme file. Please try again.'
  const storageMessage = driveCreateErrorMessage(error, fallback)
  if (storageMessage !== fallback) {
    return storageMessage
  }
  const message = error instanceof Error ? error.message.trim() : ''
  if (isDriveAuthorizationMessage(message)) {
    return `${message} Complete Google Drive authorization, then retry the conversion.`
  }
  const actionablePrefixes = [
    'Resolve the sync conflict before converting',
    'Legacy .json file is not a Runme notebook',
    'Invalid Jupyter notebook JSON',
    'Unsupported Jupyter ',
    'Jupyter ',
  ]
  return actionablePrefixes.some((prefix) => message.startsWith(prefix))
    ? message
    : fallback
}

/**
 * Preserves actionable authorization and filename-validation errors while
 * hiding unexpected storage failures behind a stable user-facing fallback.
 * The recognized prefixes mirror upstream error contracts, so wording changes
 * there must update this mapping and its tests together.
 */
function renameErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  if (isDriveAuthorizationMessage(message)) {
    return `${message} Complete Google Drive authorization, then retry the rename.`;
  }
  if (
    message.startsWith("Changing notebook formats by rename") ||
    message.startsWith("Unsupported notebook file extension") ||
    message.startsWith("Google Drive returned success without applying")
  ) {
    return message;
  }
  return "Unable to rename item. Please try again.";
}

function createFolderNode(
  uri: string,
  name: string,
  options?: { remoteUri?: string; parentUri?: string },
): TreeNode {
  return {
    uri,
    name,
    type: NotebookStoreItemType.Folder,
    remoteUri: options?.remoteUri,
    parentUri: options?.parentUri,
    // Loading file contents is a place holder that shouldn't really show up.
    // If the tree is created with openByDefault false then expandable items are collapsed.
    // However, I think we need at least one child in order to get the expand/collapse icon.
    // When the folder is expanded we will fetch the actual children.
    children: [createPlaceholderNode(uri, "Loading file contents...")],
  };
}

function createFileNode(
  item: NotebookStoreItem,
  options?: { parentUri?: string },
): TreeNode {
  return {
    uri: item.uri,
    name: item.name,
    type: NotebookStoreItemType.File,
    remoteUri: item.remoteUri,
    mimeType: item.mimeType,
    parentUri: options?.parentUri,
  };
}

function isVisibleDocumentFile(name: string): boolean {
  return isNotebookFileName(name) || isExcalidrawFileName(name)
}

function isConvertibleLegacyNotebookFileName(name: string): boolean {
  if (!isLegacyNotebookFileName(name) || isExcalidrawFileName(name)) {
    return false
  }
  try {
    runmeFileNameForLegacyNotebook(name)
    return true
  } catch {
    return false
  }
}

/**
 * Record that a workspace root outlived its separately persisted local
 * metadata. The local URI is opaque and safe to include in diagnostics.
 */
function logMissingWorkspaceMetadata(uri: string): void {
  appLogger.error("Retaining workspace entry with missing local metadata", {
    attrs: {
      scope: "storage.workspace",
      code: "WORKSPACE_LOCAL_METADATA_MISSING",
      uri,
    },
  });
}

function isMovableDriveNode(data: TreeNode): boolean {
  return (
    Boolean(data.remoteUri) &&
    Boolean(data.parentUri) &&
    (data.type === NotebookStoreItemType.File ||
      data.type === NotebookStoreItemType.Folder)
  )
}

function setChildrenForFolder(
  nodes: TreeNode[],
  folderUri: string,
  children: TreeNode[],
  childCollections?: Record<string, DriveCollectionMembership>,
): TreeNode[] {
  let changed = false;
  const next = nodes.map((node) => {
    if (node.uri === folderUri) {
      changed = true;
      if (!childCollections) return { ...node, children };
      // A parent refresh replaces its direct children. Retain the already
      // loaded listing for folders with the same URI in the new result.
      const previousFolders = new Map(
        node.children?.filter((child) => child.type === NotebookStoreItemType.Folder)
          .map((child) => [child.uri, child]),
      );
      return {
        ...node,
        childCollections,
        children: children.map((child) => {
          const previous = previousFolders.get(child.uri);
          return previous && child.type === NotebookStoreItemType.Folder
            ? { ...child, children: previous.children, childCollections: previous.childCollections }
            : child;
        }),
      };
    }
    if (node.children?.length) {
      const updated = setChildrenForFolder(node.children, folderUri, children, childCollections);
      if (updated !== node.children) {
        changed = true;
        return { ...node, children: updated };
      }
    }
    return node;
  });
  return changed ? next : nodes;
}

function upsertChildForFolder(
  nodes: TreeNode[],
  folderUri: string,
  child: TreeNode,
): TreeNode[] {
  let changed = false;
  const next = nodes.map((node) => {
    if (node.uri === folderUri) {
      const children = (node.children ?? []).filter(
        (candidate) => candidate.type !== "placeholder" && candidate.uri !== child.uri,
      );
      changed = true;
      return { ...node, children: [...children, child] };
    }
    if (node.children?.length) {
      const updated = upsertChildForFolder(node.children, folderUri, child);
      if (updated !== node.children) {
        changed = true;
        return { ...node, children: updated };
      }
    }
    return node;
  });
  return changed ? next : nodes;
}

function mergeLoadedChildrenWithAdditions(
  loadedChildren: TreeNode[],
  addedChildren: TreeNode[],
): TreeNode[] {
  let merged = [...loadedChildren];
  for (const child of addedChildren) {
    merged = merged.filter(
      (candidate) =>
        candidate.type !== "placeholder" && candidate.uri !== child.uri,
    );
    merged.push(child);
  }
  return merged;
}

function updateNodeMetadata(
  nodes: TreeNode[],
  targetUri: string,
  updates: Partial<Pick<TreeNode, "name" | "remoteUri">>,
): TreeNode[] {
  let changed = false;
  const next = nodes.map((node) => {
    let current = node;
    if (node.uri === targetUri && node.type !== "placeholder") {
      changed = true;
      current = { ...node, ...updates };
    }
    if (node.children?.length) {
      const updatedChildren = updateNodeMetadata(
        node.children,
        targetUri,
        updates,
      );
      if (updatedChildren !== node.children) {
        changed = true;
        current = { ...current, children: updatedChildren };
      }
    }
    return current;
  });
  return changed ? next : nodes;
}

const CONTEXT_MENU_VIEWPORT_PADDING = 8;
const CONTEXT_MENU_WIDTH = 220;
const DEFAULT_DRIVE_FOLDER_NAME = "New Folder";

function EditableTreeNode({
  node,
  style,
}: {
  node: NodeApi<WorkspaceRow<TreeNode>>;
  style: CSSProperties;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div
      style={style}
      className="flex h-full items-center gap-2 overflow-hidden px-2 text-sm"
      onContextMenu={(event) => event.preventDefault()}
    >
      <input
        ref={inputRef}
        defaultValue={node.data.name}
        className="w-full rounded-nb-xs border border-nb-border-strong bg-nb-surface px-2 py-1 text-sm outline-none focus:border-nb-accent focus:ring-1 focus:ring-nb-accent-soft"
        onBlur={() => node.reset()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            node.reset();
          }
          if (event.key === "Enter") {
            const value = inputRef.current?.value ?? "";
            node.submit(value);
          }
        }}
      />
    </div>
  );
}

// WorkspaceExplorer provides an explorer panel that shows all the open folders/files
// in the workspace.
// In addition to viewing Google Drive folders it also supports "local://" URIs
// which are stored in the browser's IndexedDB.
export function WorkspaceExplorer({
  reportNavigation,
}: {
  reportNavigation?: WorkspaceReportNavigation;
} = {}) {
  const { getItems, addItem, removeItem, persistenceError } = useWorkspace();
  const { store } = useNotebookStore();
  const { fsStore } = useFilesystemStore();
  const compact = useCompactLayout();
  const { getCurrentDoc, setCurrentDoc } = useCurrentDoc();
  const { openNotebook } = useNotebookContext();
  const { showDocument } = useWorkspaceDocumentContext();
  const { createAndRun } = useAppConsoleRunner();
  const currentDoc = getCurrentDoc();
  const { ensureAccessToken } = useGoogleAuth();
  const handledDocRef = useRef<string | null>(null);
  const folderMutationVersionsRef = useRef(new Map<string, number>());
  const folderAddedChildrenRef = useRef(
    new Map<string, Map<string, { version: number; node: TreeNode }>>(),
  );
  const folderRemovedChildrenRef = useRef(
    new Map<string, Map<string, number>>(),
  );

  const recordFolderChildAddition = useCallback(
    (folderUri: string, child: TreeNode) => {
      const versions = folderMutationVersionsRef.current;
      const version = (versions.get(folderUri) ?? 0) + 1;
      versions.set(folderUri, version);
      const additions = folderAddedChildrenRef.current;
      const children = additions.get(folderUri) ?? new Map();
      children.set(child.uri, { version, node: child });
      additions.set(folderUri, children);
      folderRemovedChildrenRef.current.get(folderUri)?.delete(child.uri);
    },
    [],
  );

  const recordFolderChildRemoval = useCallback(
    (folderUri: string, childUri: string) => {
      const versions = folderMutationVersionsRef.current;
      const version = (versions.get(folderUri) ?? 0) + 1;
      versions.set(folderUri, version);
      const removals = folderRemovedChildrenRef.current;
      const children = removals.get(folderUri) ?? new Map<string, number>();
      children.set(childUri, version);
      removals.set(folderUri, children);
      folderAddedChildrenRef.current.get(folderUri)?.delete(childUri);
    },
    [],
  );

  const treeRef = useRef<TreeApi<WorkspaceRow<TreeNode>> | undefined>(undefined);
  const { ref: containerRef, width = 0, height = 0 } = useResizeObserver<HTMLDivElement>();

  const [treeNodes, setTreeNodes] = useState<TreeNode[]>([]);
  const showOnlyRunmeFiles = useSyncExternalStore(
    subscribeToExplorerOptions,
    getShowOnlyRunmeFiles,
    () => true,
  );
  // The scheduler reads current tree state through refs without restarting its timer.
  const rows = useMemo(
    () => workspaceRows(projectWorkspaceCollections(treeNodes, showOnlyRunmeFiles)),
    [treeNodes, showOnlyRunmeFiles],
  );
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const listingRequests = useRef(new Map<string, number>());
  const syncing = useSyncExternalStore(explorerSync.subscribe, explorerSync.getSnapshot);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [labelDraft, setLabelDraft] = useState<{ uri: string; folderUri: string; name: string; value: string } | null>(null);
  const [savingLabel, setSavingLabel] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingEdit, setPendingEdit] = useState<string | { uri: string } | null>(null);

  const workspaceUris = useMemo(() => getItems(), [getItems]);
  // Menu actions and wrapped labels determine its height. Measure the rendered
  // menu before paint instead of keeping an estimated item count in sync. Only
  // coordinates are updated here; React continues to own the menu's contents.
  useLayoutEffect(() => {
    const element = contextMenuRef.current;
    if (!contextMenu || !element) return;

    const updatePosition = () => {
      const { width, height } = element.getBoundingClientRect();
      const padding = CONTEXT_MENU_VIEWPORT_PADDING;
      element.style.left = `${Math.max(
        padding,
        Math.min(contextMenu.position.x, window.innerWidth - width - padding),
      )}px`;
      element.style.top = `${Math.max(
        padding,
        Math.min(contextMenu.position.y, window.innerHeight - height - padding),
      )}px`;
    };

    updatePosition();
    // Reposition when the viewport, labels, or fonts change while it is open.
    const observer = new ResizeObserver(updatePosition);
    observer.observe(element);
    window.addEventListener("resize", updatePosition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updatePosition);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!store) {
      setTreeNodes([]);
      return;
    }

    let cancelled = false;
    (async () => {
      const folderCandidates: WorkspaceFolderCandidate[] = [];
      for (const uri of new Set(workspaceUris)) {
        if (cancelled) {
          return;
        }

        // Older profiles can still have the former browser-only root in their saved list.
        if (uri === LOCAL_FOLDER_URI) continue;

        if (uri.startsWith("fs://")) continue; // Migrated by NotebookStoreInitializer.

        const localUri = uri;
        if (!uri.startsWith("local://")) {
          if (isDriveItemUri(uri)) {
            // Route remote Drive normalization through the coordinator so startup
            // processing remains non-interactive and auth prompts stay user-initiated.
            void driveLinkCoordinator.enqueue(uri, "manual");
          } else {
            appLogger.warn("Removing unsupported workspace entry", {
              attrs: {
                scope: "storage.workspace",
                uri,
              },
            });
            removeItem(uri);
          }
          continue;
        }

        let metadata = await store.getMetadata(localUri);
        if (!metadata) {
          // Workspace roots and local notebook metadata are persisted separately.
          // Missing metadata is not proof that the user removed the folder.
          // Hide the unresolved root for now, but retain its saved reference so
          // a later successful read can restore it.
          logMissingWorkspaceMetadata(localUri);
          continue;
        }
        if (metadata.remoteUri && metadata.name === "Drive") {
          try {
            await store.updateFolder(metadata.remoteUri);
            const refreshedMetadata = await store.getMetadata(localUri);
            if (!refreshedMetadata) {
              logMissingWorkspaceMetadata(localUri);
              continue;
            }
            metadata = refreshedMetadata;
          } catch (error) {
            console.error("Failed to refresh Drive folder name", error);
          }
        }
        const name = metadata.name;
        const type = metadata.type;
        if (type !== NotebookStoreItemType.Folder) {
          continue;
        }
        folderCandidates.push({
          uri: localUri,
          name,
          remoteUri: metadata?.remoteUri,
        });
      }

      const folderNodes = folderCandidates.map((folder) =>
        createFolderNode(folder.uri, folder.name, {
          remoteUri: folder.remoteUri,
        }),
      );

      if (cancelled) {
        return;
      }

      setTreeNodes(folderNodes);
    })().catch((error) => {
      console.error("Failed to load workspace metadata", error);
    });

    return () => {
      cancelled = true;
    };
  }, [addItem, removeItem, store, workspaceUris]);

  useEffect(() => {
    // Coordinate with the global current-doc context. Whenever a Drive-backed
    // document becomes active, ensure the required folder hierarchy is present
    // in the workspace before loading the notebook contents.
    if (!currentDoc || currentDoc === handledDocRef.current) {
      return;
    }

    if (currentDoc.startsWith("local://")) {
      handledDocRef.current = currentDoc;
      return;
    }

    if (currentDoc.startsWith("fs://")) {
      handledDocRef.current = currentDoc;
      return;
    }

    if (!store) {
      return;
    }

    if (!isDriveItemUri(currentDoc)) {
      handledDocRef.current = currentDoc;
      return;
    }

    let parsed = null;
    try {
      parsed = parseDriveItem(currentDoc);
    } catch (error) {
      console.error("Invalid Google Drive URI", error);
    }

    if (!parsed || parsed.type !== NotebookStoreItemType.File) {
      handledDocRef.current = currentDoc;
      return;
    }

    void (async () => {
      try {
        let workspaceItems = [...workspaceUris];
        let targetItemUri = workspaceItems.find((entry) => entry === currentDoc);
        let targetItem: NotebookStoreItem | null = null;

        if (!targetItemUri) {
          const { item, parents } = await fetchDriveItemWithParents(
            currentDoc,
            ensureAccessToken,
          );

          for (const parent of parents) {
            if (parent.type !== NotebookStoreItemType.Folder) {
              continue;
            }
            const localParentUri = await store.updateFolder(
              parent.uri,
              parent.name,
            );
            if (!workspaceItems.includes(localParentUri)) {
              addItem(localParentUri);
              workspaceItems = [...workspaceItems, localParentUri];
            }
          }

          const localFileUri = await store.addFile(item.uri, item.name, {
            mimeType: item.mimeType,
          });
          if (!workspaceItems.includes(localFileUri)) {
            addItem(localFileUri);
            workspaceItems = [...workspaceItems, localFileUri];
          }

          targetItemUri = localFileUri;
        }

        if (!targetItemUri) {
          throw new Error("Unable to resolve notebook workspace item");
        }

        targetItem =
          (await store.getMetadata(targetItemUri)) ??
          ({
            uri: targetItemUri,
            name: targetItemUri,
            type: NotebookStoreItemType.File,
            children: [],
            parents: [],
            remoteUri: undefined,
          } as NotebookStoreItem);

        const result = await openNotebook(targetItem.uri, {
          name: targetItem.name,
        });
        showDocument(result.localUri, {
          title: result.entry.name,
        });
        setCurrentDoc(result.localUri);
        handledDocRef.current = result.localUri;
      } catch (error) {
        console.error("Failed to load notebook from URL", error);
        setCurrentDoc(null);
        handledDocRef.current = currentDoc;
      }
    })();
  }, [
    addItem,
    currentDoc,
    ensureAccessToken,
    openNotebook,
    setCurrentDoc,
    showDocument,
    store,
    workspaceUris,
  ]);

  useEffect(() => {
    if (!pendingEdit) {
      return;
    }
    const tree = treeRef.current;
    if (!tree) {
      return;
    }
    const node = typeof pendingEdit === "string"
      ? tree.get(pendingEdit)
      : tree.visibleNodes.find((row) =>
          row.data.type !== "placeholder" && row.data.uri === pendingEdit.uri
        );
    if (!node) {
      return;
    }
    node.openParents();
    node.parent?.open();
    void tree.edit(node.id).finally(() => {
      setPendingEdit(null);
    });
  }, [pendingEdit, treeNodes]);

  useEffect(() => {
    if (!store || typeof window === "undefined") {
      return;
    }

    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<{ uri?: string; parentUri?: string }>
      ).detail;
      if (!detail?.uri) {
        return;
      }
      const eventUri = detail.uri;
      const parentUri = detail.parentUri;

      void (async () => {
        try {
          const metadata = await store.getMetadata(eventUri);
          if (!metadata) {
            return;
          }
          if (parentUri) {
            recordFolderChildAddition(
              parentUri,
              createFileNode(metadata, { parentUri }),
            );
          }
          setTreeNodes((prev) => {
            const updated = updateNodeMetadata(prev, eventUri, {
              name: metadata.name,
              remoteUri: metadata.remoteUri,
            });
            return parentUri
              ? upsertChildForFolder(
                  updated,
                  parentUri,
                  createFileNode(metadata, { parentUri }),
                )
              : updated;
          });
          if (getOnboardingState().recentNotebook?.uri === metadata.uri) {
            updateOnboardingNotebookMetadata({
              uri: metadata.uri,
              name: metadata.name,
              remoteUri: metadata.remoteUri,
            });
          }
        } catch (error) {
          console.error("Failed to refresh notebook metadata", error);
        }
      })();
    };

    window.addEventListener("local-notebook-updated", handler as EventListener);
    return () => {
      window.removeEventListener(
        "local-notebook-updated",
        handler as EventListener,
      );
    };
  }, [recordFolderChildAddition, store]);

  const fetchChildren = useCallback(
    async (
      uri: string,
      quiet = false,
      mutationVersion = folderMutationVersionsRef.current.get(uri) ?? 0,
    ) => {
      const request = (listingRequests.current.get(uri) ?? 0) + 1;
      listingRequests.current.set(uri, request);
      if (!store) {
        return;
      }

      if (!quiet) setTreeNodes((prev) =>
        setChildrenForFolder(prev, uri, [
          createPlaceholderNode(uri, "Loading…"),
        ]),
      );

      try {
        const folderMetadata = await store.getMetadata(uri);
        if (!folderMetadata || folderMetadata.type !== NotebookStoreItemType.Folder) {
          throw new Error(`URI ${uri} is not a folder or metadata is missing.`);
        }

        const childNodes: TreeNode[] = [];
        for (const childUri of folderMetadata.children) {
          const childMetadata = await store.getMetadata(childUri);
          if (childMetadata?.type === NotebookStoreItemType.Folder) {
            childNodes.push(
              createFolderNode(childMetadata.uri, childMetadata.name, {
                remoteUri: childMetadata.remoteUri,
                parentUri: folderMetadata.uri,
              }),
            );
          } else if (childMetadata?.type === NotebookStoreItemType.File) {
            if (
              folderMetadata.remoteUri &&
              !isVisibleDocumentFile(childMetadata.name) &&
              !(childMetadata.mimeType === GOOGLE_DOC_MIME_TYPE &&
                folderMetadata.childCollections?.[childUri])
            ) {
              continue;
            }
            childNodes.push(
              createFileNode(childMetadata, { parentUri: folderMetadata.uri })
            )
          } else {
            childNodes.push(createPlaceholderNode(childUri, "Unknown item"));
          }
        }

        const childCollections = folderMetadata.childCollections ?? {};
        const nodes = childNodes.length
          ? childNodes
          : [createPlaceholderNode(uri, "Folder is empty")];

        if (listingRequests.current.get(uri) !== request) return;
        setTreeNodes((prev) =>
          (folderMutationVersionsRef.current.get(uri) ?? 0) === mutationVersion
            ? setChildrenForFolder(prev, uri, nodes, childCollections)
            : setChildrenForFolder(
                prev,
                uri,
                mergeLoadedChildrenWithAdditions(
                  nodes.filter((node) => {
                    const removedAt = folderRemovedChildrenRef.current
                      .get(uri)
                      ?.get(node.uri);
                    return removedAt === undefined || removedAt <= mutationVersion;
                  }),
                  Array.from(
                    folderAddedChildrenRef.current.get(uri)?.values() ?? [],
                  )
                    .filter((addition) => addition.version > mutationVersion)
                    .map((addition) => addition.node),
                ),
                childCollections,
              ),
        );
      } catch (error) {
        // Background failure leaves the last successful listing usable.
        if (quiet) throw error;
        if (listingRequests.current.get(uri) !== request) return;
        appLogger.warn("Failed to list notebook store items", {
          attrs: { scope: "storage.explorer", uri, error: String(error) },
        });
        if (
          (folderMutationVersionsRef.current.get(uri) ?? 0) !== mutationVersion
        ) {
          return;
        }
        setTreeNodes((prev) =>
          setChildrenForFolder(prev, uri, [
            createPlaceholderNode(uri, "Unable to load items"),
          ]),
        );
      }
    },
    [store],
  );

  const refreshFolder = useCallback(async (
    uri: string,
    mutationVersion = folderMutationVersionsRef.current.get(uri) ?? 0,
  ) => {
    if (!store) throw new Error("Notebook storage is not initialized.");
    // Protect local additions/removals made during the remote request too, not
    // just those made while reading the resulting local metadata.
    await syncExplorerFolder(uri, store, () => fetchChildren(uri, true, mutationVersion));
    const metadata = await store.getMetadata(uri);
    if (metadata) setTreeNodes((nodes) => updateNodeMetadata(nodes, uri, { name: metadata.name }));
  }, [store, fetchChildren]);
  const refreshFolderRef = useRef(refreshFolder);
  refreshFolderRef.current = refreshFolder;

  useEffect(() => {
    if (!store) return;
    return explorerSync.connect({
      folders: () => {
        const uris: string[] = [];
        const visit = (nodes: WorkspaceRow<TreeNode>[], roots = false) => {
          for (const node of nodes) {
            if (node.type !== NotebookStoreItemType.Folder) continue;
            if (roots || treeRef.current?.get(node.id)?.isOpen) uris.push(node.uri);
            if (treeRef.current?.get(node.id)?.isOpen) visit(node.children ?? []);
          }
        };
        visit(rowsRef.current, true);
        return uris;
      },
      refresh: (uri) => refreshFolderRef.current(uri),
    });
  }, [store]);

  /** Manual sync reports partial failures while the timer stays unobtrusive. */
  const handleSync = async () => {
    setErrorMessage(null);
    try {
      const result = await explorerSync.sync();
      if (result.failed.length) {
        setErrorMessage(`Could not sync ${result.failed.length} folder(s). Check your connection and folder access, then retry.`);
      } else {
        showToast({ message: "Folders synced", tone: "success" });
      }
    } catch {
      setErrorMessage("Unable to sync folders. Please try again.");
    }
  };

  /** Save through the same Drive property API used by publishing scripts. */
  async function handleSaveCollectionLabel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!labelDraft || savingLabel) return;
    setSavingLabel(true);
    setErrorMessage(null);
    try {
      await ensureAccessToken({ interactive: true });
      await setDriveCollection(labelDraft.uri, labelDraft.value);
      setLabelDraft(null);
      showToast({ message: "Collection label saved", tone: "success" });
      await refreshFolder(labelDraft.folderUri).catch(() => {
        setErrorMessage("Collection label saved. Sync folders to refresh Explorer.");
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error && (error.message === "The collection label is too long." || isDriveAuthorizationMessage(error.message))
          ? error.message
          : "Could not update the collection label. Check your Drive access and try again.",
      );
    } finally {
      setSavingLabel(false);
    }
  }

  const handleFileOpen = useCallback(
    async (nodeData: TreeNode) => {
      if (!store) {
        return;
      }
      try {
        const uri = nodeData.uri;
        const item = await store.getMetadata(uri);
        if (!item) {
          console.error("Notebook metadata missing for", uri);
          return;
        }
        if (item.mimeType === GOOGLE_DOC_MIME_TYPE) {
          if (!item.remoteUri) throw new Error("Google Docs requires a Drive file.");
          const { id, resourceKey } = parseDriveItem(item.remoteUri);
          reportNavigation?.openGoogleDoc(googleDocUrl(id, resourceKey));
          tourUiController.finishNavigation("explorer");
          setErrorMessage(null);
          return;
        }
        if (isExcalidrawDocumentMetadata(item)) {
          const remoteUri = item.remoteUri;
          if (remoteUri && !isDriveItemUri(remoteUri)) {
            throw new Error(
              "Excalidraw document has an invalid Google Drive URI.",
            );
          }
          showDocument(item.uri, {
            title: item.name,
            requestedUri: remoteUri,
            mimeType: item.mimeType ?? EXCALIDRAW_MIME_TYPE,
          });
          reportNavigation?.leaveReport();
          setCurrentDoc(item.uri);
          tourUiController.finishNavigation("explorer");
          setErrorMessage(null);
          return;
        }
        const result = await openNotebook(item.uri, { name: item.name });
        reportNavigation?.leaveReport();
        setCurrentDoc(result.localUri);
        tourUiController.finishNavigation("explorer");
        setErrorMessage(null);
      } catch (error) {
        console.error("Failed to load notebook", error);
        setErrorMessage(
          "Failed to load notebook. Please ensure you have access.",
        );
      }
    },
    [openNotebook, reportNavigation, setCurrentDoc, showDocument, store],
  );

  const handleCreateExcalidrawDocument = useCallback(
    async (folderUri: string, folderRowId: string) => {
      if (!store) {
        return;
      }
      try {
        const folderMetadata = await store.getMetadata(folderUri);
        const remoteFolderUri =
          folderMetadata?.remoteUri ??
          (isDriveItemUri(folderUri) ? folderUri : undefined);
        if (
          !remoteFolderUri ||
          folderMetadata?.type !== NotebookStoreItemType.Folder
        ) {
          throw new Error(
            "Excalidraw diagrams can only be created in Google Drive folders.",
          );
        }
        treeRef.current?.open(folderRowId);
        const timestamp = formatShortTimestamp(new Date());
        const name = `untitled-${timestamp}.excalidraw`;
        const created = await store.createContent(
          folderUri,
          name,
          createInitialExcalidrawDocumentJson(),
          EXCALIDRAW_MIME_TYPE,
        );
        await fetchChildren(folderUri);
        setPendingEdit(workspaceRowId(folderRowId, created.uri));
        setErrorMessage(null);
        showToast({
          message: remoteFolderUri
            ? "Excalidraw diagram queued for Google Drive sync"
            : "Excalidraw diagram created",
          tone: "success",
        });
      } catch (error) {
        console.error("Failed to create Excalidraw diagram", error);
        setErrorMessage(
          driveCreateErrorMessage(
            error,
            "Unable to create an Excalidraw diagram. Please try again.",
          ),
        );
        showToast({
          message: "Could not create Excalidraw diagram",
          tone: "error",
        });
      }
    },
    [fetchChildren, store],
  );

  const handleCreateDocument = useCallback(
    async (
      folderUri: string,
      folderRowId: string,
      format: NotebookFileFormat = 'runme-operation-log'
    ) => {
      if (!store) {
        return;
      }
      try {
        treeRef.current?.open(folderRowId)
        const timestamp = formatShortTimestamp(new Date())
        const name = `untitled-${timestamp}${notebookFileExtension(format)}`
        const newItem = await store.create(folderUri, name)
        markOnboardingNotebookCreated({
          uri: newItem.uri,
          name: newItem.name,
          remoteUri: newItem.remoteUri,
        });
        if (store && newItem.uri.startsWith("local://file/")) {
          const metadata = await store.getMetadata(newItem.uri);
          if (metadata) {
            updateOnboardingNotebookMetadata({
              uri: metadata.uri,
              name: metadata.name,
              remoteUri: metadata.remoteUri,
            });
          }
        }
        await fetchChildren(folderUri);
        setPendingEdit(workspaceRowId(folderRowId, newItem.uri));
        setErrorMessage(null);
      } catch (error) {
        console.error('Failed to create notebook', error)
        setErrorMessage(
          driveCreateErrorMessage(
            error,
            'Unable to create a new notebook. Please try again.'
          )
        )
      }
    },
    [fetchChildren, store],
  );

  const handleCreateDriveFolder = useCallback(
    async (folderUri: string, folderRowId: string) => {
      if (!store) {
        return;
      }

      try {
        treeRef.current?.open(folderRowId);
        const newFolder = await store.createFolder(
          folderUri,
          DEFAULT_DRIVE_FOLDER_NAME,
        );
        await fetchChildren(folderUri);
        setPendingEdit(workspaceRowId(folderRowId, newFolder.uri));
        setErrorMessage(null);
        showToast({ message: "Google Drive folder created", tone: "success" });
      } catch (error) {
        console.error("Failed to create Google Drive folder", error);
        setErrorMessage(
          driveCreateErrorMessage(
            error,
            "Unable to create Google Drive folder. Please try again.",
          ),
        );
        showToast({
          message: "Could not create Google Drive folder",
          tone: "error",
        });
      }
    },
    [fetchChildren, store],
  );

  const handleConvertLegacyNotebook = useCallback(
    async (menu: ContextMenuState) => {
      if (!menu.parentUri || !isConvertibleLegacyNotebookFileName(menu.name)) {
        return
      }

      try {
        const sourceRemoteUri = menu.remoteUri
        let isDriveBacked = sourceRemoteUri
          ? isDriveItemUri(sourceRemoteUri)
          : false
        if (!isDriveBacked && store) {
          const parent = await store.getMetadata(menu.parentUri)
          const parentRemoteUri = parent?.remoteUri
          isDriveBacked = parentRemoteUri
            ? isDriveItemUri(parentRemoteUri)
            : false
        }
        if (isDriveBacked) {
          await ensureAccessToken({ interactive: true })
        }

        if (!store) throw new Error('Notebook storage is not initialized')
        const converted = await store.convertLegacyNotebookToRunme(menu.uri, menu.parentUri)

        treeRef.current?.open(menu.parentRowId)
        await fetchChildren(menu.parentUri)
        setErrorMessage(null)
        showToast({
          message: `Saved "${converted.name}"`,
          tone: 'success',
        })
      } catch (error) {
        appLogger.error('Failed to convert legacy notebook to .runme', {
          attrs: {
            scope: 'notebook.convert',
            code: 'EXPLORER_LEGACY_NOTEBOOK_CONVERSION_FAILED',
            uri: menu.uri,
            remoteUri: menu.remoteUri,
            error: String(error),
          },
        })
        const message = legacyConversionErrorMessage(error)
        setErrorMessage(message)
        showToast({ message, tone: 'error' })
      }
    },
    [ensureAccessToken, fetchChildren, store]
  )

  const handleStartRename = useCallback((rowId: string) => {
    setContextMenu(null);
    setPendingEdit(rowId);
  }, []);

  useEffect(() => {
    appState.setWorkspaceRenameHandler((uri) => {
      // Console callers know the URI and may request rename before the row loads.
      setContextMenu(null);
      setPendingEdit({ uri });
    });
    return () => {
      appState.setWorkspaceRenameHandler(null);
    };
  }, []);

function formatShortTimestamp(date: Date): string {
  const pad = (value: number) => value.toString().padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return `${year}${month}${day}-${hours}${minutes}`;
}

  const renderNode = useCallback(
    ({ node, style, dragHandle }: NodeRendererProps<WorkspaceRow<TreeNode>>) => {
      if (node.isEditing) {
        return <EditableTreeNode node={node} style={style} />;
      }

      const data = node.data;
      const isPlaceholder = data.type === "placeholder";
      const isFolder = data.type === NotebookStoreItemType.Folder;
      const isCollection = data.type === "collection";
      const parent = node.parent?.data.type === "collection" ? node.parent.parent : node.parent;
      const handleContextMenu = (event: MouseEvent) => {
        if (isPlaceholder) return;
        event.preventDefault();
        node.handleClick(event);
        setContextMenu({
          rowId: node.id,
          parentRowId: parent?.id ?? "",
          uri: data.uri,
          name: data.name,
          type: data.type,
          remoteUri: data.remoteUri,
          parentUri: data.parentUri ?? parent?.data.uri,
          mimeType: data.mimeType,
          collection: data.collection,
          collectionLabel: node.parent?.data.collection?.label,
          position: { x: event.clientX, y: event.clientY },
        });
      };
      return (
        <div
          ref={dragHandle}
          style={style}
          className="flex h-full items-center gap-1.5 overflow-hidden px-2 text-sm"
          data-node-id={data.uri}
          data-node-type={data.type}
          onContextMenu={handleContextMenu}
        >
          {(isFolder || isCollection) && (
            <button
              type="button"
              aria-label={`${node.isOpen ? "Collapse" : "Expand"} ${isCollection ? "collection" : "folder"}`}
              className="flex h-5 w-5 items-center justify-center rounded hover:bg-nb-surface-2 focus:outline-none"
              onClick={(event) => {
                event.stopPropagation();
                node.toggle();
              }}
            >
              {node.isOpen ? (
                <ChevronDownIcon className="h-4 w-4" />
              ) : (
                <ChevronRightIcon className="h-4 w-4" />
              )}
            </button>
          )}
          {isCollection ? (
            <ArchiveBoxIcon className="h-4 w-4 text-nb-text-muted" aria-hidden="true" />
          ) : isFolder ? (
            <FolderIcon className="h-4 w-4 text-nb-text-muted" />
          ) : data.type === NotebookStoreItemType.File ? (
            <DocumentTextIcon className="h-4 w-4 text-nb-text-faint" />
          ) : (
            <DocumentTextIcon className="h-4 w-4 text-nb-text-faint" />
          )}
          {data.type === NotebookStoreItemType.File ? (
            <button
              type="button"
              title={data.name}
              className="block flex-1 min-w-0 bg-transparent p-0 text-left text-nb-accent leading-4 hover:bg-transparent hover:text-nb-accent hover:underline focus:outline-none border-0"
              onClick={(event) => {
                event.stopPropagation();
                void handleFileOpen(data);
              }}
              style={{ backgroundColor: "transparent" }}
            >
              <span className="block truncate leading-5">
                {data.name}
              </span>
            </button>
          ) : isCollection || (compact && isFolder) ? (
            <button
              type="button"
              className="block min-w-0 flex-1 truncate text-left leading-5 hover:underline"
              title={data.name}
              aria-expanded={node.isOpen}
              onClick={(event) => {
                event.stopPropagation();
                node.toggle();
              }}
            >
              {data.name}
            </button>
          ) : (
            <span
              title={data.name}
              className={`block flex-1 min-w-0 truncate leading-5${isPlaceholder ? " text-nb-text-faint" : ""}`}
            >
              {data.name}
            </span>
          )}
        </div>
      );
    },
    [compact, handleFileOpen],
  );

  const handleToggle = useCallback(
    (id: string) => {
      const tree = treeRef.current;
      if (!tree) {
        return;
      }

      const node = tree.get(id);
      if (!node || node.data.type !== NotebookStoreItemType.Folder) {
        return;
      }

      const folderUri = node.data.uri;
      const scheduleFetch = () => {
        const current = tree.get(id);
        if (!current?.isOpen) {
          return;
        }
        void (async () => {
          const mutationVersion = folderMutationVersionsRef.current.get(folderUri) ?? 0;
          // Show the local mirror before contacting Drive. Expanding a cached
          // folder must still work offline or while Drive authorization expires.
          if (folderUri.startsWith("local://folder/")) {
            await fetchChildren(folderUri, true, mutationVersion);
          }
          await refreshFolder(folderUri, mutationVersion);
        })().catch(() => {
          setErrorMessage("Unable to sync folder. Check your connection and folder access, then retry.");
        });
      };

      if (
        typeof window !== "undefined" &&
        typeof window.requestAnimationFrame === "function"
      ) {
        window.requestAnimationFrame(scheduleFetch);
      } else {
        setTimeout(scheduleFetch, 0);
      }
    },
    [fetchChildren, refreshFolder],
  );

  const handleRename = useCallback(
    async ({
      id,
      name,
      node,
    }: {
      id: string;
      name: string;
      node: NodeApi<WorkspaceRow<TreeNode>>;
    }) => {
      void id;
      const target = node.data;
      if (!store) {
        node.reset();
        return;
      }
      if (
        target.type !== NotebookStoreItemType.File &&
        target.type !== NotebookStoreItemType.Folder
      ) {
        node.reset();
        return;
      }
      const trimmed = name.trim();
      const nextName =
        trimmed === ""
          ? target.type === NotebookStoreItemType.Folder
            ? DEFAULT_DRIVE_FOLDER_NAME
            : "untitled.json"
          : trimmed;
      try {
        if (target.type === NotebookStoreItemType.File) {
          validateNotebookRenameFormat(target.name, nextName);
        }
        if (target.remoteUri && isDriveItemUri(target.remoteUri)) {
          await ensureAccessToken({ interactive: true });
        }
        let renamedItem: NotebookStoreItem;
        if (
          target.remoteUri &&
          isDriveItemUri(target.remoteUri)
        ) {
          // The Explorer already has the resolved upstream identity. Pass it
          // through so a stale local mirror cannot silently downgrade a Drive
          // rename into a local-only metadata update.
          renamedItem = await store.rename(
            target.uri,
            nextName,
            target.remoteUri,
          );
        } else {
          renamedItem = await store.rename(target.uri, nextName);
        }
        appLogger.info("Renamed workspace item", {
          attrs: {
            scope: "storage.rename",
            code: "EXPLORER_RENAME_SUCCEEDED",
            uri: target.uri,
            remoteUri: target.remoteUri,
            requestedName: nextName,
            renamedName: renamedItem.name,
            renamedRemoteUri: renamedItem.remoteUri,
          },
        });
        const parentUri = target.parentUri ?? node.parent?.data.uri;
        if (parentUri) {
          await fetchChildren(parentUri);
        }
        setTreeNodes((prev) =>
          updateNodeMetadata(prev, target.uri, { name: renamedItem.name }),
        );
        setErrorMessage(null);
        setPendingEdit(null);
      } catch (error) {
        const message = renameErrorMessage(error);
        appLogger.error("Failed to rename workspace item", {
          attrs: {
            scope: "storage.rename",
            code: "EXPLORER_RENAME_FAILED",
            uri: target.uri,
            remoteUri: target.remoteUri,
            error: String(error),
          },
        });
        setErrorMessage(message);
        showToast({ message, tone: "error" });
        node.reset();
      }
    },
    [ensureAccessToken, fetchChildren, store],
  );

  const handleMove = useCallback(
    async ({
      dragNodes,
      parentNode,
    }: {
      dragNodes: NodeApi<WorkspaceRow<TreeNode>>[];
      parentNode: NodeApi<WorkspaceRow<TreeNode>> | null;
    }) => {
      if (
        !store ||
        !parentNode ||
        parentNode.data.type !== NotebookStoreItemType.Folder ||
        !parentNode.data.remoteUri
      ) {
        return;
      }

      const destinationUri = parentNode.data.uri;
      // Multi-selection can contain two appearances of the same Drive item.
      const uniqueNodes = new Map(dragNodes.map((node) => [node.data.uri, node]));
      const movableNodes = Array.from(uniqueNodes.values()).filter(
        (node) =>
          isMovableDriveNode(node.data) &&
          node.data.parentUri !== destinationUri,
      );
      if (movableNodes.length === 0) {
        return;
      }

      const refreshUris = new Set<string>([destinationUri]);
      for (const node of movableNodes) {
        if (node.data.parentUri) {
          refreshUris.add(node.data.parentUri);
        }
      }

      try {
        for (const node of movableNodes) {
          await store.move(node.data.uri, destinationUri);
          if (node.data.parentUri) {
            recordFolderChildRemoval(node.data.parentUri, node.data.uri);
          }
          recordFolderChildAddition(destinationUri, {
            ...node.data,
            parentUri: destinationUri,
          });
        }
        treeRef.current?.open(parentNode.id);
        setErrorMessage(null);
        showToast({
          message:
            movableNodes.length === 1
              ? `Moved "${movableNodes[0].data.name}" to "${parentNode.data.name}"`
              : `Moved ${movableNodes.length} items to "${parentNode.data.name}"`,
          tone: "success",
        });
      } catch (error) {
        appLogger.error("Failed to move Drive item", {
          attrs: {
            scope: "storage.drive.move",
            code: "DRIVE_ITEM_MOVE_FAILED",
            destinationUri,
            itemUris: movableNodes.map((node) => node.data.uri),
            error: String(error),
          },
        });
        setErrorMessage(
          "Unable to move Google Drive item. Check your Drive access and try again.",
        );
        showToast({
          message: "Could not move Google Drive item",
          tone: "error",
        });
      } finally {
        await Promise.all(
          [...refreshUris].map((folderUri) => fetchChildren(folderUri)),
        );
      }
    },
    [
      fetchChildren,
      recordFolderChildAddition,
      recordFolderChildRemoval,
      store,
    ],
  );

  const handleOpenLocalFolder = useCallback(async () => {
    if (!fsStore || !store) {
      return;
    }
    try {
      const workspaceRootUri = await store.mountFilesystemFolder(await window.showDirectoryPicker!({ mode: "readwrite" }));
      if (!getItems().includes(workspaceRootUri)) {
        addItem(workspaceRootUri);
      }
      setErrorMessage(null);
    } catch (error) {
      // User cancelled the picker or API error.
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      console.error("Failed to open local folder", error);
      setErrorMessage("Unable to open folder. Please try again.");
    }
  }, [addItem, fsStore, getItems, store]);

  const handleCopyShareLink = useCallback(async (remoteUri: string) => {
    try {
      await copyNotebookShareUrl(remoteUri);
      setErrorMessage(null);
      showToast({ message: "Share link copied", tone: "success" });
    } catch (error) {
      appLogger.error("Failed to copy notebook share link", {
        attrs: {
          scope: "storage.drive.share",
          code: "DRIVE_SHARE_LINK_COPY_FAILED",
          remoteUri,
          error: String(error),
        },
      });
      showToast({
        message: "Could not copy share link. Please check clipboard permissions.",
        tone: "error",
      });
    }
  }, []);

  const handleCopyMarkdownLink = useCallback(
    async (name: string, remoteUri: string) => {
      try {
        await copyNotebookMarkdownLink(name, remoteUri);
        setErrorMessage(null);
        showToast({ message: "Markdown link copied", tone: "success" });
      } catch (error) {
        appLogger.error("Failed to copy notebook markdown link", {
          attrs: {
            scope: "storage.drive.share",
            code: "DRIVE_MARKDOWN_LINK_COPY_FAILED",
            remoteUri,
            error: String(error),
          },
        });
        showToast({
          message: "Could not copy markdown link. Please check clipboard permissions.",
          tone: "error",
        });
      }
    },
    [],
  );

  const handleOpenUpstreamDiff = useCallback(
    async (localUri: string) => {
      if (!store) {
        return;
      }

      try {
        await openNotebookUpstreamDiff(store, localUri);
        setErrorMessage(null);
      } catch (error) {
        appLogger.error("Failed to open upstream diff from explorer menu", {
          attrs: {
            scope: "notebook.diff",
            code: "EXPLORER_OPEN_UPSTREAM_DIFF_FAILED",
            uri: localUri,
            error: String(error),
          },
        });
        showToast({
          message: "Unable to open upstream diff. Please try again.",
          tone: "error",
        });
      }
    },
    [store],
  );

  const handleMoveDriveFileToTrash = useCallback(
    async (menu: ContextMenuState) => {
      if (!menu.remoteUri || !store) {
        return;
      }

      const confirmed =
        typeof window === "undefined"
          ? true
          : window.confirm(
              `Move "${menu.name}" to Google Drive trash? You can restore it from Google Drive trash.`,
            );
      if (!confirmed) {
        return;
      }

      try {
        await store.moveToTrash(menu.uri);
        if (menu.parentUri) {
          recordFolderChildRemoval(menu.parentUri, menu.uri);
        }
        if (currentDoc === menu.uri) {
          setCurrentDoc(null);
        }
        if (menu.parentUri) {
          await fetchChildren(menu.parentUri);
        } else {
          removeItem(menu.uri);
        }
        setErrorMessage(null);
        showToast({
          message: `Moved "${menu.name}" to Google Drive trash`,
          tone: "success",
        });
      } catch (error) {
        appLogger.error("Failed to move Drive file to trash", {
          attrs: {
            scope: "storage.drive.trash",
            code: "DRIVE_FILE_TRASH_FAILED",
            uri: menu.uri,
            remoteUri: menu.remoteUri,
            error: String(error),
          },
        });
        setErrorMessage("Unable to move file to Google Drive trash.");
        showToast({
          message: "Could not move file to Google Drive trash",
          tone: "error",
        });
      }
    },
    [
      currentDoc,
      fetchChildren,
      recordFolderChildRemoval,
      removeItem,
      setCurrentDoc,
      store,
    ],
  );

  if (!store) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3">
        <h2 className="text-base font-semibold text-nb-text">
          Explorer
        </h2>
        <p className="text-sm text-nb-text-muted">
          Notebook storage is not initialized.
        </p>
      </div>
    );
  }

  const explorer = (
    <div
      id="workspace-explorer-box"
      className="flex h-full min-h-0 w-full flex-col gap-1"
      tabIndex={0}
      onClick={() => setContextMenu(null)}
      onContextMenu={(event) => {
        if (!event.defaultPrevented) setContextMenu(null);
      }}
    >
      <div id="workspace-explorer-toolbar-row" className="flex items-center justify-between w-full">
        <h2 className="text-base font-semibold text-nb-text">
          Explorer
        </h2>
        <div id="workspace-explorer-toolbar-actions" className="flex items-center gap-1">
          <button
            type="button"
            className="flex h-11 w-11 items-center justify-center rounded-nb-sm text-nb-text-muted hover:bg-nb-surface-2 hover:text-nb-text disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
            onClick={() => void handleSync()}
            aria-label="Sync folders"
            title="Sync folders"
            aria-busy={syncing}
            disabled={syncing}
          >
            <ArrowPathIcon className={`h-5 w-5 ${syncing ? "animate-spin" : ""}`} />
          </button>
          {isFileSystemAccessSupported() && fsStore && (
            <button
              type="button"
              className="flex items-center justify-center h-8 w-8 rounded-nb-sm text-nb-text-muted hover:bg-nb-surface-2 hover:text-nb-text transition-colors duration-150"
              onClick={handleOpenLocalFolder}
              aria-label="Open local folder"
              title="Open local folder"
            >
              <FolderPlusIcon className="h-5 w-5" />
            </button>
          )}
          <GoogleDrivePickerButton
            label="Add Google Drive folder"
            className="flex items-center justify-center h-8 w-8 rounded-nb-sm text-nb-text-muted hover:bg-nb-surface-2 hover:text-nb-text transition-colors duration-150"
          >
            <CloudArrowUpIcon className="h-5 w-5" />
          </GoogleDrivePickerButton>
        </div>
      </div>

      {persistenceError && (
        <p id="workspace-persistence-error" role="alert" className="text-sm text-nb-error">
          {persistenceError}
        </p>
      )}
      {errorMessage && (
        <p role="alert" className="text-sm text-nb-error">
          {errorMessage}
        </p>
      )}

      {labelDraft && (
        <form id="workspace-collection-label" className="space-y-2 p-2 text-sm" onSubmit={handleSaveCollectionLabel}>
          <label className="block break-words" htmlFor="workspace-collection-label-input">
            Collection label for {labelDraft.name}
          </label>
          <input
            id="workspace-collection-label-input"
            className="w-full rounded-nb-sm border border-nb-border bg-nb-surface px-2 py-1"
            value={labelDraft.value}
            onChange={(event) => {
              const value = event.target.value;
              setLabelDraft((draft) => draft ? { ...draft, value } : draft);
            }}
            placeholder="Leave blank to remove the label"
            autoFocus
          />
          <div id="workspace-collection-label-actions" className="flex gap-2">
            <button type="submit" className="rounded-nb-sm border border-nb-border px-2 py-1" disabled={savingLabel}>Save</button>
            <button type="button" className="px-2 py-1" disabled={savingLabel} onClick={() => setLabelDraft(null)}>Cancel</button>
          </div>
        </form>
      )}

      {treeNodes.length === 0 ? (
        <p className="text-sm text-nb-text-muted">
          No notebook locations have been configured yet.
        </p>
      ) : (
        // We set height to 95% because if we set it to 100% the dive extends beyond the bottom of the page
        // It doesn't seem to be accounting for the height of the toolbar and error message above
        // This isn't great; it leaves a gap between the bottom of the tree and the bottom of the page but
        // its the best I could come up with.
        <div
          id="workspace-explorer-tree-row"
          className="flex-1 min-h-0 w-full overflow-hidden rounded-nb-sm border border-nb-border"
          style={{ height: "95%" }}
          ref={containerRef}
        >
          <Tree
            ref={treeRef}
            data={rows}
            openByDefault={false}
            width={Math.max(0, width)}
            height={height}
            indent={20}
            // react-arborist uses fixed row height. Keep this tall enough for
            // larger font scaling so row content doesn't bleed into neighbors.
            rowHeight={compact ? 44 : 36}
            children={renderNode}
            onToggle={handleToggle}
            onClick={() => setContextMenu(null)}
            disableEdit={(data) =>
              data.type !== NotebookStoreItemType.File &&
              !(
                data.type === NotebookStoreItemType.Folder &&
                Boolean(data.remoteUri)
              )
            }
            disableDrag={(data) => !isMovableDriveNode(data)}
            disableDrop={({ parentNode, dragNodes }) => {
              if (
                !parentNode ||
                parentNode.data.type !== NotebookStoreItemType.Folder ||
                !parentNode.data.remoteUri ||
                dragNodes.some(
                  (node) =>
                    !isMovableDriveNode(node.data) ||
                    node.data.uri === parentNode.data.uri ||
                    node.isAncestorOf(parentNode),
                )
              ) {
                return true;
              }
              return dragNodes.every(
                (node) => node.data.parentUri === parentNode.data.uri,
              );
            }}
            onMove={handleMove}
            onRename={handleRename}
          />
        </div>
      )}
      {contextMenu && (
        <div
          id="workspace-explorer-context-menu"
          ref={contextMenuRef}
          className="ctx-menu"
          style={{
            top: contextMenu.position.y,
            left: contextMenu.position.x,
            width: CONTEXT_MENU_WIDTH,
            minWidth: 0,
            maxWidth: `calc(100vw - ${2 * CONTEXT_MENU_VIEWPORT_PADDING}px)`,
            maxHeight: `calc(100vh - ${2 * CONTEXT_MENU_VIEWPORT_PADDING}px)`,
            overflowY: "auto",
          }}
          onClick={(event) => event.stopPropagation()}
        >
          {contextMenu.collection && (
            <button
              type="button"
              className="ctx-menu-item"
              onClick={async () => {
                setContextMenu(null);
                try {
                  await navigator.clipboard.writeText(buildCollectionLink(contextMenu.collection!));
                  showToast({ message: "Collection link copied", tone: "success" });
                } catch {
                  showToast({ message: "Could not copy collection link", tone: "error" });
                }
              }}
            >
              Copy collection link
            </button>
          )}
          {contextMenu.type === NotebookStoreItemType.File && contextMenu.mimeType === GOOGLE_DOC_MIME_TYPE ? (
            <a className="ctx-menu-item" href={contextMenu.remoteUri} target="_blank" rel="noopener noreferrer" onClick={() => setContextMenu(null)}>
              Open in Google Drive
            </a>
          ) : contextMenu.type === NotebookStoreItemType.File ? (
            <>
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void (async () => {
                      try {
                        await store?.sync(contextMenu.uri);
                      } catch (error) {
                        console.error("Failed to sync file", error);
                      }
                    })();
                  }}
                >
                  Sync
                </button>
              )}
              <button
                type="button"
                className="ctx-menu-item"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  handleStartRename(contextMenu.rowId);
                }}
              >
                Rename
              </button>
              {isConvertibleLegacyNotebookFileName(
                contextMenu.name
              ) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    const menu = contextMenu
                    setContextMenu(null)
                    void handleConvertLegacyNotebook(menu)
                  }}
                >
                  Save as Runme Notebook (.runme)
                </button>
              )}
              <button
                type="button"
                className="ctx-menu-item"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  setContextMenu(null);
                  if (contextMenu.parentUri) {
                    void handleCreateDocument(contextMenu.parentUri, contextMenu.parentRowId)
                  } else {
                    console.warn(
                      "Cannot create document: no parent folder for",
                      contextMenu.uri,
                    );
                  }
                }}
              >
                New Notebook (.runme)
              </button>
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    setContextMenu(null)
                    if (contextMenu.parentUri) {
                      void handleCreateDocument(
                        contextMenu.parentUri,
                        contextMenu.parentRowId,
                        'ipynb'
                      )
                    }
                  }}
                >
                  New Jupyter Notebook (.ipynb)
                </button>
              )}
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    if (contextMenu.parentUri) {
                      void handleCreateExcalidrawDocument(
                        contextMenu.parentUri,
                        contextMenu.parentRowId,
                      );
                    } else {
                      console.warn(
                        "Cannot create Excalidraw diagram: no parent folder for",
                        contextMenu.uri,
                      );
                    }
                  }}
                >
                  New Excalidraw Diagram
                </button>
              )}
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    setContextMenu(null)
                    if (contextMenu.parentUri) {
                      void handleCreateDocument(
                        contextMenu.parentUri,
                        contextMenu.parentRowId,
                        'runme-json'
                      )
                    }
                  }}
                >
                  Legacy Runme Notebook (.json)
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void handleOpenUpstreamDiff(contextMenu.uri);
                  }}
                >
                  Compare with upstream
                </button>
              )}
              {contextMenu.remoteUri && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    createAndRun(
                      buildListDriveRevisionsSnippet(contextMenu.uri),
                    );
                  }}
                >
                  List Drive Revisions
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void handleCopyShareLink(contextMenu.remoteUri!);
                  }}
                >
                  Copy Share Link
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void handleCopyMarkdownLink(
                      contextMenu.name,
                      contextMenu.remoteUri!,
                    );
                  }}
                >
                  Copy Markdown Link
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item text-red-600"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    const menu = contextMenu;
                    setContextMenu(null);
                    void handleMoveDriveFileToTrash(menu);
                  }}
                >
                  Move to Google Drive Trash
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <a
                  className="ctx-menu-item"
                  href={contextMenu.remoteUri}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                  }}
                >
                  Open in Google Drive
                </a>
              )}
            </>
          ) : contextMenu.type === NotebookStoreItemType.Folder ? (
            <>
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);

                    void (async () => {
                      try {
                        await refreshFolder(contextMenu.uri);
                      } catch {
                        setErrorMessage("Unable to sync folder. Check your connection and folder access, then retry.");
                      }
                    })();
                  }}
                >
                  Sync
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleStartRename(contextMenu.rowId);
                  }}
                >
                  Rename
                </button>
              )}
              <button
                type="button"
                className="ctx-menu-item"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  setContextMenu(null)
                  void handleCreateDocument(contextMenu.uri, contextMenu.rowId)
                }}
              >
                New Notebook (.runme)
              </button>
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    setContextMenu(null)
                    void handleCreateDocument(
                      contextMenu.uri,
                      contextMenu.rowId,
                      'ipynb'
                    )
                  }}
                >
                  New Jupyter Notebook (.ipynb)
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void handleCreateExcalidrawDocument(
                      contextMenu.uri,
                    contextMenu.rowId,
                    );
                  }}
                >
                  New Excalidraw Diagram
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void handleCreateDriveFolder(contextMenu.uri, contextMenu.rowId);
                  }}
                >
                  New Google Drive Folder
                </button>
              )}
              {!contextMenu.remoteUri?.startsWith("fs://") && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    setContextMenu(null)
                    void handleCreateDocument(
                      contextMenu.uri,
                      contextMenu.rowId,
                      'runme-json'
                    )
                  }}
                >
                  Legacy Runme Notebook (.json)
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                    void handleCopyShareLink(contextMenu.remoteUri!);
                  }}
                >
                  Copy Share Link
                </button>
              )}
              {!contextMenu.parentUri && contextMenu.remoteUri?.startsWith("fs://") && fsStore && (
                <button type="button" className="ctx-menu-item" onClick={() => {
                  setContextMenu(null);
                  void fsStore.requestPermission(parseFsUri(contextMenu.remoteUri!).workspaceId)
                    .then((granted) => {
                      if (!granted) throw new Error("Folder permission was denied.");
                      return refreshFolder(contextMenu.uri);
                    }).catch((error) => setErrorMessage(String(error)));
                }}>Reconnect folder</button>
              )}
              {!contextMenu.parentUri && contextMenu.uri !== LOCAL_FOLDER_URI && (
                <button
                  type="button"
                  className="ctx-menu-item text-red-600"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (store) {
                      void store.unmountFolder(contextMenu.uri).then(() => removeItem(contextMenu.uri))
                        .catch((error) => setErrorMessage(String(error)));
                    } else removeItem(contextMenu.uri);
                    setContextMenu(null);
                  }}
                >
                  Remove "{contextMenu.name}"
                </button>
              )}
              {contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) && (
                <a
                  className="ctx-menu-item"
                  href={contextMenu.remoteUri}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => {
                    event.stopPropagation();
                    setContextMenu(null);
                  }}
                >
                  Open in Google Drive
                </a>
              )}
            </>
          ) : null}
          {contextMenu.type === NotebookStoreItemType.File &&
            contextMenu.parentUri && contextMenu.remoteUri && isDriveItemUri(contextMenu.remoteUri) &&
            isCollectionReport(contextMenu.name, contextMenu.mimeType) && (
            <button
              type="button"
              className="ctx-menu-item"
              onClick={() => {
                setLabelDraft({
                  uri: contextMenu.remoteUri!,
                  folderUri: contextMenu.parentUri!,
                  name: contextMenu.name,
                  value: contextMenu.collectionLabel ?? "",
                });
                setContextMenu(null);
              }}
            >
              Edit collection label…
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{explorer}</ContextMenu.Trigger>
      <ContextMenu.Content size="1">
        <ContextMenu.Sub>
          <ContextMenu.SubTrigger>Options</ContextMenu.SubTrigger>
          <ContextMenu.SubContent size="1">
            <ContextMenu.CheckboxItem
              checked={showOnlyRunmeFiles}
              onCheckedChange={(enabled) => {
                try {
                  setShowOnlyRunmeFiles(enabled);
                } catch {
                  showToast({ message: "Could not save Explorer options", tone: "error" });
                }
              }}
            >
              Show only .runme files
            </ContextMenu.CheckboxItem>
          </ContextMenu.SubContent>
        </ContextMenu.Sub>
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
}

export default WorkspaceExplorer;
