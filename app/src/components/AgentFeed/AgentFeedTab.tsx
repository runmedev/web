import { createPortal } from 'react-dom'
import { useLiveQuery } from 'dexie-react-hooks'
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
  resolveAddress,
  threadUri,
  type ConversationEvent,
} from '../../lib/agentFeed/conversations'
import {
  bindFeedReader,
  readFeedSettings,
  showFeed,
} from '../../lib/agentFeed/controls'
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
  publishPrompt,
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
    uri = outlet?.uri ?? ''
  const {
    activePanel,
    agentFeedView: view,
    setAgentFeedView: showView,
  } = useSidePanel()
  const selected = activePanel === 'agent-feed'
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
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const scope = connection?.scope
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

  const shouldPull =
    listening && ((selected && view === 'feed') || !!outlet || sending)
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
  }, [connection, shouldPull])

  useLayoutEffect(() =>
    bindFeedReader({
      settings,
      selected,
      active: selected || !!outlet,
      uri,
      scope,
      prepare: (uri, to, text) => {
        if (
          !connection ||
          (uri === rootUri
            ? !selected || view !== 'feed'
            : uri !== outlet?.uri) ||
          publishing.current
        )
          throw new Error('Open a connected, idle feed first.')
        const target = resolveAddress(to, directory)
        if (drafts[uri]?.text && drafts[uri].text !== text)
          throw new Error('This tab already has a draft.')
        setDrafts((old) => ({
          ...old,
          [uri]: { to, text, open: true, targetUri: target.uri },
        }))
      },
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
        if (publishing.current || action.current)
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
      const scope = await sourceScope(config, grant.email)
      await migrateHistory(config, grant.email, scope)
      controller.signal.throwIfAborted()
      setConnection({ config, grant, scope })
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
    setDrafts({})
    setSending(false)
    setConfirmed(false)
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
            open: true,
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
      if (!controller.signal.aborted)
        setError(
          String(e) +
            ' Nothing was retried. Check the conversation before sending again.'
        )
    } finally {
      publishing.current = null
      if (!controller.signal.aborted) setSending(false)
    }
  }

  // Both surfaces share this reader and its single pull loop. Keep drafts keyed
  // by the initiating surface, even when the other surface is also visible.
  const panel = (uri: string) =>
    connection && (
      <ConversationPanel
        key={uri}
        activeUri={outlet?.uri ?? ''}
        uri={uri}
        scope={connection.scope}
        directory={directory}
        topic={connection.config.topic}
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
  const settingsOrEmpty = (
    <section
      id="agent-directory-form"
      className="h-full overflow-auto bg-nb-surface text-nb-text"
      aria-label="Agent feed"
    >
      <div id="agent-feed-column" className="p-2">
        <header className="mb-5 border-b border-slate-200 pb-4">
          <p className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-600">
            <RssIcon className="h-4 w-4" /> Google Cloud Pub/Sub
          </p>
          <h1 className="text-base font-semibold">
            {view === 'settings' ? 'Settings & Configuration' : 'Agents'}
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            {view === 'settings'
              ? 'Manage the Google Pub/Sub connection for your agent feed.'
              : 'Browse conversations grouped by executor.'}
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
            className="space-y-3 rounded-nb-sm border border-nb-border p-3"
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
            <button
              className={button + ' mt-3'}
              onClick={() => void showFeed('settings')}
            >
              Open settings
            </button>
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
        {connection && view === 'feed' ? panel(rootUri) : settingsOrEmpty}
      </aside>
      {outlet &&
        createPortal(
          connection ? (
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
