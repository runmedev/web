import { create } from "@bufbuild/protobuf";
import { Code } from "@buf/googleapis_googleapis.bufbuild_es/google/rpc/code_pb";
import { RunIntent, type StreamsLike } from "@runmedev/renderers";
import { Subject } from "rxjs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  MimeType,
  RunmeExecutionState,
  RunmeMetadataKey,
  parser_pb,
} from "../contexts/CellContext";
import { googleAnalytics } from "./googleAnalytics";
import { appLogger } from "./logging/runtime";
import { appState } from "./runtime/AppState";
import {
  APPKERNEL_RUNNER_NAME,
  APPKERNEL_SANDBOX_RUNNER_NAME,
} from "./runtime/appKernel";
import { __resetTabIdForTests, getClaimedSessionId } from "./tabIdentity";

const mockRunner = {
  name: "mock-runner",
  endpoint: "https://runner.example.com",
  reconnect: true,
  interceptors: [],
};

const tokenMocks = vi.hoisted(() => ({
  getAuthData: vi.fn().mockResolvedValue(null),
}));

vi.mock("./token", () => ({
  getAuthData: tokenMocks.getAuthData,
}));

vi.mock("@runmedev/renderers", () => {
  class FakeStreams {
    stdout = new Subject<Uint8Array>();
    stderr = new Subject<Uint8Array>();
    exitCode = new Subject<number>();
    pid = new Subject<number>();
    mimeType = new Subject<string>();
    errors = new Subject<Error>();
    knownID: string;
    runID: string;
    sequence: number;
    options: unknown;
    constructor(opts: {
      knownID: string;
      runID: string;
      sequence: number;
      options: unknown;
    }) {
      this.knownID = opts.knownID;
      this.runID = opts.runID;
      this.sequence = opts.sequence;
      this.options = opts.options;
    }
    connect() {
      return new Subject<void>();
    }
    sendExecuteRequest = vi.fn();
    setCallback = vi.fn();
    close = vi.fn();
  }

  return {
    Streams: FakeStreams,
    Heartbeat: { INITIAL: "INITIAL" },
    RunIntent: {
      START: "RUN_INTENT_START",
      RESUME: "RUN_INTENT_RESUME",
    },
    genRunID: () => "run-generated",
    ClientMessages: {},
    setContext: vi.fn(),
  };
});

vi.mock("./runtime/sandboxJsKernel", () => ({
  SandboxJSKernel: class {
    private readonly bridge: {
      call: (method: string, args: unknown[]) => Promise<unknown> | unknown;
    };
    private readonly hooks: {
      onStdout?: (data: string) => void;
      onStderr?: (data: string) => void;
      onExit?: (exitCode: number) => void;
    };

    constructor({
      bridge,
      hooks = {},
    }: {
      bridge: {
        call: (method: string, args: unknown[]) => Promise<unknown> | unknown;
      };
      hooks?: {
        onStdout?: (data: string) => void;
        onStderr?: (data: string) => void;
        onExit?: (exitCode: number) => void;
      };
    }) {
      this.bridge = bridge;
      this.hooks = hooks;
    }

    async run(source: string): Promise<void> {
      let exitCode = 0;
      try {
        if (source.includes("agents.monitor")) {
          await this.bridge.call("agents.monitor", ["sess_test", { pageSize: 25 }]);
        }
        if (source.includes("runme.getCurrentNotebook")) {
          const notebook = (await this.bridge.call(
            "runme.getCurrentNotebook",
            [],
          )) as {
            name?: string;
            cellCount?: number;
          } | null;
          this.hooks.onStdout?.(`${notebook?.name ?? ""}\n`);
          this.hooks.onStdout?.(`${notebook?.cellCount ?? ""}\n`);
        }
        if (source.includes("runme.clear")) {
          const message = await this.bridge.call("runme.clear", [undefined]);
          this.hooks.onStdout?.(`${String(message)}\n`);
        }
        if (source.includes("notebooks.get")) {
          const doc = (await this.bridge.call("notebooks.get", [
            undefined,
          ])) as {
            summary?: { name?: string };
            notebook?: { cells?: unknown[] };
          };
          this.hooks.onStdout?.(`${doc?.summary?.name ?? ""}\n`);
          this.hooks.onStdout?.(`${doc?.notebook?.cells?.length ?? 0}\n`);
        }
        if (source.includes("notebooks.refresh")) {
          await this.bridge.call("notebooks.refresh", [{ target: { uri: "nb://test" } }]);
        }
        if (source.includes("notebooks.requestWriteAccess")) {
          const doc = (await this.bridge.call(
            "notebooks.requestWriteAccess",
            [
              {
                target: { uri: "nb://test" },
              },
            ],
          )) as { summary?: { name?: string } };
          this.hooks.onStdout?.(`${doc?.summary?.name ?? ""}\n`);
        }
        if (source.includes("notebooks.embed")) {
          const result = (await this.bridge.call("notebooks.embed", [
            "data:image/png;base64,AQID",
            { name: "sandbox.png" },
          ])) as { cell?: { languageId?: string } };
          this.hooks.onStdout?.(`${result.cell?.languageId ?? ""}\n`);
        }
        if (source.includes("app.getVersion")) {
          this.hooks.onStdout?.(`${JSON.stringify(await this.bridge.call("app.getVersion", []))}\n`);
        }
        if (source.includes("app.getSessionID")) {
          const sessionId = await this.bridge.call("app.getSessionID", []);
          this.hooks.onStdout?.(`${String(sessionId)}\n`);
        }
      } catch (error) {
        exitCode = 1;
        this.hooks.onStderr?.(`${String(error)}\n`);
      } finally {
        this.hooks.onExit?.(exitCode);
      }
    }
  },
}));

const runnerStore = new Map<string, any>();
let defaultRunnerName: string | null = null;
const getWithFallback = vi.fn((name?: string | null) => {
  if (name && runnerStore.has(name)) {
    return runnerStore.get(name);
  }
  if (defaultRunnerName && runnerStore.has(defaultRunnerName)) {
    return runnerStore.get(defaultRunnerName);
  }
  return mockRunner;
});
const runnersManager = {
  getWithFallback,
  list: vi.fn(() => [...runnerStore.values()]),
  get: vi.fn((name: string) => runnerStore.get(name)),
  update: vi.fn((name: string, endpoint: string, reconnect = true) => {
    const next = { name, endpoint, reconnect, interceptors: [] };
    runnerStore.set(name, next);
    if (!defaultRunnerName) {
      defaultRunnerName = name;
    }
    return next;
  }),
  delete: vi.fn((name: string) => {
    runnerStore.delete(name);
    if (defaultRunnerName === name) {
      defaultRunnerName =
        runnerStore.size > 0 ? [...runnerStore.keys()][0] : null;
    }
  }),
  getDefaultRunnerName: vi.fn(() => defaultRunnerName),
  setDefault: vi.fn((name: string) => {
    if (runnerStore.has(name)) {
      defaultRunnerName = name;
    }
  }),
};
vi.mock("./runtime/runnersManager", () => ({
  DEFAULT_RUNNER_PLACEHOLDER: "<default>",
  getRunnersManager: () => runnersManager,
}));

