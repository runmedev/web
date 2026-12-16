import type { NotebookTrustPolicy } from './notebookTrustPolicy.js'

/** JSON-only messages cross the isolated preload boundary; no Electron APIs escape. */
export const channels = {
  notebookTrustPolicy: 'runme:notebook-trust-policy',
  driveLinkLog: 'runme:drive-link-log',
  catalog: 'runme:tool-catalog',
  request: 'runme:tool-request',
  response: 'runme:tool-response',
  openExternalLink: 'runme:open-external-link',
  googleToken: 'runme:google-token',
} as const

export type ToolDescriptor = {
  name: string
  title?: string
  description?: string
  inputSchema: { type: 'object'; [key: string]: unknown }
  annotations?: { readOnlyHint?: boolean; [key: string]: unknown }
}

export type ToolRequest =
  | {
      id: string
      type: 'call'
      name: string
      arguments: Record<string, unknown>
    }
  | { id: string; type: 'cancel' }
  | { id: string; type: 'flush' }
export type ToolResponse = { id: string; result?: string; error?: string }

export interface DesktopBridge {
  getNotebookTrustPolicy?(): NotebookTrustPolicy
  reportDriveLink?(entry: {
    intentId: string
    code: string
    fileId?: string
    driveId?: string
    stage: string
    httpStatus?: number
  }): void
  openExternalLink?(url: string): Promise<void>
  googleAccessToken?(request: GoogleTokenRequest): Promise<GoogleTokenResult>
  publishTools(tools: ToolDescriptor[]): void
  onRequest(listener: (request: ToolRequest) => void): () => void
  respond(response: ToolResponse): void
}

export interface GoogleTokenRequest {
  externalAccount?: true
  expectedServiceAccountEmail: string
  scopes: string[]
  forceRefresh?: boolean
}

export interface GoogleTokenResult {
  accessToken: string
  tokenType: 'Bearer'
  expiresAt: string
  serviceAccountEmail: string
  scopes: string[]
}
