import type { FeedConfig } from './pubsub'

const key = 'runme.agentFeed.lastVerifiedSource.v1'

/** A same-tab bookmark into IndexedDB, not a credential. Reload can read this
 * source but never pull, acknowledge or publish until Google issues a new grant. */
export interface CachedSource {
  context: string
  scope: string
  email: string
}

export const cacheContext = (settings: FeedConfig, driveHint: string | null) =>
  JSON.stringify([
    driveHint,
    settings.topic,
    settings.subscription,
    settings.subscriptionProject || '',
  ])

export function restoreSource(context: string): CachedSource | null {
  try {
    const source = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (
      source?.context === context &&
      /^[a-f0-9]{64}$/.test(source.scope) &&
      typeof source.email === 'string'
    )
      return source
  } catch {
    /* Storage is optional; never guess a scope from a tab URI. */
  }
  return null
}

export function rememberSource(source: CachedSource | null) {
  try {
    if (source) sessionStorage.setItem(key, JSON.stringify(source))
    else sessionStorage.removeItem(key)
  } catch {
    /* A blocked session store must not prevent a live connection. */
  }
}
