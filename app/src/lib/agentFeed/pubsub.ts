import type { FeedGrant } from './authorization'
import { isHumanHandle } from './identity'
import {
  type ConversationEvent,
  clientFor,
  projectEvent,
} from './conversations'

export interface FeedConfig {
  topic: string
  subscription: string
  subscriptionProject?: string
}
export interface FeedPost {
  id: string
  author: string
  time: string
  text: string
  attributes?: Record<string, string>
  payloadVersion?: 1
  requestId?: string
  replyAgent?: string
  event?: ConversationEvent
  parent?: string
  session?: string
  incident?: string
}
interface WireMessage {
  messageId: string
  publishTime: string
  data?: string
  attributes?: Record<string, string>
}

const RESOURCE =
  /^projects\/([a-z0-9][a-z0-9-]*)\/(topics|subscriptions)\/([A-Za-z][A-Za-z0-9_.~+%-]{2,254})$/
const PERSONAL_SUBSCRIPTION_SUFFIX = '/subscriptions/runme-${USER}'
const HISTORY_LIMIT = 100
const MAX_TEXT = 4000
export const CONFIG_KEY = 'runme.agentFeed.config.v1'

/** Validate literal resource names; encode segments so user input cannot change the API path. */
function resourcePath(value: string, kind: 'topics' | 'subscriptions') {
  const match = RESOURCE.exec(value)
  if (!match || match[2] !== kind || /^goog/i.test(match[3])) {
    throw new Error('Expected projects/PROJECT/' + kind + '/NAME.')
  }
  return value.split('/').map(encodeURIComponent).join('/')
}

/** A blank subscription is an intent to use the verified Google user's personal reader. */
export function validateConfig(config: FeedConfig): FeedConfig {
  const topic = config.topic.trim(),
    subscription = config.subscription.trim()
  resourcePath(topic, 'topics')
  if (subscription)
    resourcePath(
      subscription.endsWith(PERSONAL_SUBSCRIPTION_SUFFIX)
        ? subscription.replace('${USER}', 'user')
        : subscription,
      'subscriptions'
    )
  const subscriptionProject = config.subscriptionProject?.trim()
  if (subscriptionProject && !/^[a-z0-9][a-z0-9-]*$/.test(subscriptionProject))
    throw new Error('Expected a subscription project ID.')
  if (
    subscription &&
    subscriptionProject &&
    subscription.split('/')[1] !== subscriptionProject
  )
    throw new Error(
      'The pull subscription must be in the specified subscription project.'
    )
  return {
    topic,
    subscription,
    ...(subscriptionProject ? { subscriptionProject } : {}),
  }
}

// Refuse to start a Pub/Sub request too close to expiry. The tab uses the same deadline.
export const feedDeadline = (grant: FeedGrant) => grant.expiresAt - 5000
export class FeedAuthorizationExpired extends Error {
  constructor(message = 'Google authorization expired. Connect again.') {
    super(message)
  }
}

class PubSubError extends Error {
  constructor(
    readonly status: number,
    hint: string,
    readonly reason?: string
  ) {
    super('Pub/Sub returned ' + status + '. ' + hint)
  }
}

/** Only send bearer credentials to the fixed Google endpoint, never to a user-configured URL. */
async function request<T>(
  path: string,
  subscription: string,
  grant: FeedGrant,
  signal: AbortSignal,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST'
): Promise<T> {
  if (Date.now() >= feedDeadline(grant)) throw new FeedAuthorizationExpired()
  // User OAuth otherwise attributes Pub/Sub calls to the sign-in client project, which
  // need not enable Pub/Sub. Keep quota on the reader project, even for cross-project replies.
  const quotaProject = resourcePath(subscription, 'subscriptions').split('/')[1]
  const response = await fetch('https://pubsub.googleapis.com/v1/' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + grant.accessToken,
      'X-Goog-User-Project': quotaProject,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    redirect: 'error',
  })
  if (!response.ok) {
    if (response.status === 401)
      throw new FeedAuthorizationExpired(
        'Pub/Sub returned 401. Connect again to sign in.'
      )
    if (response.status === 403) {
      // Google ErrorInfo has a structured reason. Never display the raw body, which may echo inputs.
      const payload = await response.json().catch(() => null)
      const details: unknown = payload?.error?.details
      const reason = Array.isArray(details)
        ? (details.find(
            (d) =>
              d?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' &&
              typeof d.reason === 'string' &&
              /^[A-Z][A-Z_0-9]{0,79}$/.test(d.reason)
          )?.reason as string | undefined)
        : undefined
      const hint =
        reason === 'SERVICE_DISABLED'
          ? 'Check that pubsub.googleapis.com is enabled in the quota project.'
          : reason === 'USER_PROJECT_DENIED'
            ? 'Check serviceusage.services.use on the quota project.'
            : reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'
              ? 'Reconnect and grant the Pub/Sub OAuth scope.'
              : 'Check this account’s permission on the requested resource.'
      throw new PubSubError(
        403,
        `${method} ${decodeURIComponent(path)} as ${grant.email}; quota project ${quotaProject}. ${reason ? reason + ': ' : ''}${hint}`,
        reason
      )
    }
    throw new PubSubError(
      response.status,
      response.status === 404
        ? 'Check the topic and subscription names.'
        : 'Check your connection and try again.'
    )
  }
  return response.json()
}