let bindStreamsToCell: typeof import("./notebookData").bindStreamsToCell;
let NotebookData: typeof import("./notebookData").NotebookData;

type FakeStreams = StreamsLike & {
  stdout$: Subject<Uint8Array>;
  stderr$: Subject<Uint8Array>;
  exitCode$: Subject<number>;
  pid$: Subject<number>;
  mimeType$: Subject<string>;
  errors$: Subject<Error | { code: Code; message: string }>;
};

function makeFakeStreams(): FakeStreams {
  const stdout$ = new Subject<Uint8Array>();
  const stderr$ = new Subject<Uint8Array>();
  const exitCode$ = new Subject<number>();
  const pid$ = new Subject<number>();
  const mimeType$ = new Subject<string>();
  const errors$ = new Subject<Error | { code: Code; message: string }>();

  return {
    stdout: stdout$,
    stderr: stderr$,
    exitCode: exitCode$,
    pid: pid$,
    mimeType: mimeType$,
    errors: errors$,
    stdout$,
    stderr$,
    exitCode$,
    pid$,
    mimeType$,
    errors$,
    connect: () => stdout$, // not used in tests
    sendExecuteRequest: () => {},
    setCallback: () => {},
    close: () => {
      stdout$.complete();
      stderr$.complete();
      exitCode$.complete();
      pid$.complete();
      mimeType$.complete();
      errors$.complete();
    },
  } as unknown as FakeStreams;
}

