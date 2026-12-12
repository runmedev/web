import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  PencilSquareIcon,
  PlusIcon,
  RssIcon,
} from '@heroicons/react/24/outline'
import {
  saveFeed,
  isCustomFeed,
  feedUri,
  type SavedFeed,
} from '../../lib/agentFeed/savedFeeds'
import { readDeliveries } from '../../lib/agentFeed/conversationStore'
import { matchingPosts } from '../../lib/agentFeed/selectors'
import { mentionAttributes, type FeedPost } from '../../lib/agentFeed/pubsub'
import { openFeedSettings } from '../../lib/agentFeed/controls'
import { showWorkspaceDocument } from '../../lib/workspaceDocuments/workspaceDocumentController'
import { FeedSettingsButton } from './FeedSettingsButton'

const button =
  'rounded-nb-sm border border-nb-border px-2 py-1 text-sm hover:bg-nb-surface-2 disabled:opacity-50'
const input =
  'mt-1 block w-full rounded-nb-sm border border-nb-border bg-nb-bg px-2 py-1.5 text-sm'
const open = (feed: SavedFeed) =>
  showWorkspaceDocument(feedUri(feed.id), { title: feed.name })

/** The sidebar manages saved views, independently of authentication and the
 * active notebook. Only selecting a feed opens a document in the workspace. */
export function FeedDirectory({
  feeds,
  uri,
  connected,
  listening,
  busy,
  error,
  toggle,
}: {
  feeds: SavedFeed[]
  uri: string
  connected: boolean
  listening: boolean
  busy: boolean
  error: string
  toggle: () => void
}) {
  const [adding, setAdding] = useState(false),
    [editing, setEditing] = useState<string>(),
    [name, setName] = useState(''),
    [selector, setSelector] = useState(''),
    [validation, setValidation] = useState('')
  return (
    <section
      id="agent-feeds-directory"
      className="flex h-full min-h-0 flex-col gap-3 p-2 text-nb-text"
    >
      <header className="flex flex-wrap items-center gap-1">
        <h2 className="mr-auto text-base font-semibold">Agents</h2>
        {connected && (
          <button
            className={button}
            disabled={busy}
            onClick={toggle}
            title={
              listening ? 'Pause the shared reader' : 'Resume the shared reader'
            }
          >
            {listening ? 'Pause' : 'Resume'}
          </button>
        )}
        <FeedSettingsButton />
      </header>
      <div
        id="saved-feeds-heading"
        className="flex items-center justify-between"
      >
        <h3 className="text-sm font-semibold">Feeds</h3>
        <button
          type="button"
          className={button + ' flex items-center gap-1'}
          aria-expanded={adding}
          onClick={() => {
            setEditing(undefined)
            setAdding(!adding || !!editing)
            setName('')
            setSelector('')
            setValidation('')
          }}
        >
          <PlusIcon className="h-4 w-4" />
          Add feed
        </button>
      </div>
      {adding && (
        <form
          aria-label={editing ? 'Edit feed' : 'New feed'}
          className="space-y-2 rounded-nb-sm border border-nb-border p-2"
          onSubmit={(e) => {
            e.preventDefault()
            try {
              const f = saveFeed(name, selector, editing)
              setEditing(undefined)
              setAdding(false)
              setName('')
              setSelector('')
              setValidation('')
              open(f)
            } catch (err) {
              setValidation(err instanceof Error ? err.message : String(err))
            }
          }}
        >
          <label className="block text-sm">
            Feed name
            <input
              autoFocus
              required
              maxLength={80}
              className={input}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Production alerts"
            />
          </label>
          <label className="block text-sm">
            Attribute selector
            <textarea
              required
              maxLength={2048}
              className={input + ' font-mono'}
              value={selector}
              onChange={(e) => setSelector(e.target.value)}
              placeholder="event.type/alert=true,environment=production"
            />
          </label>
          <p className="text-xs text-nb-text-muted">
            Separate conditions with commas (AND). Use{' '}
            <code>in (open,updated)</code> for alternatives.
          </p>
          {validation && (
            <p role="alert" className="text-sm text-red-700">
              {validation}
            </p>
          )}
          <button className={button} type="submit">
            Save feed
          </button>{' '}
          <button
            className={button}
            type="button"
            onClick={() => {
              setAdding(false)
              setValidation('')
            }}
          >
            Cancel
          </button>
        </form>
      )}
      <ul
        aria-label="Saved feeds"
        className="min-h-0 flex-1 space-y-1 overflow-auto"
      >
        {feeds.map((f) => (
          <li key={f.id} className="flex items-center">
            <button
              type="button"
              title={f.selector}
              aria-current={uri === feedUri(f.id) ? 'page' : undefined}
              className={
                'flex min-w-0 flex-1 items-start gap-2 rounded-nb-sm p-2 text-left hover:bg-nb-surface-2 ' +
                (uri === feedUri(f.id) ? 'bg-nb-surface-2' : '')
              }
              onClick={() => open(f)}
            >
              <RssIcon className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">
                  {f.name}
                </span>
                <code className="block truncate text-xs text-nb-text-muted">
                  {f.selector}
                </code>
              </span>
            </button>
            {isCustomFeed(f) && (
              <button
                type="button"
                aria-label={'Edit ' + f.name}
                title="Edit feed"
                className="rounded-nb-sm p-1 text-nb-text-muted hover:bg-nb-surface-2"
                onClick={() => {
                  setEditing(f.id)
                  setAdding(true)
                  setName(f.name)
                  setSelector(f.selector)
                  setValidation('')
                }}
              >
                <PencilSquareIcon className="h-4 w-4" />
              </button>
            )}
          </li>
        ))}
      </ul>
      <footer className="border-t border-nb-border pt-2 text-xs text-nb-text-muted">
        {connected ? (
          listening ? (
            'Listening'
          ) : (
            'Paused'
          )
        ) : (
          <>
            <h3 className="font-semibold">No feed connected</h3>
            <button className="underline" onClick={openFeedSettings}>
              Open settings
            </button>{' '}
            to connect your reader.
          </>
        )}
        {error && (
          <p role="alert" className="break-words text-red-700">
            {error}
          </p>
        )}
      </footer>
    </section>
  )
}

