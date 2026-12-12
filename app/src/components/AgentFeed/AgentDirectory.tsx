import { useState } from 'react'
import {
  ChatBubbleLeftIcon,
  ChevronRightIcon,
  FolderIcon,
  PlusIcon,
} from '@heroicons/react/24/outline'
import {
  address,
  clientFor,
  exeName,
  UNATTRIBUTED,
  type Conversation,
} from '../../lib/agentFeed/conversations'

/** An Explorer-style disclosure list. Selection is the actual document URI, not
 * independent sidebar state, so switching/closing workspace tabs updates the highlight. */
export function AgentDirectory({
  directory,
  topic,
  activeUri,
  busy,
  open,
  compose,
}: {
  directory: Conversation[]
  topic: string
  activeUri: string
  busy: boolean
  open: (row: Conversation) => void
  compose: (row: Conversation) => void
}) {
  const [query, setQuery] = useState(''),
    [collapsed, setCollapsed] = useState<Set<string>>(() => new Set()),
    [filteredClosed, setFilteredClosed] = useState<Set<string>>(() => new Set())
  const search = query.trim().toLowerCase()
  const closed = search ? filteredClosed : collapsed
  const toggleClosed = search ? setFilteredClosed : setCollapsed
  const groups = directory
    .filter((r) => !r.thread)
    .sort((a, b) => exeName(a.executor).localeCompare(exeName(b.executor)))
    .map((r) => {
      const match = (exeName(r.executor) + ' ' + r.executor)
        .toLowerCase()
        .includes(search.replace(/^@/, ''))
      const threads = directory
        .filter(
          (t) =>
            t.thread &&
            t.executor === r.executor &&
            (match ||
              (address(t, directory) + ' ' + t.thread)
                .toLowerCase()
                .includes(search))
        )
        .sort((a, b) => b.updated.localeCompare(a.updated))
      return { r, threads, match }
    })
    .filter((g) => g.match || g.threads.length)
  return (
    <nav
      aria-label="Executors and threads"
      className="flex min-h-0 flex-1 flex-col gap-2"
    >
      <input
        type="search"
        aria-label="Filter conversations"
        placeholder="Filter agents and threads…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setFilteredClosed(new Set())
        }}
        className="w-full rounded-nb-sm border border-nb-border bg-nb-bg px-2 py-1.5 text-sm text-nb-text"
      />
      <ul className="min-h-0 flex-1 overflow-auto rounded-nb-sm border border-nb-border py-1">
        {groups.map(({ r, threads }) => {
          const expanded = !closed.has(r.uri),
            name =
              r.executor === UNATTRIBUTED
                ? 'Unknown executor'
                : '@' + exeName(r.executor)
          return (
            <li key={r.uri}>
              <div data-agent-row className="flex items-center pr-1">
                <button
                  type="button"
                  aria-expanded={expanded}
                  title={r.executor === UNATTRIBUTED ? name : r.executor}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-nb-sm px-2 py-1.5 text-left text-sm hover:bg-nb-surface-2"
                  onClick={() =>
                    toggleClosed((prev) => {
                      const next = new Set(prev)
                      if (next.has(r.uri)) next.delete(r.uri)
                      else next.add(r.uri)
                      return next
                    })
                  }
                >
                  <ChevronRightIcon
                    aria-hidden="true"
                    className={
                      'h-3 w-3 shrink-0 ' + (expanded ? 'rotate-90' : '')
                    }
                  />
                  <FolderIcon
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-nb-text-muted"
                  />
                  <span className="truncate">{name}</span>
                </button>
                {clientFor(topic, r.executor) && (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={'New thread on ' + name}
                    title={'New thread on ' + name}
                    className="rounded-nb-sm p-1.5 text-nb-text-muted hover:bg-nb-surface-2"
                    onClick={() => compose(r)}
                  >
                    <PlusIcon aria-hidden="true" className="h-4 w-4" />
                  </button>
                )}
              </div>
              {expanded && (
                <ul className="ml-5 border-l border-nb-border pl-1">
                  {threads.map((t) => {
                    const to = address(t, directory),
                      selected = t.uri === activeUri
                    return (
                      <li key={t.uri}>
                        <button
                          type="button"
                          aria-label={to}
                          aria-current={selected ? 'page' : undefined}
                          title={to}
                          onClick={() => open(t)}
                          className={
                            'flex w-full items-center gap-2 rounded-nb-sm px-2 py-1.5 text-left text-sm ' +
                            (selected
                              ? 'bg-nb-surface-2 font-semibold'
                              : 'hover:bg-nb-surface-2')
                          }
                        >
                          <ChatBubbleLeftIcon
                            aria-hidden="true"
                            className="h-4 w-4 shrink-0 text-nb-text-muted"
                          />
                          <span className="truncate">
                            {to.slice(to.indexOf('/') + 1)}
                          </span>
                          {t.unread > 0 && (
                            <span className="ml-auto text-xs text-blue-700">
                              {t.unread} unread
                            </span>
                          )}
                        </button>
                      </li>
                    )
                  })}
                  {!threads.length && (
                    <li className="px-2 py-1 text-xs text-nb-text-muted">
                      No threads observed yet.
                    </li>
                  )}
                </ul>
              )}
            </li>
          )
        })}
        {!groups.length && (
          <li className="p-2 text-sm text-nb-text-muted">
            {query
              ? 'No matching agents or threads.'
              : 'Waiting for an executor…'}
          </li>
        )}
      </ul>
    </nav>
  )
}
