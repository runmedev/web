import { callAgentsBridge } from '../agents/bridge'
import {
  createDriveFile,
  listDriveFolderItems,
  saveNotebookAsDriveCopy,
  searchDriveFiles,
  updateDriveFileBytes,
} from '../driveTransfer'
import { googleClientManager } from '../googleClientManager'
import { appLogger } from '../logging/runtime'
import { createNotebookDiffRuntimeApi } from '../notebookDiff/runtime'
import { getClaimedSessionId } from '../tabIdentity'
import { appState } from './AppState'
import { createAppJsGlobals } from './appJsGlobals'
import {
  createAppKernelNetworkApi,
  createAppKernelOpfsApi,
} from './appKernelLowLevelApis'
import { JSKernel } from './jsKernel'
import {
  type NotebooksApiBridgeServer,
  createHostNotebooksApi,
  createNotebooksApiBridgeServer,
} from './notebooksApiBridge'
import { type NotebookDataLike, createRunmeConsoleApi } from './runmeConsole'
import {
  CODE_MODE_SANDBOX_ALLOWED_METHODS,
  SandboxJSKernel,
} from './sandboxJsKernel'

export type CodeModeSource = 'webmcp'
export type CodeModeRunnerMode = 'browser' | 'sandbox'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024
const DEFAULT_MAX_CODE_BYTES = 64 * 1024
const OUTPUT_TRUNCATED_SUFFIX = '\n[output truncated]\n'
const LOCAL_SERVICE_ACCOUNT_KEY_ENDPOINT = '/__runme-dev/service-account-key'

export type CodeModeExecutionError = Error & { output: string }
export type CodeModeExecutionHooks = {
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
}

function withOutput(error: unknown, output: string): CodeModeExecutionError {
  const err = error instanceof Error ? error : new Error(String(error))
  const typed = err as CodeModeExecutionError
  typed.output = output
  return typed
}

export function getCodeModeErrorOutput(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return ''
  }
  const output = (error as { output?: unknown }).output
  return typeof output === 'string' ? output : ''
}

async function readServiceAccountJsonFromLocalPath(
  keyPath: string
): Promise<{ name: string; text: string }> {
  const trimmedPath = keyPath.trim()
  if (!trimmedPath) {
    throw new Error('Google service account key path is required.')
  }
  const url = new URL(
    LOCAL_SERVICE_ACCOUNT_KEY_ENDPOINT,
    window.location.origin
  )
  url.searchParams.set('path', trimmedPath)
  const response = await fetch(url.toString(), { cache: 'no-store' })
  const responseText = await response.text()
  if (!response.ok) {
    throw new Error(
      `Failed to read service account key from local dev server (${response.status}): ${responseText}`
    )
  }
  const parsed = JSON.parse(responseText) as {
    name?: string
    text?: string
  }
  if (!parsed.text) {
    throw new Error(
      'Local dev server did not return service account JSON text.'
    )
  }
  return {
    name: parsed.name || trimmedPath.split('/').pop() || 'service-account.json',
    text: parsed.text,
  }
}

