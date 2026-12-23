import { FeedPostCard } from './FeedPostCard'
import { MentionInput } from './MentionInput'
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
import {
  mentionAttributes,
  replyTarget,
  type ReplyTarget,
  type FeedPost,
} from '../../lib/agentFeed/pubsub'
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
              placeholder="mention/reports.aisre=true"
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

/** Prefer declared attribution; the event type is not a person or agent. */
function postLabel(post: FeedPost) {
  if (post.author && post.author !== 'Unknown publisher') return post.author
  return (
    post.attributes?.sender || post.attributes?.agent || 'Unknown publisher'
  )
}
export interface FeedDraft {
  text: string
  notice?: string
  reply?: ReplyTarget
}
/** Key this panel by source and feed: Dexie must never display an old account's
 * last live-query result while the newly verified source is loading. */
export function SelectorTimeline({
  feed,
  postingAs,
  scope,
  offline,
  draft,
  listening,
  change,
  send,
  busy,
}: {
  feed: SavedFeed
  postingAs?: string
  scope?: string
  offline: boolean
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
  const newestId = rows[0]?.id
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0
  }, [newestId])
  let mentions: string[] = [],
    invalid = ''
  try {
    mentions = Object.keys(mentionAttributes(draft.text)).map(
      (k) => '@' + k.slice(8)
    )
  } catch (err) {
    invalid = err instanceof Error ? err.message : String(err)
  }
  const replyHandle = draft.reply?.handle
  if (draft.reply && !mentions.includes('@' + draft.reply.handle))
    invalid = 'Include @' + draft.reply.handle + ' or cancel the reply.'
  const canSend =
    !!scope && listening && !busy && draft.text.trim().length > 0 && !invalid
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
        {isCustomFeed(feed) &&
          /(?:^|[,!]\s*)(?:event\.type\/|mention\.aisre\/|sender\b|direction\b|agent\b)/.test(
            feed.selector
          ) && (
            <p className="text-sm">
              This saved filter uses older attributes. Edit the feed to follow
              new posts by author or mention.
            </p>
          )}
      </header>
      <div
        id="selector-feed-timeline"
        ref={viewport}
        className="min-h-0 flex-1 divide-y divide-nb-border overflow-auto px-5"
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
          rows.map((p) => {
            const reply = replyTarget(p)
            return (
              <FeedPostCard
                key={p.id}
                author={postLabel(p)}
                text={p.text}
                time={p.time}
                attributes={p.attributes ?? {}}
                requestId={p.requestId}
                status={p.status}
                onReply={
                  reply && !busy && !draft.text && !draft.reply
                    ? () => {
                        change({ text: '@' + reply.handle + ' ', reply })
                      }
                    : undefined
                }
              />
            )
          })
        )}
      </div>
      <footer className="max-h-[48%] shrink-0 overflow-y-auto border-t border-nb-border bg-nb-bg p-3">
        {scope && offline && (
          <p className="mb-1 text-xs text-nb-text-muted">
            Showing cached messages. Click the red circle on the feed tab to
            reconnect for live updates.
          </p>
        )}
        {scope && !offline && !listening && (
          <p className="mb-1 text-xs text-nb-text-muted">
            Reader paused. Resume in Agents to send and receive messages.
          </p>
        )}
        {draft.notice && (
          <p role="status" className="mb-2 text-sm">
            {draft.notice}
          </p>
        )}
        <form
          aria-label="Compose message"
          onSubmit={(e) => {
            e.preventDefault()
            if (canSend) send()
          }}
          className="space-y-2"
        >
          {postingAs && (
            <p className="break-words text-xs text-nb-text-muted">
              Posting as <strong>{postingAs}</strong> · Visible to all topic
              subscribers
            </p>
          )}
          {draft.reply && (
            <p className="break-all text-sm">
              Replying to @{draft.reply.handle} · Request{' '}
              {draft.reply.requestId}{' '}
              <button
                className="underline"
                type="button"
                disabled={busy}
                onClick={() =>
                  change({
                    text:
                      draft.text === '@' + replyHandle + ' ' ? '' : draft.text,
                  })
                }
              >
                Cancel reply
              </button>
            </p>
          )}
          <MentionInput
            className={input}
            posts={posts}
            postingAs={postingAs}
            text={draft.text}
            change={(text) => change({ ...draft, text, notice: '' })}
            busy={busy}
            send={canSend ? send : undefined}
          />
          <p className="text-xs text-nb-text-muted">
            {invalid ||
              (mentions.length
                ? 'To: ' + mentions.join(', ')
                : 'Mention a person (@name.example.org), an agent (@reports.aisre), a team (@aisre) or everyone (@all).')}
          </p>
          <button className={button} disabled={!canSend}>
            Send message
          </button>
          <span className="ml-2 text-xs text-nb-text-muted">
            Enter to send · Shift+Enter for a new line
          </span>
        </form>
      </footer>
    </section>
  )
}
