import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

const bareImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/

function isRaster(src: string) {
  try {
    const [type, encoded] = src.split(';base64,')
    if (encoded.length % 4 !== 0) return false
    const head = atob(encoded.slice(0, 16))
    switch (type) {
      case 'data:image/png':
        return head.startsWith('\x89PNG\r\n\x1a\n')
      case 'data:image/jpeg':
        return head.startsWith('\xff\xd8\xff')
      case 'data:image/gif':
        return /^GIF8[79]a/.test(head)
      case 'data:image/webp':
        return head.startsWith('RIFF') && head.slice(8) === 'WEBP'
      default:
        return false
    }
  } catch {
    return false
  }
}

// No raw HTML, remote image requests, relative app actions or scriptable links.
// The URL transform and renderers apply equally to Markdown links and GFM autolinks.
const components: Components = {
  a: ({ href, children }) =>
    href ? (
      <a
        className="text-nb-accent underline"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  img: ({ src, alt }) =>
    src ? (
      <img
        className="my-1 block max-h-80 max-w-full object-contain"
        loading="lazy"
        src={src}
        alt={alt || 'Feed image'}
      />
    ) : (
      <span>{alt || 'Image'}</span>
    ),
}

function safeUrl(url: string, key: string) {
  if (key === 'src') return bareImage.test(url) && isRaster(url) ? url : ''
  if (!/^https?:\/\//i.test(url)) return ''
  try {
    return new URL(url).href
  } catch {
    return ''
  }
}

/** Render only the cached payload. Parsing is memoized so new arrivals do not
 * reparse the rest of a potentially long feed. */
export const CachedMessageBody = memo(function CachedMessageBody({
  text,
}: {
  text: string
}) {
  if (!text) return null
  return (
    <ReactMarkdown
      className="min-w-0 space-y-2 break-words text-base leading-relaxed [overflow-wrap:anywhere] [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_table]:block [&_table]:overflow-x-auto [&_h1]:font-bold [&_h2]:font-bold [&_h3]:font-bold"
      remarkPlugins={[remarkGfm]}
      skipHtml
      components={components}
      urlTransform={safeUrl}
    >
      {bareImage.test(text) ? '![Feed image](' + text + ')' : text}
    </ReactMarkdown>
  )
})
