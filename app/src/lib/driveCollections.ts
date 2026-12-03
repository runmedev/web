import {
  type DriveNotebookStore,
  type DriveSearchFile,
  driveFolderUrl,
  parseDriveItem,
} from '../storage/drive'
import { isNativeDriveFile } from '../storage/driveSyncPolicy'
import { isNotebookFileName } from './notebookFormat'

export const COLLECTION_PROPERTY = 'collection'
export const GOOGLE_DOC_MIME_TYPE = 'application/vnd.google-apps.document'

export type CollectionSelector = { folderId: string; label: string }
export type CollectionEdition = {
  id: string
  name: string
  uri: string
  createdTime: string
  isGoogleDoc: boolean
}

const driveIdPattern = /^[\w-]+$/

/** Build the native Docs URL from validated Drive metadata. */
function googleDocUrl(id: string, resourceKey?: string): string {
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

/** Structured selectors keep query syntax out of URLs and user input. */
export function collectionSelector(
  folderId: string | null,
  label: string | null
): CollectionSelector | null {
  return folderId &&
    driveIdPattern.test(folderId) &&
    label &&
    isCollectionLabel(label)
    ? { folderId, label }
    : null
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

/** Resolve a collection from the immediate parent and public Drive property. */
export function collectionForFile(file: DriveSearchFile | null | undefined) {
  return collectionSelector(
    file?.parents?.[0] ?? null,
    file?.properties?.[COLLECTION_PROPERTY] ?? null
  )
}

/** Keep successful links tied to a selector. An optional edition pins one result. */
export function collectionSearch(
  current: URLSearchParams,
  selector?: CollectionSelector,
  edition?: string
): URLSearchParams {
  const next = new URLSearchParams(current)
  for (const key of ['collection', 'collectionFolder', 'edition', 'report'])
    next.delete(key)
  if (selector) {
    next.set('collectionFolder', selector.folderId)
    next.set('collection', selector.label)
    if (edition) next.set('edition', edition)
  }
  return next
}

/** Collect all pages before choosing the latest and reject partial Drive searches. */
export async function listCollectionEditions(
  drive: Pick<DriveNotebookStore, 'getFileFields' | 'search'>,
  selector: CollectionSelector
): Promise<CollectionEdition[]> {
  const { folderId, label } = selector
  const folder = await drive.getFileFields(driveFolderUrl(folderId))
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
    const page = await drive.search({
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
    })
    if (page.incompleteSearch)
      throw new Error('Google Drive returned an incomplete collection.')
    for (const file of page.files) {
      const isGoogleDoc = file.mimeType === GOOGLE_DOC_MIME_TYPE
      const isNotebook =
        !isNativeDriveFile(file.mimeType) && isNotebookFileName(file.name ?? '')
      if (
        !file.id ||
        !driveIdPattern.test(file.id) ||
        !file.uri ||
        !(isGoogleDoc || isNotebook)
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
  return [...editions.values()].sort(
    (a, b) =>
      (Date.parse(b.createdTime) || -Infinity) -
        (Date.parse(a.createdTime) || -Infinity) || a.id.localeCompare(b.id)
  )
}
