import { create } from '@bufbuild/protobuf'
import { jwtDecode } from 'jwt-decode'

import { OidcConfig, oidcConfigManager } from '../../auth/oidcConfig'
import { clearRunnerAuth, getRunnerAuthStatus } from '../../auth/runnerAuth'
import { parser_pb } from '../../runme/client'
import {
  type ReadJournalInput,
  driveFileUrl,
  driveFolderUrl,
  isDriveItemUri,
  parseDriveItem,
} from '../../storage/drive'
import {
  FilesystemNotebookStore,
  isFileSystemAccessSupported,
} from '../../storage/fs'
import { LOCAL_FOLDER_URI } from '../../storage/local'
import { NotebookStoreItemType } from '../../storage/notebook'
import {
  storageWorkersApi,
  workerLogsApi,
} from '../../storage/workerDiagnostics'
import { getAuthData } from '../../token'
import { agentEndpointManager } from '../agentEndpointManager'
import { createAgentsApi } from '../agents/runtime'
import { aisreClientManager } from '../aisreClientManager'
import {
  disableAppConfigOverridesOnLoad,
  enableAppConfigOverridesOnLoad,
  getDefaultAppConfigUrl,
  isLocalConfigPreferredOnLoad,
  setAppConfig,
  setAppConfigFromYaml,
  setLocalConfigPreferredOnLoad,
} from '../appConfig'
import {
  fetchRemoteMarkdownDocument,
  getDocumentationMarkdown,
  isRemoteMarkdownUri,
  listDocumentation,
  listDocumentationSummaries,
} from '../documentation'
import { driveLinkCoordinator } from '../driveLinkCoordinator'
import {
  copyDriveNotebookFile,
  createDriveFile,
  createDriveNotebook,
  listDriveFolderItems,
  moveDriveFileToTrash,
  saveNotebookAsDriveCopy,
  searchDriveFiles,
  updateDriveFileBytes,
} from '../driveTransfer'
import { explorerSync } from '../explorerSync'
import { googleClientManager } from '../googleClientManager'
import {
  type EmbeddedImageSource,
  embedImageInNotebook,
} from '../imageEmbedding'
import { keyvaultApi } from '../keyvault/store'
import {
  type AttachResourceOptions,
  type AttachResourceSource,
  attachResourceToNotebook,
} from '../linkedResourceAttachments'
import {
  deserializeMarkdownToNotebook,
  getImportedFileBytes,
  getImportedFileName,
  getPickedMarkdownSelection,
  pickMarkdownSource,
  registerImportedMarkdownForUri,
  toImportedNotebookName,
} from '../markdownImport'
import { createNotebookDiffRuntimeApi } from '../notebookDiff/runtime'
import { detectNotebookFileFormat } from '../notebookFormat'
import { openLinkedNotebookPage } from '../openLinkedNotebookPage'
import { CELL_PAGE, notebookPages } from '../notebookPages'
import {
  type OutputReferenceStore,
  outputReferenceSource,
} from '../outputReferenceRuntime'
import type { Runner } from '../runner'
import {
  buildNotebookMarkdownLink,
  buildNotebookShareUrl,
  getNotebookShareTarget,
  normalizeNotebookReferenceUri,
  parsePastedNotebookReference,
} from '../shareLinks'
import { createSuggestionGraderApi } from '../suggestionGraderRuntime'
import { getGraderSettings } from '../suggestionGrader'
import { gradeNotebookUpdate } from '../suggestionGraderUpdate'
import { getClaimedSessionId } from '../tabIdentity'
import {
  type TourStepRequest,
  dismissTour,
  listTourTargets,
  showTourStep,
} from '../tourGuide'
import { type PanelKey, tourUiController } from '../tourUiController'
import { createTrainingExamplesApi } from '../trainingExamples/runtime'
import { getRunmeVersionInfo } from '../versionInfo'
import { appState } from './AppState'
import type {
  AppKernelNetworkApi,
  AppKernelOpfsApi,
} from './appKernelLowLevelApis'
import { getJupyterManager } from './jupyterManager'
import { createNotebookCommentsRuntimeApi } from './notebookCommentsRuntime'
import { createNotebookPageApi, pageHelp } from './notebookPageApi'
import { createRenderedMarkdownUiApi } from './renderedMarkdownUi'
import {
  type NotebookDataLike,
  type NotebookTarget,
  type RunmeConsoleApi,
  createNotebooksApi,
  resolveNotebookTargetUri,
} from './runmeConsole'
import { configureRunner, configureWorkloadDrive } from './runnerAuthTools'
import { getRunnersManager } from './runnersManager'

type SendOutput = (data: string) => void

type RuntimeNotebookStore = Partial<OutputReferenceStore> & {
  create: (parentUri: string, name: string) => Promise<{ uri: string }>
  rename?: (uri: string, name: string) => Promise<unknown>
  save: (uri: string, notebook: parser_pb.Notebook) => Promise<unknown>
}

type WorkspaceApi = {
  getItems?: () => string[]
  addItem?: (uri: string) => void
  removeItem?: (uri: string) => void
}

type NotebookReferenceInfo = {
  pageId?: string
  input?: string
  uri: string
  localUri?: string
  remoteUri?: string
  googleDriveUrl?: string
  shareTarget: string
  shareUrl: string
  markdownLink: string
  title: string
  name: string
  source: 'local' | 'fs' | 'drive' | 'unknown'
}

type DocumentContent = {
  uri: string
  requestedUri?: string
  name: string
  mimeType?: string
  content: string
  readOnly?: boolean
  syncStatus?: string
  version?: {
    checksum?: string
    revisionId?: string
    modifiedTime?: string
  }
}

type DocumentUpdateResult = Omit<DocumentContent, 'content'>

type RunnerSync = {
  onUpdated?: (runner: Runner) => void
  onDeleted?: (name: string) => void
  onDefaultSet?: (name: string) => void
}

type EnsureAccessToken = (options?: {
  interactive?: boolean
  forceRefresh?: boolean
}) => Promise<string>

type LocalTextSelection = {
  name: string
  text: string
}

type LocalServiceAccountKeyResponse = {
  name?: string
  path?: string
  text?: string
}

const LOCAL_SERVICE_ACCOUNT_KEY_ENDPOINT = '/__runme-dev/service-account-key'

function emitLine(sendOutput: SendOutput | undefined, message: string): void {
  sendOutput?.(`${message}\r\n`)
}

async function readTextFile(file: File): Promise<LocalTextSelection> {
  if (typeof file.text === 'function') {
    return {
      name: file.name || 'selected.json',
      text: await file.text(),
    }
  }
  if (typeof file.arrayBuffer === 'function') {
    const buffer = await file.arrayBuffer()
    return {
      name: file.name || 'selected.json',
      text: new TextDecoder().decode(new Uint8Array(buffer)),
    }
  }
  throw new Error('Selected file does not support text or arrayBuffer reads')
}

async function pickJsonFromLocalFilesystem(): Promise<LocalTextSelection | null> {
  if (
    typeof window !== 'undefined' &&
    typeof window.showOpenFilePicker === 'function'
  ) {
    try {
      const [handle] = await window.showOpenFilePicker({
        multiple: false,
        excludeAcceptAllOption: false,
        types: [
          {
            description: 'JSON files',
            accept: {
              'application/json': ['.json'],
              'text/plain': ['.json'],
            },
          },
        ],
      })
      if (!handle) {
        return null
      }
      return readTextFile(await handle.getFile())
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return null
      }
      throw error
    }
  }

  return new Promise((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,application/json'
    input.style.display = 'none'

    input.onchange = async () => {
      const file = input.files?.[0] ?? null
      input.remove()
      if (!file) {
        resolve(null)
        return
      }
      try {
        resolve(await readTextFile(file))
      } catch (error) {
        reject(error)
      }
    }

    input.oncancel = () => {
      input.remove()
      resolve(null)
    }

    document.body.appendChild(input)
    input.click()
  })
}

