// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  PersistedConsoleCellRow,
  PersistedConsoleSessionRow,
} from "../../components/AppConsole/model";
import { AppConsoleData } from "./AppConsoleData";

function decodeOutputs(
  rows: Array<{ items?: Array<{ data?: Uint8Array }> }>
): string {
  const decoder = new TextDecoder();
  return rows
    .flatMap((row) => row.items ?? [])
    .map((item) => decoder.decode(item?.data ?? new Uint8Array()))
    .join("");
}

function createStorageStub() {
  let session: PersistedConsoleSessionRow | null = null;
  let cells: PersistedConsoleCellRow[] = [];

  return {
    storage: {
      async createSession(now = new Date().toISOString()) {
        session = {
          id: "session-1",
          createdAt: now,
          updatedAt: now,
        };
        return session;
      },
      async loadLatestSession(_signal?: AbortSignal, limit = 50) {
        if (!session) {
          return null;
        }
        return {
          session,
          cells: cells.slice(-limit),
        };
      },
      async loadOlderCells(
        _session: PersistedConsoleSessionRow,
        beforeIndex: number,
        limit: number
      ) {
        return cells.filter((cell) => cell.index < beforeIndex).slice(-limit);
      },
      async saveCells(rows: PersistedConsoleCellRow[]) {
        const byId = new Map(cells.map((cell) => [cell.id, cell]));
        for (const row of rows) byId.set(row.id, { ...row });
        cells = Array.from(byId.values()).sort((a, b) => a.index - b.index);
      },
      async touchSession(
        sessionId: string,
        updatedAt = new Date().toISOString()
      ) {
        session = sessionId
          ? {
              id: sessionId,
              createdAt: session?.createdAt ?? updatedAt,
              updatedAt,
            }
          : null;
      },
    },
    getRows() {
      return cells;
    },
  };
}

