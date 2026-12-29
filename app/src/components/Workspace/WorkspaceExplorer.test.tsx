// @vitest-environment jsdom
import { act, fireEvent, render as renderView, screen, waitFor } from '@testing-library/react'
import { Theme } from '@radix-ui/themes'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildListDriveRevisionsSnippet } from '../../lib/appConsole/snippets'
import { appLogger } from '../../lib/logging/runtime'
import { setShowOnlyRunmeFiles } from '../../lib/explorerOptions'
import { NotebookStoreItemType } from '../../storage/notebook'
import { DriveCreateNotCommittedError } from '../../storage/drive'
import { WorkspaceExplorer } from './WorkspaceExplorer'

const render: typeof renderView = (ui, options) =>
  renderView(ui, { wrapper: Theme, ...options })

const mocks = vi.hoisted(() => ({
  currentDoc: 'diff://notebook/diff-1',
  setCurrentDoc: vi.fn(),
  fetchDriveItemWithParents: vi.fn(),
  parseDriveItem: vi.fn(),
  isDriveItemUri: vi.fn(),
  openNotebook: vi.fn(),
  showDocument: vi.fn(),
  addItem: vi.fn(),
  removeItem: vi.fn(),
  ensureAccessToken: vi.fn(),
  setDriveCollection: vi.fn(),
  fsStore: null as any,
  store: {
    getMetadata: vi.fn(),
    create: vi.fn(),
    createContent: vi.fn(),
    createFolder: vi.fn(),
    convertLegacyNotebookToRunme: vi.fn(),
    move: vi.fn(),
    moveToTrash: vi.fn(),
    rename: vi.fn(),
    sync: vi.fn(),
  },
  openNotebookUpstreamDiff: vi.fn(),
  createAndRun: vi.fn(),
  dragHandle: vi.fn(),
  treeEdit: vi.fn(),
  treeProps: null as any,
  workspaceItems: [] as string[],
}))

vi.mock('../../lib/driveTransfer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/driveTransfer')>()),
  setDriveCollection: mocks.setDriveCollection,
}))

vi.mock('react-arborist', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  const Tree = React.forwardRef((props: any, ref) => {
    const { data, children, onToggle } = props
    mocks.treeProps = props
    React.useImperativeHandle(ref, () => ({
      get: (id: string) => ({
        id,
        data: { uri: JSON.parse(id).at(-1), type: 'folder' },
        isOpen: true,
        openParents: vi.fn(),
        parent: { open: vi.fn() },
      }),
      open: vi.fn(),
      edit: mocks.treeEdit,
    }))

    const renderItems = (items: any[], parent: any = null): React.ReactNode =>
      (items ?? []).map((item: any) => {
        const node = {
          id: item.id,
          data: item,
          isEditing: false,
          isOpen: true,
          handleClick: vi.fn(),
          toggle: vi.fn(() => onToggle?.(item.id)),
          parent,
          isAncestorOf: vi.fn(() => false),
          reset: vi.fn(),
        }
        return (
          <div key={item.id}>
            {children({
              node,
              style: {},
              dragHandle: mocks.dragHandle,
            })}
            {item.children?.length ? renderItems(item.children, node) : null}
          </div>
        )
      })

    return <div data-testid="tree">{renderItems(data ?? [])}</div>
  })
  Tree.displayName = 'MockTree'
  return { Tree }
})

vi.mock('./GoogleDrivePickerButton', () => ({
  GoogleDrivePickerButton: () => <button type="button">Pick Drive</button>,
}))

vi.mock('../../contexts/WorkspaceContext', () => ({
  useWorkspace: () => ({
    getItems: () => mocks.workspaceItems,
    addItem: mocks.addItem,
    removeItem: mocks.removeItem,
  }),
}))

vi.mock('../../contexts/NotebookStoreContext', () => ({
  useNotebookStore: () => ({
    store: mocks.store,
  }),
}))

vi.mock('../../contexts/FilesystemStoreContext', () => ({
  useFilesystemStore: () => ({
    fsStore: mocks.fsStore,
  }),
}))

vi.mock('../../contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({
    ensureAccessToken: mocks.ensureAccessToken,
  }),
}))

vi.mock('../../contexts/CurrentDocContext', () => ({
  useCurrentDoc: () => ({
    getCurrentDoc: () => mocks.currentDoc,
    setCurrentDoc: mocks.setCurrentDoc,
  }),
}))

vi.mock('../../contexts/NotebookContext', () => ({
  useNotebookContext: () => ({
    openNotebook: mocks.openNotebook,
  }),
}))

vi.mock('../../contexts/WorkspaceDocumentContext', () => ({
  useWorkspaceDocumentContext: () => ({
    showDocument: mocks.showDocument,
  }),
}))

vi.mock('../../storage/drive', () => ({
  DriveCreateNotCommittedError: class extends Error {},
  fetchDriveItemWithParents: mocks.fetchDriveItemWithParents,
  isDriveItemUri: mocks.isDriveItemUri,
  parseDriveItem: mocks.parseDriveItem,
}))

vi.mock('../../lib/toast', () => ({
  showToast: vi.fn(),
}))

vi.mock('../../lib/appConsole/useAppConsoleRunner', () => ({
  useAppConsoleRunner: () => ({ createAndRun: mocks.createAndRun }),
}))

vi.mock('../../lib/notebookDiff/conflict', () => ({
  openNotebookUpstreamDiff: mocks.openNotebookUpstreamDiff,
}))

