import { Cog6ToothIcon } from '@heroicons/react/24/outline'
import { openFeedSettings } from '../../lib/agentFeed/controls'

/** Same sidebar header action before and after connecting a reader. */
export function FeedSettingsButton() {
  return (
    <button
      type="button"
      aria-label="Open agent feed settings"
      title="Settings & Configuration"
      className="shrink-0 rounded-nb-sm p-1.5 text-nb-text-muted hover:bg-nb-surface-2 focus-visible:outline"
      onClick={openFeedSettings}
    >
      <Cog6ToothIcon aria-hidden="true" className="h-5 w-5" />
    </button>
  )
}
