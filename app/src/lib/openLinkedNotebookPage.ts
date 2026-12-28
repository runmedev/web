import { useSyncExternalStore } from 'react'

import { getNotebookDataController } from './notebookDataController'
import { pageNameKey } from './notebookPages'
import {
  buildNotebookCellFragment,
  parseNotebookCellFragment,
} from './shareLinks'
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

/** Bind a manual link to its actual local tab before React changes selection.
 * A bare open must also retire any previous cell target, including on reload. */
export function navigateNotebookFragment(
  localUri: string,
  pageId?: string,
  cellRefId?: string | null
) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (!cellRefId && !parseNotebookCellFragment(url.hash)) return
  const uri = pageId ? notebookPageUri(localUri, pageId) : localUri
  url.hash = cellRefId ? buildNotebookCellFragment(cellRefId) : ''
  const state = { ...window.history.state }
  if (cellRefId) state.runmeCellLink = { uri, hash: url.hash }
  else delete state.runmeCellLink
  window.history.pushState(state, '', url)
  window.dispatchEvent(new PopStateEvent('popstate', { state }))
}

/** A fragment alone cannot identify its notebook after a tab switch. */
export function cellLinkTargetFromHistory(): string | null {
  if (typeof window === 'undefined') return null
  const target = window.history.state?.runmeCellLink
  return target?.hash === window.location.hash && typeof target.uri === 'string'
    ? target.uri
    : null
}

// replaceState does not notify subscribers when URL initialization finishes.
const boundEvent = 'runme:notebook-fragment-bound'

/** Retain the resolved local tab after startup consumes doc and page. */
export function bindNotebookFragment(uri: string) {
  window.history.replaceState(
    {
      ...window.history.state,
      runmeCellLink: { uri, hash: window.location.hash },
    },
    ''
  )
  window.dispatchEvent(new Event(boundEvent))
}

/** The Outline can mount before or after a Drive import resolves. */
export function useLinkedCellId(uri: string) {
  return useSyncExternalStore(
    subscribeToFragment,
    () =>
      cellLinkTargetFromHistory() === uri
        ? parseNotebookCellFragment(window.location.hash)
        : null,
    () => null
  )
}

/** Observe both browser navigation and a newly resolved startup link. */
function subscribeToFragment(listener: () => void) {
  const events = [boundEvent, 'popstate', 'hashchange']
  for (const event of events) window.addEventListener(event, listener)
  return () => {
    for (const event of events) window.removeEventListener(event, listener)
  }
}
