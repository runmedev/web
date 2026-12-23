import { create } from '@bufbuild/protobuf'
import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { parser_pb } from '../contexts/CellContext'
import * as currentDocContext from '../contexts/CurrentDocContext'
import * as notebookContext from '../contexts/NotebookContext'
import type { LocalNotebooks } from '../storage/local'
import { NotebookStoreItemType } from '../storage/notebook'
import * as checkpoints from '../storage/tabRecoveryCheckpoint'
import { googleAnalytics } from './googleAnalytics'
import {
  __resetNotebookDataControllerForTests,
  getNotebookDataController,
} from './notebookDataController'
import { appState } from './runtime/AppState'
import { useInProcessSandbox } from './runtime/sandboxTestSession'
import { useCodeModeExecutor } from './runtime/useCodeModeExecutor'
import type {
  AcquireResult,
  ForceReleaseRequest,
  NotebookOwnershipManager,
  NotebookOwnershipMessage,
} from './tabCoordination/notebookOwnership'

vi.mock('@runmedev/renderers', () => ({
  Streams: class {},
  Heartbeat: { INITIAL: 'INITIAL' },
  genRunID: () => 'run-generated',
}))

function createNotebook(value = ''): parser_pb.Notebook {
  return create(parser_pb.NotebookSchema, {
    cells: value
      ? [
          create(parser_pb.CellSchema, {
            refId: 'cell-1',
            value,
          }),
        ]
      : [],
    metadata: {},
  })
}

function createFakeLocalNotebooks() {
  const records = new Map<
    string,
    {
      id: string
      name: string
      remoteId: string
      notebook: parser_pb.Notebook
    }
  >()
  let nextId = 1

  return {
    records,
    addFile: vi.fn(async (remoteUri: string, name?: string) => {
      for (const record of records.values()) {
        if (record.remoteId === remoteUri) {
          if (name) {
            record.name = name
          }
          return record.id
        }
      }
      const id = `local://file/${nextId++}`
      records.set(id, {
        id,
        name: name ?? remoteUri,
        remoteId: remoteUri,
        notebook: createNotebook(),
      })
      return id
    }),
    getMetadata: vi.fn(async (uri: string) => {
      const record = records.get(uri)
      if (!record) {
        return null
      }
      return {
        uri: record.id,
        name: record.name,
        type: NotebookStoreItemType.File,
        children: [],
        parents: [],
        remoteUri: record.remoteId === record.id ? undefined : record.remoteId,
      }
    }),
    load: vi.fn(async (uri: string) => {
      const record = records.get(uri)
      if (!record) {
        throw new Error(`Local notebook record not found for ${uri}`)
      }
      return record.notebook
    }),
    loadOperationLogSnapshot: vi.fn(async (uri: string) => {
      const record = records.get(uri)
      if (!record) {
        throw new Error(`Local notebook record not found for ${uri}`)
      }
      return record.notebook
    }),
    getSyncState: vi.fn(async (uri: string) => ({
      status: 'synced',
      remoteId: records.get(uri)!.remoteId,
    })),
    reconcileDriveNotebook: vi.fn(async () => {}),
    sync: vi.fn(async () => undefined),
    operationLogSupportsConcurrentWriters: vi.fn(() => true),
    save: vi.fn(),
    createOperationLogSaveStore: vi.fn(async (uri: string) => ({
      save: vi.fn(),
      initialNotebook: records.get(uri)!.notebook,
    })),
  }
}

function createFakeOwnershipManager(
  acquireResult?: AcquireResult
): NotebookOwnershipManager {
  const fallbackLease = {
    notebookUri: 'local://file/demo',
    tabId: 'tab-test',
    epoch: 'epoch-test',
    release: vi.fn(),
    released: Promise.resolve(),
    isCurrentOwner: vi.fn(async () => true),
  }
  return {
    acquire: vi.fn(async (notebookUri: string) => {
      if (acquireResult) {
        return acquireResult
      }
      return {
        status: 'acquired',
        lease: {
          ...fallbackLease,
          notebookUri,
        },
      }
    }),
    release: vi.fn(),
    getOwner: vi.fn(async () => null),
    subscribe: vi.fn(() => () => {}),
    subscribeToMessages: vi.fn(() => () => {}),
    setForceReleaseHandler: vi.fn(() => () => {}),
    requestForceRelease: vi.fn(async () => ({ status: 'released' })),
    isCurrentOwner: vi.fn(async () => true),
    dispose: vi.fn(),
  } as unknown as NotebookOwnershipManager
}

function createForceReleaseRequest(notebookUri: string): ForceReleaseRequest {
  const now = Date.now()
  return {
    type: 'force-release-request',
    requestId: 'request-test',
    notebookUri,
    requesterTabId: 'tab-requester',
    requesterLabel: 'Requester',
    requesterUrl: 'http://localhost/requester',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 10_000).toISOString(),
  }
}

