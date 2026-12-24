import {
  CONSOLE_PAGE_SIZE,
  type ConsoleCell,
  type PersistedConsoleSessionRow,
  coerceRestoredCells,
  createDraftCell,
  createResultOutput,
  createStdTextOutputs,
} from "../../components/AppConsole/model";
import {
  type AppConsoleStorageLike,
  appConsoleStorage,
} from "../../components/AppConsole/storage";
import { boundedStorage } from "../boundedStorage";
import { appLogger } from "../logging/runtime";

type Listener = () => void;

type OutputBuffers = {
  stdout: string;
  stderr: string;
};

export type AppConsoleSnapshot = {
  sessionId: string | null;
  hydrated: boolean;
  loadError: string | null;
  cells: ConsoleCell[];
  hasOlder: boolean;
  loadingOlder: boolean;
  olderError?: string;
};

export type AppConsoleExecutionHandle = {
  cellId: string;
  source: string;
};

const DEFAULT_PERSIST_DELAY_MS = 150;

function withTrailingNewline(message: string): string {
  if (!message) {
    return "";
  }
  return message.endsWith("\n") ? message : `${message}\n`;
}

export class AppConsoleData {
  private readonly listeners = new Set<Listener>();
  // Run requests are kept apart from `listeners` (snapshot changes) because they
  // are commands for the mounted console view, not state it renders.
  private readonly runRequestListeners = new Set<Listener>();
  private pendingRunRequests: string[] = [];
  private readonly outputBuffers = new Map<string, OutputBuffers>();
  private readonly storage: AppConsoleStorageLike;
  private readonly persistDelayMs: number;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private hydratePromise: Promise<void> | null = null;
  private historyUpdates: Promise<void> = Promise.resolve();
  private session?: PersistedConsoleSessionRow;
  private readonly dirty = new Map<string, ConsoleCell>();
  // The first index in the contiguous page. Older live commands can remain
  // pinned in memory without preventing paging of the rows between them.
  private pageStart = 1;
  private hydrationController: AbortController | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private releaseFrozen = false;
  private snapshotCache: AppConsoleSnapshot = {
    sessionId: null,
    hydrated: false,
    loadError: null,
    cells: [createDraftCell(1)],
    hasOlder: false,
    loadingOlder: false,
  };

