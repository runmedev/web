import {
  type DriveNotebookStore,
  driveFolderUrl,
  driveResourceKeyHeaders,
  parseDriveItem,
} from '../storage/drive'
import { isNativeDriveFile } from '../storage/driveSyncPolicy'
import { DRIVE_COLLECTION_PROPERTY } from '../storage/notebook'
import { resolveAppUrl } from './appBase'
import { isNotebookFileName } from './notebookFormat'

export const COLLECTION_PROPERTY = DRIVE_COLLECTION_PROPERTY
export const GOOGLE_DOC_MIME_TYPE = 'application/vnd.google-apps.document'

export type CollectionSelector = {
  folderId: string
  label: string
  folderResourceKey?: string
}
export type CollectionEdition = {
  id: string
  name: string
  uri: string
  createdTime: string
  isGoogleDoc: boolean
}

const driveIdPattern = /^[\w-]+$/
const collectionParentQuery = /^'([\w-]+)' in parents$/

/** Build the native Docs URL from validated Drive metadata. */
export function googleDocUrl(id: string, resourceKey?: string): string {
  const url = new URL(`https://docs.google.com/document/d/${id}/edit`)
  if (resourceKey) url.searchParams.set('resourcekey', resourceKey)
  return url.href
}

/** Share the validation and patch path between the UI and publishing scripts. */
export async function setCollectionLabel(
  drive: Pick<DriveNotebookStore, 'updateFileProperty'>,
  uri: string,
  value: string | null
): Promise<void> {
  const label = value?.trim() ?? ''
  if (label && !isCollectionLabel(label))
    throw new Error('The collection label is too long.')
  await drive.updateFileProperty(uri, COLLECTION_PROPERTY, label || null)
}

/** Drive limits each custom property key and value to 124 UTF-8 bytes combined. */
export function isCollectionLabel(label: string): boolean {
  return (
    Boolean(label.trim()) &&
    new TextEncoder().encode(COLLECTION_PROPERTY + label).length <= 124
  )
}

/** Validate the folder and exact label before building a collection selector. */
export function collectionSelector(
  folderId: string | null,
  label: string | null,
  folderResourceKey?: string
): CollectionSelector | null {
  if (
    !folderId ||
    !driveIdPattern.test(folderId) ||
    !label ||
    !isCollectionLabel(label) ||
    (folderResourceKey && !driveIdPattern.test(folderResourceKey))
  )
    return null
  return {
    folderId,
    label,
    ...(folderResourceKey ? { folderResourceKey } : {}),
  }
}

/** Resolve the supported Drive predicate to a folder and accept older saved links. */
export function parseCollectionSearch(
  params: URLSearchParams
): CollectionSelector | null {
  const query = params.get('query')
  const folderId =
    query === null
      ? params.get('collectionFolder')
      : (collectionParentQuery.exec(query)?.[1] ?? null)
  return collectionSelector(
    folderId,
    params.get('collection'),
    params.get('collectionFolderKey') ?? undefined
  )
}

/** Recognize an exact Google Docs URL before passing it to Drive. */
export function googleDocUri(input: string): string | null {
  try {
    const url = new URL(input)
    if (
      url.origin !== 'https://docs.google.com' ||
      !/^\/document\/(?:u\/\d+\/)?d\/[\w-]+(?:\/|$)/.test(url.pathname)
    )
      return null
    const { id, resourceKey } = parseDriveItem(url.href)
    return googleDocUrl(id, resourceKey)
  } catch {
    return null
  }
}

/** Keep successful links tied to a selector. An optional edition pins one result. */
export function collectionSearch(
  current: URLSearchParams,
  selector?: CollectionSelector,
  edition?: string
): URLSearchParams {
  const next = new URLSearchParams(current)
  if (selector || current.has('collection') || current.has('collectionFolder')) {
    next.delete('query')
  }
  for (const key of [
    'collection',
    'collectionFolder',
    'collectionFolderKey',
    'edition',
    'report',
  ])
    next.delete(key)
  if (selector) {
    next.set('query', `'${selector.folderId}' in parents`)
    next.set('collection', selector.label)
    if (selector.folderResourceKey)
      next.set('collectionFolderKey', selector.folderResourceKey)
    if (edition) next.set('edition', edition)
  }
  return next
}

/** Build a portable app link that resolves the collection's latest edition. */
export function buildCollectionLink(selector: CollectionSelector): string {
  const url = resolveAppUrl()
  url.search = collectionSearch(new URLSearchParams(), selector).toString()
  return url.href
}

/** Use Drive creation time for both the Explorer and shared latest links. */
export function compareCollectionEditions(
  a: Pick<CollectionEdition, 'id' | 'createdTime'>,
  b: Pick<CollectionEdition, 'id' | 'createdTime'>
): number {
  const aTime = Date.parse(a.createdTime)
  const bTime = Date.parse(b.createdTime)
  const aOrder = Number.isNaN(aTime) ? -Infinity : aTime
  const bOrder = Number.isNaN(bTime) ? -Infinity : bTime
  if (aOrder !== bOrder) return bOrder - aOrder
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/** Only Google Docs and supported notebook formats can be opened as reports. */
export function isCollectionReport(name: string, mimeType?: string): boolean {
  return (
    mimeType === GOOGLE_DOC_MIME_TYPE ||
    (!isNativeDriveFile(mimeType) && isNotebookFileName(name))
  )
}

/** Collect all pages before choosing the latest and reject partial Drive searches. */
export async function listCollectionEditions(
  drive: Pick<DriveNotebookStore, 'getFileFields' | 'search'>,
  selector: CollectionSelector
): Promise<CollectionEdition[]> {
  const { folderId, label, folderResourceKey } = selector
  const folder = await drive.getFileFields(
    driveFolderUrl(folderId, folderResourceKey)
  )
  if (
    folder.mimeType !== 'application/vnd.google-apps.folder' ||
    folder.trashed
  ) {
    throw new Error('The collection folder is unavailable.')
  }
  const escaped = label.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const editions = new Map<string, CollectionEdition>()
  let pageToken: string | undefined
  do {
    const page = await drive.search(
      {
        q: `'${folderId}' in parents and trashed = false and properties has { key='${COLLECTION_PROPERTY}' and value='${escaped}' }`,
        corpora: folder.driveId ? 'drive' : 'user',
        driveId: folder.driveId,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        orderBy: 'createdTime desc',
        pageSize: 100,
        pageToken,
        fields:
          'nextPageToken,incompleteSearch,files(id,name,mimeType,createdTime,resourceKey)',
      },
      folderResourceKey
        ? driveResourceKeyHeaders({
            id: folderId,
            resourceKey: folderResourceKey,
          })
        : undefined
    )
    if (page.incompleteSearch)
      throw new Error('Google Drive returned an incomplete collection.')
    for (const file of page.files) {
      const isGoogleDoc = file.mimeType === GOOGLE_DOC_MIME_TYPE
      if (
        !file.id ||
        !driveIdPattern.test(file.id) ||
        !file.uri ||
        !isCollectionReport(file.name ?? '', file.mimeType)
      )
        continue
      const uri = isGoogleDoc
        ? googleDocUrl(file.id, file.resourceKey)
        : file.uri
      if (!uri) continue
      editions.set(file.id, {
        id: file.id,
        uri,
        name: file.name || 'Untitled report',
        createdTime:
          typeof file.createdTime === 'string' ? file.createdTime : '',
        isGoogleDoc,
      })
    }
    pageToken = page.nextPageToken
  } while (pageToken)
  return [...editions.values()].sort(compareCollectionEditions)
}