describe("AppConsoleData", () => {
  const instances: AppConsoleData[] = [];

  afterEach(() => {
    instances.splice(0).forEach((instance) => instance.dispose());
  });

  it("keeps the current draft while an external execution streams output", async () => {
    const { storage, getRows } = createStorageStub();
    const data = new AppConsoleData({
      storage,
      persistDelayMs: 0,
    });
    instances.push(data);

    await data.hydrate();
    data.setDraftSource("user draft");

    const execution = data.startExternalExecution("console.log('tool')");
    expect(execution).not.toBeNull();

    const runningSnapshot = data.getSnapshot();
    expect(runningSnapshot.cells).toHaveLength(2);
    expect(runningSnapshot.cells[0]?.status).toBe("running");
    expect(runningSnapshot.cells[0]?.source).toBe("console.log('tool')");
    expect(runningSnapshot.cells[1]?.status).toBe("draft");
    expect(runningSnapshot.cells[1]?.source).toBe("user draft");

    data.appendStdout(execution!.cellId, "stdout\n");
    data.appendStderr(execution!.cellId, "stderr\n");
    data.completeExecution(execution!.cellId, { exitCode: 0 });

    const completedSnapshot = data.getSnapshot();
    expect(completedSnapshot.cells).toHaveLength(2);
    expect(completedSnapshot.cells[0]?.status).toBe("success");
    expect(decodeOutputs(completedSnapshot.cells[0]?.outputs ?? [])).toContain(
      "stdout"
    );
    expect(decodeOutputs(completedSnapshot.cells[0]?.outputs ?? [])).toContain(
      "stderr"
    );
    expect(completedSnapshot.cells[1]?.status).toBe("draft");
    expect(completedSnapshot.cells[1]?.source).toBe("user draft");

    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(getRows()).toHaveLength(2);
  });

  it("queues run requests in order and hands them out once", () => {
    const { storage } = createStorageStub();
    const data = new AppConsoleData({ storage, persistDelayMs: 0 });
    instances.push(data);

    data.requestRun("first()");
    data.requestRun("second()");

    expect(data.takePendingRunRequests()).toEqual(["first()", "second()"]);
    expect(data.takePendingRunRequests()).toEqual([]);
  });

  it("ignores blank run requests", () => {
    const { storage } = createStorageStub();
    const data = new AppConsoleData({ storage, persistDelayMs: 0 });
    instances.push(data);
    const listener = vi.fn();
    data.subscribeToRunRequests(listener);

    data.requestRun("  \n");

    expect(listener).not.toHaveBeenCalled();
    expect(data.takePendingRunRequests()).toEqual([]);
  });

  it("notifies run request subscribers until they unsubscribe", () => {
    const { storage } = createStorageStub();
    const data = new AppConsoleData({ storage, persistDelayMs: 0 });
    instances.push(data);
    const listener = vi.fn();
    const unsubscribe = data.subscribeToRunRequests(listener);

    data.requestRun("one()");
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    data.requestRun("two()");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

it("waits for draft persistence and retains the draft when saving fails", async () => {
  const { storage, getRows } = createStorageStub();
  const data = new AppConsoleData({ storage, persistDelayMs: 60000 });
  try {
    await data.hydrate();
    data.setDraftSource("unsent private draft");
    const save = vi
      .spyOn(storage, "saveCells")
      .mockRejectedValueOnce(new Error("quota"));
    await expect(data.flushForRelease()).rejects.toThrow("quota");
    data.setDraftSource("recovered draft");
    await data.flushForRelease();
    expect(save).toHaveBeenCalledTimes(2);
    expect(getRows().some((row) => row.source === "recovered draft")).toBe(
      true
    );
    expect(() => data.startExternalExecution("new operation")).toThrow(
      "frozen"
    );
    data.resumeAfterFailedPreparation();
    data.setDraftSource("still editable");
  } finally {
    data.dispose();
  }
});

it("runs without history and ignores a late read without overwriting the live draft", async () => {
  const { storage } = createStorageStub();
  let finish!: (
    value: Awaited<ReturnType<typeof storage.loadLatestSession>>
  ) => void;
  storage.loadLatestSession = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<typeof storage.loadLatestSession>>>(
        (resolve) => {
          finish = resolve;
        }
      )
  );
  const save = vi.spyOn(storage, "saveCells");
  const create = vi.spyOn(storage, "createSession");
  const data = new AppConsoleData({ storage, persistDelayMs: 0 });
  const pending = data.hydrate();
  await Promise.resolve();
  data.setDraftSource("keep this unsent draft");
  const execution = data.startExternalExecution("console.log('health-check')")!;
  data.appendStdout(execution.cellId, "health-check\n");
  data.completeExecution(execution.cellId, { exitCode: 0 });
  finish(null);
  await pending;
  expect(data.getSnapshot().hydrated).toBe(true);
  expect(data.getSnapshot().loadError).toContain("only in this tab");
  expect(data.getSnapshot().cells.at(-1)?.source).toBe(
    "keep this unsent draft"
  );
  expect(decodeOutputs(data.getSnapshot().cells[0].outputs)).toContain(
    "health-check"
  );
  expect(save).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  await expect(data.flushForRelease()).rejects.toThrow("cannot be saved");
  data.dispose();
});

it("bounds hydration even when storage never responds, retaining an editable console", async () => {
  vi.useFakeTimers();
  const { storage } = createStorageStub();
  storage.loadLatestSession = () => new Promise(() => {});
  const data = new AppConsoleData({ storage });
  try {
    const pending = data.hydrate();
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(data.getSnapshot().hydrated).toBe(true);
    data.setDraftSource("still editable");
    expect(data.startDraftExecution()?.source).toBe("still editable");
  } finally {
    data.dispose();
    vi.useRealTimers();
  }
});

it("records fast external commands after healthy history and drains them before reload", async () => {
  const { storage, getRows } = createStorageStub();
  const original = new AppConsoleData({ storage });
  await original.hydrate();
  original.setDraftSource("saved draft");
  await original.flushForRelease();
  original.dispose();
  const saved = await storage.loadLatestSession();
  let finish!: (value: typeof saved) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  vi.spyOn(storage, "loadLatestSession").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
        markStarted();
      })
  );
  const data = new AppConsoleData({ storage });
  let execution: ReturnType<AppConsoleData["startExternalExecution"]> = null;
  data.queueHistoryUpdate(() => {
    execution = data.startExternalExecution("health-check");
  });
  data.queueHistoryUpdate(() => {
    data.appendStdout(execution!.cellId, "done\n");
  });
  data.queueHistoryUpdate(() => {
    data.completeExecution(execution!.cellId, { exitCode: 0 });
  });
  const flush = data.flushForRelease();
  try {
    await started;
    finish(saved);
    await flush;
    expect(data.getSnapshot().loadError).toBeNull();
    expect(
      data.getSnapshot().cells.find((cell) => cell.status === "draft")?.source
    ).toBe("saved draft");
    expect(getRows().find((row) => row.source === "health-check")?.status).toBe(
      "success"
    );
  } finally {
    data.dispose();
  }
});

