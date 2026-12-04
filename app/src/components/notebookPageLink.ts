import { useEffect, useState } from 'react'
import { useNotebookStore } from '../contexts/NotebookStoreContext'
import { copyNotebookShareUrl } from '../lib/shareLinks'
import { showToast } from '../lib/toast'

/** Share the Drive original when this tab displays a local mirror. */
export function useNotebookShareTarget(notebookUri: string) {
  const { store } = useNotebookStore()
  const [shareTarget, setShareTarget] = useState<{
    notebookUri: string
    targetUri: string | null
  }>(() => ({
    notebookUri,
    targetUri: notebookUri || null,
  }))
  const shareTargetUri =
    shareTarget.notebookUri === notebookUri ? shareTarget.targetUri : null
  useEffect(() => {
    const fallbackUri = notebookUri || null
    if (!store || !notebookUri.startsWith('local://')) {
      setShareTarget({ notebookUri, targetUri: fallbackUri })
      return
    }

    let cancelled = false
    setShareTarget({ notebookUri, targetUri: null })
    void (async () => {
      try {
        const metadata = await store.getMetadata(notebookUri)
        if (!cancelled) {
          setShareTarget({
            notebookUri,
            targetUri: metadata?.remoteUri?.trim() || fallbackUri,
          })
        }
      } catch {
        if (!cancelled) {
          setShareTarget({ notebookUri, targetUri: fallbackUri })
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [notebookUri, store])

  return shareTargetUri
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
