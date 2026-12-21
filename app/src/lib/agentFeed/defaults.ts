import { useSyncExternalStore } from 'react'

import { type FeedConfig, validateConfig } from './pubsub'

// Bundled releases may supply a public bootstrap default until their gateway
// config rolls out. Other Runme deployments have no implicit Olympus settings.
function buildDefaults(): FeedConfig {
  try {
    return validateConfig({
      topic: import.meta.env.VITE_RUNME_FEED_TOPIC ?? '',
      subscription: import.meta.env.VITE_RUNME_FEED_SUBSCRIPTION ?? '',
    })
  } catch {
    return { topic: '', subscription: '' }
  }
}
let defaults = buildDefaults()
const changes = new EventTarget()
export const getFeedDefaults = () => defaults
export function applyFeedDefaults(config?: FeedConfig) {
  defaults = config ? validateConfig(config) : buildDefaults()
  changes.dispatchEvent(new Event('change'))
}
function subscribe(callback: () => void) {
  changes.addEventListener('change', callback)
  return () => changes.removeEventListener('change', callback)
}
export const useFeedDefaults = () =>
  useSyncExternalStore(subscribe, getFeedDefaults)