it("records hidden commands from the last cell and only saves changed rows", async () => {
  const { storage, getRows } = createStorageStub();
  const session = await storage.createSession();
  await storage.saveCells(
    Array.from({ length: 120 }, (_, i) => ({
      id: `row-${i}`,
      index: i + 1,
      status: i === 119 ? "draft" : "success",
      source: i === 119 ? "unsent" : `command-${i}`,
      outputs: [],
      sessionId: session.id,
      updatedAt: session.updatedAt,
    }))
  );
  const data = new AppConsoleData({ storage, persistDelayMs: 60000 });
  const save = vi.spyOn(storage, "saveCells");
  const load = vi.spyOn(storage, "loadLatestSession");
  try {
    await data.hydrate();
    expect(load).toHaveBeenCalledWith(expect.any(AbortSignal), 1);
    expect(data.getSnapshot().cells).toHaveLength(1);
    const command = data.startExternalExecution("stream()")!;
    const hidden = data.getSnapshot();
    for (let i = 0; i < 100; i++) data.appendStdout(command.cellId, "x");
    expect(data.getSnapshot()).toBe(hidden);
    const unsubscribe = data.subscribe(() => {});
    expect(decodeOutputs(data.getSnapshot().cells[0].outputs)).toBe(
      "x".repeat(100)
    );
    await data.showHistory();
    expect(data.getSnapshot().cells[0].index).toBe(72);
    expect(data.getSnapshot().cells.at(-1)?.source).toBe("unsent");
    unsubscribe();
    data.appendStderr(command.cellId, "done");
    data.completeExecution(command.cellId, { exitCode: 0 });
    await data.flushForRelease();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].map((cell) => cell.index)).toEqual([121, 120]);
    expect(getRows()).toHaveLength(121);
    expect(decodeOutputs(getRows()[119].outputs)).toBe(
      "x".repeat(100) + "done"
    );
    expect(getRows()[120]).toMatchObject({ source: "unsent", status: "draft" });
    expect(data.getSnapshot().cells).toHaveLength(50);
  } finally {
    data.dispose();
  }
});

it("keeps the newest draft dirty if an older save finishes after an edit", async () => {
  const { storage, getRows } = createStorageStub();
  const data = new AppConsoleData({ storage, persistDelayMs: 0 });
  try {
    await data.hydrate();
    const save = storage.saveCells;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writes = vi
      .spyOn(storage, "saveCells")
      .mockImplementationOnce(async (rows) => {
        await held;
        await save(rows);
      });
    data.setDraftSource("early");
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
    data.setDraftSource("late");
    release();
    await data.flushForRelease();
    expect(writes).toHaveBeenCalledTimes(2);
    expect(getRows().at(-1)?.source).toBe("late");
  } finally {
    data.dispose();
  }
});