export type CodeModeExecutor = {
  execute(args: {
    code: string
    source: CodeModeSource
    hooks?: CodeModeExecutionHooks
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<{ output: string; exitCode: number }>
}

export function createCodeModeExecutor(options: {
  mode?: CodeModeRunnerMode
  timeoutMs?: number
  maxOutputBytes?: number
  maxCodeBytes?: number
  resolveNotebook: (target?: unknown) => NotebookDataLike | null
  listNotebooks?: () => NotebookDataLike[]
  requestNotebookWriteAccess?: (uri: string) => Promise<unknown>
}): CodeModeExecutor {
  const mode = options.mode ?? 'sandbox'
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const maxCodeBytes = options.maxCodeBytes ?? DEFAULT_MAX_CODE_BYTES

  const resolveNotebook = options.resolveNotebook
  const listNotebooks =
    options.listNotebooks ??
    (() => {
      const current = resolveNotebook()
      return current ? [current] : []
    })

  return {
    execute: async ({ code, source, hooks, timeoutMs, signal }) => {
      const executionTimeoutMs = timeoutMs ?? defaultTimeoutMs
      const normalizedCode =
        typeof code === 'string' ? code : String(code ?? '')
      const codeBytes = new TextEncoder().encode(normalizedCode).length
      if (codeBytes > maxCodeBytes) {
        throw withOutput(
          new Error(
            `ExecuteCode rejected code payload larger than ${maxCodeBytes} bytes`
          ),
          ''
        )
      }

      appLogger.info('Code mode execution started', {
        attrs: {
          scope: 'webmcp.execute_code',
          source,
          mode,
          timeoutMs: executionTimeoutMs,
          maxOutputBytes,
          maxCodeBytes,
          codeBytes,
        },
      })

      const runmeApi = createRunmeConsoleApi({
        resolveNotebook,
      })
      const opfsApi = createAppKernelOpfsApi()
      const networkApi = createAppKernelNetworkApi()
      const hostNotebooksApi = createHostNotebooksApi({
        resolveNotebook,
        listNotebooks,
        requestNotebookWriteAccess: options.requestNotebookWriteAccess,
      })
      const notebookDiffApi = createNotebookDiffRuntimeApi({
        notebooksApi: hostNotebooksApi,
        resolveLocalNotebooks: () => appState.localNotebooks,
        resolveDriveNotebookStore: () => appState.driveNotebookStore,
        resolveNotebook,
      })

      const chunks: string[] = []
      let outputBytes = 0
      let truncated = false

      const appendOutput = (data: string) => {
        if (truncated || !data) {
          return
        }
        const bytes = new TextEncoder().encode(data)
        if (outputBytes + bytes.length <= maxOutputBytes) {
          chunks.push(data)
          outputBytes += bytes.length
          return
        }
        const remaining = Math.max(0, maxOutputBytes - outputBytes)
        if (remaining > 0) {
          const clipped = data.slice(0, remaining)
          chunks.push(clipped)
        }
        chunks.push(OUTPUT_TRUNCATED_SUFFIX)
        outputBytes = maxOutputBytes
        truncated = true
      }

      const abortController = new AbortController()
      const abortFromCaller = () => abortController.abort(signal?.reason)
      if (signal?.aborted) {
        abortFromCaller()
      } else {
        signal?.addEventListener('abort', abortFromCaller, { once: true })
      }
      const globals = createAppJsGlobals({
        runme: runmeApi,
        sendOutput: (data) => {
          appendOutput(data)
          hooks?.onStdout?.(data)
        },
        resolveNotebook,
        listNotebooks,
        requestNotebookWriteAccess: options.requestNotebookWriteAccess,
        opfsApi,
        networkApi,
        signal: abortController.signal,
      })
      const notebooksApiBridgeServer = createNotebooksApiBridgeServer({
        notebooksApi: globals.notebooks as typeof hostNotebooksApi,
      })

      let finalExitCode = 0
      const kernelRun =
        mode === 'sandbox'
          ? new SandboxJSKernel({
              hooks: {
                onStdout: (data) => {
                  appendOutput(data)
                  hooks?.onStdout?.(data)
                },
                onStderr: (data) => {
                  appendOutput(data)
                  hooks?.onStderr?.(data)
                },
                onExit: (exitCode) => {
                  finalExitCode = exitCode
                },
              },
              allowedMethods: CODE_MODE_SANDBOX_ALLOWED_METHODS,
              bridge: {
                call: (method, args) =>
                  handleSandboxAppKernelBridgeCall({
                    method,
                    args,
                    runmeApi,
                    opfsApi,
                    networkApi,
                    globals,
                    notebooksApiBridgeServer,
                    notebookDiffApi,
                  }),
              },
            }).run(normalizedCode, { signal: abortController.signal })
          : new JSKernel({
              globals,
              hooks: {
                onStdout: (data) => {
                  appendOutput(data)
                  hooks?.onStdout?.(data)
                },
                onStderr: (data) => {
                  appendOutput(data)
                  hooks?.onStderr?.(data)
                },
                onExit: (exitCode) => {
                  finalExitCode = exitCode
                },
              },
            }).run(normalizedCode)

      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          kernelRun,
          new Promise<void>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(`ExecuteCode timed out after ${executionTimeoutMs}ms`)
              )
              abortController.abort()
            }, executionTimeoutMs)
          }),
        ])
      } catch (error) {
        const output = chunks.join('')
        appLogger.error('Code mode execution failed', {
          attrs: {
            scope: 'webmcp.execute_code',
            source,
            mode,
            timeoutMs: executionTimeoutMs,
            maxOutputBytes,
            outputBytes,
            truncated,
            error: String(error),
          },
        })
        throw withOutput(error, output)
      } finally {
        signal?.removeEventListener('abort', abortFromCaller)
        if (timer) {
          clearTimeout(timer)
        }
      }

      const output = chunks.join('')
      appLogger.info('Code mode execution completed', {
        attrs: {
          scope: 'webmcp.execute_code',
          source,
          mode,
          outputBytes,
          truncated,
        },
      })

      return {
        output,
        exitCode: finalExitCode,
      }
    },
  }
}

