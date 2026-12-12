/** The address in the UI is a label, not a routing credential. Only known adapter
 * profiles can publish. Never learn a client identity or a route from message text. */
export const OLYMPUS_TOPIC =
  'projects/olympus-executor-prod-449501/topics/olympus-executor-events'
const ORCA = 'aisre-orca-codex'
export const UNATTRIBUTED = '~unattributed'
export const exeName = (id: string) =>
  id === ORCA ? 'orca' : id === UNATTRIBUTED ? 'Unknown executor' : id
export function clientFor(topic: string, executor: string) {
  return topic === OLYMPUS_TOPIC && executor === ORCA
    ? 'aisre-orca-client'
    : undefined
}

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {}
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const identifier = (v: unknown) =>
  typeof v === 'string' && /^[\w.:-]{1,240}$/.test(v) ? v : ''
const inputText = (v: unknown) =>
  Array.isArray(v)
    ? v
        .map(obj)
        .filter((x) => x.type === 'text')
        .map((x) => str(x.text))
        .join('\n')
        .slice(0, 16000)
    : ''
const slug = (v: unknown) =>
  str(v)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
export interface ConversationEvent {
  executor: string
  thread: string
  name?: string
  suggestion?: string
  kind: 'presence' | 'system' | 'chat'
  text: string
  author: string
  item?: string
  rpc?: string
  peer?: string
  response?: 'started' | 'error' | 'ok'
}
/** Project native app-server frames into safe, literal display data. Completed
 * items (not individual stream fragments or arbitrary tool output) are chat. */
export function projectEvent(
  attrs: Record<string, string>,
  raw: unknown,
  legacy = false
): ConversationEvent | undefined {
  const frame = obj(raw),
    p = obj(frame.params),
    result = obj(frame.result)
  const incoming =
    attrs.protocol === 'codex-rpc-v1' && attrs.recipient_type === 'app-server'
  const outgoing =
    attrs.protocol === 'codex-rpc-v1' && attrs.sender_type === 'app-server'
  const executor = incoming
    ? identifier(attrs.recipient_id)
    : outgoing
      ? identifier(attrs.sender_id)
      : ''
  const thread =
    identifier(p.threadId) ||
    identifier(obj(p.thread).id) ||
    identifier(obj(result.thread).id)
  if (!executor && !(legacy && thread)) return undefined
  const method = str(frame.method),
    item = obj(p.item)
  const e: ConversationEvent = {
    executor: executor || UNATTRIBUTED,
    thread,
    kind: 'system',
    author: 'System',
    text: method || 'RPC response',
  }
  if (incoming && attrs.sender_type === 'adapter-readiness')
    return { ...e, thread: '', kind: 'presence', text: 'Readiness heartbeat' }
  if (
    outgoing &&
    attrs.recipient_type === 'client' &&
    !method &&
    frame.id != null
  ) {
    e.rpc = String(frame.id)
    e.peer = identifier(attrs.recipient_id)
    e.response = frame.error
      ? 'error'
      : identifier(obj(result.thread).id)
        ? 'started'
        : frame.result
          ? 'ok'
          : undefined
    e.text = frame.error
      ? (
          'Executor error: ' +
          (str(obj(frame.error).message) || 'request rejected')
        ).slice(0, 500)
      : 'RPC response'
  }
  e.name =
    slug(p.threadName || obj(p.thread).name || obj(result.thread).name) ||
    undefined
  if (method === 'turn/start' && thread) {
    const prompt = inputText(p.input)
    e.suggestion = slug(prompt.split(/\s+/).slice(0, 5).join(' '))
    e.text = 'Turn requested' + (prompt ? ': ' + prompt : '')
  }
  if (
    (method === 'item/completed' || method === 'item/started') &&
    thread &&
    (outgoing || legacy)
  ) {
    const text =
      item.type === 'agentMessage'
        ? str(item.text)
        : item.type === 'userMessage'
          ? inputText(item.content)
          : ''
    if (text.trim()) {
      e.kind = 'chat'
      e.text = text.slice(0, 16000)
      e.author = item.type === 'agentMessage' ? 'Assistant' : 'User'
      e.item = identifier(item.id) || undefined
      if (e.author === 'User')
        e.suggestion = slug(text.split(/\s+/).slice(0, 5).join(' '))
    }
  }
  return e
}

export interface Conversation {
  uri: string
  scope: string
  executor: string
  thread: string
  alias: string
  localAlias?: string
  named: boolean
  updated: string
  unread: number
}
export const rootUri = 'app://agent-feed'
export const settingsUri = rootUri + '/settings'
export const settingsTitle = 'Settings & Configuration'
export const threadUri = (scope: string, executor: string, thread: string) =>
  rootUri + '/' + [scope, executor, thread].map(encodeURIComponent).join('/')
export const isThreadUri = (uri: string | null | undefined) =>
  !!uri && /^app:\/\/agent-feed\/[^/]+\/[^/]+\/[^/]+$/.test(uri)
export const isSavedFeedUri = (uri: string | null | undefined) =>
  !!uri && /^app:\/\/agent-feed\/views\/[a-z0-9-]+$/.test(uri)
/** Settings, saved feeds and legacy threads are workspace documents. */
export const isAgentDocumentUri = (uri: string | null | undefined) =>
  uri === settingsUri || isSavedFeedUri(uri) || isThreadUri(uri)
export function address(row: Conversation, directory: Conversation[]) {
  const alias = row.localAlias || row.alias || row.thread
  const unique = !directory.some(
    (r) =>
      r.uri !== row.uri &&
      r.executor === row.executor &&
      (r.thread === alias || (r.localAlias || r.alias) === alias)
  )
  return (
    '@' +
    exeName(row.executor) +
    (row.thread ? '/' + (unique ? alias : row.thread) : '')
  )
}
/** Reject guessing: both thread and executor aliases must resolve unambiguously. */
export function resolveAddress(value: string, directory: Conversation[]) {
  const matches = directory.filter(
    (r) =>
      address(r, directory) === value ||
      '@' + r.executor + (r.thread ? '/' + r.thread : '') === value
  )
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? 'Ambiguous address. Use the executor and thread IDs.'
        : 'Choose a discovered executor or conversation.'
    )
  return matches[0]!
}
