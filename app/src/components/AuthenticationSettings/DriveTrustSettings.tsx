import { useState } from 'react'
import {
  deploymentNotebookTrust,
  deploymentTrustEnabled,
  setDeploymentTrustEnabled,
} from '../../lib/deploymentNotebookTrust'
import { driveLinkCoordinator } from '../../lib/driveLinkCoordinator'
import {
  loadProfileNotebookPolicy,
  desktopNotebookTrust,
  saveProfileNotebookPolicy,
} from '../../lib/sharedNotebookTrust'

const labels = {
  sharedDriveIds: 'Trusted Shared Drive IDs',
  folderIds: 'Trusted folder IDs (including descendants)',
  ownerEmails: 'Trusted owner emails',
  ownerDomains: 'Trusted owner domains (exact match)',
}
type Key = keyof typeof labels
const keys = Object.keys(labels) as Key[]
function readFields() {
  const policy = loadProfileNotebookPolicy()
  return {
    sharedDriveIds: policy.sharedDriveIds.join('\n'),
    folderIds: policy.folderIds.join('\n'),
    ownerEmails: policy.ownerEmails.join('\n'),
    ownerDomains: policy.ownerDomains.join('\n'),
  }
}

export function DriveTrustSettings() {
  const [fields, setFields] = useState(readFields)
  const [managed] = useState(desktopNotebookTrust)
  const defaults = deploymentNotebookTrust()
  const [enabled, setEnabled] = useState(deploymentTrustEnabled)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  // Apply immediately without saving (or discarding) any pending profile edits.
  const toggleDefaults = async (checked: boolean) => {
    setNotice('')
    setError('')
    try {
      setDeploymentTrustEnabled(checked)
      setEnabled(checked)
      await driveLinkCoordinator.recheckTrust()
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Could not update notebook trust.'
      )
    }
  }
  const save = async () => {
    setNotice('')
    setError('')
    const values = (key: Key) => fields[key].split(/[\s,]+/).filter(Boolean)
    try {
      saveProfileNotebookPolicy({
        sharedDriveIds: values('sharedDriveIds'),
        folderIds: values('folderIds'),
        ownerEmails: values('ownerEmails'),
        ownerDomains: values('ownerDomains'),
      })
      setFields(readFields())
      setNotice('Notebook trust rules saved.')
      await driveLinkCoordinator.recheckTrust()
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Could not save or recheck notebook trust.'
      )
    }
  }
  return (
    <section className="border-b border-nb-border px-4 py-4 space-y-2">
      <h3 className="text-sm font-semibold text-nb-text">Notebook trust</h3>
      <p className="text-xs text-nb-text-muted">
        Matching any one rule lets Runme import a notebook without individual
        review. Folder rules include nested files. An owner domain trusts every
        owner in that exact domain, not subdomains. These rules do not grant
        Drive access.
      </p>
      {defaults && (
        <fieldset className="space-y-1 rounded-nb-sm border border-nb-border p-2 text-xs">
          <label className="flex items-center gap-2 font-semibold">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => void toggleDefaults(e.target.checked)}
            />
            Use deployment trust defaults
          </label>
          {defaults.ownerDomains.length > 0 && (
            <p className="break-all">
              Owner domains: {defaults.ownerDomains.join(', ')}
            </p>
          )}
          {defaults.folderIds.length > 0 && (
            <p className="break-all">
              Folder IDs: {defaults.folderIds.join(', ')}
            </p>
          )}
          <p className="text-nb-text-muted">
            Applies immediately in this browser. Personal and sidecar rules
            still apply.
          </p>
        </fieldset>
      )}
      {keys.map((key) => (
        <div key={key}>
          <label className="block text-xs font-semibold text-nb-text-muted">
            {labels[key]}
            <textarea
              className="mt-1 w-full rounded-nb-sm border border-nb-border p-2 font-mono"
              rows={2}
              placeholder="One per line"
              value={fields[key]}
              onChange={(e) => {
                setFields({ ...fields, [key]: e.target.value })
                setNotice('')
                setError('')
              }}
            />
          </label>
          {managed[key].length > 0 && (
            <p className="break-all text-xs">
              Sidecar (read-only): {managed[key].join(', ')}
            </p>
          )}
        </div>
      ))}
      <button
        type="button"
        className="rounded-nb-sm border border-nb-border px-3 py-2 text-sm font-medium"
        onClick={() => void save()}
      >
        Save trust rules
      </button>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