it("bounds burst writes and merges earlier pages with incoming commands", async () => {
  const { storage, getRows } = createStorageStub();
  const data = new AppConsoleData({ storage, persistDelayMs: 60000 });
  try {
    await data.hydrate();
    const writes = vi.spyOn(storage, "saveCells");
    for (let i = 0; i < 120; i++) {
      const command = data.startExternalExecution(`command-${i}`)!;
      data.completeExecution(command.cellId, { exitCode: 0 });
    }
    await data.flushForRelease();
    data.resumeAfterFailedPreparation();
    expect(writes.mock.calls.map(([rows]) => rows.length)).toEqual([
      50, 50, 21,
    ]);
    expect(getRows().map((cell) => cell.index)).toEqual(
      Array.from({ length: 121 }, (_, i) => i + 1)
    );
    expect(data.getSnapshot().cells).toHaveLength(50);
    data.subscribe(() => {});
    vi.spyOn(storage, "loadOlderCells").mockRejectedValueOnce(
      new Error("transient")
    );
    await data.loadOlder();
    expect(data.getSnapshot().olderError).toBeTruthy();
    const loading = data.loadOlder();
    const extra = data.startExternalExecution("extra")!;
    data.setDraftSource("my draft");
    await loading;
    data.completeExecution(extra.cellId, { exitCode: 0 });
    await data.loadOlder();
    const result = data.getSnapshot();
    expect(result.olderError).toBeUndefined();
    expect(result.hasOlder).toBe(false);
    expect(result.cells.map((cell) => cell.index)).toEqual(
      Array.from({ length: 122 }, (_, i) => i + 1)
    );
    expect(result.cells.at(-2)?.source).toBe("extra");
    expect(result.cells.at(-1)?.source).toBe("my draft");
    await data.flushForRelease();
    expect(writes.mock.calls.at(-1)?.[0]).toHaveLength(2);
  } finally {
    data.dispose();
  }
});

it("keeps a running command while paging through a long hidden session", async () => {
  const { storage } = createStorageStub();
  const data = new AppConsoleData({ storage, persistDelayMs: 0 });
  try {
    await data.hydrate();
    const active = data.startExternalExecution("long running")!;
    for (let i = 0; i < 110; i++) {
      const command = data.startExternalExecution(`command-${i}`)!;
      data.completeExecution(command.cellId, { exitCode: 0 });
    }
    await vi.waitFor(() => expect(data.getSnapshot().cells).toHaveLength(51));
    expect(data.getSnapshot().cells[0].id).toBe(active.cellId);
    data.subscribe(() => {});
    await data.loadOlder();
    await data.loadOlder();
    const { cells } = data.getSnapshot();
    expect(cells.map((cell) => cell.index)).toEqual(
      Array.from({ length: 112 }, (_, i) => i + 1)
    );
    expect(cells[0].status).toBe("running");
    data.completeExecution(active.cellId, { exitCode: 0 });
    expect(data.getSnapshot().cells[0].status).toBe("success");
  } finally {
    data.dispose();
  }
});

it("moves the saved draft before reusing its index across a batch boundary", async () => {
  const { storage, getRows } = createStorageStub();
  const data = new AppConsoleData({ storage, persistDelayMs: 0 });
  try {
    await data.hydrate();
    data.setDraftSource("preserved draft");
    const commands = Array.from(
      { length: 49 },
      (_, i) => data.startExternalExecution(`running-${i}`)!
    );
    await vi.waitFor(() => expect(getRows()).toHaveLength(50));
    const save = storage.saveCells;
    vi.spyOn(storage, "saveCells")
      .mockImplementationOnce(save)
      .mockRejectedValueOnce(new Error("batch failed"));
    for (const command of commands)
      data.completeExecution(command.cellId, { exitCode: 0 });
    const last = data.startExternalExecution("takes old draft index")!;
    data.completeExecution(last.cellId, { exitCode: 0 });
    await expect(data.flushForRelease()).rejects.toThrow("batch failed");
    expect(getRows().at(-1)).toMatchObject({
      index: 51,
      status: "draft",
      source: "preserved draft",
    });
    expect(new Set(getRows().map((row) => row.index)).size).toBe(
      getRows().length
    );
    await data.flushForRelease();
    expect(getRows().every((row) => row.status !== "running")).toBe(true);
  } finally {
    data.dispose();
  }
});