describe('WorkspaceExplorer current document handling', () => {
  afterEach(() => window.localStorage.clear())

  beforeEach(() => {
    // Legacy file actions need the non-.runme formats to be visible.
    setShowOnlyRunmeFiles(false)
    mocks.currentDoc = 'diff://notebook/diff-1'
    mocks.setCurrentDoc.mockReset()
    mocks.fetchDriveItemWithParents.mockReset()
    mocks.fetchDriveItemWithParents.mockRejectedValue(
      new Error('auth required')
    )
    mocks.parseDriveItem.mockReset()
    mocks.parseDriveItem.mockReturnValue({
      id: 'diff-1',
      type: NotebookStoreItemType.File,
    })
    mocks.isDriveItemUri.mockReset()
    mocks.isDriveItemUri.mockImplementation((uri: string) => uri.startsWith('https://drive.google.com/'))
    mocks.openNotebook.mockReset()
    mocks.showDocument.mockReset()
    mocks.addItem.mockReset()
    mocks.removeItem.mockReset()
    mocks.ensureAccessToken.mockReset()
    mocks.ensureAccessToken.mockResolvedValue('access-token')
    mocks.fsStore = null
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockReset()
    mocks.store.getMetadata.mockResolvedValue({
      uri: 'local://folder/drive',
      name: 'Mounted Drive folder',
      type: NotebookStoreItemType.Folder,
      children: ['local://file/draft'],
      parents: [],
    })
    mocks.store.createFolder.mockReset()
    mocks.store.createFolder.mockResolvedValue({
      uri: 'local://folder/new',
      name: 'Reports',
      type: NotebookStoreItemType.Folder,
      children: [],
      remoteUri: 'https://drive.google.com/drive/folders/new',
      parents: ['local://folder/drive'],
    })
    mocks.store.create.mockReset()
    mocks.store.create.mockResolvedValue({
      uri: 'local://file/ipynb',
      name: 'untitled.ipynb',
      type: NotebookStoreItemType.File,
      children: [],
      remoteUri: undefined,
      mimeType: 'application/x-ipynb+json',
      parents: ['local://folder/drive'],
    })
    mocks.store.createContent.mockReset()
    mocks.store.createContent.mockResolvedValue({
      uri: 'local://file/excalidraw',
      name: 'untitled-20260616-1200.excalidraw',
      type: NotebookStoreItemType.File,
      children: [],
      remoteUri: undefined,
      mimeType: 'application/vnd.excalidraw+json',
      parents: ['local://folder/drive'],
    })
    mocks.store.convertLegacyNotebookToRunme.mockReset()
    mocks.store.convertLegacyNotebookToRunme.mockResolvedValue({
      uri: 'local://file/converted',
      name: 'direct.runme',
      type: NotebookStoreItemType.File,
      children: [],
      remoteUri: 'https://drive.google.com/file/d/converted/view',
      parents: ['local://folder/drive'],
    })
    mocks.store.moveToTrash.mockReset()
    mocks.store.moveToTrash.mockResolvedValue(undefined)
    mocks.store.move.mockReset()
    mocks.store.move.mockResolvedValue(undefined)
    mocks.store.rename.mockReset()
    mocks.store.rename.mockResolvedValue({
      uri: 'local://file/renamed',
      name: 'renamed.json',
      type: NotebookStoreItemType.File,
      children: [],
      parents: [],
    })
    mocks.store.sync.mockReset()
    mocks.openNotebookUpstreamDiff.mockReset()
    mocks.createAndRun.mockReset()
    mocks.dragHandle.mockReset()
    mocks.openNotebookUpstreamDiff.mockResolvedValue(undefined)
    mocks.treeEdit.mockReset()
    mocks.treeEdit.mockResolvedValue(undefined)
    mocks.treeProps = null
    vi.spyOn(window, 'prompt').mockReturnValue('Reports')
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  it('does not treat notebook diff URIs as Google Drive documents', async () => {
    render(<WorkspaceExplorer />)

    await waitFor(() => {
      expect(mocks.isDriveItemUri).toHaveBeenCalledWith(
        'diff://notebook/diff-1'
      )
    })
    expect(mocks.parseDriveItem).not.toHaveBeenCalled()
    expect(mocks.fetchDriveItemWithParents).not.toHaveBeenCalled()
    expect(mocks.setCurrentDoc).not.toHaveBeenCalledWith(null)
  })

  it('syncs with a tap, keeps expanded descendants, and reports failure without losing the listing', async () => {
    mocks.workspaceItems = ['local://folder/root']
    let files = ['local://file/old']
    let renamed = false
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/root') return {
        uri, name: renamed ? 'Renamed root' : 'Root', type: NotebookStoreItemType.Folder,
        children: ['local://folder/child', ...files], parents: [],
      }
      if (uri === 'local://folder/child') return {
        uri, name: 'Child', type: NotebookStoreItemType.Folder,
        children: ['local://file/grandchild'], parents: [],
      }
      return { uri, name: uri.split('/').pop() + '.runme', type: NotebookStoreItemType.File, children: [], parents: [] }
    })
    render(<WorkspaceExplorer />)
    await screen.findByText('Root')
    const sync = screen.getByRole('button', { name: 'Sync folders' })
    fireEvent.click(sync)
    await screen.findByText('old.runme')
    act(() => mocks.treeProps.onToggle(JSON.stringify(['local://folder/root', 'local://folder/child'])))
    await screen.findByText('grandchild.runme')
    files = ['local://file/new']
    renamed = true
    fireEvent.click(sync)
    await screen.findByText('new.runme')
    await screen.findByText('Renamed root')
    expect(screen.queryByText('old.runme')).toBeNull()
    expect(screen.getByText('grandchild.runme')).toBeTruthy()
    expect(mocks.store.sync).toHaveBeenCalledWith('local://folder/root', { recursive: false })
    expect(mocks.ensureAccessToken).not.toHaveBeenCalled()
    await waitFor(() => expect((sync as HTMLButtonElement).disabled).toBe(false))
    mocks.store.sync.mockRejectedValue(new Error('offline'))
    fireEvent.click(sync)
    await screen.findByText(/Could not sync/)
    expect(screen.getByText('new.runme')).toBeTruthy()
  })

  it('opens cached folder contents before Drive responds and keeps them after an auth failure', async () => {
    mocks.workspaceItems = ['local://folder/root']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/root') return {
        uri, name: 'Cached Drive folder', type: NotebookStoreItemType.Folder,
        children: ['local://file/cached'], parents: [],
      }
      if (uri === 'local://file/cached') return {
        uri, name: 'cached.runme', type: NotebookStoreItemType.File,
        children: [], parents: [],
      }
      return { uri, name: 'Local Notebooks', type: NotebookStoreItemType.Folder, children: [], parents: [] }
    })
    let rejectSync!: (error: Error) => void
    mocks.store.sync.mockImplementation(() => new Promise<void>((_resolve, reject) => {
      rejectSync = reject
    }))
    render(<WorkspaceExplorer />)
    await screen.findByText('Cached Drive folder')
    act(() => mocks.treeProps.onToggle(JSON.stringify(['local://folder/root'])))
    await screen.findByText('cached.runme')
    expect(mocks.store.sync).toHaveBeenCalledWith('local://folder/root', { recursive: false })
    await act(async () => rejectSync(new Error('Drive authorization expired')))
    await screen.findByRole('alert')
    expect(screen.getByText('cached.runme')).toBeTruthy()
    expect(mocks.ensureAccessToken).not.toHaveBeenCalled()
  })

  it('ignores the former browser-only root in persisted workspaces', async () => {
    mocks.workspaceItems = ['local://folder/local']
    mocks.store.getMetadata.mockResolvedValue({
      name: 'Local Notebooks', type: NotebookStoreItemType.Folder, children: [], parents: [],
    })
    render(<WorkspaceExplorer />)
    await screen.findByText('No notebook locations have been configured yet.')
    expect(screen.queryByText('Browser drafts')).toBeNull()
    expect(mocks.store.getMetadata).not.toHaveBeenCalledWith('local://folder/local')
    expect(screen.queryByRole('button', { name: 'New browser draft' })).toBeNull()
  })

  it('disables the sync button while a pass is in progress', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockResolvedValue({ name: 'Mounted folder', type: NotebookStoreItemType.Folder, children: [], parents: [], remoteUri: 'https://drive.google.com/drive/folders/folder' })
    let finish!: () => void
    mocks.store.sync.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    render(<WorkspaceExplorer />)
    await screen.findByText('Mounted folder')
    const sync = screen.getByRole('button', { name: 'Sync folders' }) as HTMLButtonElement
    fireEvent.click(sync)
    expect(sync.disabled).toBe(true)
    expect(sync.getAttribute('aria-busy')).toBe('true')
    await act(async () => finish())
    expect(sync.disabled).toBe(false)
  })

  it('shows both appearances of a nested mount and targets the clicked row for rename', async () => {
    mocks.workspaceItems = [
      'local://folder/local',
      'local://folder/root',
      'local://folder/nested',
    ]
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/local') {
        return {
          uri,
          name: 'Local Notebooks',
          type: NotebookStoreItemType.Folder,
          children: [],
          parents: [],
        }
      }
      if (uri === 'local://folder/root') {
        return {
          uri,
          name: 'Mounted root',
          type: NotebookStoreItemType.Folder,
          children: ['local://folder/nested'],
          parents: [],
        }
      }
      if (uri === 'local://folder/nested') {
        return {
          uri,
          name: 'Nested mount',
          remoteUri: 'https://drive.google.com/drive/folders/nested',
          type: NotebookStoreItemType.Folder,
          children: [],
          parents: ['local://folder/root'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Mounted root')
    await screen.findByText('Nested mount')
    expect(screen.getAllByText('Nested mount')).toHaveLength(1)

    act(() => {
      mocks.treeProps.onToggle(JSON.stringify(['local://folder/root']))
    })
    await waitFor(() => expect(screen.getAllByText('Nested mount')).toHaveLength(2))
    const [root, shortcut] = mocks.treeProps.data
    expect(root.children[0].uri).toBe(shortcut.uri)
    expect(root.children[0].id).toBe(JSON.stringify([root.uri, shortcut.uri]))
    expect(shortcut.id).toBe(JSON.stringify([shortcut.uri]))

    const [nestedLabel, shortcutLabel] = screen.getAllByText('Nested mount')
    fireEvent.contextMenu(nestedLabel)
    expect(screen.queryByRole('button', { name: 'Remove "Nested mount"' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    await waitFor(() => expect(mocks.treeEdit).toHaveBeenCalledWith(root.children[0].id))
    fireEvent.contextMenu(shortcutLabel)
    expect(screen.getByRole('button', { name: 'Remove "Nested mount"' })).toBeTruthy()
  })

  it('retains and logs workspace roots whose local metadata is missing', async () => {
    const staleUris = ['local://folder/stale-one', 'local://folder/stale-two']
    const errorLog = vi.spyOn(appLogger, 'error')
    mocks.workspaceItems = [
      'local://folder/local',
      'local://folder/valid',
      ...staleUris,
    ]
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (staleUris.includes(uri)) {
        return null
      }
      return {
        uri,
        name: uri === 'local://folder/local' ? 'Local Notebooks' : 'Valid root',
        type: NotebookStoreItemType.Folder,
        children: [],
        parents: [],
      }
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Valid root')
    expect(mocks.removeItem).not.toHaveBeenCalled()
    expect(errorLog).toHaveBeenCalledTimes(staleUris.length)
    for (const staleUri of staleUris) {
      expect(screen.queryByText(staleUri)).toBeNull()
      expect(errorLog).toHaveBeenCalledWith(
        'Retaining workspace entry with missing local metadata',
        {
          attrs: {
            scope: 'storage.workspace',
            code: 'WORKSPACE_LOCAL_METADATA_MISSING',
            uri: staleUri,
          },
        }
      )
    }

    errorLog.mockRestore()
  })

  it.each(['metadata', 'sync'])('keeps a directly created Drive notebook while %s is pending', async (pendingStep) => {
    mocks.workspaceItems = ['local://folder/drive']
    let blockFolderLoad = false
    let releaseFolderLoad!: () => void
    const folderLoadGate = new Promise<void>((resolve) => {
      releaseFolderLoad = resolve
    })
    const folderLoadStarted = vi.fn()
    mocks.store.sync.mockImplementation(async () => {
      if (blockFolderLoad && pendingStep === 'sync') {
        folderLoadStarted()
        await folderLoadGate
      }
    })
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        if (blockFolderLoad && pendingStep === 'metadata') {
          folderLoadStarted()
          await folderLoadGate
        }
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/direct') {
        return {
          uri,
          name: 'direct.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/direct/view',
          parents: ['local://folder/drive'],
        }
      }
      if (uri === 'local://file/stale') {
        return {
          uri,
          name: 'stale.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/stale/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)
    await screen.findByText('Drive Root')

    act(() => {
      window.dispatchEvent(
        new CustomEvent('local-notebook-updated', {
          detail: {
            uri: 'local://file/stale',
            parentUri: 'local://folder/drive',
          },
        })
      )
    })
    await screen.findByText('stale.ipynb')

    blockFolderLoad = true
    act(() => {
      mocks.treeProps.onToggle(JSON.stringify(['local://folder/drive']))
    })
    await waitFor(() => expect(folderLoadStarted).toHaveBeenCalled())

    act(() => {
      window.dispatchEvent(
        new CustomEvent('local-notebook-updated', {
          detail: {
            uri: 'local://file/direct',
            parentUri: 'local://folder/drive',
          },
        })
      )
    })

    await screen.findByText('direct.ipynb')
    await act(async () => {
      releaseFolderLoad()
      await folderLoadGate
    })
    expect(screen.getByText('direct.ipynb')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('stale.ipynb')).toBeNull())
    expect(screen.queryByText('Folder is empty')).toBeNull()
  })

  it('does not resurrect a removed child when an older folder load finishes', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    let blockFolderLoad = false
    let releaseFolderLoad!: () => void
    const folderLoadGate = new Promise<void>((resolve) => {
      releaseFolderLoad = resolve
    })
    const folderLoadStarted = vi.fn()
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        const children = blockFolderLoad ? ['local://file/direct'] : []
        if (blockFolderLoad) {
          folderLoadStarted()
          await folderLoadGate
        }
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children,
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/direct') {
        return {
          uri,
          name: 'direct.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/direct/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })
    mocks.store.moveToTrash.mockImplementation(async () => {
      blockFolderLoad = false
    })

    render(<WorkspaceExplorer />)
    await screen.findByText('Drive Root')
    act(() => {
      window.dispatchEvent(
        new CustomEvent('local-notebook-updated', {
          detail: {
            uri: 'local://file/direct',
            parentUri: 'local://folder/drive',
          },
        })
      )
    })
    await screen.findByText('direct.ipynb')
    fireEvent.contextMenu(screen.getByText('direct.ipynb'))
    const trashButton = await screen.findByRole('button', {
      name: 'Move to Google Drive Trash',
    })

    blockFolderLoad = true
    act(() => {
      mocks.treeProps.onToggle(JSON.stringify(['local://folder/drive']))
    })
    await waitFor(() => expect(folderLoadStarted).toHaveBeenCalled())

    fireEvent.click(trashButton)
    await waitFor(() => {
      expect(mocks.store.moveToTrash).toHaveBeenCalledWith(
        'local://file/direct'
      )
    })
    await waitFor(() => expect(screen.queryByText('direct.ipynb')).toBeNull())

    await act(async () => {
      releaseFolderLoad()
      await folderLoadGate
    })
    expect(screen.queryByText('direct.ipynb')).toBeNull()
  })

  it('creates a Google Drive folder inline from a Drive-backed folder context menu', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: mocks.store.createFolder.mock.calls.length
            ? ['local://folder/new']
            : [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://folder/new') {
        return {
          uri,
          name: 'New Folder',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/new',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    const driveRoot = await screen.findByText('Drive Root')
    fireEvent.contextMenu(driveRoot)
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New Google Drive Folder',
      })
    )

    await waitFor(() => {
      expect(mocks.store.createFolder).toHaveBeenCalledWith(
        'local://folder/drive',
        'New Folder'
      )
    })
    expect(window.prompt).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(mocks.treeEdit).toHaveBeenCalledWith(JSON.stringify(['local://folder/drive', 'local://folder/new']))
    })
  })

  it('makes the operation-log notebook the first creation option', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    const driveRoot = await screen.findByText('Drive Root')
    fireEvent.contextMenu(driveRoot)

    const menuLabels = screen
      .getAllByRole('button')
      .filter((button) => button.classList.contains('ctx-menu-item'))
      .map((button) => button.textContent?.trim())
    expect(menuLabels.slice(0, 7)).toEqual([
      'Sync',
      'Rename',
      'New Notebook (.runme)',
      'New Jupyter Notebook (.ipynb)',
      'New Excalidraw Diagram',
      'New Google Drive Folder',
      'Legacy Runme Notebook (.json)',
    ])

    fireEvent.click(
      screen.getByRole('button', { name: 'New Notebook (.runme)' })
    )
    await waitFor(() => {
      expect(mocks.store.create).toHaveBeenCalledWith(
        'local://folder/drive',
        expect.stringMatching(/^untitled-\d{8}-\d{4}\.runme$/)
      )
    })

    fireEvent.contextMenu(driveRoot)
    fireEvent.click(
      screen.getByRole('button', { name: 'Legacy Runme Notebook (.json)' })
    )
    await waitFor(() => {
      expect(mocks.store.create).toHaveBeenLastCalledWith(
        'local://folder/drive',
        expect.stringMatching(/^untitled-\d{8}-\d{4}\.json$/)
      )
    })
  })

  it('groups tagged Drive reports in Explorer and copies a selector-only link', async () => {
    const folder = 'local://folder/drive'
    const old = 'local://file/older'
    const latest = 'local://file/latest'
    const untagged = 'local://file/untagged'
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign(Object.create(window.navigator), { clipboard: { writeText } }))
    mocks.parseDriveItem.mockImplementation((uri: string) => ({ id: new URL(uri).pathname.split('/')[3] ?? 'reports' }))
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === folder) {
        return {
          uri, name: 'Reports', type: NotebookStoreItemType.Folder,
          remoteUri: 'https://drive.google.com/drive/folders/reports',
          children: [old, latest, untagged],
          childCollections: {
            [old]: { label: 'service_health', createdTime: '2026-12-01T00:00:00Z' },
            [latest]: { label: 'service_health', createdTime: '2026-12-02T00:00:00Z' },
          },
        }
      }
      return {
        uri, name: uri.split('/').at(-1) + '.runme', type: NotebookStoreItemType.File,
        remoteUri: 'https://drive.google.com/file/d/' + uri.split('/').at(-1) + '/view',
        parents: [folder],
      }
    })
    try {
      window.localStorage.clear()
      render(<WorkspaceExplorer />)
      fireEvent.click(await screen.findByRole('button', { name: 'Collapse folder' }))
      const collection = await screen.findByRole('button', { name: 'service_health' })
      const children = mocks.treeProps.data[0].children
      expect(children.map((node: { name: string }) => node.name)).toEqual(['service_health', 'untagged.runme'])
      expect(children[0].children.map((node: { uri: string }) => node.uri)).toEqual([latest, old])
      const listingRequests = mocks.store.sync.mock.calls.length
      fireEvent.click(collection)
      expect(mocks.store.sync).toHaveBeenCalledTimes(listingRequests)
      fireEvent.contextMenu(collection)
      fireEvent.click(screen.getByRole('button', { name: 'Copy collection link' }))
      const url = new URL(writeText.mock.calls[0][0])
      expect(Object.fromEntries(url.searchParams)).toEqual({
        query: "'reports' in parents",
        collection: 'service_health',
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('filters collection members and restores them without fetching the folder again', async () => {
    window.localStorage.clear()
    const folder = 'local://folder/drive'
    const runme = 'local://file/example'
    const legacy = 'local://file/legacy'
    mocks.parseDriveItem.mockImplementation((uri: string) => ({
      id: new URL(uri).pathname.split('/')[3],
    }))
    mocks.store.getMetadata.mockImplementation(async (uri: string) =>
      uri === folder
        ? {
            uri,
            name: 'Reports',
            type: NotebookStoreItemType.Folder,
            remoteUri: 'https://drive.google.com/drive/folders/reports',
            children: [runme, legacy],
            childCollections: {
              [runme]: { label: 'health', createdTime: '' },
              [legacy]: { label: 'health', createdTime: '' },
            },
          }
        : {
            uri,
            name: uri === runme ? 'example.runme' : 'legacy.ipynb',
            type: NotebookStoreItemType.File,
            remoteUri: 'https://drive.google.com/file/d/' + uri.split('/').at(-1) + '/view',
          }
    )

    const view = render(<WorkspaceExplorer />)
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse folder' }))
    await screen.findByRole('button', { name: 'example.runme' })
    expect(screen.queryByRole('button', { name: 'legacy.ipynb' })).toBeNull()
    const syncCalls = mocks.store.sync.mock.calls.length
    act(() => { setShowOnlyRunmeFiles(false) })
    await screen.findByRole('button', { name: 'legacy.ipynb' })
    expect(mocks.store.sync).toHaveBeenCalledTimes(syncCalls)
    view.unmount()
    render(<WorkspaceExplorer />)
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse folder' }))
    await screen.findByRole('button', { name: 'legacy.ipynb' })
  })

  it('reports a refresh error separately after saving a collection label', async () => {
    const folder = 'local://folder/drive'
    const report = 'local://file/report'
    const remoteUri = 'https://drive.google.com/file/d/report/view'
    mocks.store.getMetadata.mockImplementation(async (uri: string) =>
      uri === folder
        ? {
            uri,
            name: 'Reports',
            type: NotebookStoreItemType.Folder,
            remoteUri: 'https://drive.google.com/drive/folders/reports',
            children: [report],
          }
        : { uri, name: 'report.runme', type: NotebookStoreItemType.File, remoteUri }
    )
    mocks.setDriveCollection.mockReset().mockImplementation(async () => {
      mocks.store.sync.mockRejectedValueOnce(new Error('Drive is offline'))
    })

    render(<WorkspaceExplorer />)
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse folder' }))
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'report.runme' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit collection label…' }))
    fireEvent.change(screen.getByLabelText('Collection label for report.runme'), {
      target: { value: 'health' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('Collection label saved. Sync folders to refresh Explorer.')
    expect(mocks.setDriveCollection.mock.calls).toEqual([[remoteUri, 'health']])
    expect(screen.queryByLabelText('Collection label for report.runme')).toBeNull()
  })

  it('uses the same creation order from a notebook context menu', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/notebook'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/notebook') {
        return {
          uri,
          name: 'notebook.runme',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/notebook/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('notebook.runme'))

    const menuLabels = screen
      .getAllByRole('button')
      .filter((button) => button.classList.contains('ctx-menu-item'))
      .map((button) => button.textContent?.trim())
    expect(menuLabels.slice(0, 6)).toEqual([
      'Sync',
      'Rename',
      'New Notebook (.runme)',
      'New Jupyter Notebook (.ipynb)',
      'New Excalidraw Diagram',
      'Legacy Runme Notebook (.json)',
    ])

    fireEvent.click(
      screen.getByRole('button', { name: 'New Notebook (.runme)' })
    )
    await waitFor(() => {
      expect(mocks.store.create).toHaveBeenCalledWith(
        'local://folder/drive',
        expect.stringMatching(/^untitled-\d{8}-\d{4}\.runme$/)
      )
    })
  })

  it('saves a legacy Drive notebook as a sibling .runme file', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.isDriveItemUri.mockImplementation((uri: string) =>
      uri.startsWith('https://drive.google.com')
    )
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/notebook'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/notebook') {
        return {
          uri,
          name: 'direct.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/direct/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('direct.ipynb'))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    )

    await waitFor(() => {
      expect(mocks.ensureAccessToken).toHaveBeenCalledWith({
        interactive: true,
      })
      expect(mocks.store.convertLegacyNotebookToRunme).toHaveBeenCalledWith(
        'local://file/notebook',
        'local://folder/drive'
      )
    })
  })

  it('does not offer legacy notebook conversion for Excalidraw JSON files', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/diagram'],
          parents: [],
        }
      }
      if (uri === 'local://file/diagram') {
        return {
          uri,
          name: 'diagram.excalidraw.json',
          type: NotebookStoreItemType.File,
          children: [],
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('diagram.excalidraw.json'))

    expect(
      screen.queryByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    ).toBeNull()
  })

  it.each(['.json', '.ipynb'])(
    'does not offer conversion for a titleless legacy file named %s',
    async (name) => {
      mocks.workspaceItems = ['local://folder/drive']
      mocks.store.getMetadata.mockImplementation(async (uri: string) => {
        if (uri === 'local://folder/drive') {
          return {
            uri,
            name: 'Drive Root',
            type: NotebookStoreItemType.Folder,
            children: ['local://file/titleless'],
            parents: [],
          }
        }
        if (uri === 'local://file/titleless') {
          return {
            uri,
            name,
            type: NotebookStoreItemType.File,
            children: [],
            parents: ['local://folder/drive'],
          }
        }
        return null
      })

      render(<WorkspaceExplorer />)

      await screen.findByText('Drive Root')
      fireEvent.click(
        screen.getAllByRole('button', { name: 'Collapse folder' })[0]
      )
      fireEvent.contextMenu(await screen.findByText(name))

      expect(
        screen.queryByRole('button', {
          name: 'Save as Runme Notebook (.runme)',
        })
      ).toBeNull()
    }
  )

  it.each([
    'Google Drive authorization is required.',
    'Google Drive service-account authorization is required.',
    'Google service-account authorization opened in a new tab.',
    'Redirecting to Google OAuth for Drive authorization.',
  ])('shows actionable conversion authorization guidance: %s', async (message) => {
    const folderUri = 'local://folder/drive'
    const fileUri = 'local://file/notebook'
    mocks.workspaceItems = [folderUri]
    mocks.isDriveItemUri.mockImplementation((uri: string) =>
      uri.startsWith('https://drive.google.com')
    )
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === folderUri) {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [fileUri],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === fileUri) {
        return {
          uri,
          name: 'direct.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/direct/view',
          parents: [folderUri],
        }
      }
      return null
    })
    mocks.ensureAccessToken.mockRejectedValueOnce(new Error(message))

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('direct.ipynb'))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    )

    expect(mocks.store.convertLegacyNotebookToRunme).not.toHaveBeenCalled()
    expect(
      await screen.findByText(
        `${message} Complete Google Drive authorization, then retry the conversion.`
      )
    ).toBeTruthy()
  })

  it('shows actionable conflict guidance when conversion is blocked', async () => {
    const folderUri = 'local://folder/drive'
    const fileUri = 'local://file/conflicted-notebook'
    const message =
      'Resolve the sync conflict before converting conflicted.ipynb'
    mocks.workspaceItems = [folderUri]
    mocks.isDriveItemUri.mockImplementation((uri: string) =>
      uri.startsWith('https://drive.google.com')
    )
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === folderUri) {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [fileUri],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === fileUri) {
        return {
          uri,
          name: 'conflicted.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/conflicted/view',
          parents: [folderUri],
        }
      }
      return null
    })
    mocks.store.convertLegacyNotebookToRunme.mockRejectedValueOnce(
      new Error(message)
    )

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('conflicted.ipynb'))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    )

    expect(await screen.findByText(message)).toBeTruthy()
  })

  it.each([
    'Invalid Jupyter notebook JSON: SyntaxError',
    'Unsupported Jupyter nbformat major version: 3',
    'Jupyter notebook cells must be an array',
  ])('shows actionable IPYNB validation guidance: %s', async (message) => {
    const folderUri = 'local://folder/drive'
    const fileUri = 'local://file/invalid-notebook'
    mocks.workspaceItems = [folderUri]
    mocks.isDriveItemUri.mockImplementation((uri: string) =>
      uri.startsWith('https://drive.google.com')
    )
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === folderUri) {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [fileUri],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === fileUri) {
        return {
          uri,
          name: 'invalid.ipynb',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/invalid/view',
          parents: [folderUri],
        }
      }
      return null
    })
    mocks.store.convertLegacyNotebookToRunme.mockRejectedValueOnce(
      new Error(message)
    )

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('invalid.ipynb'))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    )

    expect(await screen.findByText(message)).toBeTruthy()
  })

  it('prompts for Drive auth when the legacy source create is pending', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.isDriveItemUri.mockImplementation((uri: string) =>
      uri.startsWith('https://drive.google.com')
    )
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/notebook'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/notebook') {
        return {
          uri,
          name: 'pending.json',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: undefined,
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('pending.json'))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    )

    await waitFor(() => {
      expect(mocks.ensureAccessToken).toHaveBeenCalledWith({
        interactive: true,
      })
      expect(mocks.store.convertLegacyNotebookToRunme).toHaveBeenCalledWith(
        'local://file/notebook',
        'local://folder/drive'
      )
    })
  })

  it('reads a mounted filesystem directory through its local mirror', async () => {
    const root = 'local://folder/mounted'
    mocks.workspaceItems = [root]
    mocks.store.getMetadata.mockResolvedValue({
      uri: root, name: 'Filesystem Root', type: NotebookStoreItemType.Folder,
      remoteUri: 'fs://workspace/test/dir/', children: [], parents: [],
    })
    mocks.fsStore = { list: vi.fn() }
    render(<WorkspaceExplorer />)
    fireEvent.contextMenu(await screen.findByText('Filesystem Root'))
    expect(screen.getByText('New Notebook (.runme)')).toBeTruthy()
    expect(screen.queryByText('New Google Drive Folder')).toBeNull()
    expect(mocks.fsStore.list).not.toHaveBeenCalled()
  })

  it('does not offer conversion for an existing .runme notebook', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/notebook'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/notebook') {
        return {
          uri,
          name: 'direct.runme',
          type: NotebookStoreItemType.File,
          children: [],
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.contextMenu(await screen.findByText('direct.runme'))
    expect(
      screen.queryByRole('button', {
        name: 'Save as Runme Notebook (.runme)',
      })
    ).toBeNull()
  })

  it('creates a Jupyter notebook from a folder context menu', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    fireEvent.contextMenu(await screen.findByText('Drive Root'))
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New Jupyter Notebook (.ipynb)',
      })
    )

    await waitFor(() => {
      expect(mocks.store.create).toHaveBeenCalledWith(
        'local://folder/drive',
        expect.stringMatching(/^untitled-\d{8}-\d{4}\.ipynb$/)
      )
    })
    await waitFor(() => {
      expect(mocks.treeEdit).toHaveBeenCalledWith(JSON.stringify(['local://folder/drive', 'local://file/ipynb']))
    })
  })

  it('shows Shared drive guidance when a service account cannot create a notebook', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      return null
    })
    const message =
      "Google Drive cannot create this file because service accounts do not have storage quota. Choose a folder in a Shared drive. A folder shared from a user's My Drive is not a Shared drive."
    mocks.store.create.mockRejectedValueOnce(
      new DriveCreateNotCommittedError(message)
    )

    render(<WorkspaceExplorer />)

    fireEvent.contextMenu(await screen.findByText('Drive Root'))
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New Jupyter Notebook (.ipynb)',
      })
    )

    expect(await screen.findByText(message)).toBeTruthy()
  })

  it('starts inline rename from a Drive-backed folder context menu', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    const driveRoot = await screen.findByText('Drive Root')
    fireEvent.contextMenu(driveRoot)
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Rename',
      })
    )

    await waitFor(() => {
      expect(mocks.treeEdit).toHaveBeenCalledWith(JSON.stringify(['local://folder/drive']))
    })
  })

  it('authorizes interactively before renaming a Drive-backed notebook', async () => {
    mocks.currentDoc = 'local://file/current'
    mocks.isDriveItemUri.mockReturnValue(true)

    render(<WorkspaceExplorer />)

    await waitFor(() => expect(mocks.treeProps).toBeTruthy())
    await act(async () => {
      await mocks.treeProps.onRename({
        id: 'local://file/drive',
        name: 'renamed.json',
        node: {
          data: {
            uri: 'local://file/drive',
            name: 'original.json',
            type: NotebookStoreItemType.File,
            remoteUri: 'https://drive.google.com/file/d/file123/view',
          },
          parent: null,
          reset: vi.fn(),
        },
      })
    })

    expect(mocks.ensureAccessToken).toHaveBeenCalledWith({ interactive: true })
    expect(mocks.store.rename).toHaveBeenCalledWith(
      'local://file/drive',
      'renamed.json',
      'https://drive.google.com/file/d/file123/view'
    )
  })

  it('surfaces Drive authorization errors instead of silently resetting rename', async () => {
    const authorizationError =
      'Google Drive service-account authorization is required.'
    mocks.currentDoc = 'local://file/current'
    mocks.isDriveItemUri.mockReturnValue(true)
    mocks.ensureAccessToken.mockRejectedValueOnce(new Error(authorizationError))
    const reset = vi.fn()

    render(<WorkspaceExplorer />)

    await waitFor(() => expect(mocks.treeProps).toBeTruthy())
    await act(async () => {
      await mocks.treeProps.onRename({
        id: 'local://file/drive',
        name: 'renamed.json',
        node: {
          data: {
            uri: 'local://file/drive',
            name: 'original.json',
            type: NotebookStoreItemType.File,
            remoteUri: 'https://drive.google.com/file/d/file123/view',
          },
          parent: null,
          reset,
        },
      })
    })

    expect(mocks.store.rename).not.toHaveBeenCalled()
    expect(reset).toHaveBeenCalled()
    expect(
      await screen.findByText(
        `${authorizationError} Complete Google Drive authorization, then retry the rename.`
      )
    ).toBeTruthy()
  })

  it('surfaces a Drive rename response that did not apply the requested name', async () => {
    const renameError =
      'Google Drive returned success without applying the requested rename to "renamed.json".'
    mocks.currentDoc = 'local://file/current'
    mocks.isDriveItemUri.mockReturnValue(true)
    mocks.store.rename.mockRejectedValueOnce(new Error(renameError))
    const reset = vi.fn()

    render(<WorkspaceExplorer />)

    await waitFor(() => expect(mocks.treeProps).toBeTruthy())
    await act(async () => {
      await mocks.treeProps.onRename({
        id: 'local://file/drive',
        name: 'renamed.json',
        node: {
          data: {
            uri: 'local://file/drive',
            name: 'original.json',
            type: NotebookStoreItemType.File,
            remoteUri: 'https://drive.google.com/file/d/file123/view',
          },
          parent: null,
          reset,
        },
      })
    })

    expect(reset).toHaveBeenCalled()
    expect(await screen.findByText(renameError)).toBeTruthy()
  })

  it('validates a Drive rename before requesting authorization', async () => {
    mocks.currentDoc = 'local://file/current'
    mocks.isDriveItemUri.mockReturnValue(true)

    render(<WorkspaceExplorer />)

    await waitFor(() => expect(mocks.treeProps).toBeTruthy())
    await act(async () => {
      await mocks.treeProps.onRename({
        id: 'local://file/drive',
        name: 'renamed.ipynb',
        node: {
          data: {
            uri: 'local://file/drive',
            name: 'original.json',
            type: NotebookStoreItemType.File,
            remoteUri: 'https://drive.google.com/file/d/file123/view',
          },
          parent: null,
          reset: vi.fn(),
        },
      })
    })

    expect(mocks.ensureAccessToken).not.toHaveBeenCalled()
    expect(mocks.store.rename).not.toHaveBeenCalled()
    expect(
      await screen.findByText(
        'Changing notebook formats by rename is not supported. Use Save as instead.'
      )
    ).toBeTruthy()
  })

  it('renames a local notebook without requesting Drive authorization', async () => {
    mocks.currentDoc = 'local://file/current'
    render(<WorkspaceExplorer />)

    await waitFor(() => expect(mocks.treeProps).toBeTruthy())
    await act(async () => {
      await mocks.treeProps.onRename({
        id: 'local://file/local',
        name: 'renamed.json',
        node: {
          data: {
            uri: 'local://file/local',
            name: 'original.json',
            type: NotebookStoreItemType.File,
          },
          parent: null,
          reset: vi.fn(),
        },
      })
    })

    expect(mocks.ensureAccessToken).not.toHaveBeenCalled()
    expect(mocks.store.rename).toHaveBeenCalledWith(
      'local://file/local',
      'renamed.json'
    )
  })

  it('creates an Excalidraw diagram through the local mirror before Drive sync', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    const driveRoot = await screen.findByText('Drive Root')
    fireEvent.contextMenu(driveRoot)
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New Excalidraw Diagram',
      })
    )

    await waitFor(() => {
      expect(mocks.store.createContent).toHaveBeenCalledWith(
        'local://folder/drive',
        expect.stringMatching(/^untitled-\d{8}-\d{4}\.excalidraw$/),
        expect.stringMatching(/"type":\s*"excalidraw"/),
        'application/vnd.excalidraw+json'
      )
    })
    expect(mocks.showDocument).not.toHaveBeenCalled()
    expect(mocks.setCurrentDoc).not.toHaveBeenCalledWith(
      'local://file/excalidraw'
    )
  })

  it('opens a pending local Excalidraw diagram before the Drive URI is available', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/excalidraw'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/excalidraw') {
        return {
          uri,
          name: 'diagram.excalidraw',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: undefined,
          mimeType: 'application/vnd.excalidraw+json',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    fireEvent.click(await screen.findByText('diagram.excalidraw'))

    await waitFor(() => {
      expect(mocks.showDocument).toHaveBeenCalledWith(
        'local://file/excalidraw',
        {
          title: 'diagram.excalidraw',
          requestedUri: undefined,
          mimeType: 'application/vnd.excalidraw+json',
        }
      )
    })
    expect(mocks.setCurrentDoc).toHaveBeenCalledWith('local://file/excalidraw')
  })

  it.each([
    { x: 1000, y: 750, width: 220, height: 620, left: 796, top: 140 },
    { x: 24, y: 32, width: 220, height: 300, left: 24, top: 32 },
  ])('positions the rendered menu inside the viewport: $x, $y', async ({ x, y, width, height, left, top }) => {
    vi.stubGlobal('innerWidth', 1024)
    vi.stubGlobal('innerHeight', 768)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width, height } as DOMRect)
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/untitled'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/untitled') {
        return {
          uri,
          name: 'untitled.json',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/file123/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })
    const { unmount } = render(<WorkspaceExplorer />)
    try {
      await screen.findByText('Drive Root')
      fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
      fireEvent.contextMenu(await screen.findByText('untitled.json'), { clientX: x, clientY: y })
      const menu = document.getElementById('workspace-explorer-context-menu')!
      expect(menu.style.left).toBe(`${left}px`)
      expect(menu.style.top).toBe(`${top}px`)
      expect(screen.getByRole('button', { name: 'Move to Google Drive Trash' })).toBeTruthy()

      // A shorter viewport must reposition the already-open menu. CSS limits
      // its rendered height and lets the user scroll to the final actions.
      vi.stubGlobal('innerHeight', 480)
      rect.mockReturnValue({ width, height: 464 } as DOMRect)
      fireEvent(window, new Event('resize'))
      expect(menu.style.top).toBe('8px')
      expect(menu.style.maxHeight).toBe('calc(100vh - 16px)')
      expect(menu.style.maxWidth).toBe('calc(100vw - 16px)')
      expect(menu.style.minWidth).toBe('0')
      expect(menu.style.overflowY).toBe('auto')
    } finally {
      unmount()
      rect.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('remeasures menu content and stops observing when dismissed', async () => {
    vi.stubGlobal('innerWidth', 1024)
    vi.stubGlobal('innerHeight', 768)
    const observers: { callback: () => void; element?: Element; disconnect: ReturnType<typeof vi.fn> }[] = []
    vi.stubGlobal('ResizeObserver', class {
      entry: typeof observers[number]
      constructor(callback: () => void) {
        this.entry = { callback, disconnect: vi.fn() }
        observers.push(this.entry)
      }
      observe(element: Element) { this.entry.element = element }
      unobserve() {}
      disconnect() { this.entry.disconnect() }
    })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 220, height: 300 } as DOMRect)
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockResolvedValue({ name: 'Mounted folder', type: NotebookStoreItemType.Folder, children: [], parents: [], remoteUri: 'https://drive.google.com/drive/folders/folder' })
    const { unmount } = render(<WorkspaceExplorer />)
    try {
      fireEvent.contextMenu(await screen.findByText('Mounted folder'), { clientX: 900, clientY: 700 })
      const menu = document.getElementById('workspace-explorer-context-menu')!
      expect(menu.style.top).toBe('460px')
      const observer = observers.find(entry => entry.element === menu)!
      rect.mockReturnValue({ width: 220, height: 600 } as DOMRect)
      act(() => observer.callback())
      expect(menu.style.top).toBe('160px')
      fireEvent.click(document.getElementById('workspace-explorer-box')!)
      expect(document.getElementById('workspace-explorer-context-menu')).toBeNull()
      expect(observer.disconnect).toHaveBeenCalledOnce()
    } finally {
      unmount()
      rect.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('moves a Drive-backed file to Google Drive trash from the context menu after confirmation', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/untitled'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/untitled') {
        return {
          uri,
          name: 'untitled.json',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/file123/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    await waitFor(() => {
      expect(screen.getByText('untitled.json')).toBeTruthy()
    })

    fireEvent.contextMenu(screen.getByText('untitled.json'))
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Move to Google Drive Trash',
      })
    )

    expect(window.confirm).toHaveBeenCalledWith(
      'Move "untitled.json" to Google Drive trash? You can restore it from Google Drive trash.'
    )
    await waitFor(() => {
      expect(mocks.store.moveToTrash).toHaveBeenCalledWith(
        'local://file/untitled'
      )
    })
  })

  it('moves a Drive-backed file into a Drive folder via the tree move handler', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/notebook', 'local://folder/reports'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/notebook') {
        return {
          uri,
          name: 'notebook.json',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/file123/view',
          parents: ['local://folder/drive'],
        }
      }
      if (uri === 'local://folder/reports') {
        return {
          uri,
          name: 'Reports',
          type: NotebookStoreItemType.Folder,
          children: [],
          remoteUri: 'https://drive.google.com/drive/folders/reports123',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)
    await screen.findByText('Drive Root')

    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    await screen.findByText('notebook.json')

    expect(
      mocks.dragHandle.mock.calls.some(
        ([element]) =>
          element instanceof HTMLElement &&
          element.dataset.nodeId === 'local://file/notebook'
      )
    ).toBe(true)

    const dragNode = {
      data: {
        id: 'local://file/notebook',
        uri: 'local://file/notebook',
        name: 'notebook.json',
        type: NotebookStoreItemType.File,
        remoteUri: 'https://drive.google.com/file/d/file123/view',
        parentUri: 'local://folder/drive',
      },
      isAncestorOf: vi.fn(() => false),
    }
    const destinationNode = {
      data: {
        id: 'local://folder/reports',
        uri: 'local://folder/reports',
        name: 'Reports',
        type: NotebookStoreItemType.Folder,
        remoteUri: 'https://drive.google.com/drive/folders/reports123',
        parentUri: 'local://folder/drive',
      },
    }

    expect(mocks.treeProps.disableDrag(dragNode.data)).toBe(false)
    expect(
      mocks.treeProps.disableDrop({
        parentNode: null,
        dragNodes: [dragNode],
        index: 0,
      })
    ).toBe(true)
    expect(
      mocks.treeProps.disableDrop({
        parentNode: destinationNode,
        dragNodes: [dragNode],
        index: 0,
      })
    ).toBe(false)

    await act(async () => {
      await mocks.treeProps.onMove({
        dragIds: ['local://file/notebook'],
        dragNodes: [dragNode, { ...dragNode, id: 'another-row' }],
        parentId: 'local://folder/reports',
        parentNode: destinationNode,
        index: 0,
      })
    })

    expect(mocks.store.move).toHaveBeenCalledTimes(1)
    expect(mocks.store.move).toHaveBeenCalledWith(
      'local://file/notebook',
      'local://folder/reports'
    )
  })

  it('opens an upstream diff from a Drive-backed file context menu', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/untitled'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/untitled') {
        return {
          uri,
          name: 'untitled.json',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/file123/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    await waitFor(() => {
      expect(screen.getByText('untitled.json')).toBeTruthy()
    })

    fireEvent.contextMenu(screen.getByText('untitled.json'))
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Compare with upstream',
      })
    )

    await waitFor(() => {
      expect(mocks.openNotebookUpstreamDiff).toHaveBeenCalledWith(
        mocks.store,
        'local://file/untitled'
      )
    })
  })

  it('runs a Drive revisions snippet in the App Console from a Drive-backed file context menu', async () => {
    mocks.workspaceItems = ['local://folder/drive']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/drive') {
        return {
          uri,
          name: 'Drive Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/untitled'],
          remoteUri: 'https://drive.google.com/drive/folders/drive-root',
          parents: [],
        }
      }
      if (uri === 'local://file/untitled') {
        return {
          uri,
          name: 'untitled.json',
          type: NotebookStoreItemType.File,
          children: [],
          remoteUri: 'https://drive.google.com/file/d/file123/view',
          parents: ['local://folder/drive'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Drive Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    await waitFor(() => {
      expect(screen.getByText('untitled.json')).toBeTruthy()
    })

    fireEvent.contextMenu(screen.getByText('untitled.json'))
    fireEvent.click(
      await screen.findByRole('button', { name: 'List Drive Revisions' })
    )

    expect(mocks.createAndRun).toHaveBeenCalledTimes(1)
    expect(mocks.createAndRun).toHaveBeenCalledWith(
      buildListDriveRevisionsSnippet('local://file/untitled')
    )
  })

  it('hides the Drive revisions action for files without a Drive source', async () => {
    mocks.workspaceItems = ['local://folder/plain']
    mocks.store.getMetadata.mockImplementation(async (uri: string) => {
      if (uri === 'local://folder/plain') {
        return {
          uri,
          name: 'Local Root',
          type: NotebookStoreItemType.Folder,
          children: ['local://file/plain'],
          parents: [],
        }
      }
      if (uri === 'local://file/plain') {
        return {
          uri,
          name: 'plain.json',
          type: NotebookStoreItemType.File,
          children: [],
          parents: ['local://folder/plain'],
        }
      }
      return null
    })

    render(<WorkspaceExplorer />)

    await screen.findByText('Local Root')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse folder' })[0])
    await waitFor(() => {
      expect(screen.getByText('plain.json')).toBeTruthy()
    })

    fireEvent.contextMenu(screen.getByText('plain.json'))
    await screen.findByRole('button', { name: 'Rename' })

    expect(
      screen.queryByRole('button', { name: 'List Drive Revisions' })
    ).toBeNull()
  })
})
