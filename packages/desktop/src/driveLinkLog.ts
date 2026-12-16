import { isDriveId } from './notebookTrustPolicy.js'

// Renderer data crosses an IPC boundary. Never forward arbitrary messages,
// Drive URLs (which can include resource keys), Google error bodies, or owners.
export function formatDriveLinkLog(value: unknown): string | undefined {
  const v = value as Record<string, unknown> | null
  if (
    !v ||
    !isDriveId(v.intentId) ||
    typeof v.code !== 'string' ||
    !/^DRIVE_LINK_[A-Z_]{1,48}$/.test(v.code) ||
    typeof v.stage !== 'string' ||
    !['auth', 'metadata', 'trust', 'import', 'open', 'mount'].includes(v.stage)
  )
    return
  return JSON.stringify({
    scope: 'storage.drive.share',
    intentId: v.intentId,
    code: v.code,
    stage: v.stage,
    fileId: isDriveId(v.fileId) ? v.fileId : undefined,
    driveId: isDriveId(v.driveId) ? v.driveId : undefined,
    httpStatus:
      Number.isInteger(v.httpStatus) &&
      Number(v.httpStatus) >= 400 &&
      Number(v.httpStatus) <= 599
        ? v.httpStatus
        : undefined,
  })
}
