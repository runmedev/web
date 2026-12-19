import { useState, useSyncExternalStore } from 'react'
import type { CodeOperationRegistry } from '../../lib/runtime/codeOperationRegistry'

type History = Pick<
  CodeOperationRegistry,
  'subscribeHistory' | 'getHistoryIssue' | 'checkHistory'
>

/** Keep feedback separate from tool registration. A storage failure must not
 * replace the active WebMCP handlers or interrupt a command in progress. */
export function OperationHistoryWarning({ registry }: { registry: History }) {
  const issue = useSyncExternalStore(
    registry.subscribeHistory,
    registry.getHistoryIssue,
    registry.getHistoryIssue
  )
  if (!issue) return null
  return (
    <RecoveryActions
      key={issue.stage + issue.errorName}
      registry={registry}
      reservationFailed={issue.stage === 'reserve'}
    />
  )
}

/** Checking is read-only. A refresh must pass the launcher's normal checks
 * for pending edits, active commands and drafts. Neither action replays code. */
function RecoveryActions({
  registry,
  reservationFailed,
}: {
  registry: History
  reservationFailed: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const reload = window.runmeVersions?.reloadTab
  async function recover(refresh: boolean) {
    setBusy(true)
    setMessage('')
    try {
      if (refresh) {
        await reload?.()
      } else if (!(await registry.checkHistory())) {
        setMessage('Runme still cannot read saved requests.')
      } else if (reservationFailed) {
        setMessage(
          'Runme can read history again. Saving a new request is still unverified.'
        )
      }
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : 'Keep this tab open and save your work.'
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside
      id="runme-operation-history-warning"
      role="alert"
      className="fixed bottom-4 right-4 z-50 max-w-sm rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-slate-900 shadow-lg"
    >
      <p className="font-semibold">
        {reservationFailed
          ? 'Runme couldn’t check or save a command'
          : 'Runme couldn’t verify command history'}
      </p>
      <p className="mt-1">
        Commands rejected with IDEMPOTENCY_UNAVAILABLE didn’t start. An earlier
        attempt may have run. Check the result before retrying with the same
        key.
      </p>
      {message && <p className="mt-2">{message}</p>}
      <button
        type="button"
        disabled={busy}
        className="mr-2 mt-3 rounded border border-amber-600 px-3 py-1 font-semibold disabled:opacity-50"
        onClick={() => void recover(false)}
      >
        Check again
      </button>
      {reload && (
        <button
          type="button"
          disabled={busy}
          className="mt-3 rounded border border-amber-600 px-3 py-1 disabled:opacity-50"
          onClick={() => void recover(true)}
        >
          Refresh Runme
        </button>
      )}
    </aside>
  )
}
