import { useEffect, useMemo, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'

import { useQuery } from '@tanstack/react-query'

import { useGoogleAuth } from '../contexts/GoogleAuthContext'
import { DriveNotebookStore } from '../storage/drive'
import {
  GOOGLE_DOC_MIME_TYPE,
  collectionSearch,
  googleDocUri,
  listCollectionEditions,
  parseCollectionSearch,
} from './driveCollections'
import { driveLinkCoordinator } from './driveLinkCoordinator'
import { showToast } from './toast'

/** Resolve explicit report links. File Explorer groups its cached folder listing independently. */
export function useDriveCollection() {
  const [params, setParams] = useSearchParams()
  const { driveCredentialStatus, ensureAccessToken } = useGoogleAuth()
  const { connected, effectivePrincipal, authFlow } = driveCredentialStatus
  const drive = useMemo(
    () => new DriveNotebookStore(ensureAccessToken),
    [ensureAccessToken]
  )
  // `query` is generic. Only the collection-specific parameters opt in to
  // report routing, so unrelated workspace URLs leave the editor visible.
  const hasSelector = params.has('collection') || params.has('collectionFolder')
  const selector = parseCollectionSearch(params)
  const pinnedId = params.get('edition')
  const reportParam = params.get('report')
  const directReport =
    !hasSelector && reportParam ? googleDocUri(reportParam) : null
  const identity = [effectivePrincipal, authFlow]
  const metadata = useQuery({
    queryKey: ['collection-file', ...identity, directReport],
    enabled: connected && !!directReport,
    queryFn: () => drive.getFileFields(directReport!),
    retry: false,
  })
  const editions = useQuery({
    queryKey: ['collection-editions', ...identity, selector],
    enabled: connected && !!selector,
    queryFn: () => listCollectionEditions(drive, selector!),
    retry: false,
    refetchOnWindowFocus: false,
  })

  // Wait for a fresh result before resolving a link that follows latest.
  const members =
    connected && !editions.isError && !editions.isFetching
      ? editions.data
      : undefined
  const selected =
    pinnedId === null
      ? members?.[0]
      : members?.find((edition) => edition.id === pinnedId)
  const currentFile =
    connected && !metadata.isError && !metadata.data?.trashed
      ? metadata.data
      : null
  const nativeReport = selected?.isGoogleDoc
    ? selected
    : directReport && currentFile?.mimeType === GOOGLE_DOC_MIME_TYPE
      ? { uri: directReport, name: currentFile.name ?? 'Google Doc' }
      : undefined

  const requestedUri = selected && !selected.isGoogleDoc ? selected.uri : null
  const requestedKey = requestedUri
    ? JSON.stringify([identity, requestedUri])
    : null
  const previousRequest = useRef<string | null>(null)
  useEffect(() => {
    if (previousRequest.current === requestedKey) return
    previousRequest.current = requestedKey
    if (requestedUri) void driveLinkCoordinator.enqueue(requestedUri, 'url')
  }, [requestedKey, requestedUri])

  /** Open a native Drive report from Explorer without repeating a folder query. */
  function openGoogleDoc(uri: string) {
    const next = collectionSearch(params)
    next.delete('doc')
    next.set('report', uri)
    if (params.toString() !== next.toString()) setParams(next)
  }

  /** Return to the normal notebook workspace when a file is opened or a preview closes. */
  function leaveReport() {
    if (hasSelector || reportParam !== null) setParams(collectionSearch(params))
  }

  /** Let Drive prompt only after the reader chooses to connect. */
  async function connect() {
    try {
      await ensureAccessToken({ interactive: true })
    } catch {
      showToast({ message: 'Could not connect to Google Drive', tone: 'error' })
    }
  }

  return {
    drive,
    identity: JSON.stringify(identity),
    nativeReport,
    openGoogleDoc,
    leaveReport,
    connect,
    connected,
    selected,
    showCollectionScreen:
      (hasSelector || reportParam !== null) && !selected && !nativeReport,
    invalid: hasSelector ? !selector : reportParam !== null && !directReport,
    loading:
      Boolean(selector && editions.isFetching) ||
      Boolean(directReport && metadata.isFetching),
    failed:
      Boolean(selector && editions.isError) ||
      Boolean(directReport && metadata.isError),
    empty: members?.length === 0,
    missingEdition: Boolean(pinnedId !== null && members?.length && !selected),
    openLatest: () => {
      if (selector) setParams(collectionSearch(params, selector))
    },
    refresh: () => {
      void (selector ? editions.refetch() : metadata.refetch())
    },
  }
}