beforeAll(async () => {
  ({ bindStreamsToCell, NotebookData } = await import("./notebookData"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  appState.setDriveNotebookStore(null);
  appState.setLocalNotebooks(null);
  appState.setOpenNotebookHandler(null);
  appState.setLoadNotebookHandler(null);
  appState.setFocusNotebookHandler(null);
  runnerStore.clear();
  defaultRunnerName = null;
  tokenMocks.getAuthData.mockReset().mockResolvedValue(null);
  __resetTabIdForTests();
  window.history.replaceState(null, "", "/");
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 200,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("bindStreamsToCell", () => {
  it.each([APPKERNEL_RUNNER_NAME, APPKERNEL_SANDBOX_RUNNER_NAME])(
    'renders a typed agent widget from %s without keeping cell execution running',
    async (runnerName) => {
      const cell = create(parser_pb.CellSchema, {
        refId: 'agent-widget-cell',
        kind: parser_pb.CellKind.CODE,
        languageId: 'javascript',
        metadata: { [RunmeMetadataKey.RunnerName]: runnerName },
        value:
          'await agents.monitor("sess_test", { pageSize: 25 }); console.log("mounted");',
      })
      const model = new NotebookData({
        notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
        uri: 'nb://agents',
        name: 'agents.runme',
        notebookStore: null,
        loaded: true,
      })
      model.runCodeCell(cell)
      await waitForCondition(
        () =>
          model.getCellSnapshot(cell.refId)?.metadata?.[
            RunmeMetadataKey.ExitCode
          ] === '0'
      )
      const output = model
        .getCellSnapshot(cell.refId)
        ?.outputs.flatMap((o) => o.items)
        .find((i) => i.mime === 'application/vnd.runme.agent-monitor+json')
      expect(output).toBeTruthy()
      expect(JSON.parse(new TextDecoder().decode(output!.data))).toMatchObject({
        version: 1,
        sessionId: 'sess_test',
        pageSize: 25,
      })
    }
  )

  it("appends stdout/stderr to existing outputs", () => {
    const refId = "cell-1";
    const cell = create(parser_pb.CellSchema, {
      refId,
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {},
    });

    let current = cell;
    const getCell = () => current;
    const updateCell = (next: typeof cell) => {
      current = next;
    };

    const fake = makeFakeStreams();
    bindStreamsToCell({
      refId,
      streams: fake,
      intent: RunIntent.START,
      getCell,
      updateCell,
    });

    fake.stdout$.next(new TextEncoder().encode("hello"));
    fake.stdout$.next(new TextEncoder().encode(" world"));
    fake.stderr$.next(new TextEncoder().encode("oops"));
    fake.stderr$.next(new TextEncoder().encode(" again"));
    // Stdout chunks without a newline are flushed when the run exits.
    fake.exitCode$.next(0);

    const stdoutItem = current.outputs
      .flatMap((o) => o.items)
      .find((i) => i.mime === MimeType.VSCodeNotebookStdOut);
    const stderrItem = current.outputs
      .flatMap((o) => o.items)
      .find((i) => i.mime === MimeType.VSCodeNotebookStdErr);

    expect(stdoutItem).toBeTruthy();
    expect(new TextDecoder().decode(stdoutItem!.data)).toBe("hello world");
    expect(stderrItem).toBeTruthy();
    expect(new TextDecoder().decode(stderrItem!.data)).toBe("oops again");
  });

  it("updates pid and clears it when exit code arrives", () => {
    const refId = "cell-2";
    const cell = create(parser_pb.CellSchema, {
      refId,
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {},
    });

    let current = cell;
    const getCell = () => current;
    const updateCell = (next: typeof cell) => {
      current = next;
    };

    const fake = makeFakeStreams();
    bindStreamsToCell({
      refId,
      streams: fake,
      intent: RunIntent.START,
      getCell,
      updateCell,
    });

    fake.pid$.next(123);
    expect(current.metadata?.[RunmeMetadataKey.Pid]).toBe("123");
    fake.exitCode$.next(0);

    expect(current.metadata?.[RunmeMetadataKey.Pid]).toBeUndefined();
    expect(current.metadata?.[RunmeMetadataKey.ExitCode]).toBe("0");
    expect(current.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Completed,
    );
  });

  it("keeps the outcome running after a non-authoritative monitoring error", () => {
    const refId = "cell-monitor-failed";
    const cell = create(parser_pb.CellSchema, {
      refId,
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {
        [RunmeMetadataKey.LastRunID]: "run-monitor-failed",
      },
    });

    let current = cell;
    const fake = makeFakeStreams();
    bindStreamsToCell({
      refId,
      streams: fake,
      intent: RunIntent.RESUME,
      getCell: () => current,
      updateCell: (next) => {
        current = next;
      },
    });

    fake.pid$.next(123);
    fake.errors$.next(new Error("runner is temporarily unreachable"));

    expect(current.metadata?.[RunmeMetadataKey.Pid]).toBe("123");
    expect(current.metadata?.[RunmeMetadataKey.ExitCode]).toBeUndefined();
    expect(current.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Running,
    );
  });

  it("marks the outcome unknown when the runner no longer has the run", () => {
    const refId = "cell-run-not-found";
    const cell = create(parser_pb.CellSchema, {
      refId,
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {
        [RunmeMetadataKey.LastRunID]: "run-not-found",
      },
    });

    let current = cell;
    const fake = makeFakeStreams();
    bindStreamsToCell({
      refId,
      streams: fake,
      intent: RunIntent.RESUME,
      getCell: () => current,
      updateCell: (next) => {
        current = next;
      },
    });

    fake.pid$.next(123);
    fake.errors$.next({ code: Code.NOT_FOUND, message: "run not found" });

    expect(current.metadata?.[RunmeMetadataKey.Pid]).toBeUndefined();
    expect(current.metadata?.[RunmeMetadataKey.ExitCode]).toBeUndefined();
    expect(current.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Unknown,
    );
    const stderr = current.outputs
      .flatMap((output) => output.items)
      .find((item) => item.mime === MimeType.VSCodeNotebookStdErr);
    expect(
      new TextDecoder().decode(stderr?.data ?? new Uint8Array()),
    ).toContain("Execution monitoring was interrupted");
  });

  it("surfaces an initial runner protocol error in cell output", () => {
    const refId = "cell-start-protocol-error";
    const cell = create(parser_pb.CellSchema, {
      refId,
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {
        [RunmeMetadataKey.LastRunID]: "run-protocol-error",
        [RunmeMetadataKey.ExecutionState]: RunmeExecutionState.Running,
      },
    });

    let current = cell;
    const fake = makeFakeStreams();
    bindStreamsToCell({
      refId,
      streams: fake,
      intent: RunIntent.START,
      getCell: () => current,
      updateCell: (next) => {
        current = next;
      },
    });

    fake.errors$.next({
      code: Code.INVALID_ARGUMENT,
      message: 'proto: unknown field "openRunRequest"',
    });

    expect(current.metadata?.[RunmeMetadataKey.Pid]).toBeUndefined();
    expect(current.metadata?.[RunmeMetadataKey.ExitCode]).toBe("1");
    expect(current.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Completed,
    );
    const stderr = current.outputs
      .flatMap((output) => output.items)
      .find((item) => item.mime === MimeType.VSCodeNotebookStdErr);
    expect(
      new TextDecoder().decode(stderr?.data ?? new Uint8Array()),
    ).toContain('Cell execution failed: proto: unknown field "openRunRequest"');
  });
});

describe("NotebookData.getActiveStream", () => {
  it("negotiates resume for persisted running metadata", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-recover",
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {
        [RunmeMetadataKey.Pid]: "1234",
        [RunmeMetadataKey.LastRunID]: "existing-run",
        [RunmeMetadataKey.Sequence]: "7",
      },
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    const stream = model.getActiveStream(cell.refId) as unknown as {
      runID: string;
      sequence: number;
      options: { initialIntent: string };
    };
    expect(stream).toBeDefined();
    expect(stream.runID).toBe("existing-run");
    expect(stream.sequence).toBe(7);
    expect(stream.options.initialIntent).toBe("RUN_INTENT_RESUME");
    expect(model.getActiveStream(cell.refId)).toBe(stream);

    const current = model.getCellSnapshot(cell.refId);
    expect(current?.metadata?.[RunmeMetadataKey.Pid]).toBe("1234");
    expect(current?.metadata?.[RunmeMetadataKey.ExitCode]).toBeUndefined();
    expect(current?.metadata?.[RunmeMetadataKey.ExecutionState]).not.toBe(
      RunmeExecutionState.Unknown,
    );
  });

  it("does not recover when exit code metadata is present", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-exit",
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {
        [RunmeMetadataKey.Pid]: "1234",
        [RunmeMetadataKey.LastRunID]: "finished-run",
        [RunmeMetadataKey.ExitCode]: "0",
      },
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    expect(model.getActiveStream(cell.refId)).toBeUndefined();
  });
});

describe("NotebookData cell defaults", () => {
  it("creates markdown cells by default for new notebooks", () => {
    const notebook = create(parser_pb.NotebookSchema, { cells: [] });
    const model = new NotebookData({
      notebook,
      uri: "nb://new",
      name: "new",
      notebookStore: null,
      loaded: true,
    });

    const cell = model.appendCell(parser_pb.CellKind.CODE);

    expect(cell.languageId).toBe("markdown");
    expect(cell.kind).toBe(parser_pb.CellKind.CODE);
    expect(cell.refId).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("NotebookData persistence", () => {
  it("locks editor mutations while still flushing a suggestion review", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [] }),
      uri: "local://file/review-pending.runme",
      name: "review-pending.runme",
      notebookStore: { save },
      loaded: true,
    });

    model.appendCell(parser_pb.CellKind.MARKUP, "markdown");
    model.setReviewPending(true);
    model.setReviewReloadRequired(true);

    expect(model.getSnapshot().reviewPending).toBe(true);
    expect(model.getSnapshot().reviewReloadRequired).toBe(true);
    expect(model.isReviewReloadRequired()).toBe(true);
    expect(() =>
      model.appendCell(parser_pb.CellKind.MARKUP, "markdown"),
    ).toThrow("is applying a suggestion review");

    await model.flushPendingPersist();
    expect(save).toHaveBeenCalledWith(
      "local://file/review-pending.runme",
      expect.objectContaining({ cells: [expect.anything()] }),
    );

    model.setReviewPending(false);
    model.setReviewReloadRequired(false);
    expect(() =>
      model.appendCell(parser_pb.CellKind.MARKUP, "markdown"),
    ).not.toThrow();
  });

  it("adopts a notebook store after construction and persists later edits", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const notebook = create(parser_pb.NotebookSchema, { cells: [] });
    const model = new NotebookData({
      notebook,
      uri: "local://file/restored-before-store.md",
      name: "restored-before-store.md",
      notebookStore: null,
      loaded: true,
    });

    model.setNotebookStore({ save });
    model.appendCell(parser_pb.CellKind.CODE, "javascript");

    await waitForCondition(() => save.mock.calls.length > 0, 1500);

    expect(save).toHaveBeenCalledWith(
      "local://file/restored-before-store.md",
      expect.objectContaining({
        cells: expect.arrayContaining([
          expect.objectContaining({
            languageId: "javascript",
          }),
        ]),
      }),
    );
  });

  it("propagates a final flush failure", async () => {
    const save = vi.fn().mockRejectedValue(new Error("disk full"));
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [] }),
      uri: "local://file/flush-failure.md",
      name: "flush-failure.md",
      notebookStore: { save },
      loaded: true,
    });

    await expect(model.flushPendingPersist()).rejects.toThrow("disk full");
  });
});

