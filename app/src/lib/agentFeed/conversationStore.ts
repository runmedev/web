import Dexie, { type Table } from 'dexie'
import { registerReleaseDatabase } from '../../releases/databases'

import { type Conversation, projectEvent, threadUri } from './conversations'
import {
  type FeedConfig,
  type FeedPost,
  cachedPost,
  historyKey,
} from './pubsub'
import { type FeedSender, postSender } from './savedFeeds'

export interface Entry {
  sender?: FeedSender
  key: string
  bucket: string
  group: string
  id: string
  time: string
  author: string
  text: string
  system: boolean
}
class ConversationDB extends Dexie {
  directory!: Table<Conversation, string>
  entries!: Table<Entry, string>
  deliveries!: Table<
    FeedPost & { scope: string; sortTime: string },
    [string, string]
  >
  constructor() {
    super('runme-agent-conversations-v1')
    registerReleaseDatabase(this)
    this.version(1).stores({
      directory: 'uri,scope',
      entries: 'key,bucket,[group+time]',
    })
    this.version(2).stores({ deliveries: '[scope+id],[scope+sortTime+id]' })
  }
}
const db = new ConversationDB()
export const listDirectory = (scope: string) =>
  db.directory.where({ scope }).toArray()
// Pub/Sub uses UTC RFC 3339 with variable fractional precision. Removing the
// terminal Z puts a whole second before its fractions, without losing nanoseconds.
const timeKey = (time: string) => time.replace(/Z$/, '')
export const readEntries = async (bucket: string, system = false) =>
  (await db.entries.where({ bucket }).toArray())
    .filter((e) => system || !e.system)
    .sort(
      (a, b) =>
        timeKey(a.time).localeCompare(timeKey(b.time)) ||
        a.id.localeCompare(b.id)
    )
export const markRead = (uri: string) => db.directory.update(uri, { unread: 0 })
export const diagnosticsUri = (scope: string) => threadUri(scope, '', '')
/** Scope keys are opaque in restored workspace tab URIs; never store an OAuth grant. */
export async function sourceScope(config: FeedConfig, email: string) {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(historyKey(config, email))
  )
  return Array.from(new Uint8Array(hash), (v) =>
    v.toString(16).padStart(2, '0')
  ).join('')
}
const WINDOW = 500
const recent = (scope: string) =>
  db.deliveries
    .where('[scope+sortTime+id]')
    .between(
      [scope, Dexie.minKey, Dexie.minKey],
      [scope, Dexie.maxKey, Dexie.maxKey]
    )
    .reverse()
/** One bounded, newest-first delivery window per verified account/topic/subscription.
 * Overlapping selectors read the same events, including events received before a view was created. */
export const readDeliveries = async (scope: string) =>
  (await recent(scope).limit(WINDOW).toArray()).map(cachedPost)
/** Commit directory, transcript and bounded diagnostics atomically BEFORE the pull is acked.
 * Stable native item IDs fold start/completion and redeliveries into a single chat row. */
export async function ingest(
  scope: string,
  posts: FeedPost[],
  active: string | null
) {
  await db.transaction(
    'rw',
    db.directory,
    db.entries,
    db.deliveries,
    async () => {
      const groups = new Set<string>()
      for (const post of posts) {
        // Historical projections have no wire attributes. Do not guess labels on migration.
        if (post.attributes)
          await db.deliveries.put({
            ...post,
            scope,
            sortTime: timeKey(post.time),
          })
        const e = post.event
        const bucket = e?.thread
          ? threadUri(scope, e.executor, e.thread)
          : diagnosticsUri(scope)
        const system = e?.kind !== 'chat',
          id = e?.item && !system ? 'item:' + e.item : post.id
        const group = JSON.stringify([bucket, system]),
          key = JSON.stringify([group, id])
        const existing = await db.entries.get(key)
        if (e) {
          for (const thread of e.thread ? ['', e.thread] : ['']) {
            const uri = threadUri(scope, e.executor, thread),
              row = await db.directory.get(uri)
            const changed = thread && !system && !existing
            const label = thread
              ? e.name ||
                (!row?.named &&
                  ((row?.alias !== thread && row?.alias) || e.suggestion)) ||
                row?.alias ||
                thread
              : ''
            await db.directory.put({
              uri,
              scope,
              executor: e.executor,
              thread,
              alias: label,
              localAlias: row?.localAlias,
              named: !!(row?.named || e.name),
              updated: row && row.updated > post.time ? row.updated : post.time,
              unread: (row?.unread ?? 0) + (changed && uri !== active ? 1 : 0),
            })
          }
        }
        if (e?.kind === 'presence') continue // executor discovery, not one row per heartbeat
        groups.add(group)
        await db.entries.put({
          key,
          bucket,
          group,
          id,
          time: existing?.time ?? post.time,
          author: e?.author ?? post.author,
          sender: postSender(post.attributes),
          text: e?.text ?? post.text,
          system,
        })
      }
      const expired = await recent(scope).offset(WINDOW).primaryKeys()
      if (expired.length) await db.deliveries.bulkDelete(expired)
      for (const group of groups) {
        const old = await db.entries
          .where('[group+time]')
          .between([group, Dexie.minKey], [group, Dexie.maxKey])
          .reverse()
          .offset(100)
          .primaryKeys()
        if (old.length) await db.entries.bulkDelete(old)
      }
    }
  )
}
/** Older clients retained message text but not envelope routing. Preserve known thread IDs
 * under a read-only Unknown executor, never infer an outbound route from neighboring posts. */
export async function migrateHistory(
  config: FeedConfig,
  email: string,
  scope: string
) {
  const key = historyKey(config, email)
  let previous: unknown
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw || sessionStorage.getItem(key + ':migrated')) return
    previous = JSON.parse(raw)
  } catch {
    return
  }
  if (!Array.isArray(previous)) return
  const posts = previous
    .slice(0, 100)
    .filter(
      (p): p is FeedPost =>
        p &&
        typeof p.id === 'string' &&
        typeof p.time === 'string' &&
        typeof p.text === 'string'
    )
    .reverse()
  for (const post of posts) {
    try {
      const body = JSON.parse(post.text)
      post.event =
        body?.sender_type === 'adapter-readiness'
          ? projectEvent(body, {})
          : projectEvent({}, body, true)
    } catch {
      /* Plain text remains in Unassigned events. */
    }
  }
  await ingest(scope, posts, null)
  try {
    sessionStorage.setItem(key + ':migrated', '1')
  } catch {
    // Only the migration marker is optional. IndexedDB failures must propagate.
  }
}

/** Nicknames are local to this verified source; renaming never sends an RPC or changes a tab's URI. */
export async function nameConversation(row: Conversation, value: string) {
  const name = value.trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,59}$/.test(name))
    throw new Error('Use 1–60 letters, numbers, dots, underscores or hyphens.')
  await db.transaction('rw', db.directory, async () => {
    const rows = await listDirectory(row.scope)
    if (
      rows.some(
        (r) =>
          r.uri !== row.uri &&
          r.executor === row.executor &&
          (r.thread === name || (r.localAlias || r.alias) === name)
      )
    )
      throw new Error('That name is already used by another thread.')
    if (!(await db.directory.update(row.uri, { localAlias: name })))
      throw new Error('Thread no longer exists.')
  })
}
