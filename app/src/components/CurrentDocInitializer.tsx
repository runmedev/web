import { isAgentDocumentUri } from '../lib/agentFeed/conversations'
import { tourUiController } from '../lib/tourUiController'
import { openLinkedNotebookPage } from '../lib/openLinkedNotebookPage'
import { useEffect } from 'react'
import { useCurrentDoc } from '../contexts/CurrentDocContext'
import { useNotebookContext } from '../contexts/NotebookContext'
import { useNotebookStore } from '../contexts/NotebookStoreContext'
import { useWorkspaceDocumentContext } from '../contexts/WorkspaceDocumentContext'
import {
  AGENT_FEED_DOCUMENT_URI,
  deriveWorkspaceDocumentTitle,
  isAppConsoleUri,
  isDocumentationDocumentUri,
  isDriveSyncStatusUri,
  isLogsUri,
  isRunnerKernelsUri,
  isRunnerStatusUri,
} from '../lib/workspaceDocuments/workspaceDocumentTypes'
import {
  DOCUMENTATION_MIME_TYPE,
  markDocumentationOpened,
} from '../lib/documentation'

function isNotebookDocParam(uri: string): boolean {
  return uri.startsWith('local://file/') || uri.startsWith('fs://')
}

function clearDocParam(): void {
  const nextUrl = new URL(window.location.href)
  nextUrl.searchParams.delete('doc')
  nextUrl.searchParams.delete('page')
  window.history.replaceState(
    null,
    '',
    `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`
  )
}

function requiresNotebookStore(uri: string): boolean {
  return !uri.startsWith('local://file/')
}

export function CurrentDocInitializer() {
  const { setCurrentDoc } = useCurrentDoc()
  const { openNotebook } = useNotebookContext()
  const { store } = useNotebookStore()
  const { showDocument } = useWorkspaceDocumentContext()

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const docParam = params.get('doc')
    if (!docParam) {
      return
    }
    // Old feed links now reveal the directory without replacing the selected document.
    if (docParam === AGENT_FEED_DOCUMENT_URI) {
      tourUiController.setActivePanel('agent-feed')
      clearDocParam()
      return
    }
    if (
      isAgentDocumentUri(docParam) ||
      isRunnerStatusUri(docParam) ||
      isRunnerKernelsUri(docParam) ||
      isDriveSyncStatusUri(docParam) ||
      isAppConsoleUri(docParam) ||
      isLogsUri(docParam)
    ) {
      showDocument(docParam, {
        title: deriveWorkspaceDocumentTitle(docParam),
      })
      setCurrentDoc(docParam)
      clearDocParam()
      return
    }
    if (isDocumentationDocumentUri(docParam)) {
      markDocumentationOpened(docParam)
      showDocument(docParam, {
        title: deriveWorkspaceDocumentTitle(docParam).replace(/\.md$/i, ''),
        mimeType: DOCUMENTATION_MIME_TYPE,
        readOnly: true,
      })
      setCurrentDoc(docParam)
      clearDocParam()
      return
    }
    if (!isNotebookDocParam(docParam)) {
      return
    }
    if (requiresNotebookStore(docParam) && !store) {
      return
    }

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) {
        return
      }
      void (async () => {
        try {
          const result = await openNotebook(docParam)
          if (cancelled) {
            return
          }
          showDocument(result.localUri, {
            title: result.entry.name,
          })
          setCurrentDoc(result.localUri)
          clearDocParam()
          openLinkedNotebookPage(result.localUri, params.get('page'))
        } catch (error) {
          console.error('Failed to open notebook from URL', error)
        }
      })()
    })

    return () => {
      cancelled = true
    }
  }, [openNotebook, setCurrentDoc, showDocument, store])

  return null
}