async function handleSandboxAppKernelBridgeCall({
  method,
  args,
  runmeApi,
  opfsApi,
  networkApi,
  globals,
  notebooksApiBridgeServer,
  notebookDiffApi,
}: {
  method: string
  args: unknown[]
  runmeApi: ReturnType<typeof createRunmeConsoleApi>
  opfsApi: ReturnType<typeof createAppKernelOpfsApi>
  networkApi: ReturnType<typeof createAppKernelNetworkApi>
  globals: ReturnType<typeof createAppJsGlobals>
  notebooksApiBridgeServer: NotebooksApiBridgeServer
  notebookDiffApi: ReturnType<typeof createNotebookDiffRuntimeApi>
}): Promise<unknown> {
  const target = args[0]
  if (method.startsWith('agents.'))
    return callAgentsBridge(globals.agents, method, args)
  switch (method) {
    case 'runme.clear':
      return runmeApi.clear(target)
    case 'runme.clearOutputs':
      return runmeApi.clearOutputs(target)
    case 'runme.runAll':
      return runmeApi.runAll(target)
    case 'runme.rerun':
      return runmeApi.rerun(target)
    case 'notebooks.help':
      return globals.notebooks.help(args[0] as string | undefined)
    case 'runme.help':
      return runmeApi.help()
    case 'tour.show':
      return globals.tour.show(args[0] as any)
    case 'tour.dismiss':
      return globals.tour.dismiss()
    case 'tour.listTargets':
      return globals.tour.listTargets()
    case 'tour.getUiSnapshot':
      return globals.tour.getUiSnapshot()
    case 'tour.waitForUiChange':
      return globals.tour.waitForUiChange(args[0] as any)
    case 'tour.setActivePanel':
      return globals.tour.setActivePanel(args[0] as any)
    case 'tour.help':
      return globals.tour.help()
    case 'ui.selectRenderedMarkdown':
      return globals.ui.selectRenderedMarkdown(args[0] as any)
    case 'ui.openContextMenu':
      return globals.ui.openContextMenu(args[0] as any)
    case 'ui.prepareRenderedComment':
      return globals.ui.prepareRenderedComment(args[0] as any)
    case 'ui.clearSelection':
      return globals.ui.clearSelection()
    case 'ui.help':
      return globals.ui.help()
    case 'opfs.exists':
      return opfsApi.exists(String(args[0] ?? ''))
    case 'opfs.readText':
      return opfsApi.readText(String(args[0] ?? ''))
    case 'opfs.writeText':
      return opfsApi.writeText(String(args[0] ?? ''), String(args[1] ?? ''))
    case 'opfs.readBytes':
      return opfsApi.readBytes(String(args[0] ?? ''))
    case 'opfs.writeBytes': {
      const bytesArg = args[1]
      const bytes =
        bytesArg instanceof Uint8Array
          ? bytesArg
          : Array.isArray(bytesArg)
            ? new Uint8Array(bytesArg)
            : new Uint8Array()
      return opfsApi.writeBytes(String(args[0] ?? ''), bytes)
    }
    case 'opfs.list':
      return opfsApi.list(String(args[0] ?? ''))
    case 'opfs.mkdir':
      return opfsApi.mkdir(
        String(args[0] ?? ''),
        args[1] as {
          recursive?: boolean
        }
      )
    case 'opfs.stat':
      return opfsApi.stat(String(args[0] ?? ''))
    case 'opfs.remove':
      return opfsApi.remove(
        String(args[0] ?? ''),
        args[1] as {
          recursive?: boolean
        }
      )
    case 'net.get':
      return networkApi.get(
        String(args[0] ?? ''),
        (args[1] as {
          headers?: Record<string, string>
          responseType?: 'text' | 'bytes' | 'json'
        }) ?? undefined
      )
    case 'runme.getCurrentNotebook': {
      const notebook = runmeApi.getCurrentNotebook()
      if (!notebook) {
        return null
      }
      return {
        uri: notebook.getUri(),
        name: notebook.getName(),
        cellCount: notebook.getNotebook().cells.length,
      }
    }
    case 'app.getVersion':
      return globals.app.getVersion()
    case 'runme.storageWorkers.list':
      return globals.runme.storageWorkers.list(
        args[0] as Parameters<typeof globals.runme.storageWorkers.list>[0]
      )
    case 'runme.storageWorkers.listSessions':
    case 'runme.logs.listWorkerSessions':
      return globals.runme.logs.listWorkerSessions(
        args[0] as Parameters<typeof globals.runme.logs.listWorkerSessions>[0]
      )
    case 'runme.logs.getWorkerStatus':
      return globals.runme.logs.getWorkerStatus(
        args[0] as Parameters<typeof globals.runme.logs.getWorkerStatus>[0]
      )
    case 'runme.logs.readWorkerLogs':
      return globals.runme.logs.readWorkerLogs(
        args[0] as Parameters<typeof globals.runme.logs.readWorkerLogs>[0]
      )
    case 'runme.storageWorkers.status':
      return globals.runme.storageWorkers.status(
        args[0] as Parameters<typeof globals.runme.storageWorkers.status>[0]
      )
    case 'runme.storageWorkers.readLogs':
      return globals.runme.storageWorkers.readLogs(
        args[0] as Parameters<typeof globals.runme.storageWorkers.readLogs>[0]
      )
    case 'runme.storageWorkers.restart':
      return globals.runme.storageWorkers.restart(
        args[0] as Parameters<typeof globals.runme.storageWorkers.restart>[0]
      )
    case 'runme.storageWorkers.help':
      return globals.runme.storageWorkers.help()
    case 'app.getSessionId':
      return getClaimedSessionId()
    case 'app.getSessionID':
      return getClaimedSessionId()
    case 'runmeRunners.get':
      return globals.runmeRunners.get()
    case 'runmeRunners.update':
      return globals.runmeRunners.update(
        String(args[0] ?? ''),
        String(args[1] ?? '')
      )
    case 'runmeRunners.delete':
      return globals.runmeRunners.delete(String(args[0] ?? ''))
    case 'runmeRunners.getDefault':
      return globals.runmeRunners.getDefault()
    case 'runmeRunners.setDefault':
      return globals.runmeRunners.setDefault(String(args[0] ?? ''))
    case 'runmeRunners.help':
      return globals.runmeRunners.help()
    case 'runmeRunners.ensure':
      return globals.runmeRunners.ensure(
        String(args[0] ?? ''),
        String(args[1] ?? ''),
        (args[2] as { setDefault?: boolean } | undefined) ?? undefined
      )
    case 'embed':
      return globals.embed(
        args[0] as Parameters<typeof globals.embed>[0],
        (args[1] as
          | { target?: unknown; alt?: string; name?: string }
          | undefined) ?? undefined
      )
    case 'app.startGoogleDriveOAuth':
    case 'drive.authorize':
    case 'drive.refreshAuth': {
      const result = await appState.startGoogleDriveOAuth(
        args[0] as
          | {
              mode?: 'popup' | 'redirect' | 'new_tab'
              prompt?: 'none' | 'consent'
            }
          | undefined
      )
      return {
        status: result.status,
        authFlow: result.authFlow,
        mode: result.mode,
        ...(result.accessToken ? { accessToken: '<redacted>' } : {}),
      }
    }
    case 'credentials.google.getServiceAccountCredentials':
      return appState.getServiceAccountCredentials(
        String(args[0] ?? ''),
        args[1] as
          | {
              driveScopes?: string[]
              appAudience?: string
              humanAccount?: string
              mode?: 'popup' | 'redirect' | 'new_tab'
              authorizationLeaseSeconds?: number
              accessTokenLifetimeSeconds?: number
              prompt?: '' | 'none' | 'consent' | 'select_account'
              targets?: Array<'drive' | 'app'>
            }
          | undefined
      )
    case 'explorer.mountDrive':
      return globals.explorer.mountDrive(String(args[0] ?? ''))
    case 'explorer.removeFolder':
      return globals.explorer.removeFolder(String(args[0] ?? ''))
    case 'explorer.editName':
      return globals.explorer.editName(String(args[0] ?? ''))
    case 'explorer.renameFolder':
      return globals.explorer.renameFolder(
        String(args[0] ?? ''),
        String(args[1] ?? '')
      )
    case 'explorer.sync':
      return globals.explorer.sync()
    case 'explorer.listFolders':
      return globals.explorer.listFolders()
    case 'credentials.google.setServiceAccountFromFilePath': {
      const selection = await readServiceAccountJsonFromLocalPath(
        String(args[0] ?? '')
      )
      const config = googleClientManager.setOAuthClientFromJson(selection.text)
      if (config.authFlow !== 'service_account') {
        throw new Error(
          `Selected JSON file (${selection.name}) did not contain Google service account credentials.`
        )
      }
      return {
        authFlow: config.authFlow,
        authUxMode: config.authUxMode,
        clientId: config.clientId,
        serviceAccount: config.serviceAccount
          ? {
              clientEmail: config.serviceAccount.clientEmail,
              privateKeyId: config.serviceAccount.privateKeyId,
              tokenUri: config.serviceAccount.tokenUri,
              subject: config.serviceAccount.subject,
              scopes: config.serviceAccount.scopes,
            }
          : undefined,
      }
    }
    case 'drive.readJournal':
      return globals.drive.readJournal(args[0] as Parameters<typeof globals.drive.readJournal>[0])
    case 'drive.list':
      return listDriveFolderItems(String(args[0] ?? ''))
    case 'drive.search':
      return searchDriveFiles(args[0] as Record<string, unknown>)
    case 'drive.create':
      return createDriveFile(String(args[0] ?? ''), String(args[1] ?? ''))
    case 'drive.update': {
      const bytesArg = args[1]
      const bytes =
        bytesArg instanceof Uint8Array
          ? bytesArg
          : Array.isArray(bytesArg)
            ? new Uint8Array(bytesArg)
            : bytesArg instanceof ArrayBuffer
              ? new Uint8Array(bytesArg)
              : new Uint8Array()
      return updateDriveFileBytes(String(args[0] ?? ''), bytes)
    }
    case 'drive.saveAsCurrentNotebook': {
      const notebook = runmeApi.getCurrentNotebook()
      if (!notebook) {
        throw new Error('No active notebook handle available.')
      }
      return saveNotebookAsDriveCopy(
        notebook.getNotebook(),
        String(args[0] ?? ''),
        String(args[1] ?? '')
      )
    }
    case 'documents.list':
      return globals.documents.list()
    case 'documents.get':
      return globals.documents.get(String(args[0] ?? ''))
    case 'documents.update':
      return globals.documents.update(
        String(args[0] ?? ''),
        String(args[1] ?? ''),
        (args[2] as {
          mimeType?: string
          expectedVersion?: string
          flush?: boolean
        }) ?? undefined
      )
    case 'documentation.list':
      return globals.documentation.list()
    case 'documentation.get':
      return globals.documentation.get(String(args[0] ?? ''))
    case 'comments.list':
      return globals.comments.list((args[0] as any) ?? {})
    case 'comments.help':
      return globals.comments.help()
    case 'comments.add':
      return globals.comments.add(args[0] as any)
    case 'comparisons.list':
      return globals.comparisons.list(args[0] as any)
    case 'comparisons.preview':
      return globals.comparisons.preview(args[0] as any)
    case 'revisions.list':
      return globals.revisions.list(args[0] as any)
    case 'revisions.create':
      return globals.revisions.create(args[0] as any)
    case 'revisions.migrate':
      return globals.revisions.migrate(args[0] as any)
    case 'revisions.label':
      return globals.revisions.label(args[0] as any)
    case 'revisions.help':
      return globals.revisions.help()
    case 'comparisons.help':
      return globals.comparisons.help()
    case 'comparisons.comment':
      return globals.comparisons.comment(args[0] as any)
    case 'comparisons.assess':
      return globals.comparisons.assess(args[0] as any)
    case 'comparisons.decideCell':
      return globals.comparisons.decideCell(args[0] as any)
    case 'suggestions.list':
      return globals.suggestions.list(args[0] as any)
    case 'comments.parseAnchor':
      return globals.comments.parseAnchor(String(args[0] ?? ''))
    case 'comments.resolveAnchor':
      return globals.comments.resolveAnchor(args[0] as any)
    case 'comments.reply':
      return globals.comments.reply(args[0] as any)
    case 'comments.resolve':
      return globals.comments.resolve(args[0] as any)
    case 'comments.reopen':
      return globals.comments.reopen(args[0] as any)
    case 'notebookDiff.listDriveRevisions':
      return notebookDiffApi.listDriveRevisions(args[0] as any)
    case 'notebookDiff.diffDriveRevision':
      return notebookDiffApi.diffDriveRevision(args[0] as any)
    case 'notebookDiff.openDiffTab':
      return notebookDiffApi.openDiffTab(args[0] as any)
    case 'notebookDiff.openConflictDiff':
      return notebookDiffApi.openConflictDiff(args[0] as any)
    case 'notebookDiff.listConflictCells':
      return notebookDiffApi.listConflictCells(args[0] as any)
    case 'notebookDiff.restoreDeletedCell':
      return notebookDiffApi.restoreDeletedCell(args[0] as any)
    case 'notebookDiff.restoreAllDeletedCells':
      return notebookDiffApi.restoreAllDeletedCells(args[0] as any)
    case 'notebookDiff.help':
      return notebookDiffApi.help()
    case 'trainingExamples.extract':
      return globals.trainingExamples.extract(args[0] as any)
    case 'suggestionGrader.listForecasts':
      return globals.suggestionGrader.listForecasts(args[0] as any)
    case 'suggestionGrader.inspectInstructions':
      return globals.suggestionGrader.inspectInstructions()
    case 'suggestionGrader.getSettings':
      return globals.suggestionGrader.getSettings()
    case 'suggestionGrader.setSettings':
      return globals.suggestionGrader.setSettings(args[0] as any)
    case 'suggestionGrader.compareVersions':
      return globals.suggestionGrader.compareVersions(args[0] as Parameters<typeof globals.suggestionGrader.compareVersions>[0])
    case 'suggestionGrader.prepareWholeSuggestion':
      return globals.suggestionGrader.prepareWholeSuggestion(args[0] as any)
    case 'suggestionGrader.gradeWholeSuggestion':
      return globals.suggestionGrader.gradeWholeSuggestion(args[0] as any)
    case 'suggestionGrader.chooseEditAction':
      return globals.suggestionGrader.chooseEditAction(args[0] as Parameters<typeof globals.suggestionGrader.chooseEditAction>[0])
    case 'suggestionGrader.gradeExample':
      return globals.suggestionGrader.gradeExample(args[0] as any)
    case 'suggestionGrader.gradePhrase':
      return globals.suggestionGrader.gradePhrase(args[0] as any)
    case 'suggestionGrader.grade':
      return globals.suggestionGrader.grade(args[0] as any)
    case 'suggestionGrader.help':
      return globals.suggestionGrader.help()
    case 'trainingExamples.prepareOriginalEdit':
      return globals.trainingExamples.prepareOriginalEdit(args[0] as any)
    case 'trainingExamples.prepare':
      return globals.trainingExamples.prepare(args[0] as any)
    case 'trainingExamples.preview':
      return globals.trainingExamples.preview(args[0] as any)
    case 'trainingExamples.show':
      return globals.trainingExamples.show(args[0] as any)
    case 'trainingExamples.encodeSftExample':
      return globals.trainingExamples.encodeSftExample(
        args[0] as any,
        args[1] as boolean
      )
    case 'trainingExamples.encodeJsonl':
      return globals.trainingExamples.encodeJsonl(args[0] as any)
    case 'trainingExamples.uploadOpenAIJsonl':
      return globals.trainingExamples.uploadOpenAIJsonl(args[0] as any)
    case 'trainingExamples.submitTrainingJob':
      return globals.trainingExamples.submitTrainingJob(args[0] as any)
    case 'trainingExamples.getTrainingJob':
      return globals.trainingExamples.getTrainingJob(args[0] as any)
    case 'trainingExamples.cancel':
      return globals.trainingExamples.cancel()
    case 'trainingExamples.help':
      return globals.trainingExamples.help()
    default:
      if (method === 'notebooks.createScratch') {
        return globals.notebooks.createScratch(args[0] as string)
      }
      if (method === 'notebooks.createLocal') {
        return (globals.notebooks as any).createLocal(args[0], args[1])
      }
      if (method === 'notebooks.appendCell') {
        return (globals.notebooks as any).appendCell(args[0])
      }
      if (method === 'notebooks.embed') {
        return (globals.notebooks as any).embed(args[0], args[1])
      }
      if (method === 'notebooks.attach') {
        return (globals.notebooks as any).attach(args[0], args[1])
      }
      if (method.startsWith('notebooks.')) {
        return notebooksApiBridgeServer.handleMessage({
          method,
          args,
        })
      }
      throw new Error(`Unsupported sandbox AppKernel method: ${method}`)
  }
}
