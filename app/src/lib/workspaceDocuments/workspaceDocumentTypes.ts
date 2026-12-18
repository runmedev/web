import { isAgentDocumentUri, rootUri, settingsUri, settingsTitle } from '../agentFeed/conversations'
import { isExcalidrawDocumentMetadata } from '../../storage/excalidraw'
import { isRemoteMarkdownUri } from '../documentation'
import type { NotebookTabState } from '../notebookDataController'
import { ONBOARDING_DOCUMENT_URI } from '../onboarding'
import type { NotebookOwnershipRecord } from '../tabCoordination/notebookOwnership'

export const DRIVE_LINK_STATUS_DOCUMENT_URI = 'status://drive-link'
export const DRIVE_SYNC_STATUS_DOCUMENT_URI = 'status://drive-sync'
export const OIDC_STATUS_DOCUMENT_URI = 'status://oidc'
export const VERSION_INFO_DOCUMENT_URI = 'app://version'
export const PIN_RELEASE_DOCUMENT_URI = 'app://pin-release'
export const RUNNER_STATUS_DOCUMENT_URI = 'status://runners'
const RUNNER_KERNELS_DOCUMENT_PREFIX = `${RUNNER_STATUS_DOCUMENT_URI}/`
const RUNNER_KERNELS_DOCUMENT_SUFFIX = '/kernels'
export const AGENT_FEED_DOCUMENT_URI = rootUri
export const APP_CONSOLE_DOCUMENT_URI = 'app://console'
export const LOGS_DOCUMENT_URI = 'app://logs'
const OPERATION_LOG_SUGGESTION_DOCUMENT_PREFIX = 'suggestion://notebook/'

export interface WorkspaceDocument {
  uri: string
  title: string
  requestedUri?: string
  mimeType?: string
  state?: NotebookTabState
  readOnly?: boolean
  releasePending?: boolean
  writeAccessRequestState?: 'pending' | 'error'
  writeAccessErrorMessage?: string
  refreshErrorMessage?: string
  errorMessage?: string
  owner?: NotebookOwnershipRecord | null
}

export function getWorkspaceDocumentScheme(uri: string): string {
  const index = uri.indexOf(':')
  return index > 0 ? uri.slice(0, index) : ''
}

export function isNotebookDocumentUri(
  uri: string | null | undefined
): uri is string {
  return typeof uri === 'string' && uri.startsWith('local://file/')
}

export function isNotebookDiffUri(uri: string | null | undefined): boolean {
  return typeof uri === 'string' && uri.startsWith('diff://notebook/')
}

/** Build the virtual workspace URI used to review one operation-log notebook. */
export function getOperationLogSuggestionDocumentUri(
  notebookUri: string
): string {
  if (!isNotebookDocumentUri(notebookUri)) {
    throw new Error('Suggestion views require a local notebook URI.')
  }
  return `${OPERATION_LOG_SUGGESTION_DOCUMENT_PREFIX}${encodeURIComponent(notebookUri)}`
}

/** Resolve a suggestion workspace tab back to the notebook model it projects. */
export function parseOperationLogSuggestionDocumentUri(
  uri: string | null | undefined
): string | null {
  if (
    typeof uri !== 'string' ||
    !uri.startsWith(OPERATION_LOG_SUGGESTION_DOCUMENT_PREFIX)
  ) {
    return null
  }
  const encodedNotebookUri = uri.slice(
    OPERATION_LOG_SUGGESTION_DOCUMENT_PREFIX.length
  )
  try {
    const notebookUri = decodeURIComponent(encodedNotebookUri)
    return isNotebookDocumentUri(notebookUri) ? notebookUri : null
  } catch {
    return null
  }
}

export function isOperationLogSuggestionDocumentUri(
  uri: string | null | undefined
): boolean {
  return parseOperationLogSuggestionDocumentUri(uri) !== null
}

export function isExcalidrawWorkspaceDocument(
  document: Pick<WorkspaceDocument, 'title' | 'mimeType'> | null | undefined
): boolean {
  return isExcalidrawDocumentMetadata({
    name: document?.title,
    mimeType: document?.mimeType,
  })
}

export function isDriveLinkStatusUri(uri: string | null | undefined): boolean {
  return uri === DRIVE_LINK_STATUS_DOCUMENT_URI
}

export function isDriveSyncStatusUri(uri: string | null | undefined): boolean {
  return uri === DRIVE_SYNC_STATUS_DOCUMENT_URI
}

/** Authentication diagnostics is a virtual tab with no notebook or token persistence. */
export function isOidcStatusUri(uri: string | null | undefined): boolean {
  return uri === OIDC_STATUS_DOCUMENT_URI
}

export function isVersionInfoUri(uri: string | null | undefined): boolean {
  return uri === VERSION_INFO_DOCUMENT_URI
}

export function isRunnerStatusUri(uri: string | null | undefined): boolean {
  return uri === RUNNER_STATUS_DOCUMENT_URI
}

