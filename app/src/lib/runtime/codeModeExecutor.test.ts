// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parser_pb } from '../../runme/client'
import { storageWorkersApi } from '../../storage/workerDiagnostics'
import * as driveTransfer from '../driveTransfer'
import { explorerSync } from '../explorerSync'
import { appLogger } from '../logging/runtime'
import { __resetTabIdForTests, getClaimedSessionId } from '../tabIdentity'
import { getRunmeVersionInfo } from '../versionInfo'
import { saveGraderSettings } from '../suggestionGrader'
import { appState } from './AppState'
import {
  createCodeModeExecutor as createWithActions,
  getCodeModeErrorOutput,
} from './codeModeExecutor'
import { useInProcessSandbox } from './sandboxTestSession'
import { SandboxJSKernel } from './sandboxJsKernel'

import { detachedNotebookActions, type NotebookActions } from './appKernelRuntime'

function createCodeModeExecutor(
  options: Omit<Parameters<typeof createWithActions>[0], keyof NotebookActions> &
    Partial<NotebookActions>
) {
  return createWithActions({ ...detachedNotebookActions, ...options })
}

const createNotebook = () => {
  const notebook = create(parser_pb.NotebookSchema, {
    cells: [],
  })
  return {
    getUri: () => 'local://test.runme.md',
    getName: () => 'test.runme.md',
    getNotebook: () => notebook,
    updateCell: () => {},
    getCell: () => null,
  }
}

