import { useSyncExternalStore } from 'react'
import {
  connectFromFeedTab,
  subscribeFeedStatus,
  tabStatus,
} from '../../lib/agentFeed/controls'
import { showToast } from '../../lib/toast'

const presentation = {
  'signed-out': ['bg-red-500', 'Google signed out for feed. Click to connect.'],
  expired: [
    'bg-red-500',
    'Google feed authorization expired. Click to sign in again.',
  ],
  connecting: ['bg-blue-500', 'Connecting feed to Google…'],
  active: ['bg-green-500', 'Google connected. Feed is active.'],
  paused: ['bg-amber-500', 'Google connected. Feed is not listening.'],
} as const

/** This sits beside (not inside) the workspace tab trigger, like the notebook sync dot. */
export function FeedStatusIndicator() {
  const status = useSyncExternalStore(subscribeFeedStatus, tabStatus)
  const [color, label] = presentation[status]
  const canConnect = status === 'signed-out' || status === 'expired'
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-disabled={!canConnect}
      className="inline-flex h-5 w-5 items-center justify-center rounded-full"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        if (canConnect)
          void connectFromFeedTab().catch((error) =>
            showToast({ message: String(error), tone: 'error' })
          )
      }}
    >
      <span
        aria-hidden="true"
        className={'block h-2.5 w-2.5 rounded-full ' + color}
      />
    </button>
  )
}
