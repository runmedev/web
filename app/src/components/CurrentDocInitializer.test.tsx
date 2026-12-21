// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getWorkspaceDocumentController } from '../lib/workspaceDocuments/workspaceDocumentController'
import { notebookPageUri } from '../lib/workspaceDocuments/workspaceDocumentTypes'
import { CurrentDocInitializer } from './CurrentDocInitializer'

const mocks = vi.hoisted(() => ({
  getStore: vi.fn(() => null as unknown),
  openNotebook: vi.fn(),
  setCurrentDoc: vi.fn(),
  showDocument: vi.fn(),
}))

vi.mock('../contexts/CurrentDocContext', () => ({
  useCurrentDoc: () => ({
    setCurrentDoc: mocks.setCurrentDoc,
  }),
}))

vi.mock('../contexts/NotebookContext', () => ({
  useNotebookContext: () => ({
    openNotebook: mocks.openNotebook,
  }),
}))

vi.mock('../contexts/WorkspaceDocumentContext', () => ({
  useWorkspaceDocumentContext: () => ({
    showDocument: mocks.showDocument,
  }),
}))

vi.mock('../contexts/NotebookStoreContext', () => ({
  useNotebookStore: () => ({
    store: mocks.getStore(),
  }),
}))

function setDocUrl(uri: string): void {
  const url = new URL('http://localhost/?existing=1#section')
  url.searchParams.set('doc', uri)
  window.history.replaceState(
    null,
    '',
    `${url.pathname}${url.search}${url.hash}`
  )
}

describe('CurrentDocInitializer', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mocks.getStore.mockReset()
    mocks.getStore.mockReturnValue(null)
    mocks.openNotebook.mockReset()
    mocks.setCurrentDoc.mockReset()
    mocks.showDocument.mockReset()
    window.history.replaceState(null, '', '/')
  })

  it('keeps remote doc params until the notebook store is ready', async () => {
    setDocUrl('fs://workspace/demo/file/example.json')

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.getStore).toHaveBeenCalled()
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(window.location.search).toContain('doc=')
  })

  it('keeps doc params when opening the notebook fails', async () => {
    setDocUrl('fs://workspace/demo/file/example.json')
    mocks.getStore.mockReturnValue({})
    mocks.openNotebook.mockRejectedValue(
      new Error('Notebook store is not ready')
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.openNotebook).toHaveBeenCalledWith(
        'fs://workspace/demo/file/example.json'
      )
    })
    expect(mocks.setCurrentDoc).not.toHaveBeenCalled()
    expect(window.location.search).toContain('doc=')
  })

  it('selects the local URI and clears doc params after a successful open', async () => {
    setDocUrl('fs://workspace/demo/file/example.json')
    mocks.getStore.mockReturnValue({})
    mocks.openNotebook.mockResolvedValue({
      localUri: 'local://file/example',
      entry: {
        uri: 'local://file/example',
        requestedUri: 'fs://workspace/demo/file/example.json',
        name: 'example.json',
        state: 'loaded',
      },
    })

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith('local://file/example')
    })
    expect(mocks.showDocument).toHaveBeenCalledWith('local://file/example', {
      title: 'example.json',
    })
    expect(window.location.search).toBe('?existing=1')
    expect(window.location.hash).toBe('#section')
  })

  it('opens a page against the resolved local URI and consumes its URL parameters', async () => {
    const uri = 'local://file/mirror'
    const url = new URL(window.location.href)
    url.searchParams.set('doc', 'fs://workspace/example.json')
    url.searchParams.set('page', 'recovery')
    window.history.replaceState(null, '', url)
    mocks.getStore.mockReturnValue({})
    mocks.openNotebook.mockResolvedValue({
      localUri: uri,
      entry: { name: 'Example' },
    })
    render(<CurrentDocInitializer />)
    await waitFor(() =>
      expect(
        getWorkspaceDocumentController()
          .getSnapshot()
          .documents.some((doc) => doc.uri === notebookPageUri(uri, 'recovery'))
      ).toBe(true)
    )
    expect(window.location.search).toBe('')
  })

  it('opens the runner status document from a doc param', async () => {
    setDocUrl('status://runners')

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith('status://runners')
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(mocks.showDocument).toHaveBeenCalledWith('status://runners', {
      title: 'Notebook Runner Status',
    })
    expect(window.location.search).toBe('?existing=1')
    expect(window.location.hash).toBe('#section')
  })

  it('opens a runner kernel status document from a doc param', async () => {
    setDocUrl('status://runners/local%20runner/kernels')

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith(
        'status://runners/local%20runner/kernels'
      )
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(mocks.showDocument).toHaveBeenCalledWith(
      'status://runners/local%20runner/kernels',
      { title: 'Kernels · local runner' }
    )
    expect(window.location.search).toBe('?existing=1')
    expect(window.location.hash).toBe('#section')
  })

  it('opens the Drive sync status document from a doc param', async () => {
    setDocUrl('status://drive-sync')

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith('status://drive-sync')
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(mocks.showDocument).toHaveBeenCalledWith('status://drive-sync', {
      title: 'Google Drive Sync Status',
    })
    expect(window.location.search).toBe('?existing=1')
    expect(window.location.hash).toBe('#section')
  })

  it('opens the App Console document from a doc param', async () => {
    setDocUrl('app://console')

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith('app://console')
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(mocks.showDocument).toHaveBeenCalledWith('app://console', {
      title: 'App Console',
    })
    expect(window.location.search).toBe('?existing=1')
    expect(window.location.hash).toBe('#section')
  })

  it('opens the Logs document from a doc param', async () => {
    setDocUrl('app://logs')

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith('app://logs')
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(mocks.showDocument).toHaveBeenCalledWith('app://logs', {
      title: 'Logs',
    })
    expect(window.location.search).toBe('?existing=1')
    expect(window.location.hash).toBe('#section')
  })

  it('opens a Markdown HTML link as a read-only document', async () => {
    const uri =
      'https://github.com/runmedev/web/blob/abc123/docs/00-getting-started.md'
    setDocUrl(uri)

    render(<CurrentDocInitializer />)

    await waitFor(() => {
      expect(mocks.setCurrentDoc).toHaveBeenCalledWith(uri)
    })
    expect(mocks.openNotebook).not.toHaveBeenCalled()
    expect(mocks.showDocument).toHaveBeenCalledWith(uri, {
      title: '00-getting-started',
      mimeType: 'text/markdown',
      readOnly: true,
    })
    expect(window.location.search).toBe('?existing=1')
  })
})