export function getRunnerKernelsDocumentUri(runnerName: string): string {
  const normalizedRunnerName = runnerName.trim()
  if (!normalizedRunnerName) {
    throw new Error('Runner name is required.')
  }
  return `${RUNNER_KERNELS_DOCUMENT_PREFIX}${encodeURIComponent(normalizedRunnerName)}${RUNNER_KERNELS_DOCUMENT_SUFFIX}`
}

export function parseRunnerKernelsDocumentUri(
  uri: string | null | undefined
): { runnerName: string } | null {
  if (
    typeof uri !== 'string' ||
    !uri.startsWith(RUNNER_KERNELS_DOCUMENT_PREFIX) ||
    !uri.endsWith(RUNNER_KERNELS_DOCUMENT_SUFFIX)
  ) {
    return null
  }
  const encodedRunnerName = uri.slice(
    RUNNER_KERNELS_DOCUMENT_PREFIX.length,
    -RUNNER_KERNELS_DOCUMENT_SUFFIX.length
  )
  if (!encodedRunnerName || encodedRunnerName.includes('/')) {
    return null
  }
  try {
    const runnerName = decodeURIComponent(encodedRunnerName).trim()
    return runnerName ? { runnerName } : null
  } catch {
    return null
  }
}

export function isRunnerKernelsUri(uri: string | null | undefined): boolean {
  return parseRunnerKernelsDocumentUri(uri) !== null
}

export function isAppConsoleUri(uri: string | null | undefined): boolean {
  return uri === APP_CONSOLE_DOCUMENT_URI
}

export function isLogsUri(uri: string | null | undefined): boolean {
  return uri === LOGS_DOCUMENT_URI
}

export function isOnboardingDocumentUri(
  uri: string | null | undefined
): boolean {
  return uri === ONBOARDING_DOCUMENT_URI
}

export function isDocumentationDocumentUri(
  uri: string | null | undefined
): uri is string {
  return isRemoteMarkdownUri(uri)
}

export function isRestorableWorkspaceDocument(uri: string): boolean {
  return (
    isAgentDocumentUri(uri) ||
    isNotebookDocumentUri(uri) ||
    !!parseNotebookPageUri(uri) ||
    isOperationLogSuggestionDocumentUri(uri) ||
    isDocumentationDocumentUri(uri) ||
    isOnboardingDocumentUri(uri)
  )
}

export function deriveWorkspaceDocumentTitle(uri: string): string {
  const documentUri = uri
  if (isDriveLinkStatusUri(documentUri)) {
    return 'Drive Link Status'
  }
  if (isDriveSyncStatusUri(documentUri)) {
    return 'Google Drive Sync Status'
  }
  if (isOidcStatusUri(documentUri)) return 'Runme authentication'
  if (documentUri === PIN_RELEASE_DOCUMENT_URI) return 'Pin Release'
  if (isVersionInfoUri(documentUri)) {
    return 'Version Information'
  }
  if (documentUri === settingsUri) return settingsTitle
  if (documentUri === AGENT_FEED_DOCUMENT_URI) return 'Agent feed'
  if (isRunnerStatusUri(documentUri)) {
    return 'Notebook Runner Status'
  }
  const runnerKernels = parseRunnerKernelsDocumentUri(documentUri)
  if (runnerKernels) {
    return `Kernels · ${runnerKernels.runnerName}`
  }
  if (isAppConsoleUri(documentUri)) {
    return 'App Console'
  }
  if (isLogsUri(documentUri)) {
    return 'Logs'
  }
  if (isOnboardingDocumentUri(documentUri)) {
    return 'Welcome to Runme'
  }
  if (isNotebookDiffUri(documentUri)) {
    return 'Notebook diff'
  }
  if (isOperationLogSuggestionDocumentUri(documentUri)) {
    return 'Notebook suggestions'
  }
  try {
    const url = new URL(documentUri)
    const tail = url.pathname.split('/').filter(Boolean).pop()
    if (tail) {
      return decodeURIComponent(tail)
    }
  } catch {
    // Fall through to the URI segment heuristic.
  }
  return documentUri.split('/').filter(Boolean).pop() ?? documentUri
}

/** A workspace address for a page editor sharing the source notebook model. */
export function notebookPageUri(notebookUri: string, pageId: string): string {
  return (
    'page://notebook/' +
    encodeURIComponent(notebookUri) +
    '/' +
    encodeURIComponent(pageId)
  )
}

export function parseNotebookPageUri(
  uri: string
): { notebookUri: string; pageId: string } | null {
  const match = /^page:\/\/notebook\/([^/]+)\/([^/]+)$/.exec(uri)
  if (!match) return null
  try {
    const notebookUri = decodeURIComponent(match[1]!)
    return isNotebookDocumentUri(notebookUri)
      ? { notebookUri, pageId: decodeURIComponent(match[2]!) }
      : null
  } catch {
    return null
  }
}
