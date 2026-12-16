import type { DriveLinkIntent } from './driveLinkCoordinator'
import { parseDriveItem } from '../storage/drive'
import { desktopNotebookBridge } from './sharedNotebookTrust'
import { appLogger } from './logging/runtime'

type Stage = 'auth' | 'metadata' | 'trust' | 'import' | 'open' | 'mount'
const guidance = {
  QUEUED:
    'The import is pending. Call notebooks.open again to check its state.',
  AUTH_REQUIRED:
    'Drive credentials are unavailable or expired. Reconnect Drive or check the sidecar workload identity, then retry.',
  PRINCIPAL_UNKNOWN:
    'Runme cannot identify the active Drive account. Check Drive identity configuration, then retry.',
  SHARED_DRIVE_REVIEW:
    'Neither the Shared Drive nor a verified containing folder is trusted. Review this notebook in Shared Link Status, or have an operator trust its Shared Drive ID in Authentication settings or sidecar flags.',
  MY_DRIVE_REVIEW:
    'No trust rule matched a verified owner or containing folder of this My Drive file. Review this document in Shared Link Status. For unattended import, configure its exact file ID and verified My Drive owner; a Shared Drive allowlist does not apply.',
  NOT_FOUND_OR_DENIED:
    'Drive did not grant access. Verify the file exists and is shared with the effective Drive account. Notebook trust does not grant Drive access.',
  DOWNLOAD_DENIED:
    'Drive does not allow downloading this notebook. Check the file’s download restrictions.',
  NO_VERSION:
    'Drive did not return a version, revision, or checksum. Runme cannot safely import this notebook.',
  SNAPSHOT_CHANGED:
    'The file changed during import. Retry to inspect the new version.',
  RATE_LIMITED:
    'Drive reported a quota or rate limit. Back off before retrying; changing notebook trust will not help.',
  FAILED:
    'Import failed. Check the stage and HTTP status, then use Retry in Shared Link Status or retry the open.',
  OPENED: 'Import completed.',
} as const
export type DriveLinkReason = keyof typeof guidance
export type DriveLinkDiagnostic = {
  status: DriveLinkIntent['status'] | 'opened'
  code: `DRIVE_LINK_${DriveLinkReason}`
  intentId: string
  fileId: string
  driveId?: string
  stage: Stage
  httpStatus?: number
  message: string
  localUri?: string
}
export function diagnostic(
  intent: DriveLinkIntent,
  reason: DriveLinkReason,
  status: DriveLinkDiagnostic['status'],
  stage: Stage,
  httpStatus?: number
): DriveLinkDiagnostic {
  return {
    status,
    code: `DRIVE_LINK_${reason}`,
    intentId: intent.id,
    fileId: parseDriveItem(intent.remoteUri).id,
    ...(intent.preflight?.driveId ? { driveId: intent.preflight.driveId } : {}),
    stage,
    ...(httpStatus ? { httpStatus } : {}),
    message: guidance[reason],
  }
}
export function currentDiagnostic(
  intent: DriveLinkIntent
): DriveLinkDiagnostic {
  if (intent.diagnostic) return intent.diagnostic
  switch (intent.status) {
    case 'awaiting_review':
      return diagnostic(
        intent,
        !intent.trustDecision?.effectivePrincipal
          ? 'PRINCIPAL_UNKNOWN'
          : intent.preflight?.driveId
            ? 'SHARED_DRIVE_REVIEW'
            : 'MY_DRIVE_REVIEW',
        intent.status,
        'trust'
      )
    case 'waiting_for_auth':
      return diagnostic(intent, 'AUTH_REQUIRED', intent.status, 'auth')
    case 'failed':
      return diagnostic(intent, 'FAILED', intent.status, 'import')
    default:
      return diagnostic(
        intent,
        'QUEUED',
        intent.status,
        intent.stage ??
          (intent.status === 'fetching_metadata' ? 'metadata' : 'auth')
      )
  }
}
export function logDriveLink({
  intentId,
  code,
  fileId,
  driveId,
  stage,
  httpStatus,
  message,
}: DriveLinkDiagnostic) {
  const entry = { intentId, code, fileId, driveId, stage, httpStatus }
  appLogger[code === 'DRIVE_LINK_OPENED' ? 'info' : 'warn'](message, {
    attrs: { scope: 'storage.drive.share', ...entry },
  })
  try {
    desktopNotebookBridge()?.reportDriveLink?.(entry)
  } catch {
    // A closing desktop transport must not turn a successful import into a failure.
  }
}
