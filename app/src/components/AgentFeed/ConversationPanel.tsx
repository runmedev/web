import { FeedSettingsButton } from './FeedSettingsButton'
import { AgentDirectory } from './AgentDirectory'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  address,
  exeName,
  clientFor,
  resolveAddress,
  rootUri,
  UNATTRIBUTED,
  type Conversation,
} from '../../lib/agentFeed/conversations'
import {
  diagnosticsUri,
  markRead,
  nameConversation,
  readEntries,
  type Entry,
} from '../../lib/agentFeed/conversationStore'
import { showFeed } from '../../lib/agentFeed/controls'
import { showWorkspaceDocument } from '../../lib/workspaceDocuments/workspaceDocumentController'

export interface Draft {
  to: string
  text: string
  targetUri?: string
  open: boolean
}
export const secondary =
  'rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-slate-100 disabled:opacity-50'
const primary =
  'rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-50'
const field =
  'block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm'
export function openConversation(row: Conversation, directory: Conversation[]) {
  showWorkspaceDocument(row.uri, { title: address(row, directory) })
}
/** Read one transcript only. Busy executors cannot evict another thread's recent history. */
function Transcript({
  bucket,
  system,
  viewport,
}: {
  bucket: string
  system: boolean
  viewport: RefObject<HTMLDivElement | null>
}) {
  const list = useRef<HTMLOListElement>(null)
  const entries = useLiveQuery(
    // The UI is newest-first; WebMCP transcript reads stay chronological.
    async () => (await readEntries(bucket, system)).reverse(),
    [bucket, system]
  )
  const latestKey = entries?.[0]?.key
  useLayoutEffect(() => {
    const pane = viewport.current
    if (!latestKey || !pane || !list.current) return
    // Follow a new head, not every Dexie refresh. Never move the page,
    // neighboring panes, or keyboard focus in the composer.
    const listTop =
      pane.scrollTop +
      list.current.getBoundingClientRect().top -
      pane.getBoundingClientRect().top
    pane.scrollTop = listTop < pane.clientHeight / 2 ? 0 : listTop
  }, [bucket, latestKey, viewport])
  if (!entries?.length)
    return (
      <p className="py-4 text-sm text-slate-500">
        {entries ? 'No messages to show.' : 'Loading messages…'}
      </p>
    )
  return (
    <ol ref={list} aria-label="Conversation messages" className="space-y-3">
      {entries.map((e: Entry) => (
        <li
          key={e.key}
          className={
            'rounded-lg border px-4 py-3 ' +
            (e.system
              ? 'border-dashed border-slate-200 text-slate-500'
              : 'border-slate-200 bg-white')
          }
        >
          <header className="mb-1 flex items-baseline gap-3">
            <strong className="text-sm">{e.author}</strong>
            <time className="text-xs text-slate-500" dateTime={e.time}>
              {new Date(e.time).toLocaleString()}
            </time>
          </header>
          <p className="whitespace-pre-wrap break-words text-sm">{e.text}</p>
        </li>
      ))}
    </ol>
  )
}
interface Props {
  uri: string
  activeUri: string
  directory: Conversation[]
  scope: string
  topic: string
  listening: boolean
  busy: boolean
  draft: Draft | undefined
  change: (draft: Draft) => void
  send: (to: string, text: string) => Promise<void>
  pause: () => void
  error: string
  notice: string
}
/** Directory, transcript and composer are deliberately separate surfaces. The target is
 * always visible and editable; clicking a thread only navigates and never publishes. */
