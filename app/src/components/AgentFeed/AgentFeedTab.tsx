import { bindFeedReader, readFeedSettings } from '../../lib/agentFeed/controls'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RssIcon } from '@heroicons/react/24/outline'
import { useSidePanel } from '../../contexts/SidePanelContext'
import { useGoogleAuth } from '../../contexts/GoogleAuthContext'
import { loadGoogleIdentity } from '../../auth/loadGoogleIdentity'
import {
  authorizeFeed,
  type FeedGrant,
} from '../../lib/agentFeed/authorization'
import {
  CONFIG_KEY,
  historyKey,
  publishReply,
  pullBatch,
  recordPosts,
  validateConfig,
  ensureFeedSubscription,
  type FeedConfig,
  type FeedPost,
} from '../../lib/agentFeed/pubsub'

const button =
  'rounded border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-100 disabled:opacity-50'
const primary =
  'rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50'
const input =
  'mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm'

export default function AgentFeedTab({ selected }: { selected: boolean }) {
  const { driveAccount } = useGoogleAuth()
  // Drop any in-memory feed identity when the surrounding Drive account changes.
  return (
    <FeedReader
      key={driveAccount ?? ''}
      loginHint={driveAccount}
      selected={selected}
    />
  )
}

type Connection = { config: FeedConfig; grant: FeedGrant }

