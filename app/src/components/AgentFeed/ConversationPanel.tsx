import { useEffect, useState } from 'react'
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
function Transcript({ bucket, system }: { bucket: string; system: boolean }) {
  const entries = useLiveQuery(
    () => readEntries(bucket, system),
    [bucket, system]
  )
  if (!entries?.length)
    return (
      <p className="py-4 text-sm text-slate-500">
        {entries ? 'No messages to show.' : 'Loading messages…'}
      </p>
    )
  return (
    <ol aria-label="Conversation messages" className="space-y-3">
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
  const [query, setQuery] = useState(''),
    [nickname, setNickname] = useState<string | null>(null),
    [nameError, setNameError] = useState(''),
    [system, setSystem] = useState(false),
    [diagnostics, setDiagnostics] = useState(false)
  const tree = uri === rootUri,
    current = directory.find((r) => r.uri === uri)
  const executors = directory
    .filter((r) => !r.thread)
    .sort((a, b) => exeName(a.executor).localeCompare(exeName(b.executor)))
  const writable = executors.filter((r) => clientFor(topic, r.executor))
  const target = current
    ? address(current, directory)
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
  const moved = d.targetUri && d.targetUri !== recipient?.uri
  const canSend = recipient && !moved && !!clientFor(topic, recipient.executor)
  useEffect(() => {
    if (current?.unread) void markRead(current.uri)
  }, [current?.uri, current?.unread])
  const search = query.trim().toLowerCase()
  const groups = executors
    .map((r) => {
      const threads = directory.filter(
        (t) => t.thread && t.executor === r.executor
      )
      const match = ('@' + exeName(r.executor) + ' ' + r.executor)
        .toLowerCase()
        .includes(search)
      return {
        r,
        match,
        threads: threads
          .filter(
            (t) =>
              match ||
              (address(t, directory) + ' ' + t.thread)
                .toLowerCase()
                .includes(search)
          )
          .sort((a, b) => b.updated.localeCompare(a.updated)),
      }
    })
    .filter((g) => g.match || g.threads.length)
  return (
    <section
      aria-label={tree ? 'Agent feed' : 'Agent conversation'}
      id="agent-feed"
      className="flex h-full min-h-0 flex-col bg-slate-50 text-slate-900"
    >
      <div id="agent-feed-scroll" className="min-h-0 flex-1 overflow-auto">
        <main className="mx-auto max-w-3xl space-y-4 p-5 sm:p-7">
          <header>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">
              {tree ? 'Agent feed' : 'Conversation'}
            </p>
            <h1 className="break-words text-2xl font-semibold">
              {tree
                ? 'Conversations'
                : current
                  ? address(current, directory)
                  : 'Conversation unavailable'}
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              {tree
                ? 'Choose a thread to open it beside your notebooks.'
                : current
                  ? 'Only messages for this executor and thread are shown.'
                  : 'Reconnect to the original account and source to view this tab.'}
            </p>
          </header>
          <div id="feed-listening" className="flex items-center gap-3 text-xs">
            <span className="rounded-full bg-slate-200 px-2 py-1">
              {listening ? 'Listening' : 'Paused'}
            </span>
            <button className="underline" disabled={busy} onClick={pause}>
              {listening ? 'Pause' : 'Resume'}
            </button>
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
              <label className="block text-sm font-medium">
                Filter conversations
                <input
                  type="search"
                  className={field + ' mt-1'}
                  placeholder="Search executor, thread name or ID"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <ul aria-label="Executors and threads" className="space-y-3">
                {groups.map(({ r, threads }) => (
                  <li
                    key={r.uri}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-3"
                  >
                    <details open>
                      <summary className="cursor-pointer font-semibold">
                        {r.executor === UNATTRIBUTED
                          ? 'Unknown executor'
                          : '@' + exeName(r.executor)}{' '}
                        <span className="ml-1 text-xs font-normal text-slate-500">
                          {threads.length}{' '}
                          {threads.length === 1 ? 'thread' : 'threads'}
                        </span>
                      </summary>
                      <ul className="ml-2 mt-2 border-l border-slate-200 pl-3">
                        {threads.map((t) => (
                          <li key={t.uri}>
                            <button
                              className="w-full break-all rounded px-2 py-2 text-left text-sm hover:bg-slate-100"
                              onClick={() => openConversation(t, directory)}
                            >
                              {address(t, directory)}{' '}
                              {t.unread > 0 && (
                                <span className="rounded-full bg-blue-50 px-2 text-xs text-blue-800">
                                  {t.unread} unread
                                </span>
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                      {!threads.length && (
                        <p className="my-2 text-sm text-slate-500">
                          No threads observed yet.
                        </p>
                      )}
                      {clientFor(topic, r.executor) && (
                        <button
                          className="mt-2 text-sm font-medium text-blue-700"
                          disabled={busy}
                          onClick={() =>
                            change({
                              ...d,
                              to: address(r, directory),
                              open: true,
                            })
                          }
                        >
                          New thread on @{exeName(r.executor)}
                        </button>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
              {!groups.length && (
                <p className="rounded-lg border bg-white p-4 text-sm">
                  {query
                    ? 'No conversations match this filter.'
                    : 'Waiting for an executor. Incoming messages will populate this directory.'}
                </p>
              )}
              <button
                className="text-sm text-slate-600 underline"
                aria-expanded={diagnostics}
                onClick={() => setDiagnostics(!diagnostics)}
              >
                Unassigned events
              </button>
              {diagnostics && (
                <Transcript bucket={diagnosticsUri(scope)} system />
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
              <Transcript bucket={current.uri} system={system} />
            </>
          ) : null}
        </main>
      </div>
      <footer
        className="shrink-0 overflow-auto border-t border-slate-200 bg-white"
        style={{ maxHeight: '55%' }}
      >
        <div
          id="feed-compose"
          className="mx-auto max-w-3xl space-y-2 px-5 py-3"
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
                if (canSend && !busy) void send(d.to, d.text)
              }}
            >
              <label className="block text-xs font-medium">
                To
                <input
                  list="agent-addresses"
                  className={field}
                  disabled={busy}
                  value={d.to}
                  placeholder="@executor/thread"
                  onChange={(e) => change({ ...d, to: e.target.value })}
                />
              </label>
              <datalist id="agent-addresses">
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
                      ? 'Read only: no sending route is configured for this executor.'
                      : recipient.thread
                        ? 'Send a turn to this thread.'
                        : 'Start a new thread on this executor.'}
              </p>
              <button
                className={primary}
                disabled={!canSend || busy || !listening || !d.text.trim()}
              >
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
