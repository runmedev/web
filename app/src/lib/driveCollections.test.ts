// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { driveFileUrl } from '../storage/drive'
import {
  GOOGLE_DOC_MIME_TYPE,
  buildCollectionLink,
  collectionSearch,
  collectionSelector,
  compareCollectionEditions,
  listCollectionEditions,
  parseCollectionSearch,
  setCollectionLabel,
} from './driveCollections'

const folder = {
  mimeType: 'application/vnd.google-apps.folder',
  driveId: 'team-drive',
}
const selector = { folderId: 'reports-folder', label: "team's \\ reports" }

describe('Drive collections', () => {
  it('keeps an unrelated query when leaving a direct report', () => {
    const params = new URLSearchParams({ query: 'notes', report: 'example' })
    expect(collectionSearch(params).toString()).toBe('query=notes')
  })

  it('sorts valid timestamps ahead of missing dates and breaks ties by file ID', () => {
    const epoch = '1970-01-01T00:00:00Z'
    const editions = [
      { id: 'A-missing', createdTime: '' },
      { id: 'a', createdTime: epoch },
      { id: 'A', createdTime: epoch },
    ]
    expect(editions.sort(compareCollectionEditions).map(({ id }) => id)).toEqual(
      ['A', 'a', 'A-missing']
    )
  })

  it('encodes a selector-only latest link with the folder resource key', () => {
    const url = new URL(
      buildCollectionLink({ ...selector, folderResourceKey: 'folder-key' })
    )
    expect(url.searchParams.get('collectionFolderKey')).toBe('folder-key')
    expect(parseCollectionSearch(url.searchParams)).toEqual({
      ...selector,
      folderResourceKey: 'folder-key',
    })
    expect(url.searchParams.get('edition')).toBeNull()
    expect(collectionSelector("bad' id", 'reports')).toBeNull()

    const params = collectionSearch(
      new URLSearchParams('session=tab&edition=old'),
      selector
    )
    expect(params.get('collection')).toBe(selector.label)
    expect(params.get('query')).toBe("'reports-folder' in parents")
    expect(params.get('collectionFolder')).toBeNull()
    expect(params.get('edition')).toBeNull()
    expect(params.get('session')).toBe('tab')
  })

  it('scopes the Drive query, pages through history, and chooses latest by creation', async () => {
    const getFileFields = vi.fn().mockResolvedValue(folder)
    const search = vi
      .fn()
      .mockResolvedValueOnce({
        nextPageToken: 'second',
        files: [
          {
            id: 'old',
            uri: driveFileUrl('old'),
            name: 'old.runme',
            mimeType: 'application/octet-stream',
            createdTime: '2026-12-01T00:00:00Z',
            modifiedTime: '2026-12-10T00:00:00Z',
          },
          {
            id: 'unsupported',
            uri: driveFileUrl('unsupported'),
            name: 'ignore.pdf',
            mimeType: 'application/pdf',
          },
        ],
      })
      .mockResolvedValueOnce({
        files: [
          {
            id: 'latest',
            uri: driveFileUrl('latest', 'report-key'),
            resourceKey: 'report-key',
            name: 'Today',
            mimeType: GOOGLE_DOC_MIME_TYPE,
            createdTime: '2026-12-03T00:00:00Z',
          },
        ],
      })
    const results = await listCollectionEditions(
      { getFileFields, search },
      selector
    )
    expect(search).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        q: "'reports-folder' in parents and trashed = false and properties has { key='collection' and value='team\\'s \\\\ reports' }",
        corpora: 'drive',
        driveId: 'team-drive',
        orderBy: 'createdTime desc',
      }),
      undefined
    )
    expect(search).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ pageToken: 'second' }),
      undefined
    )
    expect(results.map(({ id }) => id)).toEqual(['latest', 'old'])
    expect(results[0].uri).toBe(
      'https://docs.google.com/document/d/latest/edit?resourcekey=report-key'
    )
  })

  it('rejects incomplete search results before exposing an incorrect latest edition', async () => {
    const getFileFields = vi.fn().mockResolvedValue(folder)
    const search = vi
      .fn()
      .mockResolvedValue({ files: [], incompleteSearch: true })
    await expect(
      listCollectionEditions({ getFileFields, search }, selector)
    ).rejects.toThrow('incomplete')
  })

  it('sets or removes one property and enforces the provider byte limit', async () => {
    const updateFileProperty = vi.fn()
    await setCollectionLabel({ updateFileProperty }, 'file-id', '  reports  ')
    await setCollectionLabel({ updateFileProperty }, 'file-id', null)
    await expect(
      setCollectionLabel({ updateFileProperty }, 'file-id', 'é'.repeat(60))
    ).rejects.toThrow('too long')
    expect(updateFileProperty.mock.calls).toEqual([
      ['file-id', 'collection', 'reports'],
      ['file-id', 'collection', null],
    ])
  })
})
