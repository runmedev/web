import { tourUiController } from '../tourUiController'
import { showWorkspaceDocument } from '../workspaceDocuments/workspaceDocumentController'
import { isSavedFeedUri, settingsTitle, settingsUri } from './conversations'
import { getFeedDefaults } from './defaults'
import type { SavedFeed } from './savedFeeds'
import {
  CONFIG_KEY,
  type FeedConfig,
  type FeedPost,
  validateConfig,
} from './pubsub'

export type FeedView = 'settings' | 'feed'
export type FeedStatus =
  | 'signed-out'
  | 'expired'
  | 'connecting'
  | 'active'
  | 'paused'
type Reader = {
  status: FeedStatus
  settingsVisible: boolean
  selected: boolean
  active: boolean
  uri: string
  scope?: string
  personal: SavedFeed[]
  prepareNamed: (uri: string, text: string) => void
  prepare: (uri: string, to: string, text: string) => void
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
const changes = new EventTarget()

/** Shared settings hold only resource names. The last verified source and
 * personal views stay tab-local, and the grant stays in the React reader. */
export function readStoredFeedSettings(): FeedConfig | null {
  try {
    return validateConfig(
      JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null')
    )
  } catch {
    return null
  }
}

export const readFeedSettings = () =>
  readStoredFeedSettings() ?? getFeedDefaults()

// All settings entry points focus the same regular workspace document.
export function openFeedSettings() {
  showWorkspaceDocument(settingsUri, { title: settingsTitle })
}

/** React publishes the committed view and the same actions as the controls after each render. */
export function bindFeedReader(next: Reader) {
  reader = next
  changes.dispatchEvent(new Event('render'))
  return () => {
    if (reader === next) {
      reader = undefined
      // Layout effects immediately rebind on an update. Only broadcast a
      // disconnect if the host actually unmounted.
      queueMicrotask(() => {
        if (!reader) changes.dispatchEvent(new Event('render'))
      })
    }
  }
}

// All tab badges observe one reader, not one OAuth client or timer per tab.
export const tabStatus = (): FeedStatus => reader?.status ?? 'signed-out'
/** Use the same account-bound selectors as the mounted sidebar. */
export const personalViews = () => reader?.personal ?? []
export function subscribeFeedStatus(fn: () => void) {
  changes.addEventListener('render', fn)
  return () => changes.removeEventListener('render', fn)
}
export async function connectFromFeedTab() {
  if (!reader || !reader.settings.topic) return openFeedSettings()
  await reader.connect()
}
export function cachedFeedScope() {
  if (!reader?.scope) throw new Error('No verified feed history for this tab.')
  return reader.scope
}

export function getFeedStatus(includeMessages = false) {
  return {
    status: tabStatus(),
    config: reader?.settings ?? readFeedSettings(),
    view: reader?.settingsVisible
      ? 'settings'
      : reader?.selected
        ? 'feed'
        : reader?.uri
          ? isSavedFeedUri(reader.uri)
            ? 'feed'
            : 'conversation'
          : null,
    directoryVisible: !!reader?.selected,
    settingsVisible: !!reader?.settingsVisible,
    feedUri: isSavedFeedUri(reader?.uri) ? reader?.uri : null,
    conversationUri: (!isSavedFeedUri(reader?.uri) && reader?.uri) || null,
    connected: reader?.connected ?? null,
    listening: !!reader?.listening,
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
  if (view === 'settings') openFeedSettings()
  else tourUiController.setActivePanel('agent-feed')
  const visible = () =>
    view === 'settings' ? reader?.settingsVisible : reader?.selected
  if (!visible()) {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        changes.removeEventListener('render', onRender)
        clearTimeout(timer)
      }
      const onRender = () => {
        if (visible()) {
          done()
          resolve()
        }
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error('Requested feed view did not open.'))
      }, 10000)
      changes.addEventListener('render', onRender)
      onRender()
    })
  }
  return { ...getFeedStatus(), view }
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
