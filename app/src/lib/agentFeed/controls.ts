import { showWorkspaceDocument } from '../workspaceDocuments/workspaceDocumentController'
import { AGENT_FEED_DOCUMENT_URI } from '../workspaceDocuments/workspaceDocumentTypes'
import {
  CONFIG_KEY,
  type FeedConfig,
  type FeedPost,
  validateConfig,
} from './pubsub'

export type FeedView = 'settings' | 'feed'
type Reader = {
  view: FeedView
  selected: boolean
  active: boolean
  uri: string
  scope?: string
  prepare: (to: string, text: string) => void
  settings: FeedConfig
  connected: FeedConfig | null
  listening: boolean
  error: string
  posts: FeedPost[]
  configure: (settings: FeedConfig) => void
  connect: () => Promise<FeedConfig>
  disconnect: () => void
}
let reader: Reader | undefined
let setView: ((view: FeedView) => void) | undefined
const changes = new EventTarget()

/** Only resource names survive reload. The grant, pending reply and OAuth identity never cross this bridge. */
export function readFeedSettings(): FeedConfig {
  try {
    return validateConfig(
      JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null')
    )
  } catch {
    return { topic: '', subscription: '' }
  }
}

/** The workspace provider owns navigation even when no reader tab is mounted. */
export function bindFeedNavigation(set: (view: FeedView) => void) {
  setView = set
  return () => {
    if (setView === set) setView = undefined
  }
}

/** React publishes the committed view and the same actions as the controls after each render. */
export function bindFeedReader(next: Reader) {
  reader = next
  changes.dispatchEvent(new Event('render'))
  return () => {
    if (reader === next) reader = undefined
  }
}

export function getFeedStatus(includeMessages = false) {
  return {
    config: reader?.settings ?? readFeedSettings(),
    view: reader?.selected
      ? reader.view
      : reader?.active
        ? 'conversation'
        : null,
    connected: reader?.connected ?? null,
    listening: !!(
      reader?.connected &&
      reader.active &&
      reader.view === 'feed' &&
      reader.listening
    ),
    error: reader?.error || null,
    ...(includeMessages ? { messages: reader?.posts ?? [] } : {}),
  }
}

/** Persist configuration without opening the reader, authorizing Google or touching Pub/Sub. */
export function configureFeed(config: FeedConfig) {
  const valid = validateConfig(config)
  if (reader) reader.configure(valid)
  else localStorage.setItem(CONFIG_KEY, JSON.stringify(valid))
  return valid
}

/** Resolve only after React displays the requested workspace view, not just after dispatch. */
export async function showFeed(view: FeedView) {
  if (!setView) throw new Error('Feed workspace is not ready.')
  setView(view)
  showWorkspaceDocument(AGENT_FEED_DOCUMENT_URI, { title: 'Agent feed' })
  if (!reader?.selected || reader.view !== view) {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        changes.removeEventListener('render', onRender)
        clearTimeout(timer)
      }
      const onRender = () => {
        if (reader?.selected && reader.view === view) {
          done()
          resolve()
        }
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error('Feed workspace did not open.'))
      }, 10000)
      changes.addEventListener('render', onRender)
    })
  }
  return getFeedStatus()
}

/** Reuse the mounted reader; never start a separate pull loop from a tool. */
export function activeFeedReader() {
  if (!reader?.active) throw new Error('Show the feed or its settings first.')
  return reader
}

/** Wait for a regular conversation tab to mount before preparing a draft in it. */
export async function focusConversation(uri: string, title: string) {
  showWorkspaceDocument(uri, { title })
  if (reader?.uri !== uri)
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        changes.removeEventListener('render', check)
      }
      const check = () => {
        if (reader?.uri === uri) {
          cleanup()
          resolve()
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('Conversation did not open.'))
      }, 10000)
      changes.addEventListener('render', check)
      check()
    })
}

export function connectedFeedReader() {
  if (!reader?.scope || !reader.connected)
    throw new Error('Connect the dedicated reader first.')
  return reader
}