/** External events need not identify a human publisher. Prefer the actual
 * envelope's event type over repeating an unknown identity on every row. */
function postLabel(post: FeedPost) {
  if (post.author && post.author !== 'Unknown publisher') return post.author
  const labels = Object.entries(post.attributes ?? {})
    .filter(([key, value]) => key.startsWith('event.type/') && value === 'true')
    .map(([key]) => key.slice(11))
    .filter(Boolean)
  return labels.join(' · ') || 'Pub/Sub event'
}
export interface FeedDraft {
  text: string
  kind: 'message' | 'status'
  open: boolean
  notice?: string
}
/** Key this panel by source and feed: Dexie must never display an old account's
 * last live-query result while the newly verified source is loading. */
export function SelectorTimeline({
  feed,
  scope,
  draft,
  listening,
  change,
  send,
  busy,
}: {
  feed: SavedFeed
  scope?: string
  draft: FeedDraft
  listening: boolean
  change: (d: FeedDraft) => void
  send: () => void
  busy: boolean
}) {
  const posts = useLiveQuery(
    () => (scope ? readDeliveries(scope) : []),
    [scope]
  )
  const rows = useMemo(
    () => matchingPosts(feed.selector, posts ?? []),
    [feed.selector, posts]
  )
  const viewport = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0
  }, [rows[0]?.id])
  let mentions: string[] = [],
    invalid = ''
  try {
    mentions = Object.keys(mentionAttributes(draft.text)).map(
      (k) => '@' + k.slice(8)
    )
  } catch (err) {
    invalid = err instanceof Error ? err.message : String(err)
  }
  const canSend =
    !!scope && listening && !busy && mentions.length > 0 && !invalid
  return (
    <section
      aria-label="Selector feed"
      className="flex h-full min-h-0 flex-col bg-nb-bg text-nb-text"
    >
      <header className="border-b border-nb-border px-5 py-3">
        <h1 className="text-xl font-semibold">{feed.name}</h1>
        <p className="break-words font-mono text-sm text-nb-text-muted">
          {feed.selector}
        </p>
      </header>
      <div
        id="selector-feed-timeline"
        ref={viewport}
        className="min-h-0 flex-1 overflow-auto px-5"
      >
        {!scope ? (
          <p className="my-6 text-sm">
            Connect your reader in{' '}
            <button className="underline" onClick={openFeedSettings}>
              Settings &amp; Configuration
            </button>{' '}
            to see matching messages.
          </p>
        ) : !posts ? (
          <p className="my-6 text-sm">Loading saved messages…</p>
        ) : !rows.length ? (
          <p className="my-6 text-sm">
            No matching messages in recent history. New matches will appear
            here.
          </p>
        ) : (
          rows.map((p) => (
            <article key={p.id} className="border-b border-nb-border py-3">
              <header className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <strong className="break-all">{postLabel(p)}</strong>
                <time className="text-xs text-nb-text-muted" dateTime={p.time}>
                  {new Date(p.time).toLocaleString()}
                </time>
              </header>
              <p className="my-1 whitespace-pre-wrap break-words">{p.text}</p>
              <details className="text-xs text-nb-text-muted">
                <summary className="cursor-pointer">
                  Attributes{p.requestId ? ' · Request ' + p.requestId : ''}
                </summary>
                <ul className="break-all font-mono">
                  {Object.entries(p.attributes ?? {})
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([k, v]) => (
                      <li key={k}>
                        {k}={v}
                      </li>
                    ))}
                </ul>
              </details>
            </article>
          ))
        )}
      </div>
      <footer className="border-t border-nb-border p-3">
        {scope && !listening && (
          <p className="mb-1 text-xs text-nb-text-muted">
            Reader paused. Resume in Agents to send and receive messages.
          </p>
        )}
        {draft.notice && (
          <p role="status" className="mb-2 text-sm">
            {draft.notice}
          </p>
        )}
        {!draft.open ? (
          <button
            className={button}
            disabled={!scope}
            onClick={() => change({ ...draft, open: true })}
          >
            Compose
          </button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (canSend) send()
            }}
            className="space-y-2"
          >
            <label className="block text-sm">
              Message
              <textarea
                aria-label="Message"
                autoFocus
                required
                maxLength={4000}
                className={input}
                placeholder="@aisre/devinfra What changed?"
                disabled={busy}
                value={draft.text}
                onChange={(e) =>
                  change({ ...draft, text: e.target.value, notice: '' })
                }
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.nativeEvent.keyCode !== 229
                  ) {
                    e.preventDefault()
                    if (canSend && !e.repeat) send()
                  }
                }}
              />
            </label>
            <p className="text-xs text-nb-text-muted">
              {invalid ||
                (mentions.length
                  ? 'To: ' + mentions.join(', ')
                  : 'Mention an @agent, @group/name or @all. This feed’s selector does not address a message.')}
            </p>
            <label className="mr-3 text-sm">
              Request type{' '}
              <select
                aria-label="Request type"
                disabled={busy}
                value={draft.kind}
                onChange={(e) =>
                  change({
                    ...draft,
                    kind: e.target.value === 'status' ? 'status' : 'message',
                  })
                }
              >
                <option value="message">Message</option>
                <option value="status">Status</option>
              </select>
            </label>
            <button className={button} disabled={!canSend}>
              Send message
            </button>{' '}
            <button
              className={button}
              disabled={busy}
              type="button"
              onClick={() => change({ ...draft, open: false })}
            >
              Close
            </button>
          </form>
        )}
      </footer>
    </section>
  )
}
