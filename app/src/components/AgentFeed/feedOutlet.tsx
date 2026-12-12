import { useRef, useLayoutEffect, useSyncExternalStore } from 'react'
import { rootUri } from '../../lib/agentFeed/conversations'
type Outlet = { node: HTMLElement; uri: string }
let active: Outlet | null = null
const events = new EventTarget()
const listen = (fn: () => void) => {
  events.addEventListener('change', fn)
  return () => events.removeEventListener('change', fn)
}
export const useFeedOutlet = () =>
  useSyncExternalStore(
    listen,
    () => active,
    () => null
  )
/** The workspace force-mounts every tab. Register ONLY the selected slot, so one
 * account-scoped reader can render into any tab without duplicating pulls or grants. */
export function AgentFeedTab({
  selected,
  uri = rootUri,
}: {
  selected: boolean
  uri?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!selected || !ref.current) return
    const slot = { node: ref.current, uri }
    active = slot
    events.dispatchEvent(new Event('change'))
    return () => {
      if (active === slot) {
        active = null
        events.dispatchEvent(new Event('change'))
      }
    }
  }, [selected, uri])
  return <div ref={ref} data-feed-uri={uri} className="h-full min-h-0" />
}
