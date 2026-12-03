import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'

import { useQuery, useQueryClient } from '@tanstack/react-query'

import { useCurrentDoc } from '../contexts/CurrentDocContext'
import { useGoogleAuth } from '../contexts/GoogleAuthContext'
import { useNotebookStore } from '../contexts/NotebookStoreContext'
import { DriveNotebookStore, isDriveItemUri } from '../storage/drive'
import {
  COLLECTION_PROPERTY,
  type CollectionEdition,
  GOOGLE_DOC_MIME_TYPE,
  collectionForFile,
  collectionSearch,
  collectionSelector,
  googleDocUri,
  listCollectionEditions,
  setCollectionLabel,
} from './driveCollections'
import { driveLinkCoordinator } from './driveLinkCoordinator'
import { showToast } from './toast'
import { parseNotebookPageUri } from './workspaceDocuments/workspaceDocumentTypes'

/** Resolve Drive membership, a shareable selector and the requested edition for the main page. */
export function useDriveCollection() {
  const [params, setParams] = useSearchParams()
  const { getCurrentDoc } = useCurrentDoc()
  const { store } = useNotebookStore()
  const { driveCredentialStatus, ensureAccessToken } = useGoogleAuth()
  const { connected, effectivePrincipal, authFlow } = driveCredentialStatus
  const drive = useMemo(
    () => new DriveNotebookStore(ensureAccessToken),
    [ensureAccessToken]
  )
  const client = useQueryClient()
  const currentDoc = getCurrentDoc()
  const notebookUri =
    parseNotebookPageUri(currentDoc ?? '')?.notebookUri ?? currentDoc

  const [visibility, setVisibility] = useState<{
    scope: string
    open: boolean
  }>()
  const [saving, setSaving] = useState(false)
  const hasSelector = params.has('collection') || params.has('collectionFolder')
  const fromLink = collectionSelector(
    params.get('collectionFolder'),
    params.get('collection')
  )
  const pinnedId = params.get('edition')
  const reportParam = params.get('report')
  const directReport = reportParam ? googleDocUri(reportParam) : null
  const identity = [effectivePrincipal, authFlow]
  const upstream = useQuery({
    queryKey: ['collection-upstream', notebookUri],
    enabled: !!store && !!notebookUri?.startsWith('local://file/'),
    queryFn: async () =>
      (await store!.getMetadata(notebookUri!))?.remoteUri ?? null,
  })
  const currentUri = reportParam !== null ? directReport : upstream.data
  const metadata = useQuery({
    queryKey: ['collection-file', ...identity, currentUri],
    enabled:
      connected &&
      !!currentUri &&
      (!!directReport || isDriveItemUri(currentUri)),
    queryFn: () => drive.getFileFields(currentUri!),
    retry: false,
  })
  // Disabled queries can still expose cached data. Drive sign-out must hide it.
  const currentFile =
    connected && !metadata.data?.trashed ? metadata.data : null
  const selector = hasSelector ? fromLink : collectionForFile(currentFile)
  const editions = useQuery({
    queryKey: ['collection-editions', ...identity, selector],
    enabled: connected && !!selector,
    queryFn: () => listCollectionEditions(drive, selector!),
    retry: false,
    refetchOnWindowFocus: false,
  })
  const members =
    connected && !editions.isError && (!hasSelector || !editions.isFetching)
      ? editions.data
      : undefined
  const selected = hasSelector
    ? pinnedId === null
      ? members?.[0]
      : members?.find((edition) => edition.id === pinnedId)
    : members?.find((edition) => edition.id === currentFile?.id)
  const nativeReport = hasSelector
    ? selected?.isGoogleDoc
      ? selected
      : undefined
    : directReport &&
        currentFile?.mimeType === GOOGLE_DOC_MIME_TYPE &&
        currentFile.id
      ? {
          id: currentFile.id,
          uri: directReport,
          name: currentFile.name ?? 'Google Doc',
        }
      : undefined

  const requestedNotebook =
    hasSelector && selected && !selected.isGoogleDoc ? selected : null
  const requestedUri = requestedNotebook?.uri
  const requestedKey = requestedUri
    ? JSON.stringify([identity, requestedUri])
    : null
  const requestedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!requestedKey || !requestedUri) {
      requestedRef.current = null
      return
    }
    if (requestedRef.current === requestedKey) return
    requestedRef.current = requestedKey
    if (currentUri !== requestedUri) {
      void driveLinkCoordinator.enqueue(requestedUri, 'url')
    }
  }, [requestedKey, requestedUri, currentUri])

  const scope =
    hasSelector || reportParam !== null
      ? params.toString()
      : (notebookUri ?? '')
  const defaultOpen = hasSelector || reportParam !== null || Boolean(selector)
  const open = visibility?.scope === scope ? visibility.open : defaultOpen
  const labelUri = nativeReport?.uri ?? currentUri
  const editingSelectedNative = hasSelector && !!nativeReport
  const nativeMetadata = useQuery({
    queryKey: ['collection-file', ...identity, nativeReport?.uri],
    enabled: connected && editingSelectedNative,
    queryFn: () => drive.getFileFields(nativeReport!.uri),
    retry: false,
  })
  const labelFile = editingSelectedNative
    ? nativeMetadata.data
    : !hasSelector || selected?.id === currentFile?.id
      ? currentFile
      : null
  const editable = !!(
    labelFile?.parents?.[0] && labelFile?.capabilities?.canEdit
  )
  const currentLabel = labelFile?.properties?.[COLLECTION_PROPERTY] ?? ''

  /** Open a selector or a native Google Doc in the same workspace. */
  function openTarget(input: string) {
    const direct = googleDocUri(input.trim())
    const match =
      /^folder:([\w-]+)\s+(?:collection=(.+)|"collection=(.+)")$/.exec(
        input.trim()
      )
    const target = match && collectionSelector(match[1], match[2] ?? match[3])
    if (!direct && !target) return false
    const next = collectionSearch(params, target || undefined)
    next.delete('doc')
    if (direct) next.set('report', direct)
    setVisibility(undefined)
    setParams(next)
    return true
  }

  /** Preserve the selector while moving between editions, including browser back and forward. */
  function selectEdition(edition?: CollectionEdition) {
    if (!selector) return
    const next = collectionSearch(params, selector, edition?.id)
    next.delete('doc')
    if (!edition) {
      void editions.refetch()
    } else if (next.toString() === params.toString() && !edition.isGoogleDoc) {
      void driveLinkCoordinator.enqueue(edition.uri)
    }
    setParams(next)
  }

  /** Close explicit collection navigation or hide the automatic sidebar for this document. */
  function toggle() {
    if (open && (hasSelector || reportParam !== null)) {
      setParams(collectionSearch(params))
      setVisibility({ scope: notebookUri ?? '', open: false })
    } else {
      setVisibility({ scope, open: !open })
    }
  }

  /** Copy a selector-only link that resolves the newest accessible edition on open. */
  async function copyLatest() {
    if (!selector) return
    const url = new URL(window.location.href)
    url.search = collectionSearch(new URLSearchParams(), selector).toString()
    url.hash = ''
    try {
      await navigator.clipboard.writeText(url.href)
      showToast({ message: 'Latest report link copied', tone: 'success' })
    } catch {
      showToast({
        message: 'Could not copy the latest report link',
        tone: 'error',
      })
    }
  }

  /** Save one Drive property, then reload membership and report history. */
  async function saveLabel(value: string) {
    if (!editable || !labelUri) return
    setSaving(true)
    try {
      await setCollectionLabel(drive, labelUri, value)
      await Promise.all([
        client.invalidateQueries({
          queryKey: ['collection-file', ...identity, labelUri],
        }),
        client.invalidateQueries({
          queryKey: ['collection-editions', ...identity],
        }),
      ])
    } finally {
      setSaving(false)
    }
  }

  /** Sign in only after an explicit request from the collection panel. */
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
    open,
    toggle,
    openTarget,
    selectEdition,
    copyLatest,
    saveLabel,
    connect,
    connected,
    selector,
    nativeReport,
    members,
    selected,
    currentLabel,
    labelUri,
    editable,
    saving,
    pinnedId,
    invalid:
      (hasSelector && !fromLink) || (reportParam !== null && !directReport),
    loading:
      (Boolean(selector) && editions.isFetching) ||
      Boolean(directReport && metadata.isFetching),
    failed:
      (Boolean(selector) && editions.isError) ||
      Boolean(directReport && metadata.isError),
    showCollectionScreen:
      (hasSelector || reportParam !== null) && !selected && !nativeReport,
    refresh: () => {
      void (selector ? editions.refetch() : metadata.refetch())
    },
  }
}
