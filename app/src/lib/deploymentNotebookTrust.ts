import {
  type NotebookSourceRules,
  normalizeSourceRules,
} from '../../../packages/desktop/src/notebookTrustPolicy'
import { getGoogleDriveBaseUrl } from './googleDriveRuntime'

type Defaults = Pick<NotebookSourceRules, 'ownerDomains' | 'folderIds'>
const disabledKey = 'runme/disable-deployment-notebook-trust/v1'

// The server supplies rules anew at startup. Only the reader's opt-out survives
// a reload, so a deployment can revoke a grant without clearing browser data.
let defaults: Defaults | undefined

/** Reject the entire block if any field or entry is invalid. */
export function loadDeploymentNotebookTrust(value: unknown): void {
  defaults = undefined
  if (value === undefined) return
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) => key !== 'ownerDomains' && key !== 'folderIds'
    )
  ) {
    throw new Error('Expected notebookTrust with ownerDomains or folderIds.')
  }
  const { ownerDomains = [], folderIds = [] } = value as Record<string, unknown>
  if (
    !Array.isArray(ownerDomains) ||
    !Array.isArray(folderIds) ||
    ![...ownerDomains, ...folderIds].every((entry) => typeof entry === 'string')
  ) {
    throw new Error('Notebook trust rules must be lists of strings.')
  }
  if (ownerDomains.length || folderIds.length) {
    defaults = normalizeSourceRules({
      ownerDomains,
      folderIds,
      ownerEmails: [],
    })
  }
}

/** Show the deployment's rules even when the reader has opted out. */
export function deploymentNotebookTrust() {
  return defaults
}

/** Unreadable or unexpected preferences must not enable an automatic import. */
export function deploymentTrustEnabled(): boolean {
  try {
    return window.localStorage.getItem(disabledKey) === null
  } catch {
    return false
  }
}

/** Persist this choice independently of the editable profile rules. */
export function setDeploymentTrustEnabled(enabled: boolean) {
  if (enabled) window.localStorage.removeItem(disabledKey)
  else window.localStorage.setItem(disabledKey, 'true')
}

/** Never apply deployment grants to metadata from a custom Drive endpoint. */
export function effectiveDeploymentTrust() {
  if (!defaults || !deploymentTrustEnabled()) return undefined
  const base = getGoogleDriveBaseUrl()
  return !base || base === 'https://www.googleapis.com' ? defaults : undefined
}
