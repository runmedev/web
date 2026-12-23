import { ContextMenu } from '@radix-ui/themes'
import { authorHandle } from '../../lib/agentFeed/identity'
import {
  feedUri,
  postSender,
  saveSenderFeed,
  type FeedSender,
} from '../../lib/agentFeed/savedFeeds'
import { showWorkspaceDocument } from '../../lib/workspaceDocuments/workspaceDocumentController'
import { showToast } from '../../lib/toast'
import { CachedMessageBody } from './CachedMessageBody'

/** Shared reading order for live and cached posts: byline, payload, timestamp, then metadata. */
export function FeedPostCard({
  author,
  text,
  time,
  attributes,
  requestId,
  status,
  onReply,
  sender = postSender(attributes),
}: {
  author: string
  text: string
  time: string
  attributes?: Record<string, string>
  sender?: FeedSender
  requestId?: string
  status?: string
  onReply?: () => void
}) {
  // Only an explicit envelope author supplies a mentionable handle.
  const handle =
    sender?.key === 'author' && sender.value === author
      ? authorHandle(author)
      : undefined
  return (
    <article className="space-y-2 py-4">
      <header className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-nb-surface-2 text-sm font-bold text-nb-text-muted"
        >
          {author.slice(0, 1).toUpperCase()}
        </span>
        <ContextMenu.Root>
          <ContextMenu.Trigger>
            <button
              type="button"
              aria-haspopup="menu"
              title={'Actions for ' + author}
              className="break-all text-left text-base font-bold hover:underline"
              onClick={(e) => {
                const el = e.currentTarget,
                  r = el.getBoundingClientRect()
                el.dispatchEvent(
                  new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    clientX: r.left,
                    clientY: r.bottom,
                  })
                )
              }}
            >
              {handle ? '@' + handle : author}
            </button>
          </ContextMenu.Trigger>
          <ContextMenu.Content size="1">
            <ContextMenu.Item
              disabled={!sender}
              onSelect={() => {
                if (!sender) return
                try {
                  const feed = saveSenderFeed(sender)
                  showWorkspaceDocument(feedUri(feed.id), { title: feed.name })
                } catch (e) {
                  showToast({ message: String(e), tone: 'error' })
                }
              }}
            >
              Add To Feeds
            </ContextMenu.Item>
            {!sender && (
              <ContextMenu.Label>
                No author attribute on this post
              </ContextMenu.Label>
            )}
          </ContextMenu.Content>
        </ContextMenu.Root>
        {handle && handle !== author && (
          <span className="break-all text-xs text-nb-text-muted">{author}</span>
        )}
        {status && (
          <span className="break-all text-xs text-nb-text-muted">{status}</span>
        )}
        {handle && onReply && (
          <button
            type="button"
            className="ml-auto text-sm underline"
            aria-label={'Reply to @' + handle}
            onClick={onReply}
          >
            Reply
          </button>
        )}
      </header>
      <CachedMessageBody text={text} />
      <footer className="space-y-1 text-xs text-nb-text-muted">
        <time dateTime={time}>{new Date(time).toLocaleString()}</time>
        {attributes && (
          <details>
            <summary className="cursor-pointer">
              Attributes{requestId ? ' · Request ' + requestId : ''}
            </summary>
            <ul className="break-all font-mono">
              {Object.entries(attributes)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, v]) => (
                  <li key={k}>
                    {k}={v}
                  </li>
                ))}
            </ul>
          </details>
        )}
      </footer>
    </article>
  )
}
