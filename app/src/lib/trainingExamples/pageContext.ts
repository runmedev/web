import type { parser_pb } from '../../runme/client'
import { CELL_PAGE, notebookPages, pageDeletedKey } from '../notebookPages'
import type { PreparedExample } from './payloads'
import { replayContent } from './payloads'

type Page = { page: string; name?: string; cells: string[] }
export type PageContext = { before: Page[]; after: Page[] }

/** Build the same cell aliases as the content normalizer. Only the graded cell
 * takes its assignment from the proposal. Siblings retain their baseline state. */
export function proposalPages(
  before: parser_pb.Notebook,
  after: parser_pb.Notebook,
  initial: string[],
  proposed: string[],
  target?: string
): PageContext | undefined {
  const aliases = new Map(
    [...new Set([...initial, ...proposed])].map((id, i) => [
      id,
      'cell-' + (i + 1),
    ])
  )
  const pageAliases = new Map<string, string>()
  const basePages = notebookPages(before.metadata)
  const endPages = notebookPages(after.metadata)
  const assignments = (doc: parser_pb.Notebook) =>
    new Map(doc.cells.map((c) => [c.refId, c.metadata?.[CELL_PAGE]]))
  const base = assignments(before),
    end = assignments(after)
  let available = false
  function outline(ids: string[], isProposal: boolean) {
    const groups = new Map<string, Page>()
    for (const id of ids) {
      const changed = isProposal && (target === undefined || id === target)
      const pages = changed ? endPages : basePages
      const metadata = changed ? after.metadata : before.metadata
      const assigned = (changed ? end : base).get(id)
      const key =
        (assigned && metadata[pageDeletedKey(assigned)] !== 'true'
          ? assigned
          : pages[0]?.id) ?? ''
      if (key) available = true
      const name = pages.find((page) => page.id === key)?.name
      if (!pageAliases.has(key))
        pageAliases.set(key, 'page-' + (pageAliases.size + 1))
      const group = groups.get(key) ?? {
        page: pageAliases.get(key)!,
        ...(name && { name }),
        cells: [] as string[],
      }
      group.cells.push(aliases.get(id)!)
      groups.set(key, group)
    }
    const order = new Set([
      ...(isProposal ? endPages : basePages).map((p) => p.id),
      ...groups.keys(),
    ])
    return [...order].flatMap((key) =>
      groups.has(key) ? [groups.get(key)!] : []
    )
  }
  const result = {
    before: outline(initial, false),
    after: outline(proposed, true),
  }
  return available ? result : undefined
}

/** Whitelist a recipe's outline and bind each side to its normalized content cells. */
export function checkedPages(
  context: PageContext,
  input: PreparedExample
): PageContext {
  const side = (pages: Page[], ids: string[]) => {
    if (!Array.isArray(pages)) throw new Error('Invalid page context')
    const remaining = new Set(ids),
      seen = new Set<string>()
    const result = pages.map((p) => {
      if (
        !p ||
        !/^page-[1-9]\d*$/.test(p.page) ||
        typeof p.page !== 'string' ||
        seen.has(p.page) ||
        !Array.isArray(p.cells) ||
        !p.cells.length ||
        (p.name !== undefined && typeof p.name !== 'string')
      )
        throw new Error('Invalid page outline')
      seen.add(p.page)
      const cells = p.cells.map((id) => {
        if (!remaining.delete(id)) throw new Error('Invalid page membership')
        return id
      })
      return { page: p.page, ...(p.name && { name: p.name }), cells }
    })
    if (remaining.size) throw new Error('Incomplete page membership')
    return result
  }
  return {
    before: side(
      context.before,
      input.initial.map((c) => c.cell_id)
    ),
    after: side(
      context.after,
      replayContent(input.initial, input.operations).map((c) => c.cell_id)
    ),
  }
}

export function hasPageChange(context?: PageContext) {
  return (
    !!context &&
    JSON.stringify(context.before) !== JSON.stringify(context.after)
  )
}