interface SubscriptionMetadata {
  topic: string
  pushConfig?: { pushEndpoint?: string }
  bigqueryConfig?: unknown
  cloudStorageConfig?: unknown
  detached?: boolean
}

/** Only the personal name may be provisioned. Explicit custom subscriptions are never created or changed. */
export async function ensureFeedSubscription(
  settings: FeedConfig,
  grant: FeedGrant,
  signal: AbortSignal
): Promise<FeedConfig> {
  const { topic, subscription, subscriptionProject } = validateConfig(settings)
  const project = subscriptionProject || (subscription || topic).split('/')[1]
  const user = grant.email.split('@')[0].toLowerCase()
  const personal = 'projects/' + project + '/subscriptions/runme-' + user
  const config = {
    topic,
    subscription:
      !subscription || subscription.endsWith(PERSONAL_SUBSCRIPTION_SUFFIX)
        ? personal
        : subscription,
  }
  const path = resourcePath(config.subscription, 'subscriptions')
  const get = () =>
    request<SubscriptionMetadata>(path, config.subscription, grant, signal)
  let sub: SubscriptionMetadata
  try {
    sub = await get()
  } catch (e) {
    if (
      !(e instanceof PubSubError && e.status === 404) ||
      config.subscription !== personal
    )
      throw e
    signal.throwIfAborted()
    try {
      sub = await request<SubscriptionMetadata>(
        path,
        config.subscription,
        grant,
        signal,
        {
          topic,
          messageRetentionDuration: '86400s',
          expirationPolicy: { ttl: '86400s' },
        },
        'PUT'
      )
    } catch (createError) {
      if (
        createError instanceof PubSubError &&
        createError.status === 403 &&
        (!createError.reason || createError.reason === 'IAM_PERMISSION_DENIED')
      ) {
        throw new Error(
          'Cannot create ' +
            config.subscription +
            '. Creating a reader requires pubsub.subscriptions.create on the project and pubsub.topics.attachSubscription on the topic.'
        )
      }
      // Another tab can create this name after our GET. Read and validate the winner.
      if (!(createError instanceof PubSubError && createError.status === 409))
        throw createError
      sub = await get()
    }
  }
  if (sub.topic !== config.topic)
    throw new Error(
      'This subscription is not attached to the configured topic.'
    )
  if (
    sub.detached ||
    sub.pushConfig?.pushEndpoint ||
    sub.bigqueryConfig ||
    sub.cloudStorageConfig
  )
    throw new Error('Use an attached pull subscription dedicated to this feed.')
  return config
}

function field(value: unknown, limit = 300): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.slice(0, limit)
    : undefined
}

/** The data field is the message. Human-readable envelopes commonly wrap it
 * in payload/text/message; never use routing attributes as a substitute body. */
function messageBody(value: unknown, depth = 0): string {
  if (value == null || depth > 6) return ''
  if (typeof value !== 'object') return String(value).slice(0, MAX_TEXT)
  if (Array.isArray(value))
    return value
      .slice(0, 50)
      .map((v) => messageBody(v, depth + 1))
      .filter(Boolean)
      .join('\n\n')
      .slice(0, MAX_TEXT)
  const obj = value as Record<string, unknown>
  for (const key of [
    'payload',
    'text',
    'markdown',
    'message',
    'body',
    'content',
  ]) {
    if (Object.prototype.hasOwnProperty.call(obj, key))
      return messageBody(obj[key], depth + 1)
  }
  // An AISRE envelope without a payload (e.g. heartbeat) has no post text.
  if (obj.protocol === 'aisre-agent-v1') return ''
  return Object.entries(obj)
    .slice(0, 50)
    .map(([key, v]) => key + ': ' + messageBody(v, depth + 1))
    .join('\n\n')
    .slice(0, MAX_TEXT)
}