export function ConversationPanel({
  uri,
  activeUri,
  directory,
  scope,
  topic,
  listening,
  busy,
  draft,
  change,
  send,
  pause,
  error,
  notice,
}: Props) {
  const [nickname, setNickname] = useState<string | null>(null),
    [nameError, setNameError] = useState(''),
    [system, setSystem] = useState(false),
    [diagnostics, setDiagnostics] = useState(false)
  const conversationViewport = useRef<HTMLDivElement>(null)
  const diagnosticsViewport = useRef<HTMLDivElement>(null)
  const tree = uri === rootUri,
    current = directory.find((r) => r.uri === uri)
  const executors = directory
    .filter((r) => !r.thread)
    .sort((a, b) => exeName(a.executor).localeCompare(exeName(b.executor)))
  const writable = executors.filter((r) => clientFor(topic, r.executor))
  // The directory starts a fresh draft, so only inherit a writable selection.
  // Inside a read-only thread never silently redirect the user's reply.
  const defaultThread =
    current ??
    directory.find((r) => r.uri === activeUri && clientFor(topic, r.executor))
  const target = defaultThread
    ? address(defaultThread, directory)
    : writable.length === 1
      ? address(writable[0]!, directory)
      : ''
  const d = draft ?? { to: target, text: '', open: false }
  let recipient: Conversation | undefined
  try {
    recipient = resolveAddress(d.to.trim(), directory)
  } catch {
    /* Display a local validation hint below. */
  }
  const readOnlyReason = (row: Conversation) =>
    row.executor === UNATTRIBUTED
      ? 'Read only: this history has no executor ID, so Runme cannot route a reply to this thread.'
      : 'Read only: ' +
        address(row, directory).split('/')[0] +
        ' has no sending route on this topic.'
  const readOnly = current && !clientFor(topic, current.executor)
  const moved = d.targetUri && d.targetUri !== recipient?.uri
  const canSend = recipient && !moved && !!clientFor(topic, recipient.executor)
  const canSubmit = !!canSend && !busy && listening && !!d.text.trim()
  const shortcutHintId = tree
    ? 'directory-compose-keys'
    : 'conversation-compose-keys'
  useEffect(() => {
    if (current?.unread) void markRead(current.uri)
  }, [current?.uri, current?.unread])
  return (
    <section
      aria-label={tree ? 'Agent feed' : 'Agent conversation'}
      id={tree ? 'agent-directory' : 'agent-conversation'}
      className={
        'flex h-full min-h-0 flex-col ' +
        (tree ? 'bg-nb-surface text-nb-text' : 'bg-slate-50 text-slate-900')
      }
    >
      <div
        ref={conversationViewport}
        id={tree ? 'agent-directory-scroll' : 'agent-conversation-scroll'}
        className="min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
      >
        <div
          className={
            tree
              ? 'flex h-full min-h-0 flex-col gap-2 px-2 py-1'
              : 'mx-auto max-w-3xl space-y-4 p-5 sm:p-7'
          }
        >
          {!tree && (
            <header>
              <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">
                Conversation
              </p>
              <h1 className="break-words text-2xl font-semibold">
                {current
                  ? address(current, directory)
                  : 'Conversation unavailable'}
              </h1>
              <p className="mt-1 text-sm text-slate-600">
                {current
                  ? 'Only messages for this executor and thread are shown.'
                  : 'Reconnect to the original account and source to view this tab.'}
              </p>
            </header>
          )}
          <div data-feed-listening className="flex items-center gap-3 text-xs">
            {tree && (
              <h2 className="mr-auto py-1.5 text-base font-semibold">Agents</h2>
            )}
            <span className="rounded-full bg-slate-200 px-2 py-1">
              {listening ? 'Listening' : 'Paused'}
            </span>
            <button className="underline" disabled={busy} onClick={pause}>
              {listening ? 'Pause' : 'Resume'}
            </button>
            {tree && <FeedSettingsButton />}
            {!tree && (
              <button
                className="underline"
                onClick={() => void showFeed('feed')}
              >
                All conversations
              </button>
            )}
          </div>
          {current && (
            <>
              {nickname === null ? (
                <button
                  className="text-sm text-blue-700"
                  onClick={() => {
                    setNameError('')
                    setNickname(current.localAlias || current.alias)
                  }}
                >
                  Name this thread
                </button>
              ) : (
                <form
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void nameConversation(current, nickname)
                      .then(() => {
                        openConversation(
                          {
                            ...current,
                            localAlias: nickname.trim().toLowerCase(),
                          },
                          directory
                        )
                        setNickname(null)
                      })
                      .catch((e) => setNameError(String(e)))
                  }}
                >
                  <label className="text-sm">
                    Local thread name
                    <input
                      className={field}
                      value={nickname}
                      onChange={(e) => setNickname(e.target.value)}
                      maxLength={60}
                    />
                  </label>
                  <button className={secondary}>Save name</button>{' '}
                  <button
                    type="button"
                    className={secondary}
                    onClick={() => setNickname(null)}
                  >
                    Cancel
                  </button>
                  {nameError && <p role="alert">{nameError}</p>}
                </form>
              )}
            </>
          )}
          {tree ? (
            <>
              <AgentDirectory
                directory={directory}
                topic={topic}
                activeUri={activeUri}
                busy={busy}
                open={(row) => openConversation(row, directory)}
                compose={(row) =>
                  change({ ...d, to: address(row, directory), open: true })
                }
              />
              <button
                className="self-start text-sm text-nb-text-muted underline"
                aria-expanded={diagnostics}
                onClick={() => setDiagnostics(!diagnostics)}
              >
                Unassigned events
              </button>
              {diagnostics && (
                <div
                  id="agent-unassigned-scroll"
                  ref={diagnosticsViewport}
                  className="max-h-[40%] shrink-0 overflow-auto [overflow-anchor:none]"
                >
                  <Transcript
                    bucket={diagnosticsUri(scope)}
                    system
                    viewport={diagnosticsViewport}
                  />
                </div>
              )}
            </>
          ) : current ? (
            <>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={system}
                  onChange={(e) => setSystem(e.target.checked)}
                />{' '}
                Show system events
              </label>
              <Transcript
                bucket={current.uri}
                system={system}
                viewport={conversationViewport}
              />
            </>
          ) : null}
        </div>
      </div>
      <footer
        className="shrink-0 overflow-auto border-t border-slate-200 bg-white"
        style={{ maxHeight: '55%' }}
      >
        <div
          id={tree ? 'directory-compose' : 'conversation-compose'}
          className={
            tree
              ? 'space-y-2 px-2 py-2'
              : 'mx-auto max-w-3xl space-y-2 px-5 py-3'
          }
        >
          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="text-sm text-slate-600">
              {notice}
            </p>
          )}
          {d.open ? (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (canSubmit) void send(d.to, d.text)
              }}
            >
              <label className="block text-xs font-medium">
                To
                <input
                  list={tree ? 'directory-addresses' : 'conversation-addresses'}
                  className={field}
                  disabled={busy}
                  value={d.to}
                  placeholder="@executor/thread"
                  onChange={(e) => change({ ...d, to: e.target.value })}
                />
              </label>
              <datalist
                id={tree ? 'directory-addresses' : 'conversation-addresses'}
              >
                {directory
                  .filter((r) => r.executor !== UNATTRIBUTED)
                  .map((r) => (
                    <option key={r.uri} value={address(r, directory)} />
                  ))}
              </datalist>
              <label className="block text-xs font-medium">
                Message
                <textarea
                  aria-label="Message"
                  aria-describedby={shortcutHintId}
                  onKeyDown={(e) => {
                    if (
                      e.key !== 'Enter' ||
                      e.shiftKey ||
                      e.altKey ||
                      e.ctrlKey ||
                      e.metaKey ||
                      e.nativeEvent.isComposing ||
                      e.nativeEvent.keyCode === 229
                    )
                      return
                    e.preventDefault()
                    e.stopPropagation()
                    if (!e.repeat && canSubmit)
                      e.currentTarget.form?.requestSubmit()
                  }}
                  className={field}
                  rows={2}
                  autoFocus
                  disabled={busy}
                  maxLength={4000}
                  value={d.text}
                  onChange={(e) => change({ ...d, text: e.target.value })}
                />
              </label>
              <p className="text-xs text-slate-600">
                {moved
                  ? 'Address changed. Select the intended recipient again.'
                  : !recipient
                    ? 'Choose a discovered address.'
                    : !canSend
                      ? readOnlyReason(recipient)
                      : recipient.thread
                        ? 'Send a turn to this thread.'
                        : 'Start a new thread on this executor.'}
              </p>
              <p id={shortcutHintId} className="text-xs text-nb-text-muted">
                Enter to send · Shift+Enter for a new line
              </p>
              <button type="submit" className={primary} disabled={!canSubmit}>
                {busy ? 'Sending…' : 'Send message'}
              </button>{' '}
              <button
                type="button"
                className={secondary}
                disabled={busy}
                onClick={() => change({ ...d, open: false })}
              >
                Minimize
              </button>
            </form>
          ) : readOnly && (!draft || !canSend) ? (
            <div id="read-only-thread-actions" className="space-y-2">
              <p className="text-sm text-nb-text-muted">
                {readOnlyReason(current)}
              </p>
              {writable.map((row) => (
                <button
                  key={row.uri}
                  type="button"
                  className={secondary}
                  disabled={busy}
                  onClick={() =>
                    change({ ...d, to: address(row, directory), open: true })
                  }
                >
                  New thread on {address(row, directory)}
                </button>
              ))}
            </div>
          ) : (
            <button
              className={primary}
              disabled={!tree && !current}
              onClick={() => change({ ...d, open: true })}
            >
              Compose
            </button>
          )}
        </div>
      </footer>
    </section>
  )
}
