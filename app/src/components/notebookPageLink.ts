import { useEffect, useState } from 'react'
import { useNotebookStore } from '../contexts/NotebookStoreContext'
import { copyNotebookShareUrl } from '../lib/shareLinks'
import { showToast } from '../lib/toast'

/** Share the Drive original when this tab displays a local mirror. */
export function useNotebookShareTarget(notebookUri: string) {
  const { store } = useNotebookStore()
  const lookupStore = notebookUri.startsWith('local://') ? store : null
  const [shareTarget, setShareTarget] = useState<{
    store: typeof store
    notebookUri: string
    targetUri: string
  } | null>(null)

  useEffect(() => {
    if (!lookupStore) return
    let cancelled = false
    void (async () => {
      let targetUri = notebookUri
      try {
        const metadata = await lookupStore.getMetadata(notebookUri)
        targetUri = metadata?.remoteUri?.trim() || notebookUri
      } catch {
        // The notebook is still accessible locally when metadata is unavailable.
      }
      if (!cancelled)
        setShareTarget({ store: lookupStore, notebookUri, targetUri })
    })()

    return () => {
      cancelled = true
    }
  }, [notebookUri, lookupStore])

  if (!lookupStore) return notebookUri || null
  return shareTarget?.store === lookupStore &&
    shareTarget.notebookUri === notebookUri
    ? shareTarget.targetUri
    : null
}

export async function copyPageLink(uri: string, pageId: string) {
  try {
    await copyNotebookShareUrl(uri, pageId)
    showToast({ message: 'Link to page copied', tone: 'success' })
  } catch {
    showToast({
      message:
        'Could not copy the page link. Check clipboard permissions and try again.',
      tone: 'error',
    })
  }
}
