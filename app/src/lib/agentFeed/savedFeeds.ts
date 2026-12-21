import { useSyncExternalStore } from 'react'

import { rootUri } from './conversations'
import { humanAuthor, humanHandle } from './identity'
import { compileSelector } from './selectors'

export interface SavedFeed {
  id: string
  name: string
  selector: string
}
const defaults: SavedFeed[] = [
  { id: 'aisre', name: 'AISRE activity', selector: 'protocol=aisre-agent-v1' },
  { id: 'alerts', name: 'Alerts', selector: 'event.type/alert=true' },
  { id: 'broadcasts', name: 'Broadcasts', selector: 'mention/all=true' },
]
const prefix = 'runme.agentFeed.view.v1:'
const customId = /^[a-f0-9-]{36}$/
const personalNames = { 'my-posts': 'My Posts', mentions: 'Mentions' }
const changes = new EventTarget()
const compare = (a: SavedFeed, b: SavedFeed) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
export const feedUri = (id: string) => rootUri + '/views/' + id

/** These views belong to the tab's verified source. Never persist their
 * resolved selectors in the shared list of custom feeds. */
export function personalFeeds(email?: string): SavedFeed[] {
  if (!email) return []
  const handle = humanHandle(email)
  const views = [
    {
      id: 'my-posts',
      name: personalNames['my-posts'],
      selector: 'author=' + JSON.stringify(email),
    },
  ]
  if (handle)
    views.unshift({
      id: 'mentions',
      name: personalNames.mentions,
      selector: 'mention/' + handle + '=true',
    })
  return views
}

/** One key per custom view: adding a feed in another window cannot overwrite this one's feeds. */
export function listFeeds(): SavedFeed[] {
  const result = [...defaults]
  // This reader is mounted even in notebook-only sessions. Browser privacy
  // settings can throw a SecurityError on access to localStorage itself.
  let keys: string[]
  try {
    keys = Object.keys(localStorage)
  } catch {
    return result.sort(compare)
  }
  for (const key of keys) {
    if (!key?.startsWith(prefix)) continue
    try {
      const id = key.slice(prefix.length)
      const { name, selector } = JSON.parse(localStorage.getItem(key)!)
      if (
        !customId.test(id) ||
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > 80
      )
        continue
      compileSelector(selector)
      result.push({ id, name, selector })
    } catch {
      /* Ignore only the invalid record. */
    }
  }
  return result.sort(compare)
}
export function saveFeed(name: string, selector: string, existingId?: string) {
  if (
    existingId !== undefined &&
    (!localStorage.getItem(prefix + existingId) || !customId.test(existingId))
  )
    throw new Error('Choose a custom feed to edit.')
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80)
    throw new Error('Give the feed a name (up to 80 characters).')
  compileSelector(selector)
  const normalized = name.trim().toLowerCase()
  if (
    Object.values(personalNames).some((n) => n.toLowerCase() === normalized) ||
    listFeeds().some(
      (f) => f.id !== existingId && f.name.toLowerCase() === normalized
    )
  )
    throw new Error('A feed already has that name.')
  const feed = {
    id: existingId ?? crypto.randomUUID(),
    name: name.trim(),
    selector: selector.trim(),
  }
  localStorage.setItem(prefix + feed.id, JSON.stringify(feed))
  snapshot = undefined
  changes.dispatchEvent(new Event('change'))
  return feed
}
export type FeedSender = { key: string; value: string }

/** Only envelope attributes can back a saved selector; a display name in the body cannot. */
export function postSender(
  attrs?: Record<string, string>
): FeedSender | undefined {
  const author = humanAuthor(attrs)
  if (author) return { key: 'author', value: author }
  for (const key of ['sender', 'agent', 'author', 'sender_id']) {
    const value = attrs?.[key]
    if (value?.trim() && JSON.stringify(value).length + key.length + 1 <= 2048)
      return { key, value }
  }
}

/** Idempotent even if the user already has a manually named feed for this selector. */
export function saveSenderFeed({ key, value }: FeedSender) {
  const selector =
    key +
    '=' +
    (/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/.test(value)
      ? value
      : JSON.stringify(value))
  const feeds = listFeeds()
  const same = feeds.find((f) => f.selector === selector)
  if (same) return same
  const base = ('From ' + value).slice(0, 72)
  let name = base
  for (
    let n = 2;
    feeds.some((f) => f.name.toLowerCase() === name.toLowerCase());
    n++
  )
    name = base + ' (' + n + ')'
  return saveFeed(name, selector)
}
export const isCustomFeed = (feed: SavedFeed) => customId.test(feed.id)
export const isPersonalFeedUri = (uri: string) =>
  Object.keys(personalNames).some((id) => feedUri(id) === uri)
export function requireFeed(id: unknown, personal: SavedFeed[] = []) {
  const feed =
    personal.find((f) => f.id === id) ?? listFeeds().find((f) => f.id === id)
  if (!feed) throw new Error('Saved feed not found.')
  return feed
}
// The mounted host renders on every incoming batch and draft keystroke.
// Refresh the stable React snapshot on definition changes, not on those renders.
let snapshot: SavedFeed[] | undefined
const getSnapshot = () => (snapshot ??= listFeeds())
function subscribe(fn: () => void) {
  const changed = () => {
    snapshot = undefined
    fn()
  }
  const storage = (e: StorageEvent) => {
    if (!e.key || e.key.startsWith(prefix)) changed()
  }
  changes.addEventListener('change', changed)
  window.addEventListener('storage', storage)
  changed() // catch updates while the sidebar host was unmounted
  return () => {
    changes.removeEventListener('change', changed)
    window.removeEventListener('storage', storage)
  }
}
export const useSavedFeeds = () => useSyncExternalStore(subscribe, getSnapshot)
