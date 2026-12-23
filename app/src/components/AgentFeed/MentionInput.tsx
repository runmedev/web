import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { mentionSource } from '../../lib/agentFeed/mentions'
import { authorHandle } from '../../lib/agentFeed/identity'
import type { FeedPost } from '../../lib/agentFeed/pubsub'

/** Suggest explicit authors from this source's bounded delivery window. The parent
 * remounts on source changes. No directory lookups or persisted address book. */
export function MentionInput({
  text,
  change,
  posts,
  postingAs,
  busy,
  send,
  className,
}: {
  text: string
  change: (text: string) => void
  posts?: FeedPost[]
  postingAs?: string
  busy: boolean
  send?: () => void
  className: string
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const [caret, setCaret] = useState<number>()
  const restore = useRef<number | null>(null)
  const authors = useMemo(() => {
    const names = new Set([
      postingAs,
      ...(posts ?? []).map((p) => p.attributes?.author),
    ])
    return Array.from(names).flatMap((author) => {
      const handle = authorHandle(author)
      return handle ? [{ author, handle }] : []
    })
  }, [postingAs, posts])

  // Complete a standalone token, never an email or part of an agent route.
  const source = useMemo(() => mentionSource(text), [text])
  const prefix =
    caret !== undefined && /^[\s,;:!?…()[\]{}]|^$/.test(source.slice(caret))
      ? /(?:^|[\s([{,;])@([a-z0-9_.-]*)$/i
          .exec(source.slice(0, caret))?.[1]
          ?.toLowerCase()
      : undefined
  const suggestions =
    prefix === undefined
      ? []
      : authors
          .filter(
            ({ handle }) =>
              handle !== prefix &&
              handle.startsWith(prefix) &&
              text.length + handle.length - prefix.length <= 4000
          )
          .slice(0, 5)

  // Restore the insertion point after React commits the controlled value.
  useLayoutEffect(() => {
    if (restore.current === null) return
    input.current?.focus()
    input.current?.setSelectionRange(restore.current, restore.current)
    restore.current = null
  }, [text])

  return (
    <>
      <label className="block text-sm">
        Message
        <textarea
          ref={input}
          aria-label="Message"
          rows={2}
          required
          maxLength={4000}
          className={className}
          placeholder="Write a message…"
          disabled={busy}
          value={text}
          onSelect={({ currentTarget: el }) =>
            setCaret(
              el.selectionStart === el.selectionEnd
                ? el.selectionEnd
                : undefined
            )
          }
          onChange={({ target }) => {
            change(target.value)
            setCaret(target.selectionEnd)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
              return
            if (e.key === 'Escape') setCaret(undefined)
            if (e.key === 'ArrowDown' && first.current) {
              e.preventDefault()
              first.current.focus()
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (!e.repeat) send?.()
            }
          }}
        />
      </label>
      {suggestions.length > 0 && (
        <ul aria-label="Authors to mention" className="space-y-1">
          {suggestions.map(({ author, handle }, i) => (
            <li key={author}>
              <button
                ref={i === 0 ? first : undefined}
                type="button"
                disabled={busy}
                className="block w-full break-all rounded-nb-sm px-2 py-1 text-left text-sm hover:bg-nb-surface-2 focus:bg-nb-surface-2"
                onClick={() => {
                  if (caret === undefined || prefix === undefined) return
                  const before = text.slice(0, caret - prefix.length) + handle
                  restore.current = before.length
                  change(before + text.slice(caret))
                }}
              >
                @{handle}{' '}
                {author !== handle && (
                  <span className="text-xs text-nb-text-muted">{author}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
