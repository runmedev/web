import remarkParse from 'remark-parse'
import { unified } from 'unified'

import { isMentionHandle } from './identity'

const markdown = unified().use(remarkParse)

/** Preserve source offsets for completion. Only prose can route a message.
 * Read original source so escaped or encoded @ characters stay inert. */
export function mentionSource(text: string) {
  if (!text.includes('@')) return text
  const chars = text.split('')
  const hide = (start: number, end: number) => chars.fill(' ', start, end)
  type Node = {
    type: string
    position?: { start: { offset?: number }; end: { offset?: number } }
    children?: Node[]
  }
  // Mask URLs before interpreting emphasis, including URLs containing stars.
  for (const match of text.matchAll(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi))
    hide(match.index, match.index + match[0].length)
  const walk = (node: Node) => {
    const start = node.position?.start.offset,
      end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    if (
      [
        'blockquote',
        'code',
        'inlineCode',
        'link',
        'linkReference',
        'image',
        'imageReference',
        'definition',
        'html',
      ].includes(node.type)
    ) {
      hide(start, end)
      return
    }
    // Ignore only delimiters recognized by Markdown. Literal underscores
    // inside email handles must survive. Never split a word into an address.
    if (node.type === 'emphasis' || node.type === 'strong') {
      const width = node.type === 'strong' ? 2 : 1
      if (!start || /[\s([{,;]/.test(chars[start - 1]!))
        hide(start, start + width)
      if (end === text.length || /[\s.,;:!?…()[\]{}]/.test(chars[end]!))
        hide(end - width, end)
    }
    node.children?.forEach(walk)
  }
  walk(markdown.parse(text))
  // Plain quotes can also contain standalone-looking tags.
  return chars
    .join('')
    .replace(/"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\w)'[^'\n]*'(?!\w)/g, (s) =>
      ' '.repeat(s.length)
    )
}

/** Each standalone address yields exactly one key, without suffix expansion. */
export function mentionAttributes(text: string) {
  const attrs: Record<string, string> = {}
  for (const match of mentionSource(text).matchAll(
    /(?:^|[\s([{,;])@([^\s,;:!?…()[\]{}]+)/g
  )) {
    const mention = match[1]!.replace(/[.]+$/, '').toLowerCase()
    if (!isMentionHandle(mention))
      throw new Error('Invalid mention: @' + mention)
    attrs['mention/' + mention] = 'true'
  }
  return attrs
}