/** One visible reader owns one serial pull loop. Closing or changing sources cancels in-flight work. */
function FeedReader({
  selected,
  loginHint,
}: {
  selected: boolean
  loginHint: string | null
}) {
  const { agentFeedView: view, setAgentFeedView: showView } = useSidePanel()
  const [settings, setSettings] = useState(readFeedSettings)
  const [connection, setConnection] = useState<Connection | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [ready, setReady] = useState(false)
  const [retrySdk, setRetrySdk] = useState(0)
  const [connecting, setConnecting] = useState(false)
  const [listening, setListening] = useState(false)
  const [posts, setPosts] = useState<FeedPost[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [replyTo, setReplyTo] = useState<FeedPost | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const action = useRef<AbortController | null>(null)
  const publishing = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      action.current?.abort()
      publishing.current?.abort()
    },
    []
  )
  useEffect(() => {
    if (!selected || view !== 'settings' || ready) return
    let current = true
    loadGoogleIdentity().then(
      () => {
        if (current) setReady(true)
      },
      (e) => {
        if (current) setError(String(e))
      }
    )
    return () => {
      current = false
    }
  }, [selected, view, ready, retrySdk])

  useEffect(() => {
    if (!selected || view !== 'feed' || !connection || !listening) return
    const { config, grant } = connection,
      controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        await pullBatch(config, grant, controller.signal, (batch) => {
          setPosts(
            recordPosts(sessionStorage, historyKey(config, grant.email), batch)
          )
        })
        if (!controller.signal.aborted)
          timer = setTimeout(() => void read(), 1000)
      } catch (e) {
        if (!controller.signal.aborted) {
          setListening(false)
          setError(String(e))
        }
      }
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [connection, selected, view, listening])

  useLayoutEffect(() =>
    bindFeedReader({
      settings,
      selected,
      view,
      connected: connection?.config ?? null,
      listening,
      posts,
      error,
      configure: (next) => {
        if (connection || action.current)
          throw new Error('Disconnect the feed before changing settings.')
        localStorage.setItem(CONFIG_KEY, JSON.stringify(next))
        setSettings(next)
        setConfirmed(false)
        setError('')
      },
      connect: () => connect(true),
      disconnect: () => {
        if (publishing.current || action.current || draft.trim())
          throw new Error(
            'Finish the pending feed action or reply before disconnecting.'
          )
        disconnect()
      },
    })
  )

  async function connect(dedicated: boolean): Promise<FeedConfig> {
    if (connection) return connection.config
    if (action.current) throw new Error('Feed connection is in progress.')
    const controller = new AbortController()
    action.current = controller
    setError('')
    setNotice('')
    setConnecting(true)
    try {
      const requested = validateConfig(settings)
      if (!dedicated)
        throw new Error('Confirm this is a dedicated pull subscription.')
      localStorage.setItem(CONFIG_KEY, JSON.stringify(requested))
      const grant = await authorizeFeed(loginHint)
      controller.signal.throwIfAborted()
      const config = await ensureFeedSubscription(
        requested,
        grant,
        controller.signal
      )
      controller.signal.throwIfAborted()
      setPosts(recordPosts(sessionStorage, historyKey(config, grant.email), []))
      setConnection({ config, grant })
      setListening(true)
      showView('feed')
      return config
    } catch (e) {
      if (!controller.signal.aborted) setError(String(e))
      throw e
    } finally {
      if (!controller.signal.aborted) setConnecting(false)
      action.current = null
    }
  }

  function disconnect() {
    publishing.current?.abort()
    setConnection(null)
    setListening(false)
    setPosts([])
    setReplyTo(null)
    setDraft('')
    setSending(false)
    setConfirmed(false)
    setError('')
    setNotice('')
  }

  async function send() {
    if (!replyTo || !connection || publishing.current) return
    const controller = new AbortController()
    publishing.current = controller
    setError('')
    setNotice('')
    setSending(true)
    try {
      const { config, grant } = connection
      const post = await publishReply(
        config,
        grant,
        replyTo,
        draft,
        controller.signal
      )
      controller.signal.throwIfAborted()
      setDraft('')
      setReplyTo(null)
      setNotice('Published reply · ' + post.id)
      setPosts(
        recordPosts(sessionStorage, historyKey(config, grant.email), [post])
      )
    } catch (e) {
      if (!controller.signal.aborted)
        setError(String(e) + ' Check the feed before retrying.')
    } finally {
      publishing.current = null
      if (!controller.signal.aborted) setSending(false)
    }
  }

  return (
    <section
      id="agent-feed"
      className="h-full overflow-auto bg-slate-50 text-slate-900"
      aria-label="Agent feed"
    >
      <div id="agent-feed-column" className="mx-auto max-w-3xl p-4 sm:p-7">
        <header className="mb-5 border-b border-slate-200 pb-4">
          <p className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-600">
            <RssIcon className="h-4 w-4" /> Google Cloud Pub/Sub
          </p>
          <h1 className="text-2xl font-semibold">
            {view === 'settings' ? 'Settings & Configuration' : 'Agent feed'}
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            {view === 'settings'
              ? 'Manage the Google Pub/Sub connection for your agent feed.'
              : 'Follow messages from your agents and reply on the same topic.'}
          </p>
        </header>
        {view === 'settings' && (
          <button
            type="button"
            className={button + ' mb-4'}
            onClick={() => showView('feed')}
          >
            Back to feed
          </button>
        )}
        {view === 'settings' && !connection ? (
          <form
            className="space-y-4 rounded-lg border border-slate-200 bg-white p-5"
            onSubmit={(e) => {
              e.preventDefault()
              void connect(confirmed).catch(() => {
                /* shown in the form */
              })
            }}
          >
            <h2 className="font-semibold">Connect a feed</h2>
            <label className="block text-sm">
              Topic
              <input
                className={input}
                required
                disabled={connecting}
                placeholder="projects/PROJECT/topics/TOPIC"
                value={settings.topic}
                onChange={(e) =>
                  setSettings({ ...settings, topic: e.target.value })
                }
              />
            </label>
            <label className="block text-sm">
              Subscription project
              <input
                className={input}
                disabled={connecting}
                placeholder="Defaults to topic project"
                value={settings.subscriptionProject ?? ''}
                onChange={(e) => {
                  setSettings({
                    ...settings,
                    subscriptionProject: e.target.value,
                  })
                  setConfirmed(false)
                }}
              />
            </label>
            <label className="block text-sm">
              Pull subscription
              <input
                className={input}
                disabled={connecting}
                placeholder="Automatic: runme-USERNAME"
                value={settings.subscription}
                onChange={(e) => {
                  setSettings({ ...settings, subscription: e.target.value })
                  setConfirmed(false)
                }}
              />
            </label>
            <p className="text-sm text-slate-600">
              Leave blank to use <code>runme-USERNAME</code> in the subscription
              project (the topic’s project by default). On Connect, Runme uses
              the username from your signed-in Google email and creates the
              subscription if it is missing. New subscriptions expire after 24
              hours of inactivity. To use an existing dedicated subscription
              instead, enter its full name. Reading acknowledges messages; never
              use an agent’s own subscription.
            </p>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={confirmed}
                disabled={connecting}
                onChange={(e) => setConfirmed(e.target.checked)}
              />{' '}
              This pull subscription is dedicated to my feed.
            </label>
            <button
              className={primary}
              disabled={!confirmed || !ready || connecting}
            >
              {connecting ? 'Connecting…' : 'Connect with Google'}
            </button>
            {!ready && error && (
              <button
                type="button"
                className={button}
                onClick={() => {
                  setError('')
                  setRetrySdk((n) => n + 1)
                }}
              >
                Retry Google sign-in
              </button>
            )}
            <p className="text-xs text-slate-500">
              Uses Runme’s Google sign-in client. Your Drive permissions do not
              change.
            </p>
          </form>
        ) : !connection ? (
          <section
            aria-label="Feed timeline"
            className="rounded-lg border border-slate-200 bg-white p-5"
          >
            <h2 className="font-semibold">No feed connected</h2>
            <p className="mt-1 text-sm text-slate-600">
              Right-click the Agent feed button in the left rail and choose
              Settings to connect. With a keyboard, focus the button and press
              Shift+F10.
            </p>
          </section>
        ) : (
          <>
            <section
              aria-label="Feed connection"
              className="mb-4 rounded-lg border border-slate-200 bg-white p-4 text-sm"
            >
              <p className="font-semibold">
                {view === 'settings'
                  ? 'Connected'
                  : listening
                    ? 'Listening'
                    : 'Paused'}{' '}
                · {connection.grant.email}
              </p>
              <p className="mt-1 break-all text-slate-600">
                {connection.config.topic}
                <br />
                {connection.config.subscription}
              </p>
              <div id="feed-connection-actions" className="mt-3 flex gap-2">
                {view === 'feed' ? (
                  <button
                    className={button}
                    onClick={() => {
                      setError('')
                      setListening(!listening)
                    }}
                  >
                    {listening ? 'Pause' : 'Resume'}
                  </button>
                ) : (
                  <button
                    className={button}
                    disabled={sending}
                    onClick={disconnect}
                  >
                    Disconnect to change settings
                  </button>
                )}
              </div>
            </section>
            {view === 'feed' && !posts.length && (
              <p className="p-5 text-sm text-slate-600">
                Waiting for the first agent message. New deliveries will appear
                here.
              </p>
            )}
            {view === 'feed' && (
              <ol aria-label="Messages, newest first" className="space-y-3">
                {posts.map((post) => (
                  <li key={post.id}>
                    <article className="rounded-lg border border-slate-200 bg-white p-4">
                      <header className="flex flex-wrap items-baseline gap-x-3">
                        <strong className="break-all">{post.author}</strong>
                        <time
                          className="text-xs text-slate-500"
                          dateTime={post.time}
                        >
                          {new Date(post.time).toLocaleString()}
                        </time>
                      </header>
                      {post.parent && (
                        <p className="mt-1 text-xs text-slate-500">
                          Reply to {post.parent}
                        </p>
                      )}
                      <p className="my-3 whitespace-pre-wrap break-words text-sm">
                        {post.text}
                      </p>
                      {replyTo?.id === post.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault()
                            void send()
                          }}
                          className="space-y-2"
                        >
                          <label className="block text-sm">
                            Reply to {post.author}
                            <textarea
                              className={input}
                              autoFocus
                              value={draft}
                              maxLength={4000}
                              disabled={sending}
                              onChange={(e) => setDraft(e.target.value)}
                            />
                          </label>
                          <button
                            className={primary}
                            disabled={sending || !draft.trim()}
                          >
                            {sending ? 'Publishing…' : 'Publish reply'}
                          </button>{' '}
                          <button
                            type="button"
                            className={button}
                            disabled={sending}
                            onClick={() => {
                              setReplyTo(null)
                              setDraft('')
                            }}
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <button
                          className={button}
                          disabled={!!replyTo}
                          onClick={() => {
                            setReplyTo(post)
                            setDraft('')
                            setNotice('')
                          }}
                        >
                          Reply
                        </button>
                      )}
                    </article>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
        {error && (
          <p
            role="alert"
            className="mt-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          >
            {error}
          </p>
        )}
        <p role="status" className="mt-3 text-sm text-slate-600">
          {notice}
        </p>
      </div>
    </section>
  )
}
