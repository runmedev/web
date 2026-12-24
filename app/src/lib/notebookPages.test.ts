import { describe, expect, it } from 'vitest'

import {
  DEFAULT_PAGE,
  createPageProperties,
  movePageProperties,
  notebookPages,
  pageDeletedKey,
  pageNameKey,
  pagePosition,
  pagePositionKey,
  resolvePage,
} from './notebookPages'

describe('notebook pages', () => {
  it('keeps the original default after renaming and reordering', () => {
    const { id, changes } = createPageProperties([], 'Investigation')
    const main = notebookPages(changes)[0]!.id
    expect(changes[DEFAULT_PAGE]).toBe(main)
    expect(main).not.toBe('default')
    const original = notebookPages(changes)
    expect(original.map((p) => p.name)).toEqual(['Main', 'Investigation'])
    const metadata = {
      ...changes,
      [pageNameKey(main)]: 'Notes',
      [pagePositionKey(id)]: pagePosition(undefined, original[0]),
    }
    expect(notebookPages(metadata).map((p) => p.name)).toEqual([
      'Investigation',
      'Notes',
    ])
    expect(resolvePage(undefined, notebookPages(metadata))).toBe(main)
    expect(resolvePage(main, notebookPages(metadata))).toBe(main)
  })
  it('pins a legacy fallback and recovers from a deleted default', () => {
    const { id, changes } = createPageProperties([], 'Notes', false)
    expect(changes[DEFAULT_PAGE]).toBe(id)
    const extra = createPageProperties(notebookPages(changes), 'Notes')
    const metadata = { ...changes, ...extra.changes, [DEFAULT_PAGE]: 'missing' }
    const pages = notebookPages(metadata)
    const moved = { ...metadata, ...movePageProperties(pages, id, pages[1]) }
    expect(notebookPages(moved)[0].id).toBe(extra.id)
    expect(resolvePage(undefined, notebookPages(moved))).toBe(id)
    expect(
      resolvePage(
        undefined,
        notebookPages({ ...moved, [pageDeletedKey(id)]: 'true' })
      )
    ).toBe(extra.id)
  })
  it('recovers dangling references and keeps a deleted page hidden after concurrent renaming', () => {
    const { id, changes } = createPageProperties([], 'Temporary')
    const live = notebookPages({
      ...changes,
      [pageDeletedKey(id)]: 'true',
      [pageNameKey(id)]: 'Renamed',
    })
    expect(resolvePage(id, live)).toBe(notebookPages(changes)[0]!.id)
    expect(resolvePage(undefined, [])).toBeUndefined()
  })
})