describe('codeModeExecutor', () => {
  it('routes documented release and Drive helpers through ExecuteCode', async () => {
    useInProcessSandbox()
    const createFile = vi.spyOn(driveTransfer, 'createDriveNotebook').mockResolvedValue({
      fileId: 'demo', fileName: 'demo.runme', remoteUri: 'drive://demo', localUri: 'local://demo',
    })
    const executor = createCodeModeExecutor({ mode: 'sandbox', resolveNotebook: () => null })
    const result = await executor.execute({
      source: 'webmcp',
      code: `
        console.log(await app.releases.help())
        const file = await drive.createNotebook('folder', 'demo.runme', { idempotencyKey: 'fixture' })
        console.log(file.localUri)
      `,
    })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('app.releases.get()')
    expect(result.output).toContain('local://demo')
    expect(createFile).toHaveBeenCalledWith('folder', 'demo.runme', { idempotencyKey: 'fixture' })
  })

  it.each(['browser', 'sandbox'] as const)(
    'exposes worker control without a notebook in %s mode',
    async (mode) => {
      const status = {
        instanceId: 'one',
        epoch: 1,
        phase: 'waiting-for-lock',
        phaseElapsedMs: 10,
        uptimeMs: 20,
      }
      const inspect = vi
        .spyOn(storageWorkersApi, 'status')
        .mockResolvedValue(status)
      let observed: unknown
      if (mode === 'sandbox') {
        vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
          async function (this: SandboxJSKernel) {
            const bridge = (
              this as unknown as {
                bridge: {
                  call: (method: string, args: unknown[]) => Promise<unknown>
                }
              }
            ).bridge
            observed = await bridge.call('runme.storageWorkers.status', [
              { instanceId: 'one' },
            ])
          }
        )
      }
      const result = await createCodeModeExecutor({
        mode,
        resolveNotebook: () => null,
      }).execute({
        source: 'webmcp',
        code: 'console.log(JSON.stringify(await runme.storageWorkers.status({instanceId:"one"})))',
      })
      expect(result.exitCode).toBe(0)
      expect(mode === 'sandbox' ? observed : JSON.parse(result.output)).toEqual(
        status
      )
      expect(inspect).toHaveBeenCalledWith({ instanceId: 'one' })
    }
  )

  it('dispatches explorer sync through the code-mode sandbox bridge', async () => {
    const result = { refreshed: ['local://folder/local'], failed: [] }
    const sync = vi.spyOn(explorerSync, 'sync').mockResolvedValue(result)
    let actual: unknown
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(async function (this: SandboxJSKernel) {
      const bridge = (this as unknown as { bridge: { call: (method: string, args: unknown[]) => Promise<unknown> } }).bridge
      actual = await bridge.call('explorer.sync', [])
    })
    const executor = createCodeModeExecutor({ mode: 'sandbox', resolveNotebook: () => null })
    await executor.execute({ source: 'webmcp', code: 'await explorer.sync()' })
    expect(actual).toEqual(result)
    expect(sync).toHaveBeenCalledOnce()
  })

  it.each(['browser', 'sandbox'] as const)('grades saved updates through the %s runtime', async (mode) => {
    const model = createNotebook()
    model.getNotebook().cells.push(create(parser_pb.CellSchema, {
      refId: 'cell-a', kind: parser_pb.CellKind.MARKUP, languageId: 'markdown', value: 'before',
    }))
    const notebook = {
      ...model,
      updateCell: (cell: parser_pb.Cell) => { model.getNotebook().cells[0] = cell },
      flushPendingPersist: vi.fn().mockResolvedValue(undefined),
    }
    saveGraderSettings({ enabled: true, model: 'ft:test', organization: '', project: '', apiKey: 'test-only' })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'true' }] }],
    })))
    const args = { target: { uri: model.getUri() }, grade: true, operations: [{ op: 'update', refId: 'cell-a', patch: { value: 'after' } }] }
    let bridgeResult: any
    if (mode === 'sandbox') {
      vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(async function (this: SandboxJSKernel) {
        const bridge = (this as unknown as { bridge: { call: (method: string, args: unknown[]) => Promise<unknown> } }).bridge
        bridgeResult = await bridge.call('notebooks.update', [args])
      })
    }
    try {
      const result = await createCodeModeExecutor({ mode, resolveNotebook: () => notebook }).execute({
        source: 'webmcp', code: `console.log(JSON.stringify(await notebooks.update(${JSON.stringify(args)})))`,
      })
      expect(result.exitCode).toBe(0)
      const updated = mode === 'browser' ? JSON.parse(result.output) : bridgeResult
      expect(updated.grading).toMatchObject({ status: 'completed', cells: [{ cellId: 'cell-a', status: 'graded', accepted: true }] })
      expect(notebook.getNotebook().cells[0].value).toBe('after')
      expect(notebook.flushPendingPersist).toHaveBeenCalledOnce()
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(JSON.stringify(updated)).not.toContain('test-only')
    } finally {
      window.localStorage.removeItem('runme.suggestion-grader.v1')
    }
  })
  it('exposes grader settings through browser and sandbox runtimes without secrets', async () => {
    const executor = createCodeModeExecutor({ mode: 'browser', resolveNotebook: () => null })
    const result = await executor.execute({ source: 'webmcp', code: 'console.log(suggestionGrader.getSettings().enabled)' })
    expect(result.exitCode).toBe(0)
    const results: unknown[] = []
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(async function (this: SandboxJSKernel) {
      const bridge = (this as unknown as { bridge: { call: (method: string, args: unknown[]) => Promise<unknown> } }).bridge
      results.push(await bridge.call('suggestionGrader.setSettings', [{ enabled: false, model: 'ft:test', organization: '', project: '', apiKey: 'test-only-key' }]))
      results.push(await bridge.call('suggestionGrader.getSettings', []))
      results.push(await bridge.call('suggestionGrader.help', []))
      await expect(bridge.call('suggestionGrader.grade', [{}])).rejects.toThrow('target.uri')
    })
    await createCodeModeExecutor({ mode: 'sandbox', resolveNotebook: () => null }).execute({ source: 'webmcp', code: '// test grader host bridge' })
    expect(JSON.stringify(results)).not.toContain('test-only-key')
    expect(results[1]).toMatchObject({ model: 'ft:test', enabled: false, hasDedicatedKey: true })
    window.localStorage.removeItem('runme.suggestion-grader.v1')
  })
  it('dispatches upload, submit and status through the sandbox host without returning credentials', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'file-train' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'ftjob-123', status: 'queued' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'ftjob-123', status: 'succeeded' })))
    const results: unknown[] = []
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(async function (this: SandboxJSKernel) {
      const bridge = (this as unknown as { bridge: { call: (method: string, args: unknown[]) => Promise<unknown> } }).bridge
      results.push(await bridge.call('trainingExamples.uploadOpenAIJsonl', [{ apiKey: 'test-only', filename: 'train.jsonl', jsonl: JSON.stringify({messages:[{role:'user',content:'test'}], reference_answer:'true'}) + '\n' }]))
      results.push(await bridge.call('trainingExamples.submitTrainingJob', [{ apiKey: 'test-only', job: { model: 'test-model', training_file: 'file-train' } }]))
      results.push(await bridge.call('trainingExamples.getTrainingJob', [{ apiKey: 'test-only', id: 'ftjob-123' }]))
    })
    const executor = createCodeModeExecutor({ mode: 'sandbox', resolveNotebook: () => null })
    await executor.execute({ source: 'webmcp', code: '// test host bridge' })
    expect(results).toEqual([expect.objectContaining({id:'file-train'}), {id:'ftjob-123',status:'queued'}, {id:'ftjob-123',status:'succeeded'}])
    expect(JSON.stringify(results)).not.toContain('test-only')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal)
  })
  it('exposes reference-answer encoding in browser mode without uploading', async () => {
    const executor = createCodeModeExecutor({ mode: 'browser', resolveNotebook: () => null })
    const result = await executor.execute({ source:'webmcp', code:'const row = trainingExamples.encodeSftExample({initial:[],operations:[]}, false); console.log(trainingExamples.encodeJsonl([row]));' })
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.output).reference_answer).toBe('false')
  })
  it('dispatches reference-answer encoding through the sandbox bridge', async () => {
    let encoded: any
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(async function (this: SandboxJSKernel) {
      const bridge = (this as unknown as {bridge:{call:(method:string,args:unknown[])=>Promise<unknown>}}).bridge
      encoded = await bridge.call('trainingExamples.encodeSftExample', [{initial:[],operations:[]}, true])
    })
    const executor = createCodeModeExecutor({mode:'sandbox',resolveNotebook:()=>null})
    await executor.execute({source:'webmcp',code:'console.log(await trainingExamples.help())'})
    expect(encoded.reference_answer).toBe('true')
    expect(encoded.messages).toHaveLength(1)
  })
  it('reports the app version in browser mode without an open notebook', async () => {
    const executor = createCodeModeExecutor({
      mode: 'browser',
      resolveNotebook: () => null,
    })
    const result = await executor.execute({
      source: 'webmcp',
      code: 'console.log(JSON.stringify(await app.getVersion()))',
    })
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.output)).toEqual(getRunmeVersionInfo())
  })

  it('dispatches sandbox version requests without an open notebook', async () => {
    let version: unknown
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function (this: SandboxJSKernel) {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        version = await bridge.call('app.getVersion', [])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => null,
    })
    await executor.execute({
      source: 'webmcp',
      code: 'console.log(await app.getVersion())',
    })
    expect(version).toEqual(getRunmeVersionInfo())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    appState.setDriveNotebookStore(null)
    appState.setLocalNotebooks(null)
    appState.setOpenNotebookHandler(null)
    appState.setLoadNotebookHandler(null)
    appState.setFocusNotebookHandler(null)
    __resetTabIdForTests()
    window.history.replaceState(null, '', '/')
  })

  it('merges stdout and stderr into one ordered output string', async () => {
    const infoSpy = vi.spyOn(appLogger, 'info')
    const notebook = createNotebook()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    const result = await executor.execute({
      source: 'webmcp',
      code: "console.log('one'); console.error('two'); console.log('three');",
    })

    expect(result.output).toContain('one')
    expect(result.output).toContain('two')
    expect(result.output).toContain('three')
    expect(result.output.indexOf('one')).toBeLessThan(
      result.output.indexOf('two')
    )
    expect(result.output.indexOf('two')).toBeLessThan(
      result.output.indexOf('three')
    )
    const started = infoSpy.mock.calls.find(
      ([message]) => message === 'Code mode execution started'
    )
    const completed = infoSpy.mock.calls.find(
      ([message]) => message === 'Code mode execution completed'
    )
    expect(started?.[1]?.attrs?.code).toBeUndefined()
    expect(started?.[1]?.attrs?.codeBytes).toBeGreaterThan(0)
    expect(completed?.[1]?.attrs?.output).toBeUndefined()
    expect(completed?.[1]?.attrs?.outputBytes).toBeGreaterThan(0)
    infoSpy.mockRestore()
  })

  it('truncates output when it exceeds the configured output budget', async () => {
    const notebook = createNotebook()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      maxOutputBytes: 20,
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    const result = await executor.execute({
      source: 'webmcp',
      code: "console.log('abcdefghijklmnopqrstuvwxyz');",
    })

    expect(result.output).toContain('[output truncated]')
  })

  it('forwards streaming chunks to execution hooks', async () => {
    const notebook = createNotebook()
    const onStdout = vi.fn()
    const onStderr = vi.fn()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    const result = await executor.execute({
      source: 'webmcp',
      code: "console.log('one'); console.error('two');",
      hooks: {
        onStdout,
        onStderr,
      },
    })

    expect(result.output).toContain('one')
    expect(result.output).toContain('two')
    expect(onStdout).toHaveBeenCalled()
    expect(onStderr).toHaveBeenCalled()
  })

  it('exposes the fresh Runme session id in browser AppKernel globals', async () => {
    window.history.replaceState(null, '', '/?session=code-mode-session')
    const notebook = createNotebook()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    const result = await executor.execute({
      source: 'webmcp',
      code: 'console.log(await app.getSessionID());',
    })

    expect(result.output).toContain(await getClaimedSessionId())
    expect(result.output).not.toContain('code-mode-session')
  })

  it('bridges configured runner enumeration in sandbox mode', async () => {
    const notebook = createNotebook()
    let configured: unknown
    let defaultRunner: unknown
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function (this: SandboxJSKernel) {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        configured = await bridge.call('runmeRunners.get', [])
        defaultRunner = await bridge.call('runmeRunners.getDefault', [])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    await executor.execute({
      source: 'webmcp',
      code: 'console.log(await runmeRunners.get()); console.log(await runmeRunners.getDefault());',
    })

    expect(configured).toEqual(expect.any(String))
    expect(defaultRunner).toEqual(expect.any(String))
  })

  it('dispatches revisions.create to the runtime in sandbox mode', async () => {
    const notebook = createNotebook()
    const version = { kind: 'revision', revision_id: 'revision:1' }
    const checkpointNotebookRevision = vi.fn(async () => version)
    appState.setLocalNotebooks({
      isOperationLogNotebook: async () => true,
      checkpointNotebookRevision,
    } as never)
    const input = {
      target: { uri: notebook.getUri() },
      snapshot_heads: ['actor:1'],
      name: 'Baseline',
    }
    let returned: unknown
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function (this: SandboxJSKernel) {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        returned = await bridge.call('revisions.create', [input])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })
    await executor.execute({
      source: 'webmcp',
      code: 'await revisions.create(input)',
    })
    expect(returned).toEqual(version)
    expect(checkpointNotebookRevision).toHaveBeenCalledWith(notebook.getUri(), {
      ...input,
      author: { displayName: 'unknown', kind: 'unknown' },
    })
  })

  it('bridges named documentation discovery and retrieval in sandbox mode', async () => {
    const notebook = createNotebook()
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '# Getting Started',
    }))
    vi.stubGlobal('fetch', fetchMock)
    let summaries: unknown
    let markdown: unknown
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function (this: SandboxJSKernel) {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        summaries = await bridge.call('documentation.list', [])
        markdown = await bridge.call('documentation.get', ['getting-started'])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    await executor.execute({
      source: 'webmcp',
      code: "console.log(await documentation.get('getting-started'))",
    })

    expect(summaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'getting-started' }),
      ])
    )
    expect(markdown).toContain('# Getting Started')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('bridges notebook write access requests in sandbox mode', async () => {
    const notebook = createNotebook()
    const requestNotebookWriteAccess = vi.fn(async () => undefined)
    let result: unknown
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function (this: SandboxJSKernel) {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        result = await bridge.call('notebooks.requestWriteAccess', [
          { target: { uri: 'local://test.runme.md' } },
        ])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
      requestNotebookWriteAccess,
    })

    await executor.execute({
      source: 'webmcp',
      code: "await notebooks.requestWriteAccess({ target: { uri: 'local://test.runme.md' } })",
    })

    expect(requestNotebookWriteAccess).toHaveBeenCalledWith(
      'local://test.runme.md'
    )
    expect(result).toEqual(
      expect.objectContaining({
        summary: expect.objectContaining({
          uri: 'local://test.runme.md',
        }),
      })
    )
  })

  it('opens notebooks without focus and focuses them only when requested', async () => {
    const notebook = createNotebook()
    const loadNotebook = vi.fn(async (uri: string) => uri)
    const focusNotebook = vi.fn(async () => undefined)
    let focusCallsAfterOpen = -1
    let openedResult: unknown
    let focusedResult: unknown
    appState.setLoadNotebookHandler(loadNotebook)
    appState.setFocusNotebookHandler(focusNotebook)
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function (this: SandboxJSKernel) {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        openedResult = await bridge.call('notebooks.open', [
          'local://file/background',
        ])
        focusCallsAfterOpen = focusNotebook.mock.calls.length
        focusedResult = await bridge.call('notebooks.focus', [
          'local://file/background',
        ])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    await executor.execute({
      source: 'webmcp',
      code: "const opened = await notebooks.open('local://file/background'); await notebooks.focus(opened.opened);",
    })

    expect(loadNotebook).toHaveBeenCalledWith('local://file/background')
    expect(focusCallsAfterOpen).toBe(0)
    expect(focusNotebook).toHaveBeenCalledWith('local://file/background')
    expect(openedResult).toEqual(
      expect.objectContaining({ opened: 'local://file/background' })
    )
    expect(focusedResult).toEqual(
      expect.objectContaining({ focused: 'local://file/background' })
    )
  })

  it('preserves Blob sources for top-level sandbox embed calls', async () => {
    const notebook = create(parser_pb.NotebookSchema, { cells: [] })
    const notebookData = {
      getUri: () => 'local://images.runme.md',
      getName: () => 'images.runme.md',
      getNotebook: () => notebook,
      getCell: () => null,
      appendCell: (
        kind = parser_pb.CellKind.CODE,
        languageId?: string | null
      ) => {
        const cell = create(parser_pb.CellSchema, {
          refId: `cell-${notebook.cells.length + 1}`,
          kind,
          languageId: languageId ?? 'bash',
          metadata: {},
        })
        notebook.cells.push(cell)
        return cell
      },
      updateCell: (cell: parser_pb.Cell) => {
        const index = notebook.cells.findIndex(
          (candidate) => candidate.refId === cell.refId
        )
        notebook.cells[index] = create(parser_pb.CellSchema, cell)
      },
    }
    const source = new Blob([new Uint8Array([1, 2, 3])], {
      type: 'image/png',
    })
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function () {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        await bridge.call('embed', [source, { name: 'sandbox.png' }])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      resolveNotebook: () => notebookData,
      listNotebooks: () => [notebookData],
    })

    await executor.execute({
      source: 'webmcp',
      code: 'await embed(source)',
    })

    expect(notebook.cells[0]?.value).toContain('data:image/png;base64,AQID')
  })

  it('returns partial output when execution times out', async () => {
    const notebook = createNotebook()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      timeoutMs: 20,
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    try {
      await executor.execute({
        source: 'webmcp',
        code: "console.log('started'); await new Promise(() => {});",
      })
      expect.fail('expected timeout error')
    } catch (error) {
      expect(String(error)).toMatch(/timed out/)
      expect(getCodeModeErrorOutput(error)).toContain('started')
    }
  })

  it('supports a per-execution timeout override', async () => {
    const notebook = createNotebook()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      timeoutMs: 500,
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    await expect(
      executor.execute({
        source: 'webmcp',
        code: 'await new Promise(() => {});',
        timeoutMs: 20,
      })
    ).rejects.toThrow('ExecuteCode timed out after 20ms')
  })

  it('propagates caller cancellation to the sandbox kernel', async () => {
    const notebook = createNotebook()
    let kernelSignal: AbortSignal | undefined
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async (_code, options) => {
        kernelSignal = options?.signal ?? undefined
        if (!kernelSignal?.aborted) {
          await new Promise<void>((resolve) => {
            kernelSignal?.addEventListener('abort', () => resolve(), {
              once: true,
            })
          })
        }
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      timeoutMs: 10_000,
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })
    const controller = new AbortController()

    const execution = executor.execute({
      source: 'webmcp',
      code: 'await slowWork()',
      signal: controller.signal,
    })
    await Promise.resolve()
    controller.abort(new DOMException('Cancelled', 'AbortError'))

    await expect(execution).resolves.toEqual({ output: '', exitCode: 0 })
    expect(kernelSignal?.aborted).toBe(true)
  })

  it('aborts pending image embeds before they can append after timeout', async () => {
    const notebook = create(parser_pb.NotebookSchema, { cells: [] })
    const notebookData = {
      getUri: () => 'local://images.runme.md',
      getName: () => 'images.runme.md',
      getNotebook: () => notebook,
      getCell: () => null,
      appendCell: (
        kind = parser_pb.CellKind.CODE,
        languageId?: string | null
      ) => {
        const cell = create(parser_pb.CellSchema, {
          refId: `cell-${notebook.cells.length + 1}`,
          kind,
          languageId: languageId ?? 'bash',
          metadata: {},
        })
        notebook.cells.push(cell)
        return cell
      },
      updateCell: (cell: parser_pb.Cell) => {
        const index = notebook.cells.findIndex(
          (candidate) => candidate.refId === cell.refId
        )
        notebook.cells[index] = create(parser_pb.CellSchema, cell)
      },
      removeCell: (refId: string) => {
        notebook.cells = notebook.cells.filter(
          (candidate) => candidate.refId !== refId
        )
      },
    }
    let fetchSignal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            fetchSignal = init?.signal ?? undefined
            fetchSignal?.addEventListener(
              'abort',
              () => reject(fetchSignal?.reason),
              { once: true }
            )
          })
      )
    )
    vi.spyOn(SandboxJSKernel.prototype, 'run').mockImplementation(
      async function () {
        const bridge = (
          this as unknown as {
            bridge: {
              call: (method: string, args: unknown[]) => Promise<unknown>
            }
          }
        ).bridge
        await bridge.call('embed', [
          'https://example.com/slow.png',
          { name: 'slow.png' },
        ])
      }
    )
    const executor = createCodeModeExecutor({
      mode: 'sandbox',
      timeoutMs: 20,
      resolveNotebook: () => notebookData,
      listNotebooks: () => [notebookData],
    })

    await expect(
      executor.execute({
        source: 'webmcp',
        code: "await embed('https://example.com/slow.png')",
      })
    ).rejects.toThrow('timed out')
    await Promise.resolve()

    expect(fetchSignal?.aborted).toBe(true)
    expect(notebook.cells).toHaveLength(0)
  })

  it('exposes opfs and net helpers in browser mode', async () => {
    const files = new Map<string, Uint8Array>()
    const directories = new Set<string>(['/'])

    const normalizePath = (path: string): string => {
      const segments = String(path ?? '')
        .split('/')
        .filter((segment) => segment.length > 0)
      return segments.length === 0 ? '/' : `/${segments.join('/')}`
    }

    const parentPath = (path: string): string => {
      const normalized = normalizePath(path)
      if (normalized === '/') {
        return '/'
      }
      const segments = normalized.split('/').filter(Boolean)
      return segments.length <= 1 ? '/' : `/${segments.slice(0, -1).join('/')}`
    }

    const makeDirectoryHandle = (path: string): FileSystemDirectoryHandle =>
      ({
        kind: 'directory',
        name:
          path === '/' ? '' : (path.split('/').filter(Boolean).at(-1) ?? ''),
        async getDirectoryHandle(name: string, options?: { create?: boolean }) {
          const childPath = normalizePath(`${path}/${name}`)
          if (files.has(childPath)) {
            throw new DOMException('wrong kind', 'TypeMismatchError')
          }
          if (!directories.has(childPath)) {
            if (!options?.create) {
              throw new DOMException('missing', 'NotFoundError')
            }
            directories.add(childPath)
          }
          return makeDirectoryHandle(childPath)
        },
        async getFileHandle(name: string, options?: { create?: boolean }) {
          const childPath = normalizePath(`${path}/${name}`)
          if (directories.has(childPath)) {
            throw new DOMException('wrong kind', 'TypeMismatchError')
          }
          if (!files.has(childPath)) {
            if (!options?.create) {
              throw new DOMException('missing', 'NotFoundError')
            }
            directories.add(path)
            files.set(childPath, new Uint8Array())
          }
          return makeFileHandle(childPath)
        },
        async *entries() {
          const seen = new Set<string>()
          const prefix = path === '/' ? '/' : `${path}/`
          for (const directory of directories) {
            if (directory === path || !directory.startsWith(prefix)) {
              continue
            }
            const remainder = directory.slice(prefix.length)
            if (!remainder || remainder.includes('/')) {
              continue
            }
            if (seen.has(remainder)) {
              continue
            }
            seen.add(remainder)
            yield [remainder, makeDirectoryHandle(directory)] as const
          }
          for (const [filePath] of files) {
            if (!filePath.startsWith(prefix)) {
              continue
            }
            const remainder = filePath.slice(prefix.length)
            if (!remainder || remainder.includes('/')) {
              continue
            }
            if (seen.has(remainder)) {
              continue
            }
            seen.add(remainder)
            yield [remainder, makeFileHandle(filePath)] as const
          }
        },
        async removeEntry(name: string, options?: { recursive?: boolean }) {
          const childPath = normalizePath(`${path}/${name}`)
          if (files.delete(childPath)) {
            return
          }
          if (!directories.has(childPath)) {
            throw new DOMException('missing', 'NotFoundError')
          }
          const hasChildren =
            [...directories].some(
              (directory) =>
                directory !== childPath && directory.startsWith(`${childPath}/`)
            ) ||
            [...files.keys()].some((filePath) =>
              filePath.startsWith(`${childPath}/`)
            )
          if (hasChildren && options?.recursive !== true) {
            throw new DOMException('not empty', 'InvalidModificationError')
          }
          for (const directory of [...directories]) {
            if (
              directory === childPath ||
              directory.startsWith(`${childPath}/`)
            ) {
              directories.delete(directory)
            }
          }
          for (const filePath of [...files.keys()]) {
            if (
              filePath === childPath ||
              filePath.startsWith(`${childPath}/`)
            ) {
              files.delete(filePath)
            }
          }
        },
      }) as FileSystemDirectoryHandle

    const makeFileHandle = (path: string): FileSystemFileHandle =>
      ({
        kind: 'file',
        name: path.split('/').filter(Boolean).at(-1) ?? '',
        async getFile() {
          const bytes = files.get(path)
          if (!bytes) {
            throw new DOMException('missing', 'NotFoundError')
          }
          const blob = new Blob([bytes])
          return {
            size: bytes.byteLength,
            lastModified: 0,
            text: async () => new TextDecoder().decode(bytes),
            arrayBuffer: async () => blob.arrayBuffer(),
          } as File
        },
        async createWritable() {
          return {
            write: async (data: string | Uint8Array | Blob | ArrayBuffer) => {
              let next: Uint8Array
              if (typeof data === 'string') {
                next = new TextEncoder().encode(data)
              } else if (data instanceof Uint8Array) {
                next = data
              } else if (data instanceof ArrayBuffer) {
                next = new Uint8Array(data)
              } else {
                next = new Uint8Array(await data.arrayBuffer())
              }
              directories.add(parentPath(path))
              files.set(path, next)
            },
            close: async () => {},
          }
        },
      }) as FileSystemFileHandle

    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: vi.fn(async () => makeDirectoryHandle('/')),
      },
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('network-response', { status: 200 }))
    )

    const notebook = createNotebook()
    const executor = createCodeModeExecutor({
      mode: 'browser',
      resolveNotebook: () => notebook,
      listNotebooks: () => [notebook],
    })

    const result = await executor.execute({
      source: 'webmcp',
      code: [
        "await opfs.mkdir('/code/runmedev', { recursive: true });",
        "await opfs.writeText('/code/runmedev/web.txt', 'hello');",
        "console.log(await opfs.exists('/code/runmedev/web.txt'));",
        "console.log(await opfs.readText('/code/runmedev/web.txt'));",
        "console.log(JSON.stringify(await opfs.list('/code/runmedev')));",
        "console.log(JSON.stringify(await opfs.stat('/code/runmedev')));",
        "const response = await net.get('https://example.test/docs');",
        'console.log(response.status);',
        'console.log(response.text);',
      ].join('\n'),
    })

    expect(result.output).toContain('true')
    expect(result.output).toContain('hello')
    expect(result.output).toContain('"name":"web.txt"')
    expect(result.output).toContain('"kind":"directory"')
    expect(result.output).toContain('200')
    expect(result.output).toContain('network-response')
  })
})
