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
  const walk = (node: Node) => {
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
      const start = node.position?.start.offset,
        end = node.position?.end.offset
      if (start !== undefined && end !== undefined) hide(start, end)
    } else node.children?.forEach(walk)
  }
  walk(markdown.parse(text))
  // Plain quotes and URL fragments can also contain standalone-looking tags.
  return chars
    .join('')
    .replace(
      /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<!\w)'[^'\n]*'(?!\w)|\b(?:https?:\/\/|www\.)\S+/gi,
      (s) => ' '.repeat(s.length)
    )
}

/** Each standalone address yields exactly one key, without suffix expansion. */
export function mentionAttributes(text: string) {
  const attrs: Record<string, string> = {}
  for (const match of mentionSource(text).matchAll(
    /(?:^|[\s([{,;])@([^\s,;:!?()[\]{}]+)/g
  )) {
    const mention = match[1]!.replace(/[.]+$/, '').toLowerCase()
    if (!isMentionHandle(mention))
      throw new Error('Invalid mention: @' + mention)
    attrs['mention/' + mention] = 'true'
  }
  return attrs
}
