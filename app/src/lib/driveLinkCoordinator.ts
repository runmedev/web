import { useEffect, useState } from "react";

import { type SharedNotebookPreflight, parseDriveItem } from "../storage/drive";
import { NotebookStoreItemType } from "../storage/notebook";
import {
  type DriveLinkDiagnostic,
  type DriveLinkReason,
  currentDiagnostic,
  diagnostic,
  logDriveLink,
} from "./driveLinkDiagnostic";
import { appLogger } from "./logging/runtime";
import {
  type SharedNotebookTrustDecision,
  evaluateSharedNotebookTrust,
  rememberSharedNotebookTrust,
} from "./sharedNotebookTrust";

const STORAGE_KEY = "runme/drive-link-intents";
const STATUS_TAB_URI = "status://drive-link";

export type DriveLinkIntentStatus =
  | "pending"
  | "processing"
  | "fetching_metadata"
  | "awaiting_review"
  | "waiting_for_auth"
  | "failed";

export type DriveLinkIntentAction = "open_shared_file" | "mount_shared_folder";

/** Carry manual cell targets through authentication and trust review. */
export type DriveLinkNavigation = Partial<
  Pick<DriveLinkIntent, "focus" | "pageId" | "cellRefId">
>;

export interface DriveLinkIntent {
  id: string;
  remoteUri: string;
  action: DriveLinkIntentAction;
  source: "url" | "manual";
  /** Whether the imported notebook should become the visible document. */
  focus: boolean;
  pageId?: string;
  // A pasted bare link clears a previous target. URL opens own their hash.
  cellRefId?: string | null;
  status: DriveLinkIntentStatus;
  createdAt: string;
  updatedAt: string;
  retryCount: number;
  lastErrorMessage?: string;
  preflight?: SharedNotebookPreflight;
  trustDecision?: SharedNotebookTrustDecision;
  diagnostic?: DriveLinkDiagnostic;
  stage?: DriveLinkDiagnostic["stage"];
}

export interface DriveLinkCoordinatorSnapshot {
  intents: DriveLinkIntent[];
  authBlocked: boolean;
  lastErrorMessage: string | null;
}

type DriveLinkCoordinatorDeps = {
  ensureAccessToken: (options?: { interactive?: boolean }) => Promise<string>;
  getEffectivePrincipal: () => string | null;
  fetchPreflight: (remoteUri: string) => Promise<{
    item: {
      uri: string;
      name: string;
      mimeType?: string;
    };
    parents: Array<{
      uri: string;
      name: string;
      type: NotebookStoreItemType;
    }>;
    preflight: SharedNotebookPreflight;
  }>;
  updateFolder: (remoteUri: string, name?: string) => Promise<string>;
  importFile: (
    remoteUri: string,
    name: string,
    options: {
      mimeType?: string;
      expected?: { checksum?: string; revisionId?: string; version?: string };
    },
  ) => Promise<string>;
  addWorkspaceItem: (localUri: string) => void;
  removeWorkspaceItem: (uri: string) => void;
  getWorkspaceItems: () => string[];
  openNotebook: (
    localUri: string,
    options?: DriveLinkNavigation,
  ) => Promise<void> | void;
};

