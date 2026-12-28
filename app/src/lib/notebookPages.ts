import {
  allocatePositionBetween,
  comparePositionIds,
  validatePositionId,
} from './operationLog/positions'
import type { PositionId } from './operationLog/types'

export const PAGE_PREFIX = 'runme.dev/pages/'
export const DEFAULT_PAGE = PAGE_PREFIX + 'defaultPageId'
export const CELL_PAGE = 'runme.dev/pageId'
export const pageDeletedKey = (id: string) => PAGE_PREFIX + id + '/deleted'
export const pageNameKey = (id: string) => PAGE_PREFIX + id + '/name'
export const pagePositionKey = (id: string) => PAGE_PREFIX + id + '/position'

export interface NotebookPage {
  id: string
  name: string
  position: PositionId | null
  isDefault?: boolean
}

/** Keep a damaged or imported page openable even if its position is missing. */
export function notebookPages(
  metadata: Record<string, string>
): NotebookPage[] {
  const pages: NotebookPage[] = []
  for (const [key, name] of Object.entries(metadata)) {
    if (!key.startsWith(PAGE_PREFIX) || !key.endsWith('/name')) continue
    const id = key.slice(PAGE_PREFIX.length, -5)
    if (!id || id.includes('/') || metadata[pageDeletedKey(id)] === 'true')
      continue
    let position = null
    try {
      const candidate = JSON.parse(metadata[pagePositionKey(id)] ?? 'null')
      validatePositionId(candidate)
      position = candidate
    } catch {
      /* Missing positions sort last by stable ID. */
    }
    pages.push({ id, name, position, isDefault: metadata[DEFAULT_PAGE] === id })
  }
  return pages.sort(
    (a, b) =>
      (a.position && b.position
        ? comparePositionIds(a.position, b.position)
        : Number(!!b.position) - Number(!!a.position)) || (a.id < b.id ? -1 : 1)
  )
}

/** Reading order is Outline order, then source order within each page.
 * Keep the editable array untouched: numeric edits use its positions. */
export function groupCellsByPage<
  T extends { metadata: Record<string, string> },
>(notebook: { metadata: Record<string, string>; cells: T[] }) {
  const pages = notebookPages(notebook.metadata)
  const groups = (pages.length ? pages : [{ id: null, name: 'Main' }]).map(
    ({ id, name }) => ({ id, name, cells: [] as T[] })
  )
  const byId = new Map(groups.map((group) => [group.id, group]))
  const fallback = resolvePage(undefined, pages)
  for (const cell of notebook.cells) {
    const id = cell.metadata[CELL_PAGE] || fallback
    const group = byId.get(id ?? null) ?? groups[0]
    group.cells.push(cell)
  }
  return groups
}

/** Use a unique allocation site even for concurrent insertions in the same gap. */
export function pagePosition(
  left?: NotebookPage,
  right?: NotebookPage
): string {
  return JSON.stringify(
    allocatePositionBetween({
      left: left?.position ?? null,
      right: right?.position ?? null,
      actorId: crypto.randomUUID(),
      actorSequence: 1,
    })
  )
}

/** Unassigned cells stay on their original page. Dangling IDs still
 * recover on the first visible page, independently of the default. */
export function resolvePage(
  id: string | undefined,
  pages: NotebookPage[]
): string | undefined {
  if (!id) return pages.find((page) => page.isDefault)?.id ?? pages[0]?.id
  return pages.find((page) => page.id === id)?.id ?? pages[0]?.id
}

/** Pin the current fallback before moving pages in an older notebook or
 * one whose default was deleted. Never overwrite a live default on a move. */
export function movePageProperties(
  pages: NotebookPage[],
  id: string,
  left?: NotebookPage,
  right?: NotebookPage
): Record<string, string> {
  const changes = { [pagePositionKey(id)]: pagePosition(left, right) }
  if (pages.length && !pages.some((page) => page.isDefault))
    changes[DEFAULT_PAGE] = pages[0].id
  return changes
}

/** Create an ordinary stable ID and preserve preexisting unassigned cells on Main. */
export function createPageProperties(
  pages: NotebookPage[],
  name: string,
  materializeMain = true
) {
  if (!name.trim()) throw new Error('A page name is required.')
  const id = crypto.randomUUID()
  const changes: Record<string, string> = { [pageNameKey(id)]: name.trim() }
  let left = pages.at(-1)
  if (!left && materializeMain) {
    const main = crypto.randomUUID()
    const position = pagePosition()
    changes[pageNameKey(main)] = 'Main'
    changes[pagePositionKey(main)] = position
    left = { id: main, name: 'Main', position: JSON.parse(position) }
  }
  if (!pages.length) changes[DEFAULT_PAGE] = left?.id ?? id
  changes[pagePositionKey(id)] = pagePosition(left)
  return { id, changes }
}

/** A bare notebook opens at the top of the Outline. Only a linked cell
 * without an assignment needs the stable default for its membership. */
export function viewPage(
  pages: NotebookPage[],
  pageId?: string,
  linkedCell?: { metadata: Record<string, string> }
) {
  return resolvePage(
    pageId ?? (linkedCell ? linkedCell.metadata[CELL_PAGE] : pages[0]?.id),
    pages
  )
}
