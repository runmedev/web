import type { ModelContextLike } from './desktopTools'

/** Native WebMCP belongs to the document. Older browser previews used navigator. */
export function browserModelContext(): ModelContextLike | null {
  for (const host of [document, navigator]) {
    const api = (host as { modelContext?: ModelContextLike }).modelContext
    if (typeof api?.registerTool === 'function') return api
  }
  return null
}