async function readServiceAccountJsonFromLocalPath(
  keyPath: string
): Promise<LocalTextSelection> {
  const trimmedPath = keyPath.trim()
  if (!trimmedPath) {
    throw new Error('Service account key path is required.')
  }

  const url = new URL(
    LOCAL_SERVICE_ACCOUNT_KEY_ENDPOINT,
    window.location.origin
  )
  url.searchParams.set('path', trimmedPath)
  const response = await fetch(url.toString())
  const responseText = await response.text()
  if (!response.ok) {
    throw new Error(
      `Failed to read service account key from local dev server (${response.status}): ${responseText}`
    )
  }

  const parsed = JSON.parse(responseText) as LocalServiceAccountKeyResponse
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

function createRunmeApi(
  runme: RunmeConsoleApi,
  sendOutput: SendOutput | undefined
): RunmeConsoleApi {
  return {
    getCurrentNotebook: () => runme.getCurrentNotebook(),
    clear: (target?: unknown) => {
      const message = runme.clear(target)
      emitLine(sendOutput, message)
      return message
    },
    clearOutputs: (target?: unknown) => {
      const message = runme.clearOutputs(target)
      emitLine(sendOutput, message)
      return message
    },
    runAll: (target?: unknown) => {
      const message = runme.runAll(target)
      emitLine(sendOutput, message)
      return message
    },
    rerun: (target?: unknown) => {
      const message = runme.rerun(target)
      emitLine(sendOutput, message)
      return message
    },
    help: () => {
      const message = runme.help()
      emitLine(sendOutput, message)
      return message
    },
  }
}

function createEmptyNotebook(): parser_pb.Notebook {
  return create(parser_pb.NotebookSchema, { cells: [], metadata: {} })
}

function defaultEnsureFilesystemStore(): FilesystemNotebookStore | null {
  if (appState.filesystemStore) {
    return appState.filesystemStore
  }
  if (!isFileSystemAccessSupported()) {
    return null
  }
  const store = new FilesystemNotebookStore()
  appState.setFilesystemStore(store)
  return store
}

function canonicalizeDriveUri(uri: string): string | null {
  if (!isDriveItemUri(uri)) {
    return null
  }
  const item = parseDriveItem(uri)
  return item.type === NotebookStoreItemType.Folder
    ? driveFolderUrl(item.id, item.resourceKey)
    : driveFileUrl(item.id, item.resourceKey)
}

function deriveTitleFromUri(uri: string): string {
  try {
    const parsed = new URL(uri)
    const segments = parsed.pathname.split('/').filter(Boolean)
    const tail = segments[segments.length - 1]
    if (tail) {
      return decodeURIComponent(tail)
    }
  } catch {
    // Fall through to the URI segment heuristic.
  }

  const segments = uri.split('/').filter(Boolean)
  return segments[segments.length - 1] || 'Untitled'
}

export function createAppJsGlobals({
  runme,
  sendOutput,
  displayOutput,
  resolveNotebookStore,
  ensureFilesystemStore = defaultEnsureFilesystemStore,
  workspace,
  openNotebook,
  focusNotebook,
  runnerSync,
  resolveNotebook,
  listNotebooks,
  refreshNotebook,
  requestNotebookWriteAccess,
  ensureAccessToken,
  opfsApi,
  networkApi,
  signal,
}: {
  runme: RunmeConsoleApi
  sendOutput?: SendOutput
  displayOutput?: (mime: string, value: string) => void
  resolveNotebookStore?: () => RuntimeNotebookStore | null
  ensureFilesystemStore?: () => FilesystemNotebookStore | null
  workspace?: WorkspaceApi
  openNotebook?: (uri: string) => string | void | Promise<string | void>
  focusNotebook?: (uri: string) => void | Promise<void>
  runnerSync?: RunnerSync
  resolveNotebook?: (target?: unknown) => NotebookDataLike | null
  listNotebooks?: () => NotebookDataLike[]
  refreshNotebook?: (uri: string) => Promise<unknown>
  requestNotebookWriteAccess?: (uri: string) => Promise<unknown>
  ensureAccessToken?: EnsureAccessToken
  opfsApi?: AppKernelOpfsApi
  networkApi?: AppKernelNetworkApi
  signal?: AbortSignal
}) {
  const renderedMarkdownUi = createRenderedMarkdownUiApi({
    getCurrentNotebook: () => runme.getCurrentNotebook(),
  })
  const getWorkspaceItems = () =>
    workspace?.getItems?.() ?? appState.getWorkspaceItems()
  const addWorkspaceItem = (uri: string) => {
    if (workspace?.addItem) {
      workspace.addItem(uri)
      return
    }
    appState.addWorkspaceItem(uri)
  }
  const removeWorkspaceItem = (uri: string) => {
    if (workspace?.removeItem) {
      workspace.removeItem(uri)
      return
    }
    appState.removeWorkspaceItem(uri)
  }
  const editWorkspaceItemName = (uri: string) => {
    appState.startWorkspaceItemRename(uri)
  }
  const resolveStore = () => resolveNotebookStore?.() ?? appState.localNotebooks
  const openNotebookForRuntime = async (uri: string): Promise<string> => {
    if (openNotebook) {
      const openedUri = await openNotebook(uri)
      return typeof openedUri === 'string' ? openedUri : uri
    }
    return await appState.loadNotebook(uri)
  }
  const focusNotebookForRuntime = async (uri: string, pageId?: string) => {
    if (focusNotebook) {
      await focusNotebook(uri)
    } else {
      await appState.focusNotebook(uri)
    }
    openLinkedNotebookPage(uri, pageId)
  }
  const resolveLocalMirrorStore = () => {
    if (!appState.localNotebooks) {
      throw new Error('Local notebook mirror store is not initialized yet.')
    }
    return appState.localNotebooks
  }
  const startGoogleDriveOAuthForRuntime = async (options?: {
    mode?: 'popup' | 'redirect' | 'new_tab'
    prompt?: 'none' | 'consent'
  }) => {
    const result = await appState.startGoogleDriveOAuth(options)
    const safeResult = {
      status: result.status,
      authFlow: result.authFlow,
      mode: result.mode,
      ...(result.accessToken ? { accessToken: '<redacted>' } : {}),
    }
    emitLine(
      sendOutput,
      result.status === 'authorized'
        ? 'Google Drive OAuth authorized.'
        : `Google Drive OAuth flow started (${result.mode}).`
    )
    return safeResult
  }

  const runmeApi = createRunmeApi(runme, sendOutput)
  const notebooksApi = createNotebooksApi({
    loadProposalJournal: (uri) => resolveLocalMirrorStore().loadContent(uri),
    resolveNotebook: resolveNotebook ?? (() => runme.getCurrentNotebook()),
    listNotebooks,
    refreshNotebook,
    requestNotebookWriteAccess,
    captureUpdateForecasts: () => getGraderSettings().captureForecasts === true,
    gradeUpdate: (before, after, requestText, includePageContext, committed) =>
      gradeNotebookUpdate(before, after, signal, requestText,
        (includePageContext ?? getGraderSettings().includePageContext) === true,
        committed && appState.localNotebooks ? {store: appState.localNotebooks, proposal: committed} : undefined),
  })
  const notebookDiffApi = createNotebookDiffRuntimeApi({
    notebooksApi,
    resolveLocalNotebooks: () => appState.localNotebooks,
    resolveDriveNotebookStore: () => appState.driveNotebookStore,
    resolveNotebook: resolveNotebook ?? (() => runme.getCurrentNotebook()),
  })
  const commentsApi = createNotebookCommentsRuntimeApi({
    resolveNotebook: resolveNotebook ?? (() => runme.getCurrentNotebook()),
    resolveLocalNotebooks: () => appState.localNotebooks,
    resolveDriveNotebookStore: () => appState.driveNotebookStore,
    resolveLocalComments: () => appState.localComments,
  })
  const commentsHelpers = {
    ...commentsApi,
    help: () => {
      const message = commentsApi.help()
      emitLine(sendOutput, message)
      return message
    },
  }
  const jupyterManager = getJupyterManager()

  const openWorkspaceAndAdd = () => {
    const store = ensureFilesystemStore()
    if (!store) {
      const message = 'File System Access API is not supported in this browser.'
      emitLine(sendOutput, message)
      return message
    }

    void window.showDirectoryPicker!({ mode: "readwrite" })
      .then(async (handle) => {
        const owner = resolveLocalMirrorStore()
        if (!owner) throw new Error("Notebook storage is unavailable")
        const workspaceRootUri = await owner.mountFilesystemFolder(handle)
        if (!getWorkspaceItems().includes(workspaceRootUri)) {
          addWorkspaceItem(workspaceRootUri)
        }
        emitLine(sendOutput, `Added local folder: ${workspaceRootUri}`)
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') {
          emitLine(sendOutput, 'Picker cancelled.')
          return
        }
        emitLine(sendOutput, `Failed to open folder: ${String(error)}`)
      })

    return 'Opening directory picker...'
  }

  const destinationFolder = async (requested?: string) => {
    const candidates = requested ? [requested] : getWorkspaceItems().filter(uri => uri.startsWith('local://folder/') && uri !== LOCAL_FOLDER_URI)
    if (candidates.length === 1 && candidates[0] !== LOCAL_FOLDER_URI &&
        (await resolveLocalMirrorStore().getMetadata(candidates[0]))?.remoteUri) return candidates[0]
    throw new Error('Choose a mounted local or Google Drive folder as the destination')
  }

  const importMarkdownAndOpen = async () => {
    const store = resolveStore()
    if (!store) {
      emitLine(sendOutput, 'Notebook store is not initialized yet.')
      return 'Notebook store unavailable.'
    }

    let picked
    try {
      picked = await pickMarkdownSource()
    } catch (error) {
      const message = `Failed to open markdown picker: ${String(error)}`
      emitLine(sendOutput, message)
      return message
    }

    if (!picked) {
      emitLine(sendOutput, 'Markdown import cancelled.')
      return 'Import cancelled.'
    }

    try {
      const selection = getPickedMarkdownSelection(picked.sourceUri)
      const notebook = await deserializeMarkdownToNotebook(selection)
      const fileName = toImportedNotebookName(picked.name).replace(/\.json$/, ".runme")
      const created = await store.create(await destinationFolder(), fileName)
      await store.save(created.uri, notebook)
      await openNotebookForRuntime(created.uri)
      const message = `Imported ${picked.name} as ${fileName}`
      emitLine(sendOutput, message)
      return message
    } catch (error) {
      const message = `Failed to import markdown file: ${String(error)}`
      emitLine(sendOutput, message)
      return message
    }
  }

  const createLocalNotebookAndOpen = async (
    name: string,
    requestedFolder?: string
  ) => {
    const trimmedName = name?.trim()
    if (!trimmedName) {
      throw new Error('Usage: notebooks.createLocal(name, options?)')
    }
    const store = resolveStore()
    if (!store) {
      throw new Error('Notebook store is not initialized yet.')
    }

    const folderUri = await destinationFolder(requestedFolder)
    const created = await store.create(folderUri, trimmedName)
    if (detectNotebookFileFormat(trimmedName) !== 'runme-operation-log') {
      await store.save(created.uri, createEmptyNotebook())
    }

    if (folderUri !== LOCAL_FOLDER_URI && !getWorkspaceItems().includes(folderUri)) {
      addWorkspaceItem(folderUri)
    }

    await openNotebookForRuntime(created.uri)
    return created.uri
  }

  const appendNotebookCell = async ({
    target,
    at,
    reason,
    execute,
    pageId,
    cell,
  }: {
    target?: { uri: string } | { handle: { uri: string; revision: string } }
    at?: { index: number } | { beforeRefId: string } | { afterRefId: string }
    reason?: string
    execute?: boolean
    pageId?: string
    cell: {
      kind: 'code' | 'markup'
      languageId?: string
      value?: string
      metadata?: Record<string, string>
    }
  }) => {
    const doc = await notebooksApi.get(target)
    if (pageId !== undefined) {
      if (
        resolveNotebookTargetUri(target) !== doc.handle.uri ||
        !notebookPages(doc.notebook.metadata).some((p) => p.id === pageId)
      )
        throw new Error(
          'Appending to a page requires an explicit target and a valid pageId.'
        )
      cell.metadata = { ...cell.metadata, [CELL_PAGE]: pageId }
    }
    const beforeRefIds = new Set(
      (doc.notebook.cells ?? []).map((item) => item.refId)
    )
    const updated = await notebooksApi.update({
      target: { handle: doc.handle },
      expectedRevision:
        target && 'handle' in target
          ? target.handle.revision
          : doc.handle.revision,
      reason:
        reason ??
        `Append ${cell.kind === 'markup' ? 'markup' : 'code'} cell from App Console helper`,
      operations: [
        {
          op: 'insert',
          at: at ?? { index: -1 },
          cells: [cell],
        },
      ],
    })

    const inserted =
      (updated.notebook.cells ?? []).find(
        (item) => !beforeRefIds.has(item.refId)
      ) ?? null
    if (!inserted) {
      throw new Error('Failed to identify inserted notebook cell.')
    }

    if (execute) {
      const executed = await notebooksApi.execute({
        target: { handle: updated.handle },
        refIds: [inserted.refId],
      })
      const refreshed = await notebooksApi.get({ handle: executed.handle })
      const executedCell =
        (refreshed.notebook.cells ?? []).find(
          (item) => item.refId === inserted.refId
        ) ?? inserted
      return {
        handle: refreshed.handle,
        cell: executedCell,
      }
    }

    return {
      handle: updated.handle,
      cell: inserted,
    }
  }

  const resolveReferenceInput = (reference?: unknown): string => {
    if (reference === undefined || reference === null) {
      const current = runme.getCurrentNotebook()
      if (!current) {
        throw new Error(
          'Usage: notebooks.resolve(reference). No current notebook is available.'
        )
      }
      return current.getUri()
    }
    if (typeof reference === 'string') {
      return reference
    }
    if (
      typeof reference === 'object' &&
      'uri' in reference &&
      typeof reference.uri === 'string' &&
      reference.uri.trim()
    ) {
      return reference.uri
    }
    if (
      typeof reference === 'object' &&
      'handle' in reference &&
      reference.handle &&
      typeof (reference.handle as { uri?: unknown }).uri === 'string' &&
      (reference.handle as { uri: string }).uri.trim()
    ) {
      return (reference.handle as { uri: string }).uri
    }
    throw new Error(
      'Usage: notebooks.resolve(reference). Reference must be a local URI, Drive URL, Runme share URL, Markdown link, or notebook target.'
    )
  }

  const findOpenNotebook = (uri: string): NotebookDataLike | null => {
    const current = runme.getCurrentNotebook()
    if (current?.getUri() === uri) {
      return current
    }
    return (
      listNotebooks?.().find((notebook) => notebook.getUri() === uri) ?? null
    )
  }

  const findLocalRecordForRemote = async (remoteUri: string) => {
    const localStore = appState.localNotebooks
    if (!localStore) {
      return null
    }
    const canonicalRemoteUri = canonicalizeDriveUri(remoteUri) ?? remoteUri
    return (
      (await localStore.files
        .where('remoteId')
        .equals(canonicalRemoteUri)
        .first()) ??
      (canonicalRemoteUri === remoteUri
        ? null
        : await localStore.files.where('remoteId').equals(remoteUri).first())
    )
  }

  const resolveDocumentLocalUri = async (reference: string) => {
    const rawReference = String(reference ?? '').trim()
    if (!rawReference) {
      throw new Error('Usage: documents.get(uri). URI is required.')
    }
    const parsedUri = normalizeNotebookReferenceUri(rawReference)
    const driveUri = canonicalizeDriveUri(parsedUri)
    if (parsedUri.startsWith('local://file/')) {
      return {
        localUri: parsedUri,
        requestedUri: parsedUri === rawReference ? undefined : rawReference,
      }
    }
    if (driveUri) {
      const record = await findLocalRecordForRemote(driveUri)
      if (!record) {
        throw new Error(
          `Drive document ${driveUri} is not mirrored locally. Open it in Runme before using documents.get/update.`
        )
      }
      return {
        localUri: record.id,
        requestedUri: rawReference,
      }
    }
    throw new Error(
      `Unsupported document URI ${rawReference}. Expected local://file/<id> or a mirrored Google Drive file URL.`
    )
  }

  const buildDocumentContent = async (
    uri: string,
    requestedUri?: string,
    includeContent = true
  ): Promise<DocumentContent> => {
    const localStore = resolveLocalMirrorStore()
    const metadata = await localStore.getMetadata(uri)
    if (!metadata || metadata.type !== NotebookStoreItemType.File) {
      throw new Error(`Local document record not found for ${uri}`)
    }
    const record = await localStore.files.get(uri)
    if (!record) {
      throw new Error(`Local document record not found for ${uri}`)
    }
    const [content, syncState] = await Promise.all([
      includeContent ? localStore.loadContent(uri) : Promise.resolve(''),
      localStore.getSyncState(uri),
    ])
    const versionSource = syncState.lastUpstreamVersion ?? {}
    return {
      uri,
      ...(requestedUri && requestedUri !== uri ? { requestedUri } : {}),
      name: metadata.name || record.name,
      mimeType: metadata.mimeType ?? record.mimeType,
      content,
      syncStatus: syncState.status,
      version: {
        checksum: versionSource.checksum ?? record.md5Checksum,
        revisionId: versionSource.revisionId,
        modifiedTime: versionSource.modifiedTime,
      },
    }
  }

  const documentsHelpers = {
    list: () => listDocumentation(),
    get: async (uri: string): Promise<DocumentContent> => {
      if (isRemoteMarkdownUri(uri)) {
        return fetchRemoteMarkdownDocument(uri)
      }
      const resolved = await resolveDocumentLocalUri(uri)
      return buildDocumentContent(resolved.localUri, resolved.requestedUri)
    },
    update: async (
      uri: string,
      content: string,
      options?: {
        mimeType?: string
        expectedVersion?: string
        flush?: boolean
      }
    ): Promise<DocumentUpdateResult> => {
      const resolved = await resolveDocumentLocalUri(uri)
      const localStore = resolveLocalMirrorStore()
      const current = await buildDocumentContent(
        resolved.localUri,
        resolved.requestedUri
      )
      const expectedVersion = options?.expectedVersion?.trim()
      if (expectedVersion) {
        const acceptedVersions = new Set(
          [current.version?.checksum, current.version?.revisionId].filter(
            (item): item is string => !!item
          )
        )
        if (!acceptedVersions.has(expectedVersion)) {
          throw new Error(
            `Document version mismatch for ${resolved.localUri}: expected ${expectedVersion}, current ${current.version?.revisionId ?? current.version?.checksum ?? '<unknown>'}`
          )
        }
      }
      const mimeType =
        options?.mimeType?.trim() || current.mimeType || 'application/json'
      await localStore.saveContent(resolved.localUri, String(content), mimeType)
      if (options?.flush) {
        await localStore.sync(resolved.localUri)
      }
      const updated = await buildDocumentContent(
        resolved.localUri,
        resolved.requestedUri,
        false
      )
      const { content: _content, ...result } = updated
      return result
    },
    help: () => {
      return [
        'documents.list()                           - List commit-pinned Runme documentation',
        'documents.get(uri)                         - Read raw document content from the local mirror',
        '                                             or fetch a read-only remote Markdown document',
        'documents.update(uri, content, options?)   - Write raw document content to the local mirror',
        '  options.mimeType                         - Preserve or set the content MIME type',
        '  options.expectedVersion                  - Optional optimistic checksum/revision guard',
        '  options.flush                            - Wait for the backing-store sync attempt',
      ].join('\n')
    },
  }

  const documentationHelpers = {
    list: () => listDocumentationSummaries(),
    get: (name: string) => getDocumentationMarkdown(name),
    help: () => {
      const message = [
        'await documentation.list()    - List Runme documentation names and descriptions',
        'await documentation.get(name) - Get one Runme documentation page as Markdown',
        'documentation.help()          - Show this help',
      ].join('\n')
      emitLine(sendOutput, message)
      return message
    },
  }

  const resolveNotebookReference = async (
    reference?: unknown
  ): Promise<NotebookReferenceInfo> => {
    const input = typeof reference === 'string' ? reference : undefined
    const { notebookUri: parsedUri, pageId } = parsePastedNotebookReference(
      resolveReferenceInput(reference)
    )
    const driveUri = canonicalizeDriveUri(parsedUri)
    const uri = driveUri ?? parsedUri
    const localStore = appState.localNotebooks
    const openNotebook = findOpenNotebook(uri)
    let localUri: string | undefined =
      uri.startsWith('local://') || uri.startsWith('fs://') ? uri : undefined
    let remoteUri: string | undefined = driveUri ?? undefined
    let title = openNotebook?.getName() ?? ''

    if (localStore && uri.startsWith('local://')) {
      const metadata = await localStore.getMetadata(uri)
      if (metadata) {
        title = metadata.name || title
        localUri = metadata.uri
        remoteUri = metadata.remoteUri?.trim() || remoteUri
      }
    } else if (driveUri) {
      const record = await findLocalRecordForRemote(driveUri)
      if (record) {
        title = record.name || title
        localUri = record.id
        remoteUri = driveUri
      } else if (appState.driveNotebookStore) {
        try {
          const metadata =
            await appState.driveNotebookStore.getMetadata(driveUri)
          title = metadata?.name || title
        } catch {
          // Metadata lookup may require auth; the reference is still useful.
        }
      }
    }

    const shareTarget = getNotebookShareTarget(localUri ?? uri, remoteUri)
    const resolvedTitle =
      title || deriveTitleFromUri(remoteUri ?? localUri ?? uri)
    return {
      input,
      ...(pageId ? { pageId } : {}),
      uri,
      localUri,
      remoteUri,
      googleDriveUrl:
        remoteUri && isDriveItemUri(remoteUri) ? remoteUri : undefined,
      shareTarget,
      shareUrl: buildNotebookShareUrl(shareTarget, pageId),
      markdownLink: buildNotebookMarkdownLink(resolvedTitle, shareTarget, pageId),
      title: resolvedTitle,
      name: resolvedTitle,
      source:
        remoteUri && isDriveItemUri(remoteUri)
          ? 'drive'
          : remoteUri?.startsWith('fs://')
            ? 'fs'
            : localUri?.startsWith('local://')
              ? 'local'
              : 'unknown',
    }
  }

  const openNotebookReference = async (
    reference?: unknown,
    options: { focus: boolean } = { focus: false }
  ) => {
    const info = await resolveNotebookReference(reference)
    if (
      info.localUri?.startsWith('local://file/') ||
      info.localUri?.startsWith('fs://')
    ) {
      const opened = await openNotebookForRuntime(info.localUri)
      if (options.focus) {
        await focusNotebookForRuntime(opened, info.pageId)
      }
      return {
        ...info,
        localUri: opened,
        opened,
        ...(options.focus ? { focused: opened } : {}),
      }
    }
    if (info.remoteUri && isDriveItemUri(info.remoteUri)) {
      await driveLinkCoordinator.enqueue(info.remoteUri, 'manual', {
        focus: options.focus,
        ...(options.focus && info.pageId ? { pageId: info.pageId } : {}),
      })
      const imported = await resolveNotebookReference(reference)
      if (imported.localUri?.startsWith('local://file/')) {
        if (options.focus) {
          await focusNotebookForRuntime(imported.localUri, info.pageId)
        }
        return {
          ...imported,
          opened: imported.localUri,
          ...(options.focus ? { focused: imported.localUri } : {}),
        }
      }
      return {
        ...info,
        opened: info.remoteUri,
        status: 'queued_drive_link_coordination',
      }
    }
    throw new Error(
      `Unable to show notebook reference ${info.uri}. Expected a local file URI or Drive file URL.`
    )
  }

  const focusNotebookReference = async (reference?: unknown) => {
    const info = await resolveNotebookReference(reference)
    if (!info.localUri?.startsWith('local://file/')) {
      throw new Error(
        `Unable to focus notebook reference ${info.uri}. Call notebooks.open(reference) first and wait for any Drive import to finish.`
      )
    }
    await focusNotebookForRuntime(info.localUri, info.pageId)
    return {
      ...info,
      focused: info.localUri,
    }
  }

  const showNotebookReference = async (reference?: unknown) =>
    openNotebookReference(reference, { focus: true })

  const embedImageForRuntime = async (
    source: EmbeddedImageSource,
    options?: {
      target?: unknown
      alt?: string
      name?: string
    }
  ) => {
    const target =
      options?.target === undefined
        ? undefined
        : (resolveNotebookTargetUri(options.target as NotebookTarget) ??
          undefined)
    const notebook = resolveNotebook
      ? resolveNotebook(target)
      : target === undefined
        ? runme.getCurrentNotebook()
        : null
    if (!notebook) {
      throw new Error('No target notebook is open for image embedding.')
    }
    const result = await embedImageInNotebook(notebook, source, {
      alt: options?.alt,
      name: options?.name,
      signal,
    })
    emitLine(
      sendOutput,
      `Embedded image ${result.cell.metadata?.['runme.dev/embeddedImageName'] || result.cell.refId}.`
    )
    return result
  }

  const attachResourceForRuntime = async (
    source: AttachResourceSource,
    options?: Omit<AttachResourceOptions, 'target'> & {
      target?: { uri: string }
    }
  ) => {
    if (!source || typeof source !== 'object') {
      throw new Error(
        'Usage: notebooks.attach({ kind: "drive" | "url" | "file", ... }, { target: { uri }, ... })'
      )
    }
    const target = resolveNotebookTargetUri(options?.target)
    if (!target) {
      throw new Error('notebooks.attach requires target: { uri }')
    }
    const notebook = resolveNotebook?.(target)
    if (!notebook) {
      throw new Error(`Target notebook is not open: ${target}`)
    }
    const result = await attachResourceToNotebook(notebook, source, {
      ...options,
      target: { uri: target },
      signal: options?.signal ?? signal,
    })
    emitLine(sendOutput, `Attached resource ${result.resource.source.uri}.`)
    return result
  }

  /** Output references require an explicit target and share the UI persistence path. */
  const outputLinkForRuntime = async (args: {
    target: { uri: string }
    cellId: string
    outputIndex: number
    itemIndex: number
  }) => {
    const uri = resolveNotebookTargetUri(args?.target)
    if (!uri) throw new Error('notebooks.outputLink requires target: { uri }')
    const notebook = resolveNotebook?.(uri)
    const store = resolveStore()
    if (
      !notebook ||
      !store?.createOutputReference ||
      !store.resolveOutputReference
    )
      throw new Error(
        'Output references require an open .runme notebook and local storage.'
      )
    return outputReferenceSource(
      store as OutputReferenceStore,
      notebook,
      args.cellId,
      args.outputIndex,
      args.itemIndex
    )
  }

  const notebooksHelpers = {
    ...notebooksApi,
    ...createNotebookPageApi((uri) =>
      resolveNotebook ? resolveNotebook(uri) : runme.getCurrentNotebook()
    ),
    help: async (topic?: string) => {
      if (topic === 'outputLink')
        return 'notebooks.outputLink({ target: { uri }, cellId, outputIndex, itemIndex }): Promise<string>. Returns an HTML anchor to the autosaved output version; no named revision required. Insert it with notebooks.appendCell({target, kind: "markup", languageId: "runme-reference", value: link}).'
      if (topic === 'pages')
        return [
          ...Object.values(pageHelp),
          'Use notebooks.appendCell({target,pageId,kind,value}) to insert directly into a page.',
        ].join('\n')
      if (topic && Object.prototype.hasOwnProperty.call(pageHelp, topic))
        return pageHelp[topic as keyof typeof pageHelp]
      if (topic === 'createScratch')
        return 'notebooks.createScratch(name): create a fresh browser-local .runme operation journal in OPFS and return its notebook document. It persists across reloads and requires no mounted folder.'
      if (topic === 'createLocal') {
        return 'notebooks.createLocal(name, options?: { folderUri?: string }): Promise<NotebookDocument>. Creates a notebook in the specified mounted folder (or the only mounted folder), adds it to the open notebook list without changing focus, and returns the notebook document.'
      }
      if (topic === 'appendCell') {
        return 'notebooks.appendCell({ target?, pageId?, at?, kind, languageId?, value?, metadata?, execute?, reason? }): Promise<{ handle, cell }>. Inserts a cell into the current or targeted notebook. kind must be "code" or "markup".'
      }
      if (topic === 'embed') {
        return 'notebooks.embed(source, options?: { target?, alt?, name? }): Promise<{ uri, cell }>. Embeds image bytes from a URL, absolute local development path, data URL, File, or Blob in an HTML cell.'
      }
      if (topic === 'attach') {
        return 'notebooks.attach(source, options: { target: { uri }, folderUri?, mode?, title?, altText?, expectedRevision?, operationId? }): Promise<{ uri, cell, resource, uploadedResource? }>. Attaches a Drive file, HTTPS URL, or browser File/Blob as a linked-resource cell.'
      }
      if (topic === 'normalizeLink') {
        return 'await notebooks.normalizeLink(text) returns the notebook URI from a pasted link.'
      }
      if (topic === 'resolve') {
        return 'notebooks.resolve(reference?): Promise<NotebookReferenceInfo>. Accepts a local URI, Drive URL, Runme share URL, Markdown link, or notebook target and returns title, localUri, remoteUri, shareUrl, and markdownLink.'
      }
      if (topic === 'show') {
        return 'notebooks.show(reference?): Promise<NotebookReferenceInfo & { opened | focused | status }>. Compatibility helper that opens and focuses a notebook. Prefer notebooks.open(reference), then notebooks.focus(reference) only when the user wants visible focus to change.'
      }
      if (topic === 'open') {
        return 'notebooks.open(reference?): Promise<NotebookReferenceInfo & { opened | status }>. Opens or imports a notebook without changing the visible notebook focus.'
      }
      if (topic === 'focus') {
        return 'notebooks.focus(reference?): Promise<NotebookReferenceInfo & { focused }>. Focuses an already-open notebook without loading it. Call notebooks.open(reference) first.'
      }
      if (topic === 'shareUrl') {
        return 'notebooks.shareUrl(reference?): Promise<string>. Returns the Runme share URL for a local, Drive, share, or Markdown notebook reference.'
      }
      if (topic === 'markdownLink' || topic === 'link') {
        return 'notebooks.markdownLink(reference?): Promise<string>. Returns [title](shareUrl) Markdown for a local, Drive, share, or Markdown notebook reference.'
      }
      const base = await notebooksApi.help(topic as any)
      if (topic) {
        return base
      }
      return [
        base,
        "- notebooks.help('pages'): list, create, rename, reorder, remove, show pages and assign cells",
        '- notebooks.createScratch(name): create a browser-local .runme journal',
        '- notebooks.createLocal(name, options?)',
        '- notebooks.appendCell({ target?, pageId?, at?, kind, languageId?, value?, metadata?, execute?, reason? })',
        '- notebooks.embed(source, options?)',
        '- notebooks.attach(source, { target, folderUri?, mode?, title?, altText?, expectedRevision?, operationId? })',
        '- notebooks.normalizeLink(text)',
        '- notebooks.resolve(reference?)',
        '- notebooks.open(reference?)',
        '- notebooks.focus(reference?)',
        '- notebooks.show(reference?)',
        '- notebooks.outputLink({ target: { uri }, cellId, outputIndex, itemIndex })',
        '- notebooks.shareUrl(reference?)',
        '- notebooks.markdownLink(reference?)',
      ].join('\n')
    },
    createScratch: async (name: string) => {
      const created = await resolveLocalMirrorStore().createScratch(name)
      await openNotebookForRuntime(created.uri)
      return notebooksApi.get({ uri: created.uri })
    },
    createLocal: async (
      name: string,
      options?: {
        folderUri?: string
      }
    ) => {
      const uri = await createLocalNotebookAndOpen(name, options?.folderUri)
      return notebooksApi.get({ uri })
    },
    appendCell: async (args: {
      pageId?: string
      target?: { uri: string } | { handle: { uri: string; revision: string } }
      at?: { index: number } | { beforeRefId: string } | { afterRefId: string }
      kind?: 'code' | 'markup'
      languageId?: string
      value?: string
      metadata?: Record<string, string>
      execute?: boolean
      reason?: string
    }) => {
      if (args?.kind !== 'code' && args?.kind !== 'markup') {
        throw new Error(
          'Usage: notebooks.appendCell({ kind: "code" | "markup", target?, at?, languageId?, value?, metadata?, execute?, reason? })'
        )
      }
      return await appendNotebookCell({
        target: args?.target,
        at: args?.at,
        pageId: args?.pageId,
        execute: args?.execute,
        reason: args?.reason,
        cell: {
          kind: args.kind,
          languageId:
            args.languageId ??
            (args.kind === 'markup' ? 'markdown' : 'javascript'),
          value: args?.value ?? '',
          metadata: args?.metadata ?? {},
        },
      })
    },
    outputLink: outputLinkForRuntime,
    embed: embedImageForRuntime,
    attach: attachResourceForRuntime,
    normalizeLink: normalizeNotebookReferenceUri,
    resolve: resolveNotebookReference,
    open: openNotebookReference,
    focus: focusNotebookReference,
    show: showNotebookReference,
    shareUrl: async (reference?: unknown) => {
      const info = await resolveNotebookReference(reference)
      return info.shareUrl
    },
    markdownLink: async (reference?: unknown) => {
      const info = await resolveNotebookReference(reference)
      return info.markdownLink
    },
    link: async (reference?: unknown) => {
      const info = await resolveNotebookReference(reference)
      return info.markdownLink
    },
  }

  const googleClientRuntimeApi = {
    configureWorkloadIdentity: configureWorkloadDrive,
    get: () => googleClientManager.getOAuthClient(),
    getOAuthClient: () => googleClientManager.getOAuthClient(),
    setOAuthClient: (config: {
      clientId?: string
      clientSecret?: string
      authFlow?: 'implicit' | 'pkce' | 'service_account'
      authUxMode?: 'popup' | 'redirect' | 'new_tab'
      serviceAccount?: {
        clientEmail: string
        privateKey: string
        privateKeyId?: string
        tokenUri?: string
        subject?: string
        scopes?: string[]
      }
    }) => googleClientManager.setOAuthClient(config),
    setClientId: (clientId: string) =>
      googleClientManager.setOAuthClient({ clientId }),
    setClientSecret: (clientSecret: string) =>
      googleClientManager.setClientSecret(clientSecret),
    setAuthFlow: (authFlow: 'implicit' | 'pkce' | 'service_account') =>
      googleClientManager.setAuthFlow(authFlow),
    setAuthUxMode: (authUxMode: 'popup' | 'redirect' | 'new_tab') =>
      googleClientManager.setAuthUxMode(authUxMode),
    setFromJson: (raw: string) =>
      googleClientManager.setOAuthClientFromJson(raw),
    setOAuthClientFromJson: (raw: string) =>
      googleClientManager.setOAuthClientFromJson(raw),
    setServiceAccountFromFile: async () => {
      const selection = await pickJsonFromLocalFilesystem()
      if (!selection) {
        const message = 'Google service account credential selection cancelled.'
        emitLine(sendOutput, message)
        return null
      }
      const config = googleClientManager.setOAuthClientFromJson(selection.text)
      if (config.authFlow !== 'service_account') {
        throw new Error(
          `Selected JSON file (${selection.name}) did not contain Google service account credentials.`
        )
      }
      // Replacing service-account credentials must also replace any cached
      // token minted for the previous account. Otherwise a credential switch
      // can keep authorizing Drive calls as the old principal until expiry.
      await ensureAccessToken?.({ interactive: false, forceRefresh: true })
      const message = `Loaded Google Drive service account credentials from ${selection.name}.`
      emitLine(sendOutput, message)
      return config
    },
    setServiceAccountFromFilePath: async (keyPath: string) => {
      const selection = await readServiceAccountJsonFromLocalPath(keyPath)
      const config = googleClientManager.setOAuthClientFromJson(selection.text)
      if (config.authFlow !== 'service_account') {
        throw new Error(
          `Selected JSON file (${selection.name}) did not contain Google service account credentials.`
        )
      }
      await ensureAccessToken?.({ interactive: false, forceRefresh: true })
      const message = `Loaded Google Drive service account credentials from ${keyPath}.`
      emitLine(sendOutput, message)
      return config
    },
    getServiceAccountCredentials: async (
      serviceAccount: string,
      options?: {
        driveScopes?: string[]
        appAudience?: string
        humanAccount?: string
        mode?: 'popup' | 'redirect' | 'new_tab'
        authorizationLeaseSeconds?: number
        accessTokenLifetimeSeconds?: number
        prompt?: '' | 'none' | 'consent' | 'select_account'
        targets?: Array<'drive' | 'app'>
      }
    ) => {
      const status = await appState.getServiceAccountCredentials(
        serviceAccount,
        options
      )
      emitLine(
        sendOutput,
        `Authorized ${status.serviceAccount} for Drive and Runme.`
      )
      return status
    },
    getDrivePickerConfig: () => googleClientManager.getDrivePickerConfig(),
    setDrivePickerConfig: (
      config: Partial<
        ReturnType<typeof googleClientManager.getDrivePickerConfig>
      >
    ) => googleClientManager.setDrivePickerConfig(config),
    help: () => {
      const message = [
        'googleClientManager.get()                         - Show Google Drive auth config',
        'googleClientManager.setClientId(clientId)         - Set Google OAuth client ID',
        'googleClientManager.setClientSecret(secret)       - Set Google OAuth client secret',
        'googleClientManager.setAuthFlow(flow)             - Set implicit, pkce, or service_account',
        'googleClientManager.setAuthUxMode(mode)           - Set popup, redirect, or new_tab',
        'googleClientManager.setFromJson(jsonText)         - Load OAuth or service account JSON text',
        'await googleClientManager.setServiceAccountFromFile() - Pick a local service account JSON key file',
        'await googleClientManager.setServiceAccountFromFilePath(path) - Load a service account JSON key path from the dev server',
        'await credentials.google.getServiceAccountCredentials(serviceAccount, options?) - Authorize keyless service-account impersonation',
      ].join('\n')
      emitLine(sendOutput, message)
      return message
    },
  }

  return {
    runme: {
      ...runmeApi,
      storageWorkers: storageWorkersApi,
      logs: workerLogsApi,
    },
    ui: renderedMarkdownUi,
    tour: {
      show: (request: TourStepRequest) => showTourStep(request),
      dismiss: () => dismissTour(),
      listTargets: () => listTourTargets(),
      getUiSnapshot: () => tourUiController.getSnapshot(),
      waitForUiChange: (args: { afterRevision: number; timeoutMs?: number }) =>
        tourUiController.waitForChange(args),
      setActivePanel: (panel: PanelKey) =>
        tourUiController.setActivePanel(panel),
      help: () =>
        [
          'tour.listTargets()                         - List semantic UI target ids',
          'tour.show({ target, message, title?, placement? }) - Highlight a target and show an annotation',
          'Calling tour.show(...) again replaces the active highlight; no intermediate dismiss is needed.',
          'tour.dismiss()                             - Dismiss the active annotation',
          'tour.getUiSnapshot()                        - Read typed, non-sensitive UI state',
          'await tour.waitForUiChange({ afterRevision, timeoutMs }) - Wait for the next UI state revision',
          'tour.setActivePanel(panel)                  - Open or close a side panel through the shared controller',
          '',
          'Timed tour example:',
          'const targets = await tour.listTargets()',
          'console.table(targets)',
          'const delayMs = 2000',
          'try {',
          '  for (const target of targets) {',
          '    await tour.show({ target: target.id, title: target.label, message: target.description })',
          '    await new Promise(resolve => setTimeout(resolve, delayMs))',
          '  }',
          '} finally {',
          '  await tour.dismiss()',
          '}',
        ].join('\n'),
    },
    notebooks: notebooksHelpers,
    suggestionGrader: createSuggestionGraderApi({
      localStore: () => appState.localNotebooks,
      signal,
    }),
    trainingExamples: createTrainingExamplesApi({
      localStore: () => appState.localNotebooks,
      driveStore: () => appState.driveNotebookStore,
      openNotebook: openNotebookForRuntime,
      signal,
    }),
    embed: embedImageForRuntime,
    documents: documentsHelpers,
    documentation: documentationHelpers,
    comments: commentsHelpers,
    comparisons: commentsApi.comparisons,
    revisions: commentsApi.revisions,
    suggestions: commentsApi.suggestions,
    notebookDiff: notebookDiffApi,
    opfs: {
      exists: (path: string) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.exists(path)
      },
      readText: (path: string) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.readText(path)
      },
      writeText: (path: string, text: string) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.writeText(path, text)
      },
      readBytes: (path: string) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.readBytes(path)
      },
      writeBytes: (path: string, bytes: Uint8Array) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.writeBytes(path, bytes)
      },
      list: (path: string) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.list(path)
      },
      mkdir: (path: string, options?: { recursive?: boolean }) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.mkdir(path, options)
      },
      stat: (path: string) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.stat(path)
      },
      remove: (path: string, options?: { recursive?: boolean }) => {
        if (!opfsApi) {
          throw new Error('opfs API is not available in this runtime.')
        }
        return opfsApi.remove(path, options)
      },
      help: () => {
        return [
          'opfs.exists(path)                - Return true if the path exists',
          'opfs.readText(path)              - Read a UTF-8 text file',
          'opfs.writeText(path, text)       - Write a UTF-8 text file',
          'opfs.readBytes(path)             - Read a file as Uint8Array',
          'opfs.writeBytes(path, bytes)     - Write a Uint8Array file',
          'opfs.list(path)                  - List directory entries',
          'opfs.mkdir(path, { recursive? }) - Create a directory',
          'opfs.stat(path)                  - Return file or directory metadata',
          'opfs.remove(path, { recursive? }) - Remove a file or directory',
          'opfs.help()                      - Show this help',
        ].join('\n')
      },
    },
    net: {
      get: (
        url: string,
        options?: {
          headers?: Record<string, string>
          responseType?: 'text' | 'bytes' | 'json'
        }
      ) => {
        if (!networkApi) {
          throw new Error('net API is not available in this runtime.')
        }
        return networkApi.get(url, options)
      },
      help: () => {
        return [
          'net.get(url, { headers?, responseType? }) - Perform an HTTP GET request',
          "  responseType: 'text' | 'bytes' | 'json' (default: 'text')",
          'net.help()                                - Show this help',
        ].join('\n')
      },
    },
    runmeRunners: {
      get: () => {
        const mgr = getRunnersManager()
        const runners = mgr.list()
        if (runners.length === 0) {
          return 'No runners configured.'
        }
        return runners
          .map((runner) => {
            const isDefault = runner.name === mgr.getDefaultRunnerName()
            const endpoint =
              typeof runner.endpoint === 'string' &&
              runner.endpoint.trim() !== ''
                ? runner.endpoint
                : '<endpoint not set>'
            return `${runner.name}: ${endpoint}${isDefault ? ' (default)' : ''}`
          })
          .join('\n')
      },
      update: (name: string, endpoint: string) => {
        const mgr = getRunnersManager()
        const updated = mgr.update(name, endpoint)
        if (runnerSync?.onUpdated) {
          runnerSync.onUpdated(updated)
        } else {
          appState.syncRunnerUpdate(updated)
        }
        return `Runner ${name} set to ${endpoint}`
      },
      delete: (name: string) => {
        const mgr = getRunnersManager()
        mgr.delete(name)
        if (runnerSync?.onDeleted) {
          runnerSync.onDeleted(name)
        } else {
          appState.syncRunnerDelete(name)
        }
        return `Runner ${name} deleted`
      },
      getDefault: () => {
        const mgr = getRunnersManager()
        const defaultName = mgr.getDefaultRunnerName()
        if (!defaultName) {
          return 'No default runner set.'
        }
        const runner = mgr.get(defaultName)
        const endpoint =
          runner && typeof runner.endpoint === 'string'
            ? runner.endpoint
            : '<endpoint not set>'
        return `Default runner: ${defaultName} (${endpoint})`
      },
      setDefault: (name: string) => {
        const mgr = getRunnersManager()
        const runner = mgr.get(name)
        if (!runner) {
          return `Runner ${name} not found`
        }
        mgr.setDefault(name)
        if (runnerSync?.onDefaultSet) {
          runnerSync.onDefaultSet(name)
        } else {
          appState.syncRunnerDefault(name)
        }
        return `Default runner set to ${name}`
      },
      help: () => {
        return [
          'runmeRunners.get()                                - List configured runners',
          'runmeRunners.update(name, endpoint)               - Create or update a runner endpoint',
          'runmeRunners.ensure(name, endpoint, { setDefault?: boolean }) - Update a runner and optionally set it as default',
          'runmeRunners.delete(name)                         - Delete a runner',
          'runmeRunners.getDefault()                         - Show the default runner',
          'runmeRunners.setDefault(name)                     - Set the default runner',
          'runmeRunners.help()                               - Show this help',
        ].join('\n')
      },
      ensure: (
        name: string,
        endpoint: string,
        options?: {
          setDefault?: boolean
        }
      ) => {
        const trimmedName = name?.trim()
        const trimmedEndpoint = endpoint?.trim()
        if (!trimmedName || !trimmedEndpoint) {
          return 'Usage: runmeRunners.ensure(name, endpoint, { setDefault?: boolean })'
        }
        const updatedMessage = [
          `Runner ${trimmedName} set to ${trimmedEndpoint}`,
        ]
        const mgr = getRunnersManager()
        const updated = mgr.update(trimmedName, trimmedEndpoint)
        if (runnerSync?.onUpdated) {
          runnerSync.onUpdated(updated)
        } else {
          appState.syncRunnerUpdate(updated)
        }
        if (options?.setDefault) {
          mgr.setDefault(trimmedName)
          if (runnerSync?.onDefaultSet) {
            runnerSync.onDefaultSet(trimmedName)
          } else {
            appState.syncRunnerDefault(trimmedName)
          }
          updatedMessage.push(`Default runner set to ${trimmedName}`)
        }
        return updatedMessage.join('\n')
      },
    },
    jupyter: {
      kernels: {
        start: async (
          runnerName: string,
          options?: { kernelSpec?: string; name?: string; argv?: string[] }
        ) => {
          if (!runnerName?.trim()) {
            throw new Error(
              'Usage: jupyter.kernels.start(runnerName, { kernelSpec?, name?, argv? })'
            )
          }
          try {
            const kernel = await jupyterManager.startKernel(runnerName, options)
            const message = `Started kernel ${kernel.id} on ${runnerName} (${kernel.name})`
            emitLine(sendOutput, message)
            emitLine(sendOutput, JSON.stringify(kernel, null, 2))
            return kernel
          } catch (error) {
            const message = `Failed to start Jupyter kernel: ${String(error)}`
            emitLine(sendOutput, message)
            throw error
          }
        },
        get: async (runnerName: string) => {
          if (!runnerName?.trim()) {
            throw new Error('Usage: jupyter.kernels.get(runnerName)')
          }
          try {
            const kernels = await jupyterManager.listKernels(runnerName)
            const message =
              kernels.length === 0
                ? `No kernels running on ${runnerName}.`
                : JSON.stringify(kernels, null, 2)
            emitLine(sendOutput, message)
            return kernels
          } catch (error) {
            const message = `Failed to list Jupyter kernels: ${String(error)}`
            emitLine(sendOutput, message)
            throw error
          }
        },
        stop: async (runnerName: string, kernelNameOrId: string) => {
          if (!runnerName?.trim() || !kernelNameOrId?.trim()) {
            throw new Error(
              'Usage: jupyter.kernels.stop(runnerName, kernelNameOrId)'
            )
          }
          try {
            await jupyterManager.stopKernel(runnerName, kernelNameOrId)
            const message = `Stopped kernel ${kernelNameOrId} on ${runnerName}`
            emitLine(sendOutput, message)
            return message
          } catch (error) {
            const message = `Failed to stop Jupyter kernel: ${String(error)}`
            emitLine(sendOutput, message)
            throw error
          }
        },
        interrupt: async (runnerName: string, kernelId: string) => {
          if (!runnerName?.trim() || !kernelId?.trim()) {
            throw new Error(
              'Usage: jupyter.kernels.interrupt(runnerName, kernelId)'
            )
          }
          await jupyterManager.interruptKernel(runnerName, kernelId)
          const message = `Interrupted kernel ${kernelId} on ${runnerName}`
          emitLine(sendOutput, message)
          return message
        },
        restart: async (runnerName: string, kernelId: string) => {
          if (!runnerName?.trim() || !kernelId?.trim()) {
            throw new Error(
              'Usage: jupyter.kernels.restart(runnerName, kernelId)'
            )
          }
          const kernel = await jupyterManager.restartKernel(
            runnerName,
            kernelId
          )
          emitLine(sendOutput, JSON.stringify(kernel, null, 2))
          return kernel
        },
      },
    },
    agent: {
      get: () => {
        const snapshot = agentEndpointManager.getSnapshot()
        const current = snapshot.endpoint?.trim() || '<not set>'
        const defaultEndpoint = snapshot.defaultEndpoint?.trim() || '<not set>'
        const message = `Agent endpoint: ${current}\nDefault agent endpoint: ${defaultEndpoint}`
        emitLine(sendOutput, message)
        return message
      },
      update: (endpoint: string) => {
        const trimmed = endpoint?.trim()
        if (!trimmed) {
          const message = 'Usage: agent.update(endpoint)'
          emitLine(sendOutput, message)
          return message
        }
        agentEndpointManager.set(trimmed)
        aisreClientManager.setDefault({ baseUrl: trimmed })
        const message = `Agent endpoint set to ${trimmed}`
        emitLine(sendOutput, message)
        return message
      },
      setDefault: () => {
        const defaultEndpoint = agentEndpointManager.reset()
        if (!defaultEndpoint) {
          const message = 'Default agent endpoint is not configured.'
          emitLine(sendOutput, message)
          return message
        }
        aisreClientManager.setDefault({ baseUrl: defaultEndpoint })
        const message = `Agent endpoint reset to default (${defaultEndpoint})`
        emitLine(sendOutput, message)
        return message
      },
      help: () => {
        const message = [
          'agent.get()                 - Show current and default agent endpoint',
          'agent.update(endpoint)      - Set the active agent endpoint',
          'agent.setDefault()          - Reset agent endpoint to app default',
          'agent.help()                - Show this help',
        ].join('\n')
        emitLine(sendOutput, message)
        return message
      },
    },
    googleClientManager: googleClientRuntimeApi,
    oidc: {
      get: () => oidcConfigManager.getConfig(),
      getRedirectURI: () => oidcConfigManager.getRedirectURI(),
      getScope: () => oidcConfigManager.getScope(),
      set: (config: Partial<OidcConfig>) => oidcConfigManager.setConfig(config),
      setClientId: (clientId: string) =>
        oidcConfigManager.setClientId(clientId),
      setClientSecret: (clientSecret: string) =>
        oidcConfigManager.setClientSecret(clientSecret),
      setDiscoveryURL: (discoveryUrl: string) =>
        oidcConfigManager.setDiscoveryURL(discoveryUrl),
      setClientToDrive: () => oidcConfigManager.setClientToDrive(),
      setScope: (scope: string) => oidcConfigManager.setScope(scope),
      setGoogleDefaults: () => oidcConfigManager.setGoogleDefaults(),
      getStatus: async () => {
        const authData = await getAuthData()
        if (!authData) {
          emitLine(sendOutput, 'Is Authenticated: No')
          return { isAuthenticated: false }
        }
        let decodedAccessToken: unknown = null
        let decodedIdToken: unknown = null
        try {
          decodedAccessToken = jwtDecode(authData.accessToken)
        } catch (error) {
          emitLine(
            sendOutput,
            `Failed to decode access token: ${String(error)}`
          )
        }
        try {
          if (authData.idToken) {
            decodedIdToken = jwtDecode(authData.idToken)
          }
        } catch (error) {
          emitLine(sendOutput, `Failed to decode ID token: ${String(error)}`)
        }
        const status = {
          isAuthenticated: true,
          isExpired: authData.isExpired(),
          rawAuthData: authData,
          decodedAccessToken,
          decodedIdToken,
          tokenType: authData.tokenType,
          scope: authData.scope,
        }
        emitLine(sendOutput, 'Is Authenticated: Yes')
        emitLine(sendOutput, `Is Expired: ${status.isExpired ? 'Yes' : 'No'}`)
        emitLine(sendOutput, JSON.stringify(status, null, 2))
        return status
      },
    },
    credentials: {
      runner: {
        configure: configureRunner,
        getStatus: getRunnerAuthStatus,
        clear: clearRunnerAuth,
      },
      google: googleClientRuntimeApi,
      oidc: oidcConfigManager,
    },
    app: {
      releases: {
        cached: () => { if (!window.runmeVersions?.cached) throw new Error('Update the release loader to list cached releases'); return window.runmeVersions.cached() },
        activate: (releaseId: string) => { if (!window.runmeVersions?.activate) throw new Error('Update the release loader or use recovery to activate cached releases'); return window.runmeVersions.activate(releaseId) },
        pin: () => { if (!window.runmeVersions?.pin) throw new Error('Update the release loader to pin without downloading'); return window.runmeVersions.pin() },
        status: () => window.runmeVersions?.status?.() ?? 'Release status is unavailable',
        prune: () => { if (!window.runmeVersions) throw new Error('Release launcher is unavailable'); return window.runmeVersions.prune() },
        get: () => { if (!window.runmeVersions) throw new Error('Release launcher is unavailable'); return window.runmeVersions.get() },
        check: (selection?: import('../../releases/control').Selection) => { if (!window.runmeVersions) throw new Error('Release launcher is unavailable'); return window.runmeVersions.check(selection) },
        upgrade: () => { if (!window.runmeVersions) throw new Error('Release launcher is unavailable'); return window.runmeVersions.upgrade() },
        cancel: () => { if (!window.runmeVersions) throw new Error('Release launcher is unavailable'); return window.runmeVersions.cancel() },
        retry: () => { if (!window.runmeVersions) throw new Error('Release launcher is unavailable'); return window.runmeVersions.retry() },
        help: () => 'app.releases.get(), check({kind:"channel",name:"stable"|"latest"}), check({kind:"pinned",releaseId}), upgrade(), cached(), activate(releaseId), pin(), status(), retry(), cancel(), prune(). Downloading never activates. Upgrade preserves edits and reloads all tabs.',
      },
      getVersion: getRunmeVersionInfo,
      getSessionId: () => getClaimedSessionId(),
      getSessionID: () => getClaimedSessionId(),
      getDefaultConfigUrl: () => getDefaultAppConfigUrl(),
      isLocalConfigPreferredOnLoad: () => isLocalConfigPreferredOnLoad(),
      setLocalConfigPreferredOnLoad: (preferLocal: boolean) => {
        const applied = setLocalConfigPreferredOnLoad(Boolean(preferLocal))
        const message = `App config load precedence set to ${applied ? 'local storage' : 'app-config'}`
        emitLine(sendOutput, message)
        return applied
      },
      disableConfigOverridesOnLoad: () => {
        const applied = disableAppConfigOverridesOnLoad()
        emitLine(sendOutput, 'App config overrides on load disabled.')
        return applied
      },
      enableConfigOverridesOnLoad: () => {
        const applied = enableAppConfigOverridesOnLoad()
        emitLine(sendOutput, 'App config overrides on load enabled.')
        return applied
      },
      openNotebook: async (uri: string) => {
        if (!uri?.trim()) {
          throw new Error('Usage: app.openNotebook(localUri)')
        }
        await openNotebookForRuntime(uri)
        emitLine(sendOutput, `Opened notebook ${uri}`)
        return uri
      },
      focusNotebook: async (uri: string) => {
        if (!uri?.trim()) {
          throw new Error('Usage: app.focusNotebook(localUri)')
        }
        await focusNotebookForRuntime(uri)
        emitLine(sendOutput, `Focused notebook ${uri}`)
        return uri
      },
      startGoogleDriveOAuth: startGoogleDriveOAuthForRuntime,
      setConfig: async (url?: string) => {
        emitLine(sendOutput, 'Fetching app config...')
        try {
          const applied = await setAppConfig(url)
          if (applied.warnings.length > 0) {
            applied.warnings.forEach((warning) => {
              emitLine(sendOutput, `Warning: ${warning}`)
            })
          }
          emitLine(sendOutput, 'App config applied.')
          return applied
        } catch (error) {
          const message = `Failed to apply app config: ${String(error)}`
          emitLine(sendOutput, message)
          throw error
        }
      },
      setConfigFromYaml: async (yamlText: string, source?: string) => {
        emitLine(sendOutput, 'Applying app config YAML...')
        try {
          const applied = setAppConfigFromYaml(yamlText, source)
          if (applied.warnings.length > 0) {
            applied.warnings.forEach((warning) => {
              emitLine(sendOutput, `Warning: ${warning}`)
            })
          }
          emitLine(sendOutput, 'App config applied.')
          return applied
        } catch (error) {
          const message = `Failed to apply app config YAML: ${String(error)}`
          emitLine(sendOutput, message)
          throw error
        }
      },
    },
    agents: createAgentsApi(displayOutput),
    keyvault: keyvaultApi,
    help: () => {
      const message = [
        'Available namespaces:',
        '  keyvault        - Named credential references (browser JS only)',
        '  agents          - Render and control Agents API session monitors',
        '  runme           - Notebook helpers (run all, clear outputs)',
        '  tour            - Highlight UI targets with AI-authored annotations',
        '  notebooks       - Notebook document API plus create/append helpers',
        '  documents       - List/read docs plus raw local document updates',
        '  documentation   - Read-only Runme documentation by stable name',
        '  comments        - Read Drive comments and resolve Runme anchors',
        '  notebookDiff    - Compare revisions and resolve notebook sync conflicts',
        '  opfs            - Origin-private browser file storage helpers',
        '  net             - Browser network helpers',
        '  explorer        - Manage workspace folders and notebooks',
        '  runmeRunners    - Configure runner endpoints',
        '  jupyter         - Manage runner-owned Jupyter kernels',
        '  agent           - Configure the backend endpoint',
        '  files           - Import local files and access their bytes',
        '  drive           - List/create/copy/update Google Drive notebook files',
        '  oidc            - OIDC/OAuth configuration and auth status',
        '  googleClientManager - Google OAuth client settings',
        '  app             - App-level configuration helpers',
        '  credentials     - Shorthand for Google and OIDC credential managers',
        '',
        'High-value commands:',
        '  await app.getVersion()',
        '  await app.getSessionId()',
        '  await app.getSessionID()',
        '  tour.show({ target: "left-nav.google-drive", message: "Click here to connect Google Drive." })',
        '  await notebooks.createLocal("hello.runme", { folderUri })',
        '  console.table(documents.list())',
        '  const doc = await documents.get("local://file/...")',
        '  console.table(await documentation.list())',
        '  const guide = await documentation.get("getting-started")',
        '  console.table(await comments.list({ status: "open" }))',
        '  await notebooks.appendCell({ kind: "code", value: "print(1)", languageId: "python" })',
        '  await embed("/tmp/screenshot.png", { alt: "Screenshot" })',
        '  const diff = await notebookDiff.diffDriveRevision({ revisionId })',
        '  await drive.authorize()',
        '  await drive.createNotebook("<folder-id>", "hello.ipynb", { cells: [] })',
        '  runmeRunners.ensure("openai-local", "ws://localhost:9988/ws", { setDefault: true })',
        '',
        'Type <namespace>.help() for detailed commands, e.g. explorer.help()',
      ].join('\n')
      emitLine(sendOutput, message)
      return message
    },
    explorer: {
      sync: () => explorerSync.sync(),
      addFolder: (path?: string) => {
        if (path) {
          return 'explorer.addFolder() does not accept a path when using the File System Access API.'
        }
        return openWorkspaceAndAdd()
      },
      mountDrive: (driveUrl: string) => {
        if (!driveUrl) {
          return 'Usage: explorer.mountDrive(driveUrl)'
        }
        addWorkspaceItem(driveUrl)
        return `Mounted Drive link: ${driveUrl}`
      },
      openPicker: () => openWorkspaceAndAdd(),
      importMarkdown: () => {
        void importMarkdownAndOpen()
        return 'Opening markdown file picker...'
      },
      removeFolder: async (uri: string) => {
        if (!uri) {
          return 'Usage: explorer.removeFolder(uri)'
        }
        await resolveLocalMirrorStore().unmountFolder(uri)
        removeWorkspaceItem(uri)
        return `Removed: ${uri}`
      },
      editName: (uri: string) => {
        if (!uri) {
          return 'Usage: explorer.editName(uri)'
        }
        editWorkspaceItemName(uri)
        return `Editing name: ${uri}`
      },
      renameFolder: async (uri: string, name: string) => {
        const nextName = name?.trim()
        if (!uri || !nextName) {
          throw new Error('Usage: explorer.renameFolder(uri, name)')
        }
        if (uri.startsWith('local://folder/')) {
          const localStore = resolveLocalMirrorStore()
          const renamed = await localStore.rename(uri, nextName)
          const message = `Renamed folder: ${uri} -> ${nextName}`
          emitLine(sendOutput, message)
          return renamed
        }
        if (isDriveItemUri(uri)) {
          const parsed = parseDriveItem(uri)
          if (parsed.type !== NotebookStoreItemType.Folder) {
            throw new Error(
              'explorer.renameFolder(uri, name) requires a folder URI.'
            )
          }
          if (!appState.driveNotebookStore) {
            throw new Error(
              'Google Drive notebook store is not initialized yet.'
            )
          }
          const renamed = await appState.driveNotebookStore.rename(
            uri,
            nextName
          )
          const message = `Renamed Drive folder: ${uri} -> ${nextName}`
          emitLine(sendOutput, message)
          return renamed
        }
        throw new Error(
          'explorer.renameFolder(uri, name) requires a local://folder or Google Drive folder URI.'
        )
      },
      listFolders: () => {
        const items = getWorkspaceItems().filter((uri) => uri !== LOCAL_FOLDER_URI)
        if (items.length === 0) {
          return 'No folders in workspace.'
        }
        return items.join('\n')
      },
      help: () => {
        return [
          'explorer.addFolder()           - Open the folder picker and mount a local folder',
          'explorer.mountDrive(driveUrl)   - Mount a Google Drive link',
          'explorer.openPicker()           - Alias for explorer.addFolder()',
          'explorer.importMarkdown()       - Import a local Markdown file as a notebook',
          'explorer.removeFolder(uri)      - Remove a folder from workspace',
          'explorer.editName(uri)          - Open inline rename for a workspace item',
          'explorer.renameFolder(uri,name) - Rename a workspace folder programmatically',
          'explorer.listFolders()          - List all workspace folders',
          'explorer.sync()                 - Sync mounted and expanded folder listings',
          'explorer.help()                 - Show this help',
        ].join('\n')
      },
    },
    files: {
      pickMarkdown: async () => {
        const picked = await pickMarkdownSource()
        if (!picked) {
          emitLine(sendOutput, 'Markdown pick cancelled.')
          return null
        }
        emitLine(sendOutput, `Picked ${picked.name} -> ${picked.sourceUri}`)
        return picked
      },
      importMarkdown: async (sourceUri: string, targetFolderUri?: string) => {
        if (!sourceUri) {
          throw new Error(
            'Usage: files.importMarkdown(sourceUri, targetFolderUri?)'
          )
        }
        const selection = getPickedMarkdownSelection(sourceUri)
        const store = resolveStore()
        if (!store) {
          throw new Error('Notebook store is not initialized yet.')
        }
        const notebook = await deserializeMarkdownToNotebook(selection)
        const fileName = toImportedNotebookName(selection.name).replace(/\.json$/, ".runme")
        const parentUri = await destinationFolder(targetFolderUri)
        const created = await store.create(parentUri, fileName)
        await store.save(created.uri, notebook)
        if (parentUri !== LOCAL_FOLDER_URI && !getWorkspaceItems().includes(parentUri)) {
          addWorkspaceItem(parentUri)
        }
        registerImportedMarkdownForUri(created.uri, selection)
        emitLine(sendOutput, `Imported ${selection.name} -> ${created.uri}`)
        return {
          localUri: created.uri,
          sourceUri,
          name: selection.name,
          notebookName: fileName,
          size: selection.bytes.byteLength,
        }
      },
      getBytes: (localUri: string) => {
        if (!localUri) {
          throw new Error('Usage: files.getBytes(localUri)')
        }
        return getImportedFileBytes(localUri)
      },
      getName: (localUri: string) => {
        if (!localUri) {
          throw new Error('Usage: files.getName(localUri)')
        }
        return getImportedFileName(localUri)
      },
      help: () => {
        return [
          'files.pickMarkdown()           - Open local picker and return sourceUri',
          'files.importMarkdown(sourceUri, targetFolderUri?) - Import picked markdown into local notebooks',
          'files.getBytes(localUri)       - Return imported Markdown Uint8Array bytes for a local notebook URI',
          'files.getName(localUri)        - Return original filename for imported file URI',
          'files.help()                   - Show this help',
        ].join('\n')
      },
    },
    drive: {
      readJournal: (input: ReadJournalInput) => {
        if (!appState.driveNotebookStore) throw new Error('Google Drive store is not initialized')
        return appState.driveNotebookStore.readJournal(input)
      },
      authorize: startGoogleDriveOAuthForRuntime,
      refreshAuth: startGoogleDriveOAuthForRuntime,
      list: async (folder: string) => {
        const items = await listDriveFolderItems(folder)
        emitLine(sendOutput, `Listed ${items.length} Drive item(s)`)
        return items
      },
      search: async (request: Record<string, unknown>) => {
        const result = await searchDriveFiles(request)
        emitLine(sendOutput, `Found ${result.files.length} Drive item(s)`)
        return result
      },
      create: async (folder: string, name: string) => {
        const id = await createDriveFile(folder, name)
        emitLine(sendOutput, `Created Drive file ${id}`)
        return id
      },
      createNotebook: async (
        folder: string,
        name: string,
        options?: {
          cells?: Array<{
            kind: 'code' | 'markup'
            languageId?: string
            value?: string
            metadata?: Record<string, string>
          }>
          idempotencyKey?: string
        }
      ) => {
        if (!folder?.trim() || !name?.trim()) {
          throw new Error(
            'Usage: drive.createNotebook(folderIdOrUri, fileName, options?)'
          )
        }
        const result = await createDriveNotebook(folder, name, options)
        emitLine(
          sendOutput,
          `Created Drive-backed notebook ${result.fileName} (${result.fileId}) and opened ${result.localUri}`
        )
        return result
      },
      update: async (idOrUri: string, bytes: Uint8Array) => {
        const id = await updateDriveFileBytes(idOrUri, bytes)
        emitLine(sendOutput, `Updated Drive file ${id}`)
        return id
      },
      trash: async (idOrUri: string) => {
        const item = await moveDriveFileToTrash(idOrUri)
        emitLine(sendOutput, `Moved Drive file to trash: ${item.name}`)
        return item
      },
      moveToTrash: async (idOrUri: string) => {
        const item = await moveDriveFileToTrash(idOrUri)
        emitLine(sendOutput, `Moved Drive file to trash: ${item.name}`)
        return item
      },
      saveAsCurrentNotebook: async (folder: string, name: string) => {
        if (!folder?.trim() || !name?.trim()) {
          throw new Error(
            'Usage: drive.saveAsCurrentNotebook(folderIdOrUri, fileName)'
          )
        }
        const notebook = runme.getCurrentNotebook()
        if (!notebook) {
          throw new Error('No active notebook handle available.')
        }
        const result = await saveNotebookAsDriveCopy(
          notebook.getNotebook(),
          folder,
          name
        )
        emitLine(
          sendOutput,
          `Saved notebook as ${result.fileName} (${result.fileId}) and switched to ${result.localUri}`
        )
        return result
      },
      copyNotebook: async (
        sourceIdOrUri: string,
        targetFolder: string,
        targetName?: string
      ) => {
        const result = await copyDriveNotebookFile(
          sourceIdOrUri,
          targetFolder,
          targetName
        )
        emitLine(
          sendOutput,
          `Copied notebook ${result.sourceUri} -> ${result.targetUri}`
        )
        return result
      },
      listPendingSync: async () => {
        const localStore = resolveLocalMirrorStore()
        const pending = await localStore.listDriveBackedFilesNeedingSync()
        if (pending.length === 0) {
          emitLine(sendOutput, 'No Drive-backed notebooks pending sync.')
          return pending
        }
        emitLine(
          sendOutput,
          `Drive-backed notebooks pending sync (${pending.length}):`
        )
        pending.forEach((uri) => emitLine(sendOutput, `- ${uri}`))
        return pending
      },
      requeuePendingSync: async () => {
        const localStore = resolveLocalMirrorStore()
        const enqueued = await localStore.enqueueDriveBackedFilesNeedingSync()
        if (enqueued.length === 0) {
          emitLine(sendOutput, 'No Drive-backed notebooks required requeue.')
          return enqueued
        }
        emitLine(
          sendOutput,
          `Requeued Drive-backed notebooks for sync (${enqueued.length}):`
        )
        enqueued.forEach((uri) => emitLine(sendOutput, `- ${uri}`))
        return enqueued
      },
      help: () => {
        return [
          'drive.readJournal({fileId, revisionId?, maxBytes?}) - Read exact UTF-8 .runme media (16 MiB default, 32 MiB maximum). Returns {text, fileId, revisionId, byteCount, sha256}. Omit revisionId for a stable head.',
          'drive.list(folder)            - List Drive items in a folder',
          'drive.search(request)         - Run a Google Drive files.list request with native q/list parameters',
          'drive.authorize(options?)      - Start a fresh Google Drive OAuth flow; options: { mode?, prompt? }',
          'drive.refreshAuth(options?)    - Alias for drive.authorize(options?)',
          'drive.create(folder, name)     - Create a Drive file in folder; returns file id',
          'drive.createNotebook(folder, fileName, options?: { cells?, idempotencyKey? }) - Create and open one new Drive-backed notebook; reuse idempotencyKey for retries',
          'drive.update(id, bytes)        - Write UTF-8 bytes to a Drive file id/URI',
          'drive.trash(idOrUri)           - Move a Drive file to Google Drive trash',
          'drive.moveToTrash(idOrUri)     - Alias for drive.trash(idOrUri)',
          'drive.saveAsCurrentNotebook(folder, fileName) - Create and open a Drive-backed copy; the source notebook is left unchanged',
          'drive.copyNotebook(source, targetFolder, fileName?) - Copy a notebook file to another Drive folder',
          'drive.listPendingSync()        - List Drive-backed local notebooks that currently need sync',
          'drive.requeuePendingSync()     - Requeue all Drive-backed local notebooks that need sync',
          'drive.help()                   - Show this help',
        ].join('\n')
      },
    },
  }
}
