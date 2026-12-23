/** One exact selector key per handle. The suffix after "mention/" must fit
 * in a single label name. Keep support for underscores in email handles. */
export function isMentionHandle(value: string) {
  const parts = value.split('.')
  const label =
    parts.length >= 3
      ? /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/
      : /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
  return value.length <= 63 && parts.every((s) => label.test(s))
}

/** Keep the original address for attribution even if it cannot be a label. */
export function humanHandle(email: string) {
  const [user, domain, extra] = email.toLowerCase().split('@')
  if (!user || !domain?.includes('.') || extra !== undefined) return
  const handle = user + '.' + domain
  return isMentionHandle(handle) ? handle : undefined
}

/** Never reverse a handle into an email. Different addresses can share a handle. */
export function authorHandle(author?: string) {
  if (typeof author !== 'string' || author.length > 254) return
  if (author.includes('@')) return humanHandle(author)
  // Never suggest a broadcast or a team from a publisher's claimed name.
  return author.includes('.') && isMentionHandle(author) ? author : undefined
}
