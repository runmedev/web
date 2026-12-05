import { getNotebookDataController } from './notebookDataController'
import { pageNameKey } from './notebookPages'
import { showWorkspaceDocument } from './workspaceDocuments/workspaceDocumentController'
import { notebookPageUri } from './workspaceDocuments/workspaceDocumentTypes'

/** Resolve the view against the opened local notebook, including Drive mirrors.
 * The page tab owns title updates and recovery when a linked page was removed.
 */
export function openLinkedNotebookPage(
  localUri: string,
  pageId?: string | null
) {
  if (!pageId) return
  const snapshot = getNotebookDataController().getNotebookSnapshot(localUri)
  const title =
    snapshot?.notebook.metadata[pageNameKey(pageId)] || 'Notebook page'
  showWorkspaceDocument(notebookPageUri(localUri, pageId), {
    title,
    afterUri: localUri,
  })
}
