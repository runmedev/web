/** A human mention is a label selector. Never reverse a dotted handle into
 * an email: e.g. a.b@example.org and a@b.example.org have the same handle. */
export function isHumanHandle(value: string) {
  const parts = value.split('.')
  return (
    value.length <= 63 &&
    parts.length >= 3 &&
    parts.every((s) => /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/.test(s))
  )
}

/** Keep the original address for attribution even if it cannot be a label. */
export function humanHandle(email: string) {
  const [user, domain, extra] = email.toLowerCase().split('@')
  if (!user || !domain?.includes('.') || extra !== undefined) return
  const handle = user + '.' + domain
  return isHumanHandle(handle) ? handle : undefined
}

/** Only explicit author attributes can supply people for filters and
 * suggestions. Like all attributes, these are publisher-supplied claims. */
export function humanAuthor(attrs?: Record<string, string>) {
  const email = attrs?.author
  if (
    typeof email === 'string' &&
    email.length <= 254 &&
    /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
  )
    return email
}
