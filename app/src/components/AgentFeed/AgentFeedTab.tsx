import { createPortal } from 'react-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { useFeedDefaults } from '../../lib/agentFeed/defaults'
import { useFeedOutlet } from './feedOutlet'
export { AgentFeedTab as default } from './feedOutlet'
import {
  ConversationPanel,
  openConversation,
  type Draft,
} from './ConversationPanel'
import {
  ingest,
  listDirectory,
  migrateHistory,
  sourceScope,
} from '../../lib/agentFeed/conversationStore'
import {
  clientFor,
  rootUri,
  settingsUri,
  settingsTitle,
  isThreadUri,
  isSavedFeedUri,
  resolveAddress,
  threadUri,
  type ConversationEvent,
} from '../../lib/agentFeed/conversations'
import {
  bindFeedReader,
  readStoredFeedSettings,
  showFeed,
} from '../../lib/agentFeed/controls'
import {
  cacheContext,
  rememberSource,
  restoreSource,
  type CachedSource,
} from '../../lib/agentFeed/cachedSource'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  FeedDirectory,
  SelectorTimeline,
  type FeedDraft,
} from './SelectorFeeds'
import {
  feedUri,
  personalFeeds,
  isPersonalFeedUri,
  useSavedFeeds,
} from '../../lib/agentFeed/savedFeeds'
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
  FeedAuthorizationExpired,
  feedDeadline,
  publishPrompt,
  publishAgentRequest,
  pullBatch,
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