  constructor(options?: {
    storage?: AppConsoleStorageLike;
    persistDelayMs?: number;
  }) {
    this.storage = options?.storage ?? appConsoleStorage;
    this.persistDelayMs = options?.persistDelayMs ?? DEFAULT_PERSIST_DELAY_MS;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    // If an operation started while hidden, show its accumulated text now.
    if (this.listeners.size === 1) {
      for (const [id, buffers] of this.outputBuffers)
        this.showOutput(id, buffers);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): AppConsoleSnapshot {
    return this.snapshotCache;
  }

  /**
   * Ask the App Console view to execute `source` as a new history cell, leaving
   * the user's in-progress draft untouched. Execution needs the React-owned
   * runtime globals (runners, notebook contexts), so the model only queues the
   * request; the mounted view drains it. A request made while the console is
   * not mounted stays queued until the console mounts. Blank source is ignored.
   */
  requestRun(source: string): void {
    if (source.trim() === "") {
      return;
    }
    this.pendingRunRequests.push(source);
    for (const listener of [...this.runRequestListeners]) {
      listener();
    }
  }

  /** Remove and return queued run requests in the order they were made. */
  takePendingRunRequests(): string[] {
    const requests = this.pendingRunRequests;
    this.pendingRunRequests = [];
    return requests;
  }

  /** Be notified when `requestRun` queues a request. */
  subscribeToRunRequests(listener: Listener): () => void {
    this.runRequestListeners.add(listener);
    return () => {
      this.runRequestListeners.delete(listener);
    };
  }

  async hydrate(): Promise<void> {
    if (this.snapshotCache.hydrated) {
      return;
    }
    if (this.hydratePromise) {
      return this.hydratePromise;
    }

    this.hydratePromise = this.doHydrate().finally(() => {
      this.hydratePromise = null;
    });
    return this.hydratePromise;
  }

  /** The background recorder restores only the tail. Fill the first visible
   * page if the console is opened after recording has started. */
  async showHistory(): Promise<void> {
    await this.hydrate();
    if (
      this.listeners.size &&
      this.snapshotCache.cells.length < CONSOLE_PAGE_SIZE
    ) {
      await this.loadOlder(CONSOLE_PAGE_SIZE - this.snapshotCache.cells.length);
    }
  }

  /** Older rows are read-only. Merge into the latest snapshot because output
   * and edits can arrive while this page is loading. */
  async loadOlder(limit = CONSOLE_PAGE_SIZE): Promise<void> {
    const { hasOlder, loadingOlder } = this.snapshotCache;
    if (!this.session || !hasOlder || loadingOlder) return;
    this.replaceSnapshot({
      ...this.snapshotCache,
      loadingOlder: true,
      olderError: undefined,
    });
    try {
      const rows = await this.storage.loadOlderCells(
        this.session,
        this.pageStart,
        limit
      );
      const older = coerceRestoredCells(rows, new Date().toISOString(), true);
      // Never replace a pinned live command with its stored projection,
      // which would misreport an in-progress execution as interrupted.
      const merged = new Map(older.cells.map((cell) => [cell.id, cell]));
      for (const cell of this.snapshotCache.cells) merged.set(cell.id, cell);
      this.pageStart = rows[0]?.index ?? this.pageStart;
      this.replaceSnapshot({
        ...this.snapshotCache,
        loadingOlder: false,
        hasOlder: rows.length === limit && this.pageStart > 1,
        cells: Array.from(merged.values()).sort((a, b) => a.index - b.index),
      });
    } catch {
      this.replaceSnapshot({
        ...this.snapshotCache,
        loadingOlder: false,
        olderError: "Could not load earlier console history. Try again.",
      });
    }
  }

  setDraftSource(source: string): void {
    if (
      !this.snapshotCache.hydrated &&
      source !== this.getCurrentDraftCell()?.source
    )
      this.prepareForExecution();
    if (this.releaseFrozen)
      throw new Error("App Console is frozen for an upgrade");
    this.updateCells((cells) => {
      const draftIndex = this.findDraftIndex(cells);
      if (draftIndex < 0) {
        return [
          ...cells,
          createDraftCell((cells.at(-1)?.index ?? 0) + 1, source),
        ];
      }

      const draft = cells[draftIndex];
      if (draft.source === source) {
        return cells;
      }

      const next = [...cells];
      next[draftIndex] = {
        ...draft,
        source,
      };
      return next;
    });
  }

  copyCellSourceToDraft(cellId: string): void {
    const source =
      this.snapshotCache.cells.find((cell) => cell.id === cellId)?.source ??
      null;
    if (source === null) {
      return;
    }
    this.setDraftSource(source);
  }

  startDraftExecution(): AppConsoleExecutionHandle | null {
    this.prepareForExecution();
    if (this.releaseFrozen)
      throw new Error("App Console is frozen for an upgrade");
    const draft = this.getCurrentDraftCell();
    if (!draft || draft.source.trim() === "") {
      return null;
    }

    const startedAt = new Date().toISOString();
    this.outputBuffers.set(draft.id, {
      stdout: "",
      stderr: "",
    });
    this.updateCells((cells) =>
      cells.map((cell) =>
        cell.id === draft.id
          ? {
              ...cell,
              status: "running",
              startedAt,
              completedAt: undefined,
              exitCode: undefined,
              outputs: [],
            }
          : cell
      )
    );

    return {
      cellId: draft.id,
      source: draft.source,
    };
  }

  startExternalExecution(source: string): AppConsoleExecutionHandle | null {
    this.prepareForExecution();
    if (this.releaseFrozen)
      throw new Error("App Console is frozen for an upgrade");
    if (source.trim() === "") {
      return null;
    }

    const startedAt = new Date().toISOString();
    const runningCell: ConsoleCell = {
      ...createDraftCell(0, source),
      status: "running",
      startedAt,
      outputs: [],
    };
    this.outputBuffers.set(runningCell.id, {
      stdout: "",
      stderr: "",
    });

    // Keep absolute persisted indexes across pages. Inserting a command
    // before the draft changes only those two rows.
    this.updateCells((cells) => {
      const draft = this.getCurrentDraftCell();
      const index = draft?.index ?? (cells.at(-1)?.index ?? 0) + 1;
      return [
        ...(draft ? cells.slice(0, -1) : cells),
        { ...runningCell, index },
        draft ? { ...draft, index: index + 1 } : createDraftCell(index + 1),
      ];
    });

    return {
      cellId: runningCell.id,
      source,
    };
  }

  appendStdout(cellId: string, chunk: string): void {
    this.appendOutput(cellId, "stdout", chunk);
  }

  appendStderr(cellId: string, chunk: string): void {
    this.appendOutput(cellId, "stderr", chunk);
  }

  completeExecution(
    cellId: string,
    result: { exitCode: number; result?: unknown }
  ): void {
    const buffers = this.outputBuffers.get(cellId) ?? {
      stdout: "",
      stderr: "",
    };
    this.outputBuffers.delete(cellId);
    const completedAt = new Date().toISOString();
    const nextStatus: ConsoleCell["status"] =
      result.exitCode === 0 ? "success" : "error";

    this.updateCells((cells) => {
      const next = cells.map((cell) =>
        cell.id === cellId
          ? {
              ...cell,
              status: nextStatus,
              completedAt,
              exitCode: result.exitCode,
              outputs: [
                ...createStdTextOutputs(buffers.stdout, buffers.stderr),
                ...createResultOutput(result.result),
              ],
            }
          : cell
      );

      return this.ensureTrailingDraft(next);
    });
  }

  failExecution(
    cellId: string,
    error: { exitCode?: number; message?: string }
  ): void {
    const current = this.outputBuffers.get(cellId) ?? {
      stdout: "",
      stderr: "",
    };
    const stderr = `${current.stderr}${withTrailingNewline(error.message ?? "")}`;
    this.outputBuffers.delete(cellId);
    const completedAt = new Date().toISOString();

    this.updateCells((cells) => {
      const next = cells.map((cell) =>
        cell.id === cellId
          ? {
              ...cell,
              status: "error" as const,
              completedAt,
              exitCode: error.exitCode ?? 1,
              outputs: createStdTextOutputs(current.stdout, stderr),
            }
          : cell
      );

      return this.ensureTrailingDraft(next);
    });
  }

  dispose(): void {
    this.hydrationController?.abort();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.listeners.clear();
    this.runRequestListeners.clear();
    this.pendingRunRequests = [];
    this.outputBuffers.clear();
  }

  /** Queue console recording independently of code execution. Healthy history
   * restores before new output is inserted; failed history uses the live model.
   * Reload preparation drains this queue so accepted output is not discarded. */
  queueHistoryUpdate(update: () => void): void {
    if (!this.snapshotCache.hydrated) {
      this.historyUpdates = this.historyUpdates.then(() => this.hydrate());
    }
    this.historyUpdates = this.historyUpdates.then(update).catch((error) => {
      appLogger.error("Failed to record App Console update", {
        attrs: {
          scope: "app_console.history",
          errorName: error instanceof Error ? error.name : "unknown",
        },
      });
    });
  }

  /** History must never gate execution. Preserve the live draft and detach from
   * unread history; late reads cannot replace these cells or enable persistence. */
  private prepareForExecution(): void {
    if (!this.snapshotCache.hydrated) this.useTemporaryHistory();
  }

  private useTemporaryHistory(): void {
    this.hydrationController?.abort();
    this.session = undefined;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.replaceSnapshot({
      ...this.snapshotCache,
      hydrated: true,
      loadError:
        "Console history is unavailable. New commands and drafts are kept only in this tab; saved history has not been changed.",
    });
  }

  private async doHydrate(): Promise<void> {
    const controller = new AbortController();
    this.hydrationController = controller;
    try {
      await boundedStorage(
        "console.hydrate",
        (signal) => this.restoreHistory(signal),
        controller.signal,
        5000
      );
    } catch (error) {
      appLogger.warn("Console history unavailable; retaining in-memory cells", {
        attrs: {
          scope: "app_console.history",
          errorName: error instanceof Error ? error.name : "unknown",
        },
      });
      if (!this.snapshotCache.hydrated) this.useTemporaryHistory();
    } finally {
      this.hydrationController = null;
    }
  }

  private async restoreHistory(signal: AbortSignal): Promise<void> {
    const now = new Date().toISOString();
    const limit = this.listeners.size ? CONSOLE_PAGE_SIZE : 1;
    const restored = await this.storage.loadLatestSession(signal, limit);
    signal.throwIfAborted();
    if (!restored) {
      const session = await this.storage.createSession(now, signal);
      signal.throwIfAborted();
      const nextCells = this.ensureTrailingDraft(this.snapshotCache.cells);
      await this.persistRows(nextCells, session.id, now, signal);
      signal.throwIfAborted();
      this.session = session;
      this.replaceSnapshot({
        ...this.snapshotCache,
        sessionId: session.id,
        hydrated: true,
        loadError: null,
        cells: nextCells,
      });
      return;
    }

    const recovered = coerceRestoredCells(restored.cells, now);
    // Project recovery in memory. Reading a page never rewrites history.

    signal.throwIfAborted();
    this.session = restored.session;
    this.pageStart = recovered.cells[0].index;
    this.replaceSnapshot({
      ...this.snapshotCache,
      sessionId: restored.session.id,
      hydrated: true,
      loadError: null,
      cells: recovered.cells,
      hasOlder: restored.cells.length === limit && this.pageStart > 1,
    });
  }

  private appendOutput(
    cellId: string,
    kind: keyof OutputBuffers,
    chunk: string
  ): void {
    if (!chunk) {
      return;
    }

    const buffers = this.outputBuffers.get(cellId);
    if (!buffers) return;
    buffers[kind] += chunk;
    // Recording while hidden needs no render snapshots or per-chunk encoding.
    // Completion saves the final accumulated text even without a subscriber.
    if (this.listeners.size) this.showOutput(cellId, buffers);
  }

  private showOutput(cellId: string, buffers: OutputBuffers): void {
    this.updateCells((cells) =>
      cells.map((cell) =>
        cell.id === cellId
          ? {
              ...cell,
              outputs: createStdTextOutputs(buffers.stdout, buffers.stderr),
            }
          : cell
      )
    );
  }

  private getCurrentDraftCell(): ConsoleCell | null {
    const cells = this.snapshotCache.cells;
    const draft = cells[cells.length - 1];
    return draft?.status === "draft" ? draft : null;
  }

  private findDraftIndex(cells: ConsoleCell[]): number {
    return cells.findIndex((cell) => cell.status === "draft");
  }

  private ensureTrailingDraft(cells: ConsoleCell[]): ConsoleCell[] {
    const last = cells.at(-1);
    if (last?.status === "draft") return cells;
    return [...cells, createDraftCell((last?.index ?? 0) + 1)];
  }

  /** Edits replace cells in place or append to the tail. Loading an older page
   * bypasses this method so read-only rows never become dirty. */
  private updateCells(updater: (cells: ConsoleCell[]) => ConsoleCell[]): void {
    const previous = this.snapshotCache.cells;
    const cells = updater(previous);
    if (cells === previous) return;
    if (this.session) {
      cells.forEach((cell, i) => {
        if (cell !== previous[i]) this.dirty.set(cell.id, cell);
      });
      this.schedulePersist();
    }
    this.replaceSnapshot({ ...this.snapshotCache, cells });
  }

  private replaceSnapshot(next: AppConsoleSnapshot): void {
    this.snapshotCache = next;
    this.emit();
  }

  private emit(): void {
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch (error) {
        console.error("AppConsoleData listener failed", error);
      }
    });
  }

  private schedulePersist(): void {
    // Coalesce bursts without indefinitely deferring writes during a stream.
    if (this.persistTimer) return;

    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist().catch((error) => {
        appLogger.warn("Failed to persist App Console state", {
          attrs: {
            scope: "app_console.history",
            errorName: error instanceof Error ? error.name : "unknown",
          },
        });
      });
    }, this.persistDelayMs);
  }

  /** Flush the latest draft after earlier writes; failure is an upgrade blocker. */
  async flushForRelease(signal?: AbortSignal): Promise<void> {
    if (this.hydratePromise) await this.hydratePromise;
    await this.historyUpdates;
    // A timed-out reload must not freeze the console when hydration resolves late.
    signal?.throwIfAborted();
    if (!this.snapshotCache.hydrated) return;
    if (!this.session) throw new Error("App Console drafts cannot be saved");
    if (this.snapshotCache.cells.some((cell) => cell.status === "running"))
      throw new Error("App Console is running");
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.releaseFrozen = true;
    try {
      await this.persist();
    } catch (error) {
      this.releaseFrozen = false;
      throw error;
    }
  }

  /** A failed preparation leaves this tab editable; no reload was authorized. */
  resumeAfterFailedPreparation(): void {
    this.releaseFrozen = false;
  }

  private persist(): Promise<void> {
    const sessionId = this.snapshotCache.sessionId;
    if (!sessionId) return Promise.resolve();
    this.persistChain = this.persistChain
      .catch(() => {})
      .then(async () => {
        const pending = Array.from(this.dirty.values());
        if (!pending.length) return;
        // Write each moved draft before or alongside the command that takes
        // its old index, even if a later batch fails or the tab closes.
        pending.sort((a, b) => b.index - a.index);
        await this.persistRows(pending, sessionId, new Date().toISOString());
        // A newer edit may have arrived during the save. Only clear the exact
        // snapshots we committed. A failed write leaves them dirty for retry.
        for (const cell of pending) {
          if (this.dirty.get(cell.id) === cell) this.dirty.delete(cell.id);
        }
        this.trimHiddenHistory();
      });
    return this.persistChain;
  }

  /** A long-lived headless agent needs only the tail in memory. Keep unsaved
   * and active rows until the next successful save. */
  private trimHiddenHistory(): void {
    const { cells, loadingOlder } = this.snapshotCache;
    if (
      this.listeners.size ||
      loadingOlder ||
      cells.length <= CONSOLE_PAGE_SIZE
    )
      return;
    const tail = cells.length - CONSOLE_PAGE_SIZE;
    const keep = cells.filter(
      (cell, i) =>
        i >= tail || cell.status === "running" || this.dirty.has(cell.id)
    );
    if (keep.length === cells.length) return;
    this.pageStart = cells[tail].index;
    this.replaceSnapshot({
      ...this.snapshotCache,
      cells: keep,
      hasOlder: true,
    });
  }

  private async persistRows(
    cells: ConsoleCell[],
    sessionId: string,
    updatedAt: string,
    signal?: AbortSignal
  ): Promise<void> {
    for (let start = 0; start < cells.length; start += CONSOLE_PAGE_SIZE) {
      await this.storage.saveCells(
        cells.slice(start, start + CONSOLE_PAGE_SIZE).map((cell) => ({
          ...cell,
          sessionId,
          updatedAt,
        })),
        signal
      );
    }
    signal?.throwIfAborted();
    await this.storage.touchSession(sessionId, updatedAt, signal);
  }
}