describe("NotebookData.runCodeCell", () => {
  it("cancels a Jupyter launch that is waiting for authentication", async () => {
    let resolveAuth: ((value: null) => void) | undefined;
    tokenMocks.getAuthData.mockReturnValueOnce(
      new Promise<null>((resolve) => {
        resolveAuth = resolve;
      }),
    );
    const WebSocketConstructor = vi.fn();
    vi.stubGlobal("WebSocket", WebSocketConstructor);

    const cell = create(parser_pb.CellSchema, {
      refId: "cell-jupyter-auth-pending",
      kind: parser_pb.CellKind.CODE,
      languageId: "jupyter",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.JupyterKernelID]: "kernel-1",
        [RunmeMetadataKey.JupyterKernelName]: "analysis",
      },
      value: "print('not sent')",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    expect(model.runCodeCell(cell)).toBe("run-generated");
    model.setReleasePending(true);
    await model.cancelActiveExecutions();
    resolveAuth?.(null);
    await Promise.resolve();
    await Promise.resolve();

    expect(WebSocketConstructor).not.toHaveBeenCalled();
    const updated = model.getCellSnapshot(cell.refId);
    expect(updated?.metadata?.[RunmeMetadataKey.ExitCode]).toBe("130");
    expect(updated?.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Completed,
    );
  });

  it("reports a Jupyter execution as executing until the kernel replies", async () => {
    const sockets: Array<{
      sent: string[];
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      close: () => void;
    }> = [];
    vi.stubGlobal(
      "WebSocket",
      class {
        sent: string[] = [];
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: (() => void) | null = null;
        constructor() {
          sockets.push(this);
        }
        send(data: string) {
          this.sent.push(data);
        }
        close() {}
      },
    );

    const cell = create(parser_pb.CellSchema, {
      refId: "cell-jupyter-executing",
      kind: parser_pb.CellKind.CODE,
      languageId: "jupyter",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.JupyterKernelID]: "kernel-1",
        [RunmeMetadataKey.JupyterKernelName]: "analysis",
      },
      value: "print('hi')",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });
    const cellData = model.getCell(cell.refId)!;

    model.runCodeCell(cell);
    // Jupyter runs never report a PID, so the model is the only signal.
    expect(cellData.isExecuting()).toBe(true);
    expect(
      model.getCellSnapshot(cell.refId)?.metadata?.[RunmeMetadataKey.Pid],
    ).toBeUndefined();

    await waitForCondition(() => sockets.length > 0);
    const socket = sockets[0];
    socket.onopen?.();
    const msgID = JSON.parse(socket.sent[0]).header.msg_id;
    expect(cellData.isExecuting()).toBe(true);

    socket.onmessage?.({
      data: JSON.stringify({
        msg_type: "execute_reply",
        parent_header: { msg_id: msgID },
        content: { status: "ok" },
      }),
    });
    socket.onmessage?.({
      data: JSON.stringify({
        msg_type: "status",
        parent_header: { msg_id: msgID },
        content: { execution_state: "idle" },
      }),
    });

    expect(
      model.getCellSnapshot(cell.refId)?.metadata?.[RunmeMetadataKey.ExitCode],
    ).toBe("0");
    expect(cellData.isExecuting()).toBe(false);
  });

  it("does not report persisted running state as executing without a live run", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-stale-running",
      kind: parser_pb.CellKind.CODE,
      languageId: "jupyter",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.LastRunID]: "run-before-reload",
        [RunmeMetadataKey.ExecutionState]: RunmeExecutionState.Running,
      },
      value: "print('hi')",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    expect(model.hasActiveExecution(cell.refId)).toBe(false);
    expect(model.getCell(cell.refId)!.isExecuting()).toBe(false);
  });

  it("blocks mutations and cancels active streams during lock release", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-cancel",
      kind: parser_pb.CellKind.CODE,
      languageId: "bash",
      outputs: [],
      metadata: {},
      value: "sleep 30",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "local://file/cancel.md",
      name: "cancel.md",
      notebookStore: null,
      loaded: true,
    });

    const cellData = model.getCell(cell.refId);
    model.runCodeCell(cell);
    const stream = model.getActiveStream(cell.refId) as
      | (StreamsLike & { close: ReturnType<typeof vi.fn> })
      | undefined;
    expect(stream).toBeTruthy();

    model.setReleasePending(true);
    await model.cancelActiveExecutions();

    expect(stream?.close).toHaveBeenCalledTimes(1);
    expect(
      model.getCellSnapshot(cell.refId)?.metadata?.[RunmeMetadataKey.ExitCode],
    ).toBe("130");
    const stderr = (model.getCellSnapshot(cell.refId)?.outputs ?? [])
      .flatMap((output) => output.items)
      .filter((item) => item.mime === MimeType.VSCodeNotebookStdErr)
      .map((item) => new TextDecoder().decode(item.data))
      .join("");
    expect(stderr).toContain("another session requested write access");
    expect(cellData?.snapshot?.metadata?.[RunmeMetadataKey.ExitCode]).toBe(
      "130",
    );
    expect(() => model.appendCell()).toThrow("releasing its write lock");
  });

  it("quiesces active streams while a suggestion review is locked", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-review-cancel",
      kind: parser_pb.CellKind.CODE,
      languageId: "bash",
      outputs: [],
      metadata: {},
      value: "sleep 30",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "local://file/review-cancel.runme",
      name: "review-cancel.runme",
      notebookStore: { save },
      loaded: true,
    });

    model.runCodeCell(cell);
    const stream = model.getActiveStream(cell.refId) as
      | (StreamsLike & { close: ReturnType<typeof vi.fn> })
      | undefined;
    model.setReviewPending(true);
    await model.cancelActiveExecutions("Cancelled for suggestion review.\n");
    await model.flushPendingPersist();

    expect(stream?.close).toHaveBeenCalledTimes(1);
    expect(
      model.getCellSnapshot(cell.refId)?.metadata?.[RunmeMetadataKey.ExitCode],
    ).toBe("130");
    expect(save).toHaveBeenCalled();
  });

  it("returns empty run id when no runner is available", () => {
    getWithFallback.mockReturnValueOnce(undefined);
    const logError = vi.spyOn(appLogger, "error");
    const trackCellExecuted = vi.spyOn(
      googleAnalytics,
      "trackCellExecuted",
    );

    const cell = create(parser_pb.CellSchema, {
      refId: "cell-no-runner",
      kind: parser_pb.CellKind.CODE,
      outputs: [],
      metadata: {
        [RunmeMetadataKey.LastRunID]: "stale-run",
        [RunmeMetadataKey.Sequence]: "7",
      },
      value: "echo hello",
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    const runID = model.runCodeCell(cell);
    expect(runID).toBe("");
    expect(logError).toHaveBeenCalledWith(
      "Runme backend server is not running. Please start it and try again.",
      {
        attrs: {
          scope: "runner.backend",
          cellRefId: "cell-no-runner",
          runnerName: "<default>",
        },
      },
    );
    expect(trackCellExecuted).not.toHaveBeenCalled();
    const updated = model.getCellSnapshot(cell.refId);
    expect(updated?.metadata?.[RunmeMetadataKey.ExitCode]).toBe("1");
    expect(updated?.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Completed,
    );
    expect(updated?.metadata?.[RunmeMetadataKey.LastRunID]).toBeUndefined();
    expect(updated?.metadata?.[RunmeMetadataKey.Sequence]).toBeUndefined();
    const stderr = (updated?.outputs ?? [])
      .flatMap((output) => output.items)
      .find((item) => item.mime === MimeType.VSCodeNotebookStdErr);
    expect(
      new TextDecoder().decode(stderr?.data ?? new Uint8Array()),
    ).toContain(
      "Runme backend server is not running. Please start it and try again.",
    );
    logError.mockRestore();
  });

  it("closes an existing stream before recording a no-runner failure", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-runner-removed",
      kind: parser_pb.CellKind.CODE,
      languageId: "bash",
      outputs: [],
      metadata: {},
      value: "sleep 30",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    expect(model.runCodeCell(cell)).toBe("run-generated");
    const stream = model.getActiveStream(cell.refId) as
      | (StreamsLike & { close: ReturnType<typeof vi.fn> })
      | undefined;
    expect(stream).toBeTruthy();

    getWithFallback.mockReturnValueOnce(undefined);
    expect(model.runCodeCell(cell)).toBe("");

    expect(stream?.close).toHaveBeenCalledTimes(1);
    expect(model.getActiveStream(cell.refId)).toBeUndefined();
    expect(
      model.getCellSnapshot(cell.refId)?.metadata?.[
        RunmeMetadataKey.ExecutionState
      ],
    ).toBe(RunmeExecutionState.Completed);
  });

  it("returns empty run id for html content cells", () => {
    const trackCellExecuted = vi.spyOn(
      googleAnalytics,
      "trackCellExecuted",
    );
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-html",
      kind: parser_pb.CellKind.CODE,
      languageId: "html",
      outputs: [],
      metadata: {},
      value: "<div>Hello</div>",
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });

    const runID = model.runCodeCell(cell);
    expect(runID).toBe("");
    expect(trackCellExecuted).not.toHaveBeenCalled();
  });

  it("does not record a Jupyter cell when no kernel is selected", () => {
    const trackCellExecuted = vi.spyOn(
      googleAnalytics,
      "trackCellExecuted",
    );
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-jupyter-no-kernel",
      kind: parser_pb.CellKind.CODE,
      languageId: "jupyter",
      outputs: [],
      metadata: {},
      value: "print('not sent')",
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "local://file/private-notebook-id",
      name: "private-notebook-name",
      notebookStore: null,
      loaded: true,
    });

    expect(model.runCodeCell(cell)).toBe("run-generated");
    expect(trackCellExecuted).not.toHaveBeenCalled();
  });

  it("records an accepted execution using only the backend enum", () => {
    const trackCellExecuted = vi
      .spyOn(googleAnalytics, "trackCellExecuted")
      .mockImplementation(() => {});
    const cell = create(parser_pb.CellSchema, {
      refId: "private-cell-id",
      kind: parser_pb.CellKind.CODE,
      languageId: "bash",
      outputs: [],
      metadata: {},
      value: "echo private command",
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "local://file/private-notebook-id",
      name: "private-notebook-name",
      notebookStore: null,
      loaded: true,
    });

    expect(model.runCodeCell(cell)).toBe("run-generated");
    expect(trackCellExecuted).toHaveBeenCalledTimes(1);
    expect(trackCellExecuted).toHaveBeenCalledWith({
      executionBackend: "runner",
    });
  });

  it("resolves CellData.run when execution monitoring becomes unknown", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-monitor-interrupted",
      kind: parser_pb.CellKind.CODE,
      languageId: "bash",
      outputs: [],
      metadata: {},
      value: "sleep 30",
    });
    const model = new NotebookData({
      notebook: create(parser_pb.NotebookSchema, { cells: [cell] }),
      uri: "nb://test",
      name: "test",
      notebookStore: null,
      loaded: true,
    });
    const cellData = model.getCell(cell.refId);
    expect(cellData).toBeTruthy();

    const run = cellData!.run();
    const stream = model.getActiveStream(cell.refId) as
      | (StreamsLike & {
          pid: Subject<number>;
          errors: Subject<Error | { code: Code; message: string }>;
        })
      | undefined;
    expect(stream).toBeTruthy();

    stream!.pid.next(123);
    stream!.errors.next({
      code: Code.NOT_FOUND,
      message: "execution record expired",
    });
    await run;

    const updated = model.getCellSnapshot(cell.refId);
    expect(updated?.metadata?.[RunmeMetadataKey.Pid]).toBeUndefined();
    expect(updated?.metadata?.[RunmeMetadataKey.ExitCode]).toBeUndefined();
    expect(updated?.metadata?.[RunmeMetadataKey.ExecutionState]).toBe(
      RunmeExecutionState.Unknown,
    );
  });

  it("executes javascript locally with appkernel and records stdout + exit code", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: 'console.log("hello");',
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test-notebook.runme.md",
      notebookStore: null,
      loaded: true,
    });

    const runID = model.runCodeCell(cell);
    expect(runID).toBe("run-generated");

    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    expect(updated?.metadata?.[RunmeMetadataKey.ExitCode]).toBe("0");
    expect(updated?.metadata?.[RunmeMetadataKey.Pid]).toBeUndefined();

    const stdoutItem = updated?.outputs
      .flatMap((o) => o.items)
      .find((i) => i.mime === MimeType.VSCodeNotebookStdOut);
    expect(stdoutItem).toBeTruthy();
    expect(new TextDecoder().decode(stdoutItem!.data)).toContain("hello");
  });

  it("awaits AppKernel completion from CellData.run before returning", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-await-run",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: 'console.log("awaited appkernel output");',
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test-notebook.runme.md",
      notebookStore: null,
      loaded: true,
    });
    const cellData = model.getCell(cell.refId);
    expect(cellData).toBeTruthy();

    await cellData!.run();

    const updated = model.getCellSnapshot(cell.refId);
    expect(updated?.metadata?.[RunmeMetadataKey.ExitCode]).toBe("0");
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("awaited appkernel output");
  });

  it("executes javascript with AppKernel even when runner metadata is not set", async () => {
    getWithFallback.mockReturnValueOnce(undefined);
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-no-runner",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {},
      value: 'console.log("hello-no-runner");',
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "test-notebook.runme.md",
      notebookStore: null,
      loaded: true,
    });

    const runID = model.runCodeCell(cell);
    expect(runID).toBe("run-generated");

    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutItem = updated?.outputs
      .flatMap((o) => o.items)
      .find((i) => i.mime === MimeType.VSCodeNotebookStdOut);
    expect(stdoutItem).toBeTruthy();
    expect(new TextDecoder().decode(stdoutItem!.data)).toContain(
      "hello-no-runner",
    );
  });

  it("supports runme helper access inside appkernel javascript cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-helper",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value:
        'const nb = runme.getCurrentNotebook(); console.log(Boolean(nb)); console.log(nb?.getName?.() ?? "");',
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "helper-notebook.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      const stdoutText = (snap?.outputs ?? [])
        .flatMap((o) => o.items)
        .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
        .map((i) => new TextDecoder().decode(i.data))
        .join("");
      return stdoutText.includes("true");
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("true");
    expect(stdoutText).toContain("helper-notebook.runme.md");
  });

  it("exposes notebooks.get helper inside browser appkernel javascript cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-notebooks-get-browser",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        "const doc = await notebooks.get();",
        "console.log(doc.summary.name);",
        "console.log(doc.notebook.cells.length);",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "browser-notebooks-get.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("browser-notebooks-get.runme.md");
    expect(stdoutText).toContain("1");
  });

  it("exposes notebooks.get helper inside sandbox appkernel javascript cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-notebooks-get-sandbox",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_SANDBOX_RUNNER_NAME,
      },
      value: [
        "const doc = await notebooks.get();",
        "console.log(doc.summary.name);",
        "console.log(doc.notebook.cells.length);",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "sandbox-notebooks-get.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("sandbox-notebooks-get.runme.md");
    expect(stdoutText).toContain("1");
  });

  it.each([
    ["browser", APPKERNEL_RUNNER_NAME],
    ["sandbox", APPKERNEL_SANDBOX_RUNNER_NAME],
  ])(
    "requests write access and forwards refresh inside %s appkernel javascript cells",
    async (_runtime, runnerName) => {
      const cell = create(parser_pb.CellSchema, {
        refId: `cell-appkernel-request-write-access-${_runtime}`,
        kind: parser_pb.CellKind.CODE,
        languageId: "javascript",
        outputs: [],
        metadata: {
          [RunmeMetadataKey.RunnerName]: runnerName,
        },
        value: [
          'await notebooks.refresh({ target: { uri: "nb://test" } });',
          'const doc = await notebooks.requestWriteAccess({ target: { uri: "nb://test" } });',
          "console.log(doc.summary.name);",
        ].join("\n"),
      });
      const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
      const refreshNotebook = vi.fn(async () => undefined);
      const requestNotebookWriteAccess = vi.fn(async () => undefined);
      const model = new NotebookData({
        notebook,
        uri: "nb://test",
        name: "request-write-access.runme.md",
        notebookStore: null,
        loaded: true,
        notebookActions: { requestNotebookWriteAccess, refreshNotebook },
      });

      model.runCodeCell(cell);
      await waitForCondition(() => {
        const snap = model.getCellSnapshot(cell.refId);
        return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
      });

      expect(refreshNotebook).toHaveBeenCalledWith("nb://test");
      expect(requestNotebookWriteAccess).toHaveBeenCalledWith("nb://test");
      const updated = model.getCellSnapshot(cell.refId);
      const stdoutText = (updated?.outputs ?? [])
        .flatMap((o) => o.items)
        .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
        .map((i) => new TextDecoder().decode(i.data))
        .join("");
      expect(stdoutText).toContain("request-write-access.runme.md");
    },
  );

  it("embeds images from sandbox appkernel javascript cells", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": "3",
          },
        });
      }),
    );
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-notebooks-embed-sandbox",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_SANDBOX_RUNNER_NAME,
      },
      value: [
        'const result = await notebooks.embed("data:image/png;base64,AQID", { name: "sandbox.png" });',
        "console.log(result.cell.languageId);",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "sandbox-notebooks-embed.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    const imageCell = model.getNotebook().cells.find(
      (candidate) =>
        candidate.metadata?.["runme.dev/embeddedImage"] === "true",
    );
    expect(stdoutText).toContain("html");
    expect(imageCell?.languageId).toBe("html");
    expect(imageCell?.value).toContain("data:image/png;base64,AQID");
  });

  it("aborts pending sandbox appkernel image embeds when execution is cancelled", async () => {
    let fetchSignal: AbortSignal | null | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            fetchSignal = init?.signal;
            fetchSignal?.addEventListener(
              "abort",
              () => reject(fetchSignal?.reason),
              { once: true },
            );
          }),
      ),
    );
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-notebooks-embed-cancelled",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_SANDBOX_RUNNER_NAME,
      },
      value:
        'await notebooks.embed("https://example.com/slow.png", { name: "slow.png" });',
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "sandbox-notebooks-embed-cancelled.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => fetchSignal !== undefined);
    await model.cancelActiveExecutions("Cancelled for test.\n");
    await Promise.resolve();

    expect(fetchSignal?.aborted).toBe(true);
    expect(
      model
        .getNotebook()
        .cells.some(
          (candidate) =>
            candidate.metadata?.["runme.dev/embeddedImage"] === "true",
        ),
    ).toBe(false);
    expect(
      model.getCellSnapshot(cell.refId)?.metadata?.[
        RunmeMetadataKey.ExitCode
      ],
    ).toBe("130");
  });

  it("exposes loaded build metadata inside sandbox notebook cells", async () => {
    window.history.replaceState(null, "", "/?session=notebook-session-id");
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-session-sandbox",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_SANDBOX_RUNNER_NAME,
      },
      value: "console.log(await app.getVersion());",
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "sandbox-session.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    const { getRunmeVersionInfo } = await import("./versionInfo");
    expect(JSON.parse(stdoutText)).toEqual(getRunmeVersionInfo());
  });

  it("exposes the fresh Runme session id inside sandbox appkernel javascript cells", async () => {
    window.history.replaceState(null, "", "/?session=notebook-session-id");
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-session-sandbox",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_SANDBOX_RUNNER_NAME,
      },
      value: "console.log(await app.getSessionID());",
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "sandbox-session.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain(await getClaimedSessionId());
    expect(stdoutText).not.toContain("notebook-session-id");
  });

  it("exposes notebooks.list across open notebooks inside browser appkernel javascript cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-notebooks-list-browser",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        "const list = await notebooks.list();",
        "console.log(JSON.stringify(list.map((item) => item.name).sort()));",
        "console.log(list.length);",
      ].join("\n"),
    });
    const primaryNotebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const secondaryNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: "cell-secondary",
          kind: parser_pb.CellKind.CODE,
          languageId: "javascript",
          outputs: [],
          metadata: {},
          value: "console.log('secondary')",
        }),
      ],
    });

    const byUri = new Map<string, InstanceType<typeof NotebookData>>();
    let primaryModel: InstanceType<typeof NotebookData> | null = null;
    const resolveTargetUri = (target?: unknown): string | null => {
      if (typeof target === "string" && target.trim() !== "") {
        return target.trim();
      }
      if (
        typeof target === "object" &&
        target &&
        "uri" in target &&
        typeof (target as { uri?: unknown }).uri === "string" &&
        (target as { uri: string }).uri.trim() !== ""
      ) {
        return (target as { uri: string }).uri.trim();
      }
      if (
        typeof target === "object" &&
        target &&
        "handle" in target &&
        typeof (target as { handle?: { uri?: unknown } }).handle?.uri ===
          "string" &&
        (target as { handle: { uri: string } }).handle.uri.trim() !== ""
      ) {
        return (target as { handle: { uri: string } }).handle.uri.trim();
      }
      return null;
    };
    const resolveNotebook = (target?: unknown) => {
      const targetUri = resolveTargetUri(target);
      if (!targetUri) {
        return primaryModel;
      }
      return byUri.get(targetUri) ?? null;
    };
    const listNotebooks = () => Array.from(byUri.values());

    primaryModel = new NotebookData({
      notebook: primaryNotebook,
      uri: "nb://primary",
      name: "primary-notebooks-list.runme.md",
      notebookStore: null,
      loaded: true,
      resolveNotebookForAppKernel: resolveNotebook,
      listNotebooksForAppKernel: listNotebooks,
    });
    const secondaryModel = new NotebookData({
      notebook: secondaryNotebook,
      uri: "nb://secondary",
      name: "secondary-notebooks-list.runme.md",
      notebookStore: null,
      loaded: true,
      resolveNotebookForAppKernel: resolveNotebook,
      listNotebooksForAppKernel: listNotebooks,
    });
    byUri.set(primaryModel.getUri(), primaryModel);
    byUri.set(secondaryModel.getUri(), secondaryModel);

    primaryModel.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = primaryModel?.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = primaryModel.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("primary-notebooks-list.runme.md");
    expect(stdoutText).toContain("secondary-notebooks-list.runme.md");
    expect(stdoutText).toContain("2");
  });

  it("exposes drive and google helper namespaces in appkernel cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-drive-helpers",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        "console.log(typeof drive);",
        "console.log(typeof drive.create);",
        "console.log(typeof drive.createNotebook);",
        "console.log(typeof drive.search);",
        "console.log(typeof drive.saveAsCurrentNotebook);",
        "console.log(typeof drive.listPendingSync);",
        "console.log(typeof drive.requeuePendingSync);",
        "console.log(typeof googleClientManager.get);",
        "console.log(typeof oidc.getStatus);",
        "console.log(typeof app.getDefaultConfigUrl);",
        "console.log(typeof app.openNotebook);",
        "console.log(typeof app.setConfigFromYaml);",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "drive-helpers.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("object");
    expect(stdoutText).toContain("function");
  });

  it("exposes app.runners helpers in appkernel cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-runner-helpers",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        'console.log(app.runners.update("local", "ws://localhost:5190/ws"));',
        'console.log(app.runners.setDefault("local"));',
        "console.log(app.runners.getDefault());",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "runner-helpers.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("Runner local set to ws://localhost:5190/ws");
    expect(stdoutText).toContain("Default runner set to local");
    expect(stdoutText).toContain(
      "Default runner: local (ws://localhost:5190/ws)",
    );
  });

  it("supports drive.saveAsCurrentNotebook in appkernel cells", async () => {
    const createDriveNotebookRequest = vi.fn().mockResolvedValue({
      fileId: "saveas123", fileName: "copy.json",
      remoteUri: "https://drive.google.com/file/d/saveas123/view",
      localUri: "local://file/saveas-copy",
    });
    appState.setLocalNotebooks({createDriveNotebookRequest} as any);
    const openNotebook = vi.fn().mockResolvedValue(undefined);
    appState.setOpenNotebookHandler(openNotebook);

    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-saveas",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        'const result = await drive.saveAsCurrentNotebook("folder123", "copy.json");',
        "console.log(result.fileId);",
        "console.log(result.localUri);",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "local://file/original",
      name: "saveas-source.json",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    expect(createDriveNotebookRequest).toHaveBeenCalledWith(
      expect.objectContaining({cells: [expect.objectContaining({refId: "cell-appkernel-saveas"})]}),
      "https://drive.google.com/drive/folders/folder123",
      "copy.json",
      expect.any(String),
    );
    expect(openNotebook).toHaveBeenCalledWith("local://file/saveas-copy");

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("saveas123");
    expect(stdoutText).toContain("local://file/saveas-copy");
  });

  it("supports notebook creation and append helpers in appkernel cells", async () => {
    const notebooksByUri = new Map<string, InstanceType<typeof NotebookData>>();
    let activeUri = "nb://seed";

    const resolveNotebook = (target?: unknown) => {
      if (!target) {
        return notebooksByUri.get(activeUri) ?? null;
      }
      if (typeof target === "string") {
        return notebooksByUri.get(target) ?? null;
      }
      if (
        typeof target === "object" &&
        target &&
        "uri" in target &&
        typeof (target as { uri?: string }).uri === "string"
      ) {
        return notebooksByUri.get((target as { uri: string }).uri) ?? null;
      }
      if (
        typeof target === "object" &&
        target &&
        "handle" in target &&
        (target as { handle?: { uri?: string } }).handle?.uri
      ) {
        return (
          notebooksByUri.get(
            (target as { handle: { uri: string } }).handle.uri,
          ) ?? null
        );
      }
      return null;
    };

    const listNotebooks = () => Array.from(notebooksByUri.values());

    const createLocal = vi.fn().mockResolvedValue({
      uri: "local://file/helloworld",
      name: "helloworld",
    });
    const saveLocal = vi
      .fn()
      .mockImplementation(async (uri: string, notebook: parser_pb.Notebook) => {
        const createdModel = new NotebookData({
          notebook,
          uri,
          name: "helloworld",
          notebookStore: null,
          loaded: true,
          resolveNotebookForAppKernel: resolveNotebook,
          listNotebooksForAppKernel: listNotebooks,
        });
        notebooksByUri.set(uri, createdModel);
      });
    appState.setLocalNotebooks({ create: createLocal, save: saveLocal, getMetadata: async () => ({ remoteUri: "https://drive.google.com/drive/folders/test" }) } as any);
    const loadNotebook = vi.fn(async (uri: string) => uri);
    appState.setLoadNotebookHandler(loadNotebook);

    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-notebook-create-helpers",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        'const created = await notebooks.createLocal("helloworld", { folderUri: "local://folder/test" });',
        "console.log(created.summary.name);",
        "const code = await notebooks.appendCell({",
        "  target: { handle: created.handle },",
        '  kind: "code",',
        '  languageId: "python",',
        "  value: 'print(\"hello world\")',",
        '  metadata: { name: "hello-python" },',
        "});",
        "console.log(code.cell.languageId);",
        "console.log(code.cell.value);",
        "console.log(code.cell.metadata?.name);",
        "const markdown = await notebooks.appendCell({",
        "  target: { handle: code.handle },",
        '  kind: "markup",',
        '  value: "# Notes",',
        "});",
        "console.log(markdown.cell.languageId);",
        "console.log(markdown.cell.value);",
        "const refreshed = await notebooks.get({ handle: markdown.handle });",
        "console.log(refreshed.notebook.cells.length);",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://seed",
      name: "seed.runme.md",
      notebookStore: null,
      loaded: true,
      resolveNotebookForAppKernel: resolveNotebook,
      listNotebooksForAppKernel: listNotebooks,
    });
    notebooksByUri.set(model.getUri(), model);

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    expect(createLocal).toHaveBeenCalledWith("local://folder/test", "helloworld");
    expect(saveLocal).toHaveBeenCalled();
    expect(loadNotebook).toHaveBeenCalledWith("local://file/helloworld");
    expect(activeUri).toBe("nb://seed");

    const createdModel = notebooksByUri.get("local://file/helloworld");
    expect(createdModel).toBeTruthy();
    expect(createdModel?.getNotebook().cells).toHaveLength(2);
    expect(createdModel?.getNotebook().cells[0]?.languageId).toBe("python");
    expect(createdModel?.getNotebook().cells[0]?.value).toContain(
      'print("hello world")',
    );
    expect(createdModel?.getNotebook().cells[1]?.languageId).toBe("markdown");

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("helloworld");
    expect(stdoutText).toContain("python");
    expect(stdoutText).toContain('print("hello world")');
    expect(stdoutText).toContain("hello-python");
    expect(stdoutText).toContain("# Notes");
    expect(stdoutText).toContain("\n2\n");
  });

  it("supports runmeRunners.ensure in appkernel cells", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-runner-ensure-helper",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        'console.log(runmeRunners.ensure("openai-local", "ws://localhost:9988/ws", { setDefault: true }));',
        "console.log(runmeRunners.getDefault());",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "runner-ensure-helpers.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain(
      "Runner openai-local set to ws://localhost:9988/ws",
    );
    expect(stdoutText).toContain("Default runner set to openai-local");
    expect(stdoutText).toContain(
      "Default runner: openai-local (ws://localhost:9988/ws)",
    );
  });

  it("supports drive.listPendingSync and drive.requeuePendingSync in appkernel cells", async () => {
    const listPendingSync = vi
      .fn()
      .mockResolvedValue(["local://file/a", "local://file/b"]);
    const requeuePendingSync = vi
      .fn()
      .mockResolvedValue(["local://file/a", "local://file/b"]);
    appState.setLocalNotebooks({
      listDriveBackedFilesNeedingSync: listPendingSync,
      enqueueDriveBackedFilesNeedingSync: requeuePendingSync,
    } as any);

    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-drive-sync-helpers",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      outputs: [],
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: [
        "const pending = await drive.listPendingSync();",
        "console.log(pending.join(','));",
        "const requeued = await drive.requeuePendingSync();",
        "console.log(requeued.join(','));",
      ].join("\n"),
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "drive-sync-helpers.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    expect(listPendingSync).toHaveBeenCalledTimes(1);
    expect(requeuePendingSync).toHaveBeenCalledTimes(1);

    const updated = model.getCellSnapshot(cell.refId);
    const stdoutText = (updated?.outputs ?? [])
      .flatMap((o) => o.items)
      .filter((i) => i.mime === MimeType.VSCodeNotebookStdOut)
      .map((i) => new TextDecoder().decode(i.data))
      .join("");
    expect(stdoutText).toContain("local://file/a,local://file/b");
  });

  it("drops stale terminal output when rerunning a cell with appkernel", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "cell-appkernel-stale-terminal",
      kind: parser_pb.CellKind.CODE,
      languageId: "javascript",
      metadata: {
        [RunmeMetadataKey.RunnerName]: APPKERNEL_RUNNER_NAME,
      },
      value: 'console.log("fresh appkernel output");',
      outputs: [
        create(parser_pb.CellOutputSchema, {
          items: [
            create(parser_pb.CellOutputItemSchema, {
              mime: MimeType.StatefulRunmeTerminal,
              type: "Buffer",
              data: new Uint8Array(),
            }),
          ],
        }),
      ],
    });
    const notebook = create(parser_pb.NotebookSchema, { cells: [cell] });
    const model = new NotebookData({
      notebook,
      uri: "nb://test",
      name: "stale-terminal.runme.md",
      notebookStore: null,
      loaded: true,
    });

    model.runCodeCell(cell);
    await waitForCondition(() => {
      const snap = model.getCellSnapshot(cell.refId);
      return snap?.metadata?.[RunmeMetadataKey.ExitCode] === "0";
    });

    const updated = model.getCellSnapshot(cell.refId);
    const mimes = (updated?.outputs ?? []).flatMap((o) =>
      o.items.map((i) => i.mime),
    );
    expect(mimes).not.toContain(MimeType.StatefulRunmeTerminal);
    expect(mimes).toContain(MimeType.VSCodeNotebookStdOut);
  });
});