export function AgentFeedHost() {
  const { driveAccount } = useGoogleAuth()
  return <FeedReader key={driveAccount ?? ''} loginHint={driveAccount} />
}
type Connection = { config: FeedConfig; grant: FeedGrant; scope: string }
function FeedReader({ loginHint }: { loginHint: string | null }) {
  const outlet = useFeedOutlet(),
    settingsVisible = outlet?.uri === settingsUri,
    uri =
      outlet && (isSavedFeedUri(outlet.uri) || isThreadUri(outlet.uri))
        ? outlet.uri
        : ''
  const [feedDrafts, setFeedDrafts] = useState<Record<string, FeedDraft>>({})
  const feedDraft: FeedDraft = feedDrafts[uri] ?? {
    text: '',
  }
  const { activePanel, setPanel } = useSidePanel()
  const selected = activePanel === 'agent-feed'
  const defaults = useFeedDefaults()
  const [override, setSettings] = useState(readStoredFeedSettings)
  const settings = override ?? defaults
  const [connection, setConnection] = useState<Connection | null>(null)
  const [ready, setReady] = useState(false)
  const [retrySdk, setRetrySdk] = useState(0)
  const [connecting, setConnecting] = useState(false)
  const [listening, setListening] = useState(false)
  const [posts, setPosts] = useState<FeedPost[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const context = cacheContext(settings, loginHint)
  const [cached, setCached] = useState(() => restoreSource(context))
  const [expired, setExpired] = useState(false)
  const scope =
    connection?.scope ??
    (cached?.context === context ? cached.scope : undefined)
  // Cached identity can select history, but only a live grant can author a post.
  const personal = personalFeeds(
    connection?.grant.email ??
      (cached?.context === context ? cached.email : undefined)
  )
  const feeds = [...personal, ...useSavedFeeds()]
  const feed = feeds.find((f) => feedUri(f.id) === uri)
  function cache(source: CachedSource | null) {
    rememberSource(source)
    setCached(source)
  }
  // A saved view ID can be opened against multiple sources. Never carry an
  // unsent draft into another topic or subscription after a token expires.
  const previousContext = useRef(context)
  useLayoutEffect(() => {
    if (previousContext.current !== context) {
      previousContext.current = context
      setDrafts({})
      setFeedDrafts({})
      setNotice('')
    }
    // Keep the IndexedDB data, but forget this tab's bookmark.
    if (!cached || cached.context !== context) {
      rememberSource(null)
      if (cached) setCached(null)
    }
  }, [context, cached])

  const rows = useLiveQuery(() => (scope ? listDirectory(scope) : []), [scope])
  const directory = (rows ?? []).filter((r) => r.scope === scope)
  const pending = useRef<((events: FeedPost[]) => void) | null>(null)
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
    if ((!selected && !outlet) || ready) return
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
  }, [selected, outlet, ready, retrySdk])

  const expire = useCallback(() => {
    publishing.current?.abort()
    setSending(false)
    setConnection(null)
    setListening(false)
    setPosts([])
    setExpired(true)
    setError(
      'Google feed authorization expired. Click the red circle on a feed tab to reconnect.'
    )
  }, [])

  // Paused and background tabs may never issue another request. Also check the
  // clock on wake in case the browser suspended the expiry timer.
  useEffect(() => {
    if (!connection) return
    const deadline = feedDeadline(connection.grant)
    const check = () => {
      if (Date.now() >= deadline) expire()
    }
    const timer = window.setTimeout(expire, Math.max(0, deadline - Date.now()))
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [connection, expire])

  const shouldPull = !!connection && listening && (selected || !!uri || sending)
  useEffect(() => {
    if (!shouldPull || !connection) return
    const { config, grant } = connection,
      controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        await pullBatch(config, grant, controller.signal, async (batch) => {
          await ingest(connection.scope, batch, null)
          controller.signal.throwIfAborted()
          pending.current?.(batch)
          setPosts((old) =>
            [
              ...new Map([...batch, ...old].map((p) => [p.id, p])).values(),
            ].slice(0, 100)
          )
        })
        if (!controller.signal.aborted)
          timer = setTimeout(() => void read(), 1000)
      } catch (e) {
        if (!controller.signal.aborted) {
          if (e instanceof FeedAuthorizationExpired) expire()
          else {
            setListening(false)
            setError(String(e))
          }
        }
      }
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [connection, shouldPull, expire])

  useLayoutEffect(() =>
    bindFeedReader({
      status: connecting
        ? 'connecting'
        : connection
          ? shouldPull
            ? 'active'
            : 'paused'
          : expired
            ? 'expired'
            : 'signed-out',
      settings,
      selected,
      active: selected || !!outlet,
      uri,
      scope,
      personal,
      prepareNamed: (target, text) => {
        if (!connection || target !== uri || !feed || publishing.current)
          throw new Error('Open a connected, idle feed first.')
        if (feedDraft.reply || (feedDraft.text && feedDraft.text !== text))
          throw new Error('This feed already has a draft.')
        setFeedDrafts((old) => ({
          ...old,
          [uri]: { text },
        }))
      },
      prepare: (uri, to, text) => {
        if (
          !connection ||
          (uri === rootUri ? !selected : uri !== outlet?.uri) ||
          publishing.current
        )
          throw new Error('Open a connected, idle feed first.')
        const target = resolveAddress(to, directory)
        if (drafts[uri]?.text && drafts[uri].text !== text)
          throw new Error('This tab already has a draft.')
        setDrafts((old) => ({
          ...old,
          [uri]: { to, text, targetUri: target.uri },
        }))
      },
      settingsVisible,
      connected: connection?.config ?? null,
      listening: !!connection && shouldPull,
      posts,
      error,
      configure: (next) => {
        if (connection || action.current)
          throw new Error('Disconnect the feed before changing settings.')
        localStorage.setItem(CONFIG_KEY, JSON.stringify(next))
        setSettings(next)
        setError('')
      },
      connect,
      disconnect: () => {
        if (publishing.current || action.current)
          throw new Error(
            'Finish the pending feed action or reply before disconnecting.'
          )
        disconnect()
      },
    })
  )

  async function connect(): Promise<FeedConfig> {
    if (connection) return connection.config
    if (action.current) throw new Error('Feed connection is in progress.')
    const controller = new AbortController()
    action.current = controller
    setError('')
    setNotice('')
    setConnecting(true)
    try {
      const requested = validateConfig(settings)
      if (override) localStorage.setItem(CONFIG_KEY, JSON.stringify(requested))
      // The normal click path calls GIS inside the original user gesture.
      if (!window.google?.accounts?.oauth2?.initTokenClient)
        await loadGoogleIdentity()
      controller.signal.throwIfAborted()
      const grant = await authorizeFeed(loginHint)
      controller.signal.throwIfAborted()
      if (cached && cached.email !== grant.email) {
        cache(null)
        setDrafts({})
        setFeedDrafts({})
        setPosts([])
      }
      const config = await ensureFeedSubscription(
        requested,
        grant,
        controller.signal
      )
      controller.signal.throwIfAborted()
      const scope = await sourceScope(config, grant.email)
      await migrateHistory(config, grant.email, scope)
      controller.signal.throwIfAborted()
      cache({ context, email: grant.email, scope })
      setExpired(false)
      setConnection({ config, grant, scope })
      setListening(true)
      setPanel('agent-feed')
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
    cache(null)
    setExpired(false)
    publishing.current?.abort()
    setConnection(null)
    setListening(false)
    setPosts([])
    setDrafts({})
    setFeedDrafts({})
    setSending(false)
    setError('')
    setNotice('')
  }

  /** Install the response listener BEFORE publish, including when both sides are fast.
   * The existing pull loop is the only subscriber; unrelated replies cannot satisfy it. */
  async function requestTurn(
    conn: Connection,
    executor: string,
    thread: string,
    text: string,
    signal: AbortSignal
  ) {
    const rpc = 'runme-' + crypto.randomUUID(),
      peer = clientFor(conn.config.topic, executor)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(45000)])
    let finish: (e: ConversationEvent) => void = () => {}
    let fail: (e: Error) => void = () => {}
    const answer = new Promise<ConversationEvent>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
    const aborted = () =>
      fail(
        new Error(
          'No confirmation from the executor. Check the feed before retrying.'
        )
      )
    deadline.addEventListener('abort', aborted, { once: true })
    pending.current = (batch) => {
      const e = batch
        .map((p) => p.event)
        .find(
          (e) =>
            e?.rpc === rpc &&
            e?.peer === peer &&
            e?.executor === executor &&
            e.response
        )
      if (e) {
        if (e.response === 'error') fail(new Error(e.text))
        else finish(e)
      }
    }
    try {
      const [, response] = await Promise.all([
        publishPrompt(
          conn.config,
          conn.grant,
          executor,
          thread,
          text,
          rpc,
          deadline
        ),
        answer,
      ])
      if (!thread && (response.response !== 'started' || !response.thread))
        throw new Error('Executor did not confirm a new thread.')
      return response
    } finally {
      deadline.removeEventListener('abort', aborted)
      pending.current = null
    }
  }
  async function send(uri: string, to: string, text: string) {
    if (!connection || publishing.current || !listening) return
    const controller = new AbortController()
    publishing.current = controller
    setSending(true)
    setError('')
    setNotice('')
    try {
      const row = resolveAddress(to, directory),
        conn = connection
      const stable = drafts[uri]?.targetUri
      if (stable && row.uri !== stable)
        throw new Error('Address changed; choose the intended recipient again.')
      let thread = row.thread
      if (!thread) {
        const started = await requestTurn(
          conn,
          row.executor,
          '',
          text,
          controller.signal
        )
        thread = started.thread
        // If the turn fails after thread creation, retry the draft on THAT thread.
        setDrafts((old) => ({
          ...old,
          [uri]: {
            text,
            targetUri: threadUri(conn.scope, row.executor, thread),
            to: '@' + row.executor + '/' + thread,
          },
        }))
      }
      await requestTurn(conn, row.executor, thread, text, controller.signal)
      controller.signal.throwIfAborted()
      setDrafts((old) => {
        const next = { ...old }
        delete next[uri]
        return next
      })
      setNotice('Message accepted by the executor.')
      const updated = await listDirectory(conn.scope)
      const target = updated.find(
        (r) => r.uri === threadUri(conn.scope, row.executor, thread)
      )
      if (target && !controller.signal.aborted)
        openConversation(target, updated)
    } catch (e) {
      if (e instanceof FeedAuthorizationExpired && !controller.signal.aborted)
        expire()
      else if (!controller.signal.aborted)
        setError(
          String(e) +
            ' Nothing was retried. Check the conversation before sending again.'
        )
    } finally {
      publishing.current = null
      if (!controller.signal.aborted) setSending(false)
    }
  }

  async function sendNamed() {
    if (!connection || !listening || !feed || publishing.current) return
    const controller = new AbortController()
    publishing.current = controller
    setSending(true)
    try {
      const id = await publishAgentRequest(
        connection.config,
        connection.grant,
        feedDraft.text,
        controller.signal,
        feedDraft.reply
      )
      if (!controller.signal.aborted)
        setFeedDrafts((old) => ({
          ...old,
          [uri]: {
            text: '',
            notice:
              'Published request ' +
              id +
              '. Replies appear in feeds whose selectors match.',
          },
        }))
    } catch (err) {
      if (err instanceof FeedAuthorizationExpired && !controller.signal.aborted)
        expire()
      else if (!controller.signal.aborted)
        setFeedDrafts((old) => ({
          ...old,
          [uri]: {
            ...feedDraft,
            notice: String(err) + ' Nothing was retried.',
          },
        }))
    } finally {
      publishing.current = null
      if (!controller.signal.aborted) setSending(false)
    }
  }
  // Both surfaces share this reader and its single pull loop. Keep drafts keyed
  // by the initiating surface, even when the other surface is also visible.
  const panel = (uri: string) =>
    scope && (
      <ConversationPanel
        key={scope + uri}
        offline={!connection}
        activeUri={outlet?.uri ?? ''}
        uri={uri}
        scope={scope}
        directory={directory}
        topic={settings.topic}
        listening={listening}
        busy={sending}
        error={error}
        notice={notice}
        pause={() => {
          setError('')
          setListening(!listening)
        }}
        draft={drafts[uri]}
        change={(d) => {
          if (!drafts[uri] || d.to !== drafts[uri].to) {
            try {
              d = {
                ...d,
                targetUri: resolveAddress(d.to.trim(), directory).uri,
              }
            } catch {
              d = { ...d, targetUri: undefined }
            }
          }
          setDrafts((old) => ({ ...old, [uri]: d }))
        }}
        send={(to, text) => send(uri, to, text)}
      />
    )
  const settingsPage = (
    <section
      id="agent-settings-page"
      aria-label="Agent feed settings"
      className="h-full overflow-auto bg-nb-bg text-nb-text"
    >
      <div
        id="agent-feed-column"
        className="mx-auto max-w-3xl space-y-4 p-5 sm:p-7"
      >
        <header>
          <p className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-nb-text-muted">
            <RssIcon className="h-4 w-4" /> Agent feed
          </p>
          <h1 className="text-2xl font-semibold">{settingsTitle}</h1>
          <p className="mt-1 text-sm text-nb-text-muted">
            Manage the Google Pub/Sub connection for your Agents sidebar and
            saved feeds.
          </p>
        </header>
        {!connection ? (
          <form
            className="space-y-3 rounded-nb-sm border border-nb-border p-3"
            onSubmit={(e) => {
              e.preventDefault()
              void connect().catch(() => {
                /* shown in the form */
              })
            }}
          >
            <h2 className="font-semibold">Connect a feed</h2>
            {defaults.topic && (
              <p className="text-sm text-nb-text-muted">
                {override ? (
                  <button
                    type="button"
                    className="underline"
                    disabled={connecting}
                    onClick={() => {
                      localStorage.removeItem(CONFIG_KEY)
                      setSettings(null)
                      setError('')
                    }}
                  >
                    Use deployment defaults
                  </button>
                ) : (
                  'Using deployment defaults. Connect with Google to start your personal reader.'
                )}
              </p>
            )}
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
                }}
              />
            </label>
            <p className="text-sm text-slate-600">
              A subscription ending in <code>{'runme-${USER}'}</code> uses the
              verified Google account’s username. Leave blank to use{' '}
              <code>runme-USERNAME</code> in the subscription project (the
              topic’s project by default). On Connect, Runme uses the username
              from your signed-in Google email and creates the subscription if
              it is missing. New subscriptions expire after 24 hours of
              inactivity. To use an existing dedicated subscription instead,
              enter its full name. Reading acknowledges messages; never use an
              agent’s own subscription.
            </p>
            <button className={primary} disabled={!ready || connecting}>
              {connecting ? 'Connecting…' : 'Connect with Google'}
            </button>
            {scope && (
              <button
                type="button"
                className={button}
                disabled={connecting}
                onClick={disconnect}
              >
                Hide cached history in this tab
              </button>
            )}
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
        ) : (
          <>
            <section
              aria-label="Feed connection"
              className="mb-4 rounded-lg border border-slate-200 bg-white p-4 text-sm"
            >
              <p className="font-semibold">
                Connected · {connection.grant.email}
              </p>
              <p className="mt-1 break-all text-slate-600">
                {connection.config.topic}
                <br />
                {connection.config.subscription}
              </p>
              <div id="feed-connection-actions" className="mt-3 flex gap-2">
                <button
                  className={button}
                  disabled={sending}
                  onClick={disconnect}
                >
                  Disconnect to change settings
                </button>
              </div>
            </section>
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
  return (
    <>
      <aside
        id="agents-panel"
        aria-label="Agents"
        hidden={!selected}
        className="h-full min-h-0 w-full"
      >
        <FeedDirectory
          feeds={feeds}
          uri={uri}
          connected={!!connection}
          listening={listening}
          busy={sending}
          error={error}
          toggle={() => {
            setError('')
            setListening(!listening)
          }}
        />
      </aside>
      {outlet &&
        createPortal(
          settingsVisible ? (
            settingsPage
          ) : isSavedFeedUri(uri) ? (
            feed ? (
              <SelectorTimeline
                key={(scope ?? '') + uri}
                feed={feed}
                postingAs={connection?.grant.email}
                scope={scope}
                offline={!connection}
                draft={feedDraft}
                listening={listening}
                change={(d) => setFeedDrafts((old) => ({ ...old, [uri]: d }))}
                send={() => void sendNamed()}
                busy={sending}
              />
            ) : isPersonalFeedUri(uri) ? (
              <p className="p-5">
                {scope
                  ? 'This account has no compatible mention handle.'
                  : 'Connect your feed to see this personal view.'}{' '}
                <button
                  className="underline"
                  onClick={() => showFeed('settings')}
                >
                  Open feed settings
                </button>
              </p>
            ) : (
              <p className="p-5">
                This saved feed is no longer available in this browser.
              </p>
            )
          ) : scope ? (
            panel(outlet.uri)
          ) : (
            <section aria-label="Agent conversation" className="p-5 text-sm">
              <h1 className="mb-2 text-lg font-semibold">
                Reconnect to this conversation
              </h1>
              <p>
                Connect to the original feed account and subscription to read
                this thread.
              </p>
              <button
                className={button + ' mt-3'}
                onClick={() => void showFeed('settings')}
              >
                Open feed settings
              </button>
            </section>
          ),
          outlet.node
        )}
    </>
  )
}
