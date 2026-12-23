// Kubernetes equality, set and existence requirements. A selector is an AND,
// and only the original Pub/Sub envelope attributes participate in matching.
const part = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/
const dns = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
function validKey(key: string) {
  const segments = key.split('/')
  return (
    segments.length <= 2 &&
    part.test(segments.at(-1)!) &&
    (segments.length === 1 ||
      (segments[0]!.length <= 253 &&
        segments[0]!.split('.').every((s) => s.length <= 63 && dns.test(s))))
  )
}
export function compileSelector(
  source: string
): (attributes: Record<string, string>) => boolean {
  if (typeof source !== 'string' || !source.trim() || source.length > 2048)
    throw new Error('Enter an attribute selector (up to 2048 characters).')
  const requirements: string[] = []
  let start = 0,
    depth = 0,
    quoted = false
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (quoted && c === '\\') {
      i++
      continue
    }
    if (c === '"') {
      quoted = !quoted
      continue
    }
    if (quoted) continue
    if (c === '(') depth++
    if (c === ')') depth--
    if (depth < 0 || depth > 1)
      throw new Error('Check the parentheses in your selector.')
    if (c === ',' && !depth) {
      requirements.push(source.slice(start, i))
      start = i + 1
    }
  }
  if (depth) throw new Error('Missing closing parenthesis in selector.')
  if (quoted) throw new Error('Unterminated quoted selector value.')
  requirements.push(source.slice(start))
  const checks = requirements.map((raw) => {
    const term = raw.trim()
    // Pub/Sub sender values may contain slashes, email addresses or commas.
    // Match a JSON-quoted RHS literally rather than interpreting its contents.
    const literal = /^([^\s()!,=]+)\s*(==|!=|=)\s*(".*")$/s.exec(term)
    if (literal && validKey(literal[1]!)) {
      const value = JSON.parse(literal[3]!)
      return (a: Record<string, string>) =>
        literal[2] === '!='
          ? a[literal[1]!] !== value
          : a[literal[1]!] === value
    }
    const m =
      /^([^\s()!,=]+)\s+(in|notin)\s*\(([^()]*)\)$/.exec(term) ??
      /^([^\s()!,=]+)\s*(==|!=|=)\s*([^\s,()]*)$/.exec(term)
    const key = m ? m[1]! : term.replace(/^!\s*/, '')
    if (!validKey(key))
      throw new Error('Invalid attribute requirement: ' + (term || '(empty)'))
    const operator = m ? m[2] : term.startsWith('!') ? 'absent' : 'exists'
    const values = m ? m[3]!.split(',').map((v) => v.trim()) : []
    if (values.some((v) => v !== '' && !part.test(v)))
      throw new Error('Invalid label value in: ' + term)
    return (a: Record<string, string>) => {
      const has = Object.prototype.hasOwnProperty.call(a, key)
      if (operator === 'exists') return has
      if (operator === 'absent') return !has
      const matches = has && values.includes(a[key]!)
      return operator === '!=' || operator === 'notin' ? !matches : matches
    }
  })
  return (attributes) => checks.every((check) => check(attributes))
}

/** Filter before deduplicating named replies so another feed's nonmatching
 * delivery can never hide the matching one. The store returns newest first. */
export function matchingPosts<T extends import('./pubsub').FeedPost>(
  selector: string,
  posts: T[]
) {
  const match = compileSelector(selector),
    seen = new Set<string>()
  return posts.filter((p) => {
    if (!p.attributes || !match(p.attributes)) return false
    if (p.attributes.protocol !== 'aisre-agent-v1' || !p.requestId) return true
    // A retry has a new broker ID. Preserve different respondents, revised
    // answers and changes of outcome on the same request.
    const { author, request_id } = p.attributes
    if (!author || !p.finalStatus || request_id !== p.requestId) return true
    const addresses = Object.entries(p.attributes)
      .filter(([key, value]) => key.startsWith('mention/') && value === 'true')
      .map(([key]) => key)
      .sort()
    if (!addresses.length) return true
    const key = JSON.stringify([
      p.requestId,
      author,
      p.finalStatus,
      p.text,
      addresses,
    ])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