describe('NotebookDataController', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    __resetNotebookDataControllerForTests()
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it('opens a local notebook and loads NotebookData', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/demo', {
      id: 'local://file/demo',
      name: 'demo.json',
      remoteId: 'local://file/demo',
      notebook: createNotebook("console.log('demo')"),
    })

    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/demo')

    expect(result.localUri).toBe('local://file/demo')
    expect(controller.getOpenNotebooks()).toEqual([
      expect.objectContaining({
        uri: 'local://file/demo',
        requestedUri: 'local://file/demo',
        name: 'demo.json',
        state: 'loaded',
      }),
    ])
    expect(
      controller.getNotebookData('local://file/demo')?.getSnapshot()
    ).toEqual(
      expect.objectContaining({
        uri: 'local://file/demo',
        name: 'demo.json',
        loaded: true,
      })
    )
  })

  it('does not reload an open .runme editor and discard edits before review capture', async () => {
    const localStore = createFakeLocalNotebooks()
    const uri = 'local://file/review-capture'
    localStore.records.set(uri, {id:uri,name:'review.runme',remoteId:uri,notebook:createNotebook('saved')})
    const controller = getNotebookDataController()
    controller.configureStores({localNotebooks:localStore as unknown as LocalNotebooks})
    await controller.openNotebook(uri)
    const model = controller.getNotebookData(uri)!
    model.loadNotebook(createNotebook('unsaved edit'))
    await controller.openNotebook(uri)
    expect(controller.getNotebookData(uri)).toBe(model)
    expect(model.getNotebook().cells[0].value).toBe('unsaved edit')
    expect(localStore.load).toHaveBeenCalledTimes(1)
    expect(localStore.createOperationLogSaveStore).toHaveBeenCalledTimes(1)
    await model.flushPendingPersist()
  })

  it('propagates a derived notebook model restriction to the first tab entry', async () => {
    const localStore = createFakeLocalNotebooks()
    const uri = 'local://file/derived'
    const notebook = createNotebook('Generated content')
    notebook.metadata['runme.dev/derivedFrom'] = JSON.stringify({
      version: 1,
      uri: 'https://drive.google.com/file/d/source/view',
      notebookId: 'source',
      generatedAt: '2026-09-05',
    })
    localStore.records.set(uri, {
      id: uri,
      name: 'derived.ipynb',
      remoteId: uri,
      notebook,
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    const result = await controller.openNotebook(uri)
    expect(result.entry.readOnly).toBe(true)
    expect(controller.getOpenNotebooks()[0].readOnly).toBe(true)
    controller.getNotebookData(uri)?.setReadOnly(false)
    expect(controller.getOpenNotebooks()[0].readOnly).toBe(true)
  })

  it('opens .runme notebooks writable without acquiring a lifetime lease', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/shared', {
      id: 'local://file/shared',
      name: 'shared.runme',
      remoteId: 'local://file/shared',
      notebook: createNotebook('shared'),
    })
    const ownership = createFakeOwnershipManager()
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(ownership)
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/shared')

    expect(result.entry).toMatchObject({
      state: 'loaded',
      readOnly: false,
      operationLog: true,
    })
    expect(ownership.acquire).not.toHaveBeenCalled()
    expect(localStore.createOperationLogSaveStore).toHaveBeenCalledWith(
      'local://file/shared'
    )
  })

  it('renders the save baseline when sync appends between load and view creation', async () => {
    const uri = 'local://file/shared'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'shared.runme',
      remoteId: 'https://drive.google.com/file/d/shared/view',
      notebook: createNotebook('before sync'),
    })
    localStore.load.mockImplementationOnce(async () => {
      const beforeSync = localStore.records.get(uri)!.notebook
      localStore.records.get(uri)!.notebook = createNotebook('after sync')
      return beforeSync
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook(uri)

    expect(result.entry.state).toBe('loaded')
    expect(controller.getNotebookData(uri)?.getNotebook().cells[0]?.value).toBe(
      'after sync'
    )
  })

  it('fails closed for .runme when Web Locks are unavailable', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.operationLogSupportsConcurrentWriters.mockReturnValue(false)
    localStore.records.set('local://file/shared', {
      id: 'local://file/shared',
      name: 'shared.runme',
      remoteId: 'local://file/shared',
      notebook: createNotebook('shared'),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/shared')

    expect(result.entry).toMatchObject({
      state: 'error',
      readOnly: true,
      operationLog: true,
    })
    expect(result.entry.errorMessage).toContain('Web Locks')
    expect(localStore.createOperationLogSaveStore).not.toHaveBeenCalled()
  })

  /** A disposable writable Drive mirror shared by the editor and ExecuteCode. */
  async function openRefreshFixture(name = 'fixture.json') {
    const uri = 'local://file/refresh'
    const remoteId = 'https://drive.google.com/file/d/refresh/view'
    const store = createFakeLocalNotebooks()
    const notebook = createNotebook()
    for (let i = 0; i < 17; i++) {
      notebook.cells.push(
        create(parser_pb.CellSchema, { refId: `cell-${i}`, value: `row ${i}` })
      )
    }
    store.records.set(uri, {
      id: uri,
      name,
      remoteId,
      notebook,
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: store as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    const data = controller.getNotebookData(uri)!
    const refresh = () => controller.refreshNotebook(uri)
    return { controller, store, uri, data, refresh }
  }

  it.each(['sandbox', 'browser'] as const)(
    'refreshes the returned and open writable document through %s ExecuteCode',
    async (mode) => {
      const { controller, store, uri, data } = await openRefreshFixture()
      store.reconcileDriveNotebook.mockImplementation(async () => {
        store.records.get(uri)!.notebook.cells.push(
          create(parser_pb.CellSchema, {
            refId: 'scorecard',
            value: 'DevInfra scorecard',
          })
        )
      })
      vi.spyOn(currentDocContext, 'useCurrentDoc').mockReturnValue({
        getCurrentDoc: () => uri,
      } as ReturnType<typeof currentDocContext.useCurrentDoc>)
      vi.spyOn(notebookContext, 'useNotebookContext').mockReturnValue({
        getNotebookData: controller.getNotebookData.bind(controller),
        refreshNotebook: controller.refreshNotebook.bind(controller),
        useNotebookList: () => controller.getOpenNotebooks(),
      } as ReturnType<typeof notebookContext.useNotebookContext>)
      if (mode === 'sandbox') useInProcessSandbox()
      const { result, unmount } = renderHook(() =>
        useCodeModeExecutor({ mode })
      )
      expect(data.getNotebook().cells).toHaveLength(17)
      const execution = await result.current.execute({
        source: 'webmcp',
        code: `console.log(JSON.stringify(await notebooks.refresh({target:{uri:"${uri}"}})))`,
      })
      unmount()
      const document = JSON.parse(execution.output)
      expect(document).toMatchObject({ summary: { readOnly: false, uri } })
      expect(document).toHaveProperty('notebook.cells.length', 18)
      expect(document).toHaveProperty(
        'notebook.cells.17.value',
        'DevInfra scorecard'
      )
      expect(data.getNotebook().cells).toHaveLength(18)
      expect(data.getNotebook().cells[17].value).toBe('DevInfra scorecard')
      expect(store.reconcileDriveNotebook).toHaveBeenCalledWith(uri)
      expect(store.save).not.toHaveBeenCalled()
    }
  )

  it.each(['sandbox', 'browser'] as const)(
    'syncs the mirror before explicit OPFS refresh through %s ExecuteCode',
    async (mode) => {
      const { controller, store, uri, data } =
        await openRefreshFixture('fixture.runme')
      const receipt = {
        status: 'synced',
        revisionId: 'opaque-head',
        remoteUri: store.records.get(uri)!.remoteId,
      }
      const syncDriveLog = vi.fn(async () => {
        store.records.get(uri)!.notebook = createNotebook('new instructions')
        return receipt
      })
      const previous = appState.localNotebooks
      vi.spyOn(currentDocContext, 'useCurrentDoc').mockReturnValue({
        getCurrentDoc: () => uri,
      } as ReturnType<typeof currentDocContext.useCurrentDoc>)
      vi.spyOn(notebookContext, 'useNotebookContext').mockReturnValue({
        getNotebookData: controller.getNotebookData.bind(controller),
        refreshNotebook: controller.refreshNotebook.bind(controller),
        useNotebookList: () => controller.getOpenNotebooks(),
      } as ReturnType<typeof notebookContext.useNotebookContext>)
      if (mode === 'sandbox') useInProcessSandbox()
      const { result, unmount } = renderHook(() =>
        useCodeModeExecutor({ mode })
      )
      try {
        appState.setLocalNotebooks(
          Object.assign(store, { syncDriveLog }) as unknown as LocalNotebooks
        )
        const execution = await result.current.execute({
          source: 'webmcp',
          code: `const target={uri:"${uri}"}
          const help = await notebooks.help('sync')
          if (!help.includes('readOnly')) throw Error('Missing sync help')
          const receipt = await notebooks.sync({target, readOnly:true})
          const before = (await notebooks.get(target)).notebook.cells.length
          const after = (await notebooks.refresh({target})).notebook.cells[0].value
          console.log(JSON.stringify({receipt,before,after}))`,
        })
        expect(JSON.parse(execution.output)).toEqual({
          receipt,
          before: 17,
          after: 'new instructions',
        })
        expect(syncDriveLog).toHaveBeenCalledWith(uri, true)
        const dirty = vi.spyOn(data, 'hasUnsavedEdits').mockReturnValue(true)
        const rejected = await result.current.execute({
          source: 'webmcp',
          code: `try { await notebooks.sync({target:{uri:"${uri}"}}) }
            catch (error) { console.log(String(error)) }`,
        })
        dirty.mockRestore()
        expect(rejected.output).toContain('unsaved edits')
        expect(syncDriveLog).toHaveBeenCalledOnce()
        expect(data.getNotebook().cells[0].value).toBe('new instructions')
        expect(store.sync).not.toHaveBeenCalled()
      } finally {
        appState.setLocalNotebooks(previous)
        unmount()
      }
    }
  )

  it('refuses unsaved edits before refresh and edits made during Drive reconciliation', async () => {
    const { store, data, refresh } = await openRefreshFixture()
    store.reconcileDriveNotebook.mockImplementation(async () => {
      data.updateCell(
        create(parser_pb.CellSchema, { refId: 'cell-0', value: 'draft' })
      )
    })
    await expect(refresh()).rejects.toThrow('unsaved edits')
    await expect(refresh()).rejects.toThrow('unsaved edits')
    expect(store.reconcileDriveNotebook).toHaveBeenCalledOnce()
    expect(data.getNotebook().cells[0].value).toBe('draft')
    expect(store.save).not.toHaveBeenCalled()
    await data.flushPendingPersist()
    expect(data.hasUnsavedEdits()).toBe(false)
  })

  it('keeps the open model if loading the reconciled mirror fails', async () => {
    const { store, uri, data, refresh } = await openRefreshFixture()
    const original = data.getSnapshot()
    store.load.mockRejectedValueOnce(new Error('Invalid notebook JSON'))
    await expect(refresh()).rejects.toThrow('Invalid notebook JSON')
    expect(store.load).toHaveBeenLastCalledWith(uri, { strict: true })
    expect(data.getSnapshot()).toBe(original)
    expect(store.save).not.toHaveBeenCalled()
  })

  it('preserves the editor if reconciliation records a conflict', async () => {
    const { store, data, refresh } = await openRefreshFixture()
    store.reconcileDriveNotebook.mockImplementation(async () => {
      store.getSyncState.mockResolvedValue({
        status: 'conflicted',
        remoteId: '',
      })
    })
    const original = data.getSnapshot()
    await expect(refresh()).rejects.toThrow('conflicted')
    expect(data.getSnapshot()).toBe(original)
    expect(store.load).toHaveBeenCalledOnce()
    expect(store.save).not.toHaveBeenCalled()
  })

  it('refreshes a .runme snapshot from OPFS without syncing upstream', async () => {
    const uri = 'local://file/shared'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'shared.runme',
      remoteId: 'https://drive.google.com/file/d/shared/view',
      notebook: createNotebook('before'),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    const notebookData = controller.getNotebookData(uri)!
    const flushPendingPersist = vi.spyOn(notebookData, 'flushPendingPersist')
    notebookData.setReviewPending(true)
    notebookData.setReviewReloadRequired(true)
    localStore.records.get(uri)!.notebook = createNotebook('after')

    await controller.refreshNotebook(uri)

    expect(notebookData.isReviewPending()).toBe(false)
    expect(notebookData.isReviewReloadRequired()).toBe(false)

    expect(localStore.sync).not.toHaveBeenCalled()
    expect(localStore.loadOperationLogSnapshot).not.toHaveBeenCalled()
    expect(localStore.load).toHaveBeenCalledOnce()
    expect(localStore.createOperationLogSaveStore).toHaveBeenCalledTimes(2)
    expect(flushPendingPersist).toHaveBeenCalledOnce()
    expect(
      localStore.createOperationLogSaveStore.mock.invocationCallOrder.at(-1)
    ).toBeGreaterThan(flushPendingPersist.mock.invocationCallOrder.at(-1)!)
    expect(controller.getNotebookData(uri)?.getNotebook().cells[0]?.value).toBe(
      'after'
    )
  })

  it('keeps the current .runme snapshot and exposes refresh errors', async () => {
    const uri = 'local://file/shared'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'shared.runme',
      remoteId: 'https://drive.google.com/file/d/shared/view',
      notebook: createNotebook('current'),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    localStore.createOperationLogSaveStore.mockRejectedValueOnce(
      new Error('OPFS unavailable')
    )

    await expect(controller.refreshNotebook(uri)).rejects.toThrow('OPFS unavailable')

    expect(controller.getNotebookData(uri)?.getNotebook().cells[0]?.value).toBe(
      'current'
    )
    expect(controller.getOpenNotebooks()[0]?.refreshErrorMessage).toContain(
      'OPFS unavailable'
    )
    expect(localStore.sync).not.toHaveBeenCalled()
  })

  it('does not replace a .runme snapshot when pending persistence fails', async () => {
    const uri = 'local://file/shared'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'shared.runme',
      remoteId: 'https://drive.google.com/file/d/shared/view',
      notebook: createNotebook('current'),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    vi.spyOn(
      controller.getNotebookData(uri)!,
      'flushPendingPersist'
    ).mockRejectedValue(new Error('OPFS write failed'))

    await controller.refreshReadOnlyNotebook(uri)

    expect(localStore.loadOperationLogSnapshot).not.toHaveBeenCalled()
    expect(controller.getNotebookData(uri)?.getNotebook().cells[0]?.value).toBe(
      'current'
    )
    expect(controller.getOpenNotebooks()[0]?.refreshErrorMessage).toContain(
      'OPFS write failed'
    )
  })

  it('records only the first successful load with coarse notebook fields', async () => {
    const requestedUri =
      'https://drive.google.com/file/d/private-file-id/view?token=secret'
    const localStore = createFakeLocalNotebooks()
    const trackNotebookOpened = vi
      .spyOn(googleAnalytics, 'trackNotebookOpened')
      .mockImplementation(() => {})
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    await controller.openNotebook(requestedUri, { name: 'private-name.json' })
    await controller.openNotebook(requestedUri, { name: 'private-name.json' })

    expect(trackNotebookOpened).toHaveBeenCalledTimes(1)
    expect(trackNotebookOpened).toHaveBeenCalledWith({
      notebookSource: 'google_drive',
      accessMode: 'read_write',
    })
  })

  it('uses the upstream source for a locally addressed notebook', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/drive-backed', {
      id: 'local://file/drive-backed',
      name: 'drive-backed.json',
      remoteId:
        'https://drive.google.com/file/d/private-file-id/view?token=secret',
      notebook: createNotebook(),
    })
    const trackNotebookOpened = vi
      .spyOn(googleAnalytics, 'trackNotebookOpened')
      .mockImplementation(() => {})
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    await controller.openNotebook('local://file/drive-backed')

    expect(trackNotebookOpened).toHaveBeenCalledWith({
      notebookSource: 'google_drive',
      accessMode: 'read_write',
    })
  })

  it('records a notebook again after it is closed and reopened', async () => {
    const uri = 'local://file/reopened'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'reopened.json',
      remoteId: uri,
      notebook: createNotebook(),
    })
    const trackNotebookOpened = vi
      .spyOn(googleAnalytics, 'trackNotebookOpened')
      .mockImplementation(() => {})
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    await controller.openNotebook(uri)
    controller.closeNotebook(uri)
    await controller.openNotebook(uri)

    expect(trackNotebookOpened).toHaveBeenCalledTimes(2)
  })

  it('does not record a notebook that fails to load', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/private-id', {
      id: 'local://file/private-id',
      name: 'private-name.json',
      remoteId: 'local://file/private-id',
      notebook: createNotebook(),
    })
    localStore.load.mockRejectedValueOnce(new Error('load failed'))
    const trackNotebookOpened = vi
      .spyOn(googleAnalytics, 'trackNotebookOpened')
      .mockImplementation(() => {})
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/private-id')

    expect(result.entry.state).toBe('error')
    expect(trackNotebookOpened).not.toHaveBeenCalled()
  })

  it('resolves a remote URI to a stable local URI before loading', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/existing', {
      id: 'local://file/existing',
      name: 'existing.json',
      remoteId: 'fs://workspace/demo/file/existing.json',
      notebook: createNotebook("console.log('existing')"),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook(
      'fs://workspace/demo/file/existing.json',
      { name: 'renamed.json' }
    )

    expect(localStore.addFile).toHaveBeenCalledWith(
      'fs://workspace/demo/file/existing.json',
      'renamed.json'
    )
    expect(result.localUri).toBe('local://file/existing')
    expect(controller.getOpenNotebooks()[0]).toEqual(
      expect.objectContaining({
        uri: 'local://file/existing',
        requestedUri: 'fs://workspace/demo/file/existing.json',
        name: 'renamed.json',
        state: 'loaded',
      })
    )
  })

  it('updates the open notebook entry when the loaded notebook name changes', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/demo', {
      id: 'local://file/demo',
      name: 'demo.json',
      remoteId: 'local://file/demo',
      notebook: createNotebook("console.log('demo')"),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook('local://file/demo')

    controller.getNotebookData('local://file/demo')?.setName('renamed.json')

    expect(controller.getOpenNotebooks()[0]).toEqual(
      expect.objectContaining({
        uri: 'local://file/demo',
        name: 'renamed.json',
        state: 'loaded',
      })
    )
    expect(
      JSON.parse(window.sessionStorage.getItem('runme/openNotebooks') ?? '[]')
    ).toEqual([
      expect.objectContaining({
        uri: 'local://file/demo',
        name: 'renamed.json',
      }),
    ])
  })

  it('closes a notebook, disposes its model, and returns a fallback URI', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/a', {
      id: 'local://file/a',
      name: 'a.json',
      remoteId: 'local://file/a',
      notebook: createNotebook('a'),
    })
    localStore.records.set('local://file/b', {
      id: 'local://file/b',
      name: 'b.json',
      remoteId: 'local://file/b',
      notebook: createNotebook('b'),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook('local://file/a')
    await controller.openNotebook('local://file/b')

    const fallback = controller.closeNotebook('local://file/b')

    expect(fallback).toBe('local://file/a')
    expect(controller.getNotebookData('local://file/b')).toBeUndefined()
    expect(controller.getOpenNotebooks().map((item) => item.uri)).toEqual([
      'local://file/a',
    ])
  })

  it('returns null and leaves selection candidates unchanged when closing a stale URI', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/a', {
      id: 'local://file/a',
      name: 'a.json',
      remoteId: 'local://file/a',
      notebook: createNotebook('a'),
    })
    localStore.records.set('local://file/b', {
      id: 'local://file/b',
      name: 'b.json',
      remoteId: 'local://file/b',
      notebook: createNotebook('b'),
    })
    const controller = getNotebookDataController()
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook('local://file/a')
    await controller.openNotebook('local://file/b')

    const fallback = controller.closeNotebook('local://file/missing')

    expect(fallback).toBeNull()
    expect(controller.getOpenNotebooks().map((item) => item.uri)).toEqual([
      'local://file/a',
      'local://file/b',
    ])
  })

  it('finishes restoring open editors before scanning orphan recovery checkpoints', async () => {
    const uri = 'local://file/recovered'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'recovered.runme',
      remoteId: uri,
      notebook: createNotebook('recovered edits'),
    })
    sessionStorage.setItem('runme/openNotebooks', JSON.stringify([
      { uri, requestedUri: uri, name: 'recovered.runme' },
    ]))
    const scan = vi.spyOn(checkpoints, 'tabCheckpointUris').mockReturnValue([uri])
    let releaseLoad!: () => void
    const loading = new Promise<void>((resolve) => { releaseLoad = resolve })
    localStore.load.mockImplementation(async () => {
      await loading
      return localStore.records.get(uri)!.notebook
    })
    const controller = getNotebookDataController()
    controller.configureStores({ localNotebooks: localStore as unknown as LocalNotebooks })
    await waitFor(() => expect(localStore.load).toHaveBeenCalled())
    // A second open creates a second save actor for this same recovery entry.
    // Keep the normal restore pending to deterministically expose that race.
    expect(scan).not.toHaveBeenCalled()
    releaseLoad()
    await waitFor(() => expect(scan).toHaveBeenCalledOnce())
    expect(localStore.createOperationLogSaveStore).toHaveBeenCalledTimes(1)
    expect(controller.getNotebookData(uri)?.getNotebook().cells[0].value).toBe('recovered edits')
  })

  it('restores session open-notebook storage as load intents only', () => {
    window.sessionStorage.setItem(
      'runme/openNotebooks',
      JSON.stringify([
        {
          uri: 'local://file/restored',
          requestedUri: 'local://file/restored',
          name: 'restored.json',
          state: 'loaded',
          readOnly: true,
          errorMessage: 'stale error',
          owner: {
            notebookUri: 'local://file/restored',
            ownerTabId: 'tab-other',
            ownerLabel: 'Other tab',
            ownerUrl: 'http://localhost/',
            ownerStartedAt: '2026-05-22T12:00:00.000Z',
            epoch: 'epoch-other',
          },
          type: 'file',
          children: [],
          parents: [],
        },
      ])
    )

    const controller = getNotebookDataController()
    controller.configureOwnershipManager(createFakeOwnershipManager())

    const restored = controller.getOpenNotebooks()
    expect(restored).toEqual([
      expect.objectContaining({
        uri: 'local://file/restored',
        requestedUri: 'local://file/restored',
        name: 'restored.json',
        state: 'loading',
      }),
    ])
    expect(restored[0]).not.toHaveProperty('readOnly')
    expect(restored[0]).not.toHaveProperty('errorMessage')
    expect(restored[0]).not.toHaveProperty('owner')
    expect(controller.getNotebookData('local://file/restored')).toBeUndefined()
    controller.configureStores({
      localNotebooks: createFakeLocalNotebooks() as unknown as LocalNotebooks,
    })
    expect(
      JSON.parse(window.sessionStorage.getItem('runme/openNotebooks') ?? '[]')
    ).toEqual([
      expect.objectContaining({
        uri: 'local://file/restored',
        name: 'restored.json',
      }),
    ])
  })

  it('opens blocked notebooks as read-only', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/blocked', {
      id: 'local://file/blocked',
      name: 'blocked.json',
      remoteId: 'local://file/blocked',
      notebook: createNotebook('blocked'),
    })
    const owner = {
      notebookUri: 'local://file/blocked',
      ownerTabId: 'tab-other',
      ownerLabel: 'Other tab',
      ownerUrl: 'http://localhost/',
      ownerStartedAt: '2026-05-22T12:00:00.000Z',
      epoch: 'epoch-other',
    }
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({ status: 'blocked', owner })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/blocked')

    expect(result.entry).toEqual(
      expect.objectContaining({
        uri: 'local://file/blocked',
        state: 'loaded',
        readOnly: true,
        owner,
      })
    )
    const data = controller.getNotebookData('local://file/blocked')
    expect(data?.isReadOnly()).toBe(true)
    expect(data?.getSnapshot()).toEqual(
      expect.objectContaining({
        uri: 'local://file/blocked',
        loaded: true,
        readOnly: true,
      })
    )
  })

  it('restores blocked notebooks without loading read-only content', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/blocked', {
      id: 'local://file/blocked',
      name: 'blocked.json',
      remoteId: 'local://file/blocked',
      notebook: createNotebook('blocked'),
    })
    window.sessionStorage.setItem(
      'runme/openNotebooks',
      JSON.stringify([
        {
          uri: 'local://file/blocked',
          requestedUri: 'local://file/blocked',
          name: 'blocked.json',
          state: 'loaded',
        },
      ])
    )
    const owner = {
      notebookUri: 'local://file/blocked',
      ownerTabId: 'tab-other',
      ownerLabel: 'Other tab',
      ownerUrl: 'http://localhost/',
      ownerStartedAt: '2026-05-22T12:00:00.000Z',
      epoch: 'epoch-other',
    }
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({ status: 'blocked', owner })
    )

    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    await waitFor(() => {
      expect(controller.getOpenNotebooks()[0]).toEqual(
        expect.objectContaining({
          uri: 'local://file/blocked',
          state: 'blocked',
          readOnly: false,
          owner,
        })
      )
    })
    expect(localStore.load).not.toHaveBeenCalled()
    expect(controller.getNotebookData('local://file/blocked')).toBeUndefined()
  })

  it('returns unsupported state without creating editable NotebookData', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/unsupported', {
      id: 'local://file/unsupported',
      name: 'unsupported.json',
      remoteId: 'local://file/unsupported',
      notebook: createNotebook('unsupported'),
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({
        status: 'unsupported',
        reason: 'web_locks_unavailable',
      })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/unsupported')

    expect(result.entry).toEqual(
      expect.objectContaining({
        uri: 'local://file/unsupported',
        state: 'error',
      })
    )
    expect(result.entry.errorMessage).toContain('does not support')
    expect(result.entry.errorMessage).toContain('Web Locks')
    expect(
      controller.getNotebookData('local://file/unsupported')
    ).toBeUndefined()
  })

  it('releases notebook ownership when loading the local notebook fails', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/load-error', {
      id: 'local://file/load-error',
      name: 'load-error.json',
      remoteId: 'local://file/load-error',
      notebook: createNotebook('load error'),
    })
    localStore.load.mockRejectedValueOnce(new Error('load failed'))
    const release = vi.fn()
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({
        status: 'acquired',
        lease: {
          notebookUri: 'local://file/load-error',
          tabId: 'tab-test',
          epoch: 'epoch-test',
          release,
          released: Promise.resolve(),
          isCurrentOwner: vi.fn(async () => true),
        },
      })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    const result = await controller.openNotebook('local://file/load-error')

    expect(result.entry).toEqual(
      expect.objectContaining({
        uri: 'local://file/load-error',
        state: 'error',
      })
    )
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('does not release an existing loaded notebook when a duplicate open cannot reload', async () => {
    const localStore = createFakeLocalNotebooks()
    localStore.records.set('local://file/demo', {
      id: 'local://file/demo',
      name: 'demo.json',
      remoteId: 'local://file/demo',
      notebook: createNotebook('loaded'),
    })
    const release = vi.fn()
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({
        status: 'acquired',
        lease: {
          notebookUri: 'local://file/demo',
          tabId: 'tab-test',
          epoch: 'epoch-test',
          release,
          released: Promise.resolve(),
          isCurrentOwner: vi.fn(async () => true),
        },
      })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })

    await controller.openNotebook('local://file/demo')
    localStore.load.mockRejectedValueOnce(new Error('load failed'))

    const result = await controller.openNotebook('local://file/demo')

    expect(result.entry).toEqual(
      expect.objectContaining({
        uri: 'local://file/demo',
        state: 'loaded',
      })
    )
    expect(
      controller.getNotebookData('local://file/demo')?.getSnapshot().loaded
    ).toBe(true)
    expect(release).not.toHaveBeenCalled()
  })

  it('locks, flushes, and converts the owner to read-only before releasing', async () => {
    const uri = 'local://file/owned'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'owned.json',
      remoteId: uri,
      notebook: createNotebook('before'),
    })
    let finishSave!: () => void
    localStore.save.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve
        })
    )
    const release = vi.fn()
    const lease = {
      notebookUri: uri,
      tabId: 'tab-owner',
      epoch: 'epoch-owner',
      release,
      released: Promise.resolve(),
      isCurrentOwner: vi.fn(async () => true),
    }
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({ status: 'acquired', lease })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    const data = controller.getNotebookData(uri)!
    const cancelExecutions = vi.spyOn(data, 'cancelActiveExecutions')

    const releaseResult = controller.forceReleaseNotebook(
      createForceReleaseRequest(uri)
    )

    await waitFor(() => {
      expect(data.getSnapshot().releasePending).toBe(true)
    })
    expect(() => data.appendCell()).toThrow('releasing its write lock')
    expect(cancelExecutions).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()

    finishSave()
    await expect(releaseResult).resolves.toEqual({ status: 'released' })

    expect(release).toHaveBeenCalledTimes(1)
    expect(localStore.save.mock.invocationCallOrder[0]).toBeLessThan(
      release.mock.invocationCallOrder[0]!
    )
    expect(data.getSnapshot()).toEqual(
      expect.objectContaining({ readOnly: true, releasePending: false })
    )
    expect(controller.getOpenNotebooks()[0]).toEqual(
      expect.objectContaining({ readOnly: true, releasePending: false })
    )
  })

  it('keeps ownership when the final save fails', async () => {
    const uri = 'local://file/save-failure'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'save-failure.json',
      remoteId: uri,
      notebook: createNotebook('before'),
    })
    localStore.save.mockRejectedValueOnce(new Error('disk full'))
    const release = vi.fn()
    const lease = {
      notebookUri: uri,
      tabId: 'tab-owner',
      epoch: 'epoch-owner',
      release,
      released: Promise.resolve(),
      isCurrentOwner: vi.fn(async () => true),
    }
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({ status: 'acquired', lease })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)

    const result = await controller.forceReleaseNotebook(
      createForceReleaseRequest(uri)
    )

    expect(result).toEqual(
      expect.objectContaining({ status: 'failed', message: expect.any(String) })
    )
    expect(release).not.toHaveBeenCalled()
    expect(controller.getNotebookData(uri)?.getSnapshot()).toEqual(
      expect.objectContaining({ readOnly: false, releasePending: false })
    )
  })

  it('does not reopen a notebook closed while the final save is pending', async () => {
    const uri = 'local://file/closed-during-release'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'closed-during-release.json',
      remoteId: uri,
      notebook: createNotebook('before'),
    })
    let failSave!: (error: Error) => void
    localStore.save.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failSave = reject
        })
    )
    const release = vi.fn()
    const lease = {
      notebookUri: uri,
      tabId: 'tab-owner',
      epoch: 'epoch-owner',
      release,
      released: Promise.resolve(),
      isCurrentOwner: vi.fn(async () => true),
    }
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({ status: 'acquired', lease })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)

    const result = controller.forceReleaseNotebook(
      createForceReleaseRequest(uri)
    )
    await waitFor(() => expect(localStore.save).toHaveBeenCalledTimes(1))
    controller.closeNotebook(uri)
    failSave(new Error('disk full'))

    await expect(result).resolves.toEqual(
      expect.objectContaining({ status: 'failed' })
    )
    expect(release).toHaveBeenCalledTimes(1)
    expect(controller.getOpenNotebooks()).toEqual([])
    expect(controller.getNotebookData(uri)).toBeUndefined()
  })

  it('keeps a notebook closed when its pending final save succeeds', async () => {
    const uri = 'local://file/closed-after-save'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'closed-after-save.json',
      remoteId: uri,
      notebook: createNotebook('before'),
    })
    let finishSave!: () => void
    localStore.save.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve
        })
    )
    const release = vi.fn()
    const lease = {
      notebookUri: uri,
      tabId: 'tab-owner',
      epoch: 'epoch-owner',
      release,
      released: Promise.resolve(),
      isCurrentOwner: vi.fn(async () => true),
    }
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(
      createFakeOwnershipManager({ status: 'acquired', lease })
    )
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)

    const result = controller.forceReleaseNotebook(
      createForceReleaseRequest(uri)
    )
    await waitFor(() => expect(localStore.save).toHaveBeenCalledTimes(1))
    controller.closeNotebook(uri)
    finishSave()

    await expect(result).resolves.toEqual({ status: 'released' })
    expect(release).toHaveBeenCalledTimes(1)
    expect(controller.getOpenNotebooks()).toEqual([])
    expect(controller.getNotebookData(uri)).toBeUndefined()
  })

  it('reloads when the new owner acquires before release cleanup finishes', async () => {
    const uri = 'local://file/release-race'
    const localStore = createFakeLocalNotebooks()
    const record = {
      id: uri,
      name: 'release-race.json',
      remoteId: uri,
      notebook: createNotebook('owner save'),
    }
    localStore.records.set(uri, record)
    let finishRelease!: () => void
    const released = new Promise<void>((resolve) => {
      finishRelease = resolve
    })
    const lease = {
      notebookUri: uri,
      tabId: 'tab-owner',
      epoch: 'epoch-owner',
      release: vi.fn(),
      released,
      isCurrentOwner: vi.fn(async () => true),
    }
    const newOwner = {
      notebookUri: uri,
      ownerTabId: 'tab-requester',
      ownerLabel: 'Requester',
      ownerUrl: 'http://localhost/requester',
      ownerStartedAt: new Date().toISOString(),
      epoch: 'epoch-requester',
    }
    let messageListener: ((message: NotebookOwnershipMessage) => void) | null =
      null
    const manager = createFakeOwnershipManager({ status: 'acquired', lease })
    vi.mocked(manager.subscribeToMessages).mockImplementation((listener) => {
      messageListener = listener
      return () => {
        messageListener = null
      }
    })
    vi.mocked(manager.getOwner).mockResolvedValue(newOwner)
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(manager)
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)

    const result = controller.forceReleaseNotebook(
      createForceReleaseRequest(uri)
    )
    await waitFor(() => expect(lease.release).toHaveBeenCalledTimes(1))
    record.notebook = createNotebook('requester save')
    messageListener?.({ type: 'owner-acquired', record: newOwner })
    finishRelease()

    await expect(result).resolves.toEqual({ status: 'released' })
    expect(
      controller.getNotebookData(uri)?.getCellSnapshot('cell-1')?.value
    ).toBe('requester save')
    expect(controller.getNotebookData(uri)?.isReadOnly()).toBe(true)
    expect(controller.getOpenNotebooks()[0]?.owner).toEqual(newOwner)
  })

  it('reloads the owner save before the requester becomes editable', async () => {
    const uri = 'local://file/takeover'
    const localStore = createFakeLocalNotebooks()
    const record = {
      id: uri,
      name: 'takeover.json',
      remoteId: uri,
      notebook: createNotebook('stale'),
    }
    localStore.records.set(uri, record)
    const owner = {
      notebookUri: uri,
      ownerTabId: 'tab-owner',
      ownerLabel: 'Owner',
      ownerUrl: 'http://localhost/owner',
      ownerStartedAt: new Date().toISOString(),
      epoch: 'epoch-owner',
    }
    const manager = createFakeOwnershipManager()
    vi.mocked(manager.acquire)
      .mockResolvedValueOnce({ status: 'blocked', owner })
      .mockResolvedValueOnce({ status: 'blocked', owner })
      .mockResolvedValueOnce({
        status: 'acquired',
        lease: {
          notebookUri: uri,
          tabId: 'tab-requester',
          epoch: 'epoch-requester',
          release: vi.fn(),
          released: Promise.resolve(),
          isCurrentOwner: vi.fn(async () => true),
        },
      })
    vi.mocked(manager.requestForceRelease).mockResolvedValue({
      status: 'released',
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(manager)
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    record.notebook = createNotebook('owner final save')

    const result = await controller.requestWriteAccess(uri)

    expect(manager.requestForceRelease).toHaveBeenCalledTimes(1)
    expect(result.entry.readOnly).toBe(false)
    expect(
      controller.getNotebookData(uri)?.getCellSnapshot('cell-1')?.value
    ).toBe('owner final save')
  })

  it('acquires immediately when stale owner metadata outlives the lock', async () => {
    const uri = 'local://file/stale-owner'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'stale-owner.json',
      remoteId: uri,
      notebook: createNotebook('latest'),
    })
    const owner = {
      notebookUri: uri,
      ownerTabId: 'tab-gone',
      ownerLabel: 'Gone owner',
      ownerUrl: 'http://localhost/gone',
      ownerStartedAt: new Date().toISOString(),
      epoch: 'epoch-gone',
    }
    const manager = createFakeOwnershipManager()
    vi.mocked(manager.acquire)
      .mockResolvedValueOnce({ status: 'blocked', owner })
      .mockResolvedValueOnce({
        status: 'acquired',
        lease: {
          notebookUri: uri,
          tabId: 'tab-requester',
          epoch: 'epoch-requester',
          release: vi.fn(),
          released: Promise.resolve(),
          isCurrentOwner: vi.fn(async () => true),
        },
      })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(manager)
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)

    const result = await controller.requestWriteAccess(uri)

    expect(result.entry.readOnly).toBe(false)
    expect(manager.requestForceRelease).not.toHaveBeenCalled()
  })

  it('surfaces coordination errors instead of staying pending', async () => {
    const uri = 'local://file/request-error'
    const localStore = createFakeLocalNotebooks()
    localStore.records.set(uri, {
      id: uri,
      name: 'request-error.json',
      remoteId: uri,
      notebook: createNotebook('value'),
    })
    const owner = {
      notebookUri: uri,
      ownerTabId: 'tab-owner',
      ownerLabel: 'Owner',
      ownerUrl: 'http://localhost/owner',
      ownerStartedAt: new Date().toISOString(),
      epoch: 'epoch-owner',
    }
    const manager = createFakeOwnershipManager()
    vi.mocked(manager.acquire).mockResolvedValue({ status: 'blocked', owner })
    vi.mocked(manager.requestForceRelease).mockRejectedValue(
      new Error('IndexedDB unavailable')
    )
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(manager)
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)

    const result = await controller.requestWriteAccess(uri)

    expect(result.entry.writeAccessRequestState).toBe('error')
    expect(result.entry.writeAccessErrorMessage).toContain(
      'IndexedDB unavailable'
    )
  })

  it('reloads a former owner read-only after another tab acquires', async () => {
    const uri = 'local://file/former-owner'
    const localStore = createFakeLocalNotebooks()
    const record = {
      id: uri,
      name: 'former-owner.json',
      remoteId: uri,
      notebook: createNotebook('old'),
    }
    localStore.records.set(uri, record)
    const owner = {
      notebookUri: uri,
      ownerTabId: 'tab-other',
      ownerLabel: 'New owner',
      ownerUrl: 'http://localhost/new-owner',
      ownerStartedAt: new Date().toISOString(),
      epoch: 'epoch-new-owner',
    }
    let messageListener: ((message: NotebookOwnershipMessage) => void) | null =
      null
    const manager = createFakeOwnershipManager({ status: 'blocked', owner })
    vi.mocked(manager.subscribeToMessages).mockImplementation((listener) => {
      messageListener = listener
      return () => {
        messageListener = null
      }
    })
    const controller = getNotebookDataController()
    controller.configureOwnershipManager(manager)
    controller.configureStores({
      localNotebooks: localStore as unknown as LocalNotebooks,
    })
    await controller.openNotebook(uri)
    record.notebook = createNotebook('new writer save')

    messageListener?.({ type: 'owner-acquired', record: owner })

    await waitFor(() => {
      expect(
        controller.getNotebookData(uri)?.getCellSnapshot('cell-1')?.value
      ).toBe('new writer save')
    })
    expect(controller.getNotebookData(uri)?.isReadOnly()).toBe(true)
    expect(controller.getOpenNotebooks()[0]?.owner).toEqual(owner)
  })
})