/** Old builds cached a JSON copy of the attributes for empty deliveries.
 * Project those records on read, without deleting data or changing selectors. */
export function cachedPost(post: FeedPost): FeedPost {
  if (post.payloadVersion === 1) return post
  let text = post.text
  if (
    post.attributes &&
    text === JSON.stringify(post.attributes).slice(0, MAX_TEXT)
  )
    text = ''
  else if (/^\s*[{[]/.test(text)) {
    try {
      text = messageBody(JSON.parse(text))
    } catch {
      /* Already plain Markdown. */
    }
  }
  return { ...post, text, payloadVersion: 1 }
}

/** Render unfamiliar payloads as plain text; no event, even a controller command, executes in Runme. */
export function decodePost(m: WireMessage): FeedPost {
  let text = ''
  try {
    // Decode a bounded preview even if an agent publishes a multi-megabyte payload.
    const base64 = m.data ?? ''
    const bytes = Uint8Array.from(atob(base64.slice(0, 262144)), (c) =>
      c.charCodeAt(0)
    )
    text = new TextDecoder().decode(bytes)
    if (base64.length > 262144) text += '…'
  } catch {
    text = '[Unreadable message data]'
  }
  let payload: unknown = text
  let event: Record<string, unknown> = {}
  try {
    const v = JSON.parse(text)
    payload = v
    if (v && typeof v === 'object' && !Array.isArray(v)) event = v
  } catch {
    /* Plain-text messages are valid. */
  }
  const a = m.attributes ?? {}
  const projected = projectEvent(a, event)
  return {
    ...(projected ? { event: projected } : {}),
    attributes: a,
    requestId: field(event.request_id),
    replyAgent: field(event.agent) ?? field(a.agent),
    id: m.messageId,
    time: m.publishTime,
    author:
      field(event.author) ??
      field(event.agent) ??
      field(a.author) ??
      field(a.sender) ??
      field(a.agent) ??
      field(event.session_id) ??
      'Unknown publisher',
    text: messageBody(payload),
    payloadVersion: 1,
    parent: field(event.reply_to) ?? field(a.reply_to),
    session: field(event.session_id),
    incident: field(event.incident_key),
  }
}

/** Bounded per-tab history is partitioned by principal and source; persist before acknowledging. */
export function historyKey(config: FeedConfig, email: string) {
  return (
    'runme.agentFeed.history.v1:' +
    JSON.stringify([email, config.topic, config.subscription])
  )
}

export function recordPosts(
  storage: Storage,
  key: string,
  additions: FeedPost[]
): FeedPost[] {
  const previous = JSON.parse(storage.getItem(key) ?? '[]') as FeedPost[]
  const byId = new Map(previous.map((p) => [p.id, p]))
  for (const post of additions) byId.set(post.id, post)
  const result = [...byId.values()]
    .sort(
      (a, b) =>
        Date.parse(b.time) - Date.parse(a.time) || b.id.localeCompare(a.id)
    )
    .slice(0, HISTORY_LIMIT)
  if (additions.length) storage.setItem(key, JSON.stringify(result))
  return result
}

export async function pullBatch(
  config: FeedConfig,
  grant: FeedGrant,
  signal: AbortSignal,
  record: (posts: FeedPost[]) => void | Promise<void>
) {
  const path = resourcePath(config.subscription, 'subscriptions')
  const { receivedMessages = [] } = await request<{
    receivedMessages?: { ackId: string; message: WireMessage }[]
  }>(path + ':pull', config.subscription, grant, signal, { maxMessages: 20 })
  signal.throwIfAborted()
  if (!receivedMessages.length) return
  if (receivedMessages.some((r) => !r.ackId || !r.message?.messageId))
    throw new Error('Incomplete delivery; no messages acknowledged.')
  await record(receivedMessages.map((r) => decodePost(r.message)))
  signal.throwIfAborted()
  await request(path + ':acknowledge', config.subscription, grant, signal, {
    ackIds: receivedMessages.map((r) => r.ackId),
  })
}

/** Distinct reply type: never copy an incoming command's type into an outbound reply. */
export async function publishReply(
  config: FeedConfig,
  grant: FeedGrant,
  parent: FeedPost,
  draft: string,
  signal: AbortSignal
): Promise<FeedPost> {
  const text = draft.trim()
  if (!text || text.length > MAX_TEXT)
    throw new Error('A reply must contain 1–4000 characters.')
  const event = {
    version: '1',
    type: 'feed.reply',
    author: grant.email,
    reply_to: parent.id,
    text,
    session_id: parent.session,
    incident_key: parent.incident,
  }
  const data = btoa(
    Array.from(new TextEncoder().encode(JSON.stringify(event)), (n) =>
      String.fromCharCode(n)
    ).join('')
  )
  const { messageIds } = await request<{ messageIds?: string[] }>(
    resourcePath(config.topic, 'topics') + ':publish',
    config.subscription,
    grant,
    signal,
    {
      messages: [
        { data, attributes: { type: 'feed.reply', reply_to: parent.id } },
      ],
    }
  )
  if (messageIds?.length !== 1 || !messageIds[0])
    throw new Error(
      'Publish was not confirmed. Check the feed before retrying.'
    )
  return {
    id: messageIds[0],
    author: grant.email,
    text,
    time: new Date().toISOString(),
    parent: parent.id,
    session: parent.session,
    incident: parent.incident,
  }
}

/** The adapter accepts only native text requests on its paired client route.
 * Use separate UUIDs for transport deduplication and RPC correlation. */
export async function publishPrompt(
  config: FeedConfig,
  grant: FeedGrant,
  executor: string,
  thread: string,
  text: string,
  rpc: string,
  signal: AbortSignal
) {
  const client = clientFor(config.topic, executor)
  if (!client || !text.trim() || text.length > 4000)
    throw new Error('Choose a writable address and enter 1–4000 characters.')
  const frame = thread
    ? {
        id: rpc,
        method: 'turn/start',
        params: {
          threadId: thread,
          input: [{ type: 'text', text: text.trim() }],
        },
      }
    : { id: rpc, method: 'thread/start', params: {} }
  const data = btoa(
    Array.from(new TextEncoder().encode(JSON.stringify(frame)), (c) =>
      String.fromCharCode(c)
    ).join('')
  )
  const { messageIds } = await request<{ messageIds?: string[] }>(
    resourcePath(config.topic, 'topics') + ':publish',
    config.subscription,
    grant,
    signal,
    {
      messages: [
        {
          data,
          orderingKey: client + '/' + executor,
          attributes: {
            protocol: 'codex-rpc-v1',
            sender_type: 'client',
            sender_id: client,
            recipient_type: 'app-server',
            recipient_id: executor,
            message_id: crypto.randomUUID(),
          },
        },
      ],
    }
  )
  if (messageIds?.length !== 1 || !messageIds[0])
    throw new Error('Publish not confirmed.')
  return messageIds[0]
}

/** A feed selector is never a destination. Only explicit, standalone @mentions
 * in the composed message become wake-up attributes. Do not match email addresses. */
export function mentionAttributes(text: string) {
  const attrs: Record<string, string> = {}
  for (const match of text.matchAll(/(?:^|[\s([{])@([^\s,;:!?()[\]{}]+)/g)) {
    const token = match[1]!.replace(/[.]+$/, '')
    const mention = token.includes('.') ? token.toLowerCase() : token
    if (
      !isHumanHandle(mention) &&
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$/.test(
        mention
      )
    )
      throw new Error('Invalid mention: @' + mention)
    attrs[mention.includes('/') ? 'mention.' + mention : 'mention/' + mention] =
      'true'
  }
  return attrs
}
/** Publish one named-agent event, not an app-server RPC. Google acceptance is
 * not evidence that any agent has received or answered the request. */
export async function publishAgentRequest(
  config: FeedConfig,
  grant: FeedGrant,
  text: string,
  signal: AbortSignal
) {
  const mentions = mentionAttributes(text)
  if (!text.trim() || text.length > MAX_TEXT)
    throw new Error('Enter a message of up to 4000 characters.')
  const body = {
    request_id: crypto.randomUUID(),
    // The adapter validates reply_to as a client name. Only author identifies
    // the person, and it always comes from this publish's verified grant.
    author: grant.email,
    reply_to: 'olympus-aisre-ui',
    text,
  }
  const data = btoa(
    Array.from(new TextEncoder().encode(JSON.stringify(body)), (c) =>
      String.fromCharCode(c)
    ).join('')
  )
  const { messageIds } = await request<{ messageIds?: string[] }>(
    resourcePath(config.topic, 'topics') + ':publish',
    config.subscription,
    grant,
    signal,
    {
      messages: [
        {
          data,
          attributes: {
            protocol: 'aisre-agent-v1',
            sender: body.reply_to,
            author: body.author,
            request_id: body.request_id,
            direction: 'request',
            'event.type/message': 'true',
            ...mentions,
          },
        },
      ],
    }
  )
  if (messageIds?.length !== 1 || !messageIds[0])
    throw new Error('Publish not confirmed. Check the feed before retrying.')
  return body.request_id
}