function createIntentId(): string {
  try {
    const randomUUID = globalThis.crypto?.randomUUID;
    if (typeof randomUUID === "function") {
      return randomUUID.call(globalThis.crypto);
    }
  } catch {
    // Ignore UUID failures and fall back below.
  }
  return `drive-intent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isLocalUri(uri: string): boolean {
  return uri.startsWith("local://") || uri.startsWith("fs://");
}

export function isDriveAuthError(error: unknown): boolean {
  const message = String(error).toLowerCase();
  return ["auth", "oauth", "token", "popup", "consent"].some((token) =>
    message.includes(token),
  );
}

export function isDriveMissingOrAccessDeniedError(error: unknown): boolean {
  const message = String(error).toLowerCase();
  return (
    message.includes("drive request failed (404") ||
    message.includes("drive request failed (403") ||
    message.includes("not found") ||
    message.includes("insufficientfilepermissions") ||
    message.includes("insufficient permissions") ||
    message.includes("permission denied") ||
    message.includes("forbidden")
  );
}

function driveHttpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status <= 599)
    return status;
  const match = String(error).match(/Drive request failed \(([45]\d\d)\b/i);
  return match ? Number(match[1]) : undefined;
}

function getIntentStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function clearLegacyLocalIntents(): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore cleanup failures. Session-scoped intent storage remains primary.
  }
}

function loadIntents(): DriveLinkIntent[] {
  clearLegacyLocalIntents();

  const storage = getIntentStorage();
  if (!storage) {
    return [];
  }

  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as DriveLinkIntent[] | null;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (intent): intent is DriveLinkIntent =>
          Boolean(intent?.id) &&
          Boolean(intent?.remoteUri) &&
          Boolean(intent?.action) &&
          Boolean(intent?.status),
      )
      .map((intent) => ({
        ...intent,
        // Intents written by older builds always focused the imported file.
        focus: intent.focus !== false,
        // "processing" can be left behind in sessionStorage after reload/crash.
        // Treat it as pending so the coordinator can resume it.
        status:
          intent.status === "processing" ||
          intent.status === "fetching_metadata"
            ? "pending"
            : intent.status,
      }));
  } catch {
    return [];
  }
}

function persistIntents(intents: DriveLinkIntent[]): void {
  clearLegacyLocalIntents();

  const storage = getIntentStorage();
  if (!storage) {
    return;
  }

  try {
    if (intents.length === 0) {
      storage.removeItem(STORAGE_KEY);
      return;
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(intents));
  } catch {
    // Ignore persistence failures.
  }
}

class DriveLinkCoordinatorRuntime {
  private intents = loadIntents();
  // Keep terminal results after removing their intents from the UI queue. Bounded,
  // profile-local, and keyed by attempt (never use the global last error).
  private completed = new Map<string, DriveLinkDiagnostic>();

  private lastMessage: string | null = null;

  private listeners = new Set<() => void>();

  private deps: DriveLinkCoordinatorDeps | null = null;

  private processing = false;

  private configuredPrincipal: string | null = null;

  configure(deps: DriveLinkCoordinatorDeps | null): void {
    this.deps = deps;
    const nextPrincipal =
      deps?.getEffectivePrincipal()?.trim().toLowerCase() ?? null;
    const principalChanged = nextPrincipal !== this.configuredPrincipal;
    this.configuredPrincipal = nextPrincipal;

    if (principalChanged) this.completed.clear();
    if (nextPrincipal && principalChanged) {
      let changed = false;
      this.intents = this.intents.map((intent) => {
        if (intent.status !== "awaiting_review") {
          return intent;
        }
        changed = true;
        return {
          ...intent,
          status: "pending",
          diagnostic: undefined,
          updatedAt: nowIso(),
        };
      });
      if (changed) {
        this.persistAndEmit();
      }
    }
  }

  getStatusTabUri(): string {
    return STATUS_TAB_URI;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    listener();
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): DriveLinkCoordinatorSnapshot {
    const authBlocked = this.intents.some(
      (intent) => intent.status === "waiting_for_auth",
    );
    const intentErrorMessage =
      [...this.intents].reverse().find((intent) => intent.lastErrorMessage)
        ?.lastErrorMessage ?? null;
    return {
      intents: this.intents.map((intent) => ({ ...intent })),
      authBlocked,
      lastErrorMessage: this.lastMessage ?? intentErrorMessage,
    };
  }

  hasVisibleStatus(): boolean {
    return this.intents.length > 0;
  }

  getDiagnosticForFile(fileId: string): DriveLinkDiagnostic | undefined {
    const intent = this.intents.find(
      (item) => parseDriveItem(item.remoteUri).id === fileId,
    );
    if (intent) return currentDiagnostic(intent);
    return [...this.completed.values()]
      .reverse()
      .find((item) => item.fileId === fileId);
  }

  private complete(result: DriveLinkDiagnostic): void {
    if (this.completed.size >= 64)
      this.completed.delete(this.completed.keys().next().value!);
    this.completed.set(result.intentId, result);
    this.intents = this.intents.filter((item) => item.id !== result.intentId);
    logDriveLink(result);
    this.persistAndEmit();
  }

  async enqueue(
    remoteUri: string,
    source: "url" | "manual" = "manual",
    options: DriveLinkNavigation = {},
  ): Promise<void> {
    await this.openWithStatus(remoteUri, source, options);
  }

  async openWithStatus(
    remoteUri: string,
    source: "url" | "manual" = "manual",
    options: DriveLinkNavigation = {},
  ): Promise<DriveLinkDiagnostic> {
    const action = this.resolveAction(remoteUri);
    const focus = options.focus !== false;
    const existing = this.intents.find(
      (intent) => intent.remoteUri === remoteUri && intent.action === action,
    );
    if (existing) {
      if (
        focus &&
        (!existing.focus ||
          existing.pageId !== options.pageId ||
          existing.cellRefId !== options.cellRefId)
      ) {
        this.updateIntent(existing.id, {
          focus: true,
          pageId: options.pageId,
          cellRefId: options.cellRefId,
        });
      }
      if (
        existing.status === "failed" ||
        existing.status === "waiting_for_auth"
      ) {
        await this.processPending();
        return (
          this.completed.get(existing.id) ??
          currentDiagnostic(
            this.intents.find((item) => item.id === existing.id) ?? existing,
          )
        );
      }
      return currentDiagnostic(existing);
    }

    this.lastMessage = null;
    const id = createIntentId();
    this.intents = [
      ...this.intents,
      {
        id,
        remoteUri,
        action,
        source,
        focus,
        pageId: options.pageId,
        cellRefId: options.cellRefId,
        status: "pending",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        retryCount: 0,
      },
    ];
    const queued = this.intents[this.intents.length - 1];
    this.persistAndEmit();
    await this.processPending();
    return (
      this.completed.get(id) ??
      currentDiagnostic(this.intents.find((item) => item.id === id) ?? queued)
    );
  }

  consumeUrlIntentFromLocation(): boolean {
    if (typeof window === "undefined") {
      return false;
    }

    const url = new URL(window.location.href);
    const doc = url.searchParams.get("doc");
    if (!doc || isLocalUri(doc)) {
      return false;
    }

    try {
      this.resolveAction(doc);
    } catch {
      return false;
    }

    void this.enqueue(doc, "url", {
      pageId: url.searchParams.get("page") || undefined,
    });
    url.searchParams.delete("page");
    url.searchParams.delete("doc");
    window.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
    return true;
  }

  async retryAuthAndProcess(): Promise<void> {
    if (this.processing) {
      this.lastMessage =
        "Shared links are already being processed. Please wait for the current attempt to finish.";
      appLogger.info(
        "Retry requested while shared links are still processing",
        {
          attrs: {
            scope: "storage.drive.share",
            code: "DRIVE_SHARED_LINK_RETRY_IGNORED_PROCESSING",
          },
        },
      );
      this.persistAndEmit();
      return;
    }

    this.lastMessage = "Retrying shared links...";
    appLogger.info("Retry requested for shared Drive links", {
      attrs: {
        scope: "storage.drive.share",
        code: "DRIVE_SHARED_LINK_RETRY_REQUESTED",
      },
    });
    this.intents = this.intents.map((intent) => ({
      ...intent,
      status:
        intent.status === "waiting_for_auth" ||
        intent.status === "failed" ||
        intent.status === "processing"
          ? "pending"
          : intent.status,
      updatedAt: nowIso(),
    }));
    this.persistAndEmit();
    await this.processPending();
  }

  async recheckTrust(): Promise<void> {
    let changed = false;
    for (const intent of this.intents) {
      // A new folder rule may need ancestry that the old preflight didn't fetch.
      if (intent.status === "awaiting_review") {
        this.updateIntent(intent.id, {
          status: "pending",
          diagnostic: undefined,
        });
        changed = true;
      }
    }
    if (changed) await this.processPending();
  }

  async trustAndOpen(intentId: string): Promise<void> {
    const intent = this.intents.find((item) => item.id === intentId);
    const principal = this.deps?.getEffectivePrincipal();
    if (!intent?.preflight || intent.status !== "awaiting_review") {
      return;
    }
    if (!principal) {
      this.updateIntent(intentId, {
        lastErrorMessage:
          "Runme could not identify the active Google Drive account. Reconnect Drive and try again.",
      });
      return;
    }

    rememberSharedNotebookTrust(
      intent.preflight,
      principal,
      "explicit_document",
    );
    this.updateIntent(intentId, {
      status: "pending",
      diagnostic: undefined,
      // The user explicitly chose the "Trust This Document And Open" action.
      focus: true,
      lastErrorMessage: undefined,
    });
    await this.processPending();
  }

  cancelIntent(intentId: string): void {
    this.intents = this.intents.filter((intent) => intent.id !== intentId);
    this.lastMessage = null;
    this.persistAndEmit();
  }

  async loginToDriveAndProcess(): Promise<void> {
    const deps = this.deps;
    if (!deps) {
      return;
    }
    try {
      await deps.ensureAccessToken({ interactive: true });
    } catch (error) {
      if (isDriveAuthError(error)) {
        this.lastMessage =
          "Drive authorization failed. Reconnect Drive and retry.";
        this.intents = this.intents.map((intent) =>
          intent.status === "waiting_for_auth" || intent.status === "failed"
            ? {
                ...intent,
                status: "waiting_for_auth",
                lastErrorMessage: this.lastMessage ?? undefined,
                updatedAt: nowIso(),
              }
            : intent,
        );
        this.persistAndEmit();
      }
      return;
    }

    await this.retryAuthAndProcess();
  }

  async processPending(): Promise<void> {
    if (this.processing || !this.deps) {
      return;
    }
    this.processing = true;
    try {
      for (const intent of [...this.intents]) {
        if (
          intent.status !== "pending" &&
          intent.status !== "waiting_for_auth" &&
          intent.status !== "failed" &&
          intent.status !== "processing"
        ) {
          continue;
        }
        await this.processIntent(intent.id);
      }
      // Requests may have arrived during an await after taking the snapshot.
      let next: DriveLinkIntent | undefined;
      while (
        this.deps &&
        (next = this.intents.find((item) => item.status === "pending"))
      ) {
        await this.processIntent(next.id);
      }
    } finally {
      this.processing = false;
    }
  }

  private async processIntent(intentId: string): Promise<void> {
    const deps = this.deps;
    if (!deps) {
      return;
    }

    const intent = this.intents.find((item) => item.id === intentId);
    if (!intent) {
      return;
    }

    this.updateIntent(intentId, {
      status: "processing",
      retryCount: intent.retryCount + 1,
      preflight: undefined,
      trustDecision: undefined,
      stage: "auth",
      diagnostic: undefined,
      lastErrorMessage: undefined,
    });

    let stage: DriveLinkDiagnostic["stage"] = "auth";
    let reason: DriveLinkReason = "FAILED";
    let openedUri: string | undefined;
    try {
      await deps.ensureAccessToken({ interactive: false });

      if (intent.action === "mount_shared_folder") {
        stage = "mount";
        this.updateIntent(intentId, { stage });
        const localFolderUri = await deps.updateFolder(intent.remoteUri);
        openedUri = localFolderUri;
        if (!deps.getWorkspaceItems().includes(localFolderUri)) {
          deps.addWorkspaceItem(localFolderUri);
        }
        deps.removeWorkspaceItem(intent.remoteUri);
      } else {
        stage = "metadata";
        this.updateIntent(intentId, { status: "fetching_metadata", stage });
        const { item, parents, preflight } = await deps.fetchPreflight(
          intent.remoteUri,
        );
        const trustDecision = evaluateSharedNotebookTrust({
          preflight,
          effectivePrincipal: deps.getEffectivePrincipal(),
        });
        this.updateIntent(intentId, { preflight, trustDecision });

        if (!preflight.canDownload) {
          reason = "DOWNLOAD_DENIED";
          throw new Error(
            "Google Drive does not allow this file to be downloaded.",
          );
        }
        if (
          !preflight.version &&
          !preflight.headRevisionId &&
          !preflight.md5Checksum
        ) {
          reason = "NO_VERSION";
          throw new Error(
            "Google Drive did not provide a content version, so Runme cannot safely import this notebook.",
          );
        }
        if (!trustDecision.trusted) {
          this.lastMessage = null;
          const result = currentDiagnostic({
            ...intent,
            status: "awaiting_review",
            diagnostic: undefined,
            preflight,
            trustDecision,
          });
          logDriveLink(result);
          this.updateIntent(intentId, {
            status: "awaiting_review",
            diagnostic: result,
            lastErrorMessage: undefined,
          });
          return;
        }

        stage = "mount";
        const parentFolder = parents.find(
          (parent) => parent.type === NotebookStoreItemType.Folder,
        );
        if (parentFolder) {
          this.updateIntent(intentId, { status: "processing", stage });
          const localFolderUri = await deps.updateFolder(
            parentFolder.uri,
            parentFolder.name,
          );
          if (!deps.getWorkspaceItems().includes(localFolderUri)) {
            deps.addWorkspaceItem(localFolderUri);
          }
        }

        stage = "import";
        this.updateIntent(intentId, { status: "processing", stage });
        const localFileUri = await deps.importFile(item.uri, item.name, {
          mimeType: item.mimeType,
          expected: {
            checksum: preflight.md5Checksum,
            revisionId: preflight.headRevisionId,
            version: preflight.version,
          },
        });
        openedUri = localFileUri;
        stage = "open";
        this.updateIntent(intentId, { stage });
        deps.removeWorkspaceItem(intent.remoteUri);
        // A second link to this file may have selected a different page during import.
        const navigation = this.intents.find((item) => item.id === intentId);
        if (navigation) {
          await deps.openNotebook(localFileUri, {
            focus: navigation.focus,
            pageId: navigation.pageId,
            cellRefId: navigation.cellRefId,
          });
        }

        if (trustDecision.basis && trustDecision.effectivePrincipal) {
          rememberSharedNotebookTrust(
            preflight,
            trustDecision.effectivePrincipal,
            trustDecision.basis,
          );
        }
      }

      this.lastMessage = null;
      const latest =
        this.intents.find((item) => item.id === intentId) ?? intent;
      this.complete({
        ...diagnostic(latest, "OPENED", "opened", stage),
        localUri: openedUri,
      });
    } catch (error) {
      const status = driveHttpStatus(error);
      const rateLimited =
        status === 429 ||
        (status === 403 &&
          /(?:userRateLimitExceeded|rateLimitExceeded|dailyLimitExceeded|quotaExceeded)/i.test(
            String(error),
          ));
      const auth =
        !rateLimited &&
        (stage === "auth" ||
          status === 401 ||
          (!status && isDriveAuthError(error)));
      const denied =
        !rateLimited &&
        !auth &&
        (status
          ? status === 403 || status === 404
          : stage !== "open" && isDriveMissingOrAccessDeniedError(error));
      if (denied) reason = "NOT_FOUND_OR_DENIED";
      else if (auth) reason = "AUTH_REQUIRED";
      else if (rateLimited) reason = "RATE_LIMITED";
      else if (
        error instanceof Error &&
        error.name === "DriveSnapshotChangedError"
      )
        reason = "SNAPSHOT_CHANGED";
      const latest =
        this.intents.find((item) => item.id === intentId) ?? intent;
      const result = diagnostic(
        latest,
        reason,
        auth && !denied ? "waiting_for_auth" : "failed",
        stage,
        status,
      );
      this.lastMessage = result.message;
      if (denied) {
        this.complete(result);
        return;
      }
      logDriveLink(result);
      this.updateIntent(intentId, {
        status:
          result.status === "waiting_for_auth" ? "waiting_for_auth" : "failed",
        diagnostic: result,
        lastErrorMessage: result.message,
      });
    }
  }

  private resolveAction(remoteUri: string): DriveLinkIntentAction {
    const parsed = parseDriveItem(remoteUri);
    return parsed.type === NotebookStoreItemType.Folder
      ? "mount_shared_folder"
      : "open_shared_file";
  }

  private updateIntent(
    intentId: string,
    updates: Partial<
      Omit<
        DriveLinkIntent,
        "id" | "remoteUri" | "action" | "source" | "createdAt"
      >
    >,
  ): void {
    this.intents = this.intents.map((intent) =>
      intent.id === intentId
        ? {
            ...intent,
            ...updates,
            updatedAt: nowIso(),
          }
        : intent,
    );
    this.persistAndEmit();
  }

  private persistAndEmit(): void {
    persistIntents(this.intents);
    this.listeners.forEach((listener) => listener());
  }
}

export const driveLinkCoordinator = new DriveLinkCoordinatorRuntime();

export function useDriveLinkCoordinatorSnapshot(): DriveLinkCoordinatorSnapshot {
  const [snapshot, setSnapshot] = useState<DriveLinkCoordinatorSnapshot>(() =>
    driveLinkCoordinator.getSnapshot(),
  );

  useEffect(() => {
    setSnapshot(driveLinkCoordinator.getSnapshot());
    return driveLinkCoordinator.subscribe(() => {
      setSnapshot(driveLinkCoordinator.getSnapshot());
    });
  }, []);

  return snapshot;
}

export { STATUS_TAB_URI as DRIVE_LINK_STATUS_TAB_URI };
