/// <reference types="vitest" />
// @vitest-environment node
import { create, toJsonString } from '@bufbuild/protobuf'
import md5 from 'md5'
import { describe, expect, it, vi } from 'vitest'

import { AUTO_IPYNB_KEY } from '../lib/derivedNotebook'
import * as driveTransfer from '../lib/driveTransfer'
import {
  clearGoogleDriveRuntime,
  setGoogleDriveBaseUrl,
} from '../lib/googleDriveRuntime'
import { IPYNB_MIME_TYPE } from '../lib/ipynb'
import { appLogger } from '../lib/logging/runtime'
import {
  buildRenderedMarkdownProjection,
  sourceRangesForProjectionRange,
} from '../lib/markdown/renderedMarkdownProjection'
import { createCellCommentAnchor } from '../lib/notebookComments'
import {
  RUNME_OPERATION_LOG_MIME_TYPE,
  convertLegacyNotebookFileToRunme,
  encodeIpynbNotebook,
  encodeRunmeNotebook,
  encodeRunmeOperationLogSnapshot,
} from '../lib/notebookFormat'
import {
  type NotebookLogHeader,
  createRunmeOperation,
  materializeOperationLog,
  materializedLogToNotebook,
  parseOperationLog,
  serializeOperationLog,
} from '../lib/operationLog'
import * as actorIdentity from '../lib/operationLog/actorIdentity'
import { cellDecisionFor } from '../lib/operationLog/cellReview'
import { upgradeOperationLogToV2 } from '../lib/operationLog/codec'
import { decideComparisonCell } from '../lib/operationLog/comparisonFeedback'
import { buildComparisons } from '../lib/operationLog/comparisons'
import '../lib/operationLog/legacyReviews'
import { projectRecord } from '../lib/operationLog/records'
import { ancestorClosure } from '../lib/operationLog/versions'
import { createNotebookCommentsRuntimeApi } from '../lib/runtime/notebookCommentsRuntime'
import { MimeType, RunmeMetadataKey, parser_pb } from '../runme/client'
import { MemoryConflictDocStorage } from './conflictDocs'
import { EditorSaveSession } from './editorSaveSession'
import { DriveNotebookStore } from './drive'
import type { DriveSyncCoordinator } from './driveSyncCoordinator'
import {
  EXCALIDRAW_MIME_TYPE,
  createInitialExcalidrawDocumentJson,
} from './excalidraw'
import { MemoryFilePayloadStorage } from './filePayloads'
import { MemoryIpynbShadowStorage } from './ipynbShadows'
import LocalNotebooks, {
  DriveSnapshotChangedError,
  LOCAL_FOLDER_URI,
  type LocalFileRecord,
  type LocalFolderRecord,
  NotebookConflictChangedError,
  OperationLogMutationCommitUncertainError,
} from './local'
import { NotebookStoreItemType } from './notebook'
import { MemoryOperationLogStorage } from './operationLogs'
import { OwnedOperationLogs } from './ownedOperationLogs'
import { MemoryRevisionDocStorage } from './revisionDocs'

/** Collect small fixture pages for assertions; production APIs always expose a cursor. */
async function listStatuses(store: LocalNotebooks) {
  const rows = []
  let cursor: import('./local').NotebookSyncStatusPage['nextCursor']
  do {
    const page = await store.listFileSyncStatusPage({ cursor })
    rows.push(...page.rows)
    cursor = page.nextCursor
  } while (cursor)
  return rows
}

const NOTEBOOK_JSON_WRITE_OPTIONS = {
  emitDefaultValues: true,
} as unknown as Parameters<typeof toJsonString>[2]

function createMockTable<T extends { id: string }>() {
  const store = new Map<string, T>()
  const collection = (after?: string) => ({
    limit: (limit: number) => ({
      primaryKeys: vi.fn(async () =>
        [...store.keys()]
          .sort()
          .filter((key) => after === undefined || key > after)
          .slice(0, limit)
      ),
    }),
    primaryKeys: vi.fn(async () =>
      [...store.keys()]
        .sort()
        .filter((key) => after === undefined || key > after)
    ),
  })
  return {
    _store: store,
    get: vi.fn(async (id: string) => store.get(id) ?? undefined),
    put: vi.fn(async (record: T) => {
      store.set(record.id, record)
      return record.id
    }),
    update: vi.fn(async (id: string, changes: Partial<T>) => {
      const existing = store.get(id)
      if (!existing) {
        return 0
      }
      store.set(id, { ...existing, ...changes })
      return 1
    }),
    delete: vi.fn(async (id: string) => {
      store.delete(id)
    }),
    where: vi.fn((field: keyof T | ':id') => ({
      above: (after: string) => collection(after),
      equals: vi.fn((value: unknown) => ({
        first: vi.fn(async () =>
          [...store.values()].find(
            (record) => record[field as keyof T] === value
          )
        ),
      })),
    })),
    filter: vi.fn((predicate: (record: T) => boolean) => ({
      toArray: vi.fn(async () => [...store.values()].filter(predicate)),
      first: vi.fn(async () => [...store.values()].find(predicate)),
    })),
    toArray: vi.fn(async () => [...store.values()]),
    toCollection: () => collection(),
  }
}

function createTestDriveSyncCoordinator(): DriveSyncCoordinator {
  const tails = new Map<string, Promise<void>>()
  return {
    async runExclusive<T>(
      localUri: string,
      operation: () => Promise<T>
    ): Promise<T> {
      const previous = tails.get(localUri) ?? Promise.resolve()
      let release!: () => void
      const current = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = previous.then(() => current)
      tails.set(localUri, tail)

      await previous
      try {
        return await operation()
      } finally {
        release()
        if (tails.get(localUri) === tail) {
          tails.delete(localUri)
        }
      }
    },
  }
}

type MockTable<T extends { id: string }> = ReturnType<typeof createMockTable<T>>

const fixturePayloads = new WeakMap<object, MemoryFilePayloadStorage>()

function createTestStore(
  driveStore: unknown,
  options: {
    files?: MockTable<LocalFileRecord>
    folders?: MockTable<LocalFolderRecord>
    driveSyncCoordinator?: DriveSyncCoordinator
    driveSyncConcurrency?: number
    ipynbShadowStorage?: MemoryIpynbShadowStorage
    operationLogStorage?: MemoryOperationLogStorage
  } = {}
) {
  const localStore = Object.create(LocalNotebooks.prototype) as any
  if (options.driveSyncConcurrency !== undefined)
    localStore.runtime = { driveSyncConcurrency: options.driveSyncConcurrency }
  localStore.files = options.files ?? createMockTable<LocalFileRecord>()
  const payloads =
    fixturePayloads.get(localStore.files) ?? new MemoryFilePayloadStorage()
  fixturePayloads.set(localStore.files, payloads)
  localStore.defaultPayloadStorage = payloads
  localStore.driveCreates = createMockTable<any>()
  localStore.folders = options.folders ?? createMockTable<LocalFolderRecord>()
  if (
    driveStore &&
    typeof driveStore === 'object' &&
    !('findByCreateOperation' in driveStore)
  ) {
    Object.assign(driveStore, {
      findByCreateOperation: vi.fn(async () => null),
    })
  }
  localStore.driveStore = driveStore
  if (driveStore && typeof driveStore === 'object') {
    const drive = driveStore as any
    // Existing local-store unit fixtures retain every metadata revision they
    // expose. Race-specific fixtures below provide explicit historical bytes.
    if (drive.getVersionMetadata && !drive.listRevisions) {
      const revisions = new Map<string, any>()
      const bytes = new Map<string, string>()
      const getVersion = drive.getVersionMetadata
      drive.getVersionMetadata = vi.fn(async (...args: any[]) => {
        const version = await getVersion(...args)
        if (version?.headRevisionId)
          revisions.set(version.headRevisionId, {
            id: version.headRevisionId,
            md5Checksum: version.md5Checksum,
          })
        return version
      })
      if (drive.loadContent) {
        const load = drive.loadContent
        drive.loadContent = vi.fn(async (...args: any[]) => {
          const content = await load(...args)
          bytes.set(md5(content), content)
          return content
        })
      }
      drive.listRevisions = vi.fn(async () => [...revisions.values()])
      drive.loadRevisionForRecovery ??= vi.fn(
        async (_uri: string, revision: any) => {
          const content = bytes.get(revision.md5Checksum)
          if (content === undefined)
            throw new Error(
              `Test fixture missing historical bytes for ${revision.id}`
            )
          return content
        }
      )
    }
    drive.waitForCreateOperation ??= drive.findByCreateOperation
    drive.waitForDerivedCopy ??= drive.waitForCreateOperation
    drive.canUsePreGeneratedFileId ??= vi.fn(async () => false)
    drive.createContent ??= drive.create
    const claims = new Map<string, string>()
    drive.getDerivedCopyClaim ??= vi.fn(async (uri: string) => claims.get(uri))
    drive.updateDerivedCopyClaimAfterCheck ??= vi.fn(
      async (
        uri: string,
        expected: string | undefined,
        next: string | null
      ) => {
        if (claims.get(uri) !== expected) return false
        if (next === null) claims.delete(uri)
        else claims.set(uri, next)
        return true
      }
    )
    drive.getDerivedCopyTarget ??= vi.fn(
      async (uri: string) => drive.getMetadataIfExists?.(uri) ?? null
    )
    if (drive.saveContent && !drive.saveContentAfterVersionCheck) {
      drive.getVersionMetadata ??= vi.fn(async () => ({
        md5Checksum: 'copy-checksum',
        version: '1',
      }))
      drive.loadContent ??= vi.fn(async (uri: string) =>
        [...claims.values()].some((claim) =>
          uri.endsWith(`/${claim.split(':')[2]}/view`)
        )
          ? '{}'
          : ''
      )
      drive.saveContentAfterVersionCheck = vi.fn(
        async (uri: string, content: string, mime: string) => {
          await drive.saveContent(uri, content, mime)
          return true
        }
      )
    }
  }
  localStore.driveSyncCoordinator =
    options.driveSyncCoordinator ?? createTestDriveSyncCoordinator()
  localStore.filesystemStore = null
  localStore.inFlightSyncs = new Map()
  localStore.syncListeners = new Map()
  localStore.syncSubjects = new Map()
  localStore.markdownSyncSubjects = new Map()
  localStore.ipynbSyncSubjects = new Map()
  localStore.conflictDocStorage = new MemoryConflictDocStorage()
  localStore.revisionDocStorage = new MemoryRevisionDocStorage()
  localStore.ipynbShadowStorage =
    options.ipynbShadowStorage ?? new MemoryIpynbShadowStorage()
  localStore.operationLogStorage =
    options.operationLogStorage ?? new MemoryOperationLogStorage()
  localStore.transaction = async (
    _mode: string,
    _table: unknown,
    operation: () => Promise<unknown>
  ) => operation()
  return localStore as LocalNotebooks
}

function notebookJson(value: string): string {
  return toJsonString(
    parser_pb.NotebookSchema,
    create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value,
        }),
      ],
    }),
    NOTEBOOK_JSON_WRITE_OPTIONS
  )
}

describe('LocalNotebooks operation-log storage', () => {
  it('retries failed V2 exports on reconnect even when the source is already synced', async () => {
    vi.useFakeTimers()
    try {
      const store = createTestStore({})
      const exportCopy = vi
        .spyOn(store as any, 'performIpynbSync')
        .mockResolvedValue(undefined)
      const syncSource = vi.fn(async () => {})
      Object.assign(store, { syncFile: syncSource })
      const record = {
        id: 'local://file/saved-export',
        name: 'source.runme',
        remoteId: 'https://drive.google.com/file/d/source/view',
        doc: '',
        lastSynced: '',
        md5Checksum: 'saved',
        lastRemoteChecksum: 'saved',
        operationLogRef: { path: 'source.runme' },
        ipynbExportError: 'Error: Unsupported notebook log format_version 2',
      }
      await store.files.put(record as any)
      await store.files.put({
        ...record,
        id: 'local://file/claim',
        ipynbExportPendingClaim: 'pending',
      } as any)
      await store.files.put({
        ...record,
        id: 'local://file/conflict',
        conflict: {},
      } as any)
      await store.files.put({
        ...record,
        id: 'local://file/local',
        remoteId: '',
      } as any)
      await store.files.put({
        ...record,
        id: 'local://file/success',
        ipynbExportError: undefined,
      } as any)
      expect(await store.listDriveBackedFilesNeedingSync()).toEqual([])
      expect(await store.enqueueDriveBackedFilesNeedingSync()).toEqual([
        record.id,
      ])
      expect(exportCopy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(exportCopy).toHaveBeenCalledTimes(1)
      expect(exportCopy).toHaveBeenCalledWith(record.id)
      expect(syncSource).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears only the recorded unconfirmed claim before an explicit retry', async () => {
    const source = 'https://drive.google.com/file/d/source/view'
    const updateDerivedCopyClaimAfterCheck = vi.fn(async () => false)
    const store = createTestStore({ updateDerivedCopyClaimAfterCheck })
    const sync = vi
      .spyOn(store as any, 'performIpynbSync')
      .mockResolvedValue(undefined)
    await store.files.put({
      id: 'local://file/recover',
      name: 'source.runme',
      remoteId: source,
      doc: '',
      lastSynced: '',
      md5Checksum: '',
      lastRemoteChecksum: '',
      ipynbExportPendingClaim: 'p:old',
      ipynbExportError: 'unconfirmed',
    })
    await store.retryUnconfirmedIpynbCreation('local://file/recover')
    expect(updateDerivedCopyClaimAfterCheck).toHaveBeenCalledWith(
      source,
      'p:old',
      null
    )
    expect(sync).toHaveBeenCalledWith('local://file/recover')
    expect(
      (await store.getIpynbExportState('local://file/recover'))
        .needsCreateRecovery
    ).toBe(false)
  })

  it('queues a debounced export after a journal save without awaiting it', async () => {
    vi.useFakeTimers()
    try {
      const store = createTestStore({})
      ;(store as any).performIpynbSync = vi.fn(async () => {})
      store.syncMarkdownFile = vi.fn(async () => {})
      Object.assign(store, { syncFile: vi.fn(async () => {}) })
      await store.folders.put({
        id: LOCAL_FOLDER_URI,
        name: 'Local',
        remoteId: '',
        children: [],
        lastSynced: '',
      })
      const created = await store.create(LOCAL_FOLDER_URI, 'queued.runme')
      const journal = await store.createOperationLogSaveStore(created.uri, {
        actorId: 'export-test',
      })
      const notebook = await store.load(created.uri)
      notebook.metadata[AUTO_IPYNB_KEY] = 'true'
      await journal.save(created.uri, notebook)
      expect((store as any).performIpynbSync).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(19_999)
      expect((store as any).performIpynbSync).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect((store as any).performIpynbSync).toHaveBeenCalledTimes(1)
      expect((store as any).performIpynbSync).toHaveBeenCalledWith(created.uri)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['{}', '', '{', 'null'])(
    'exports committed .runme changes, repairs/reuses its sibling, and stops when disabled (prior bytes: %s)',
    async (previousContent) => {
      const parent = 'https://drive.google.com/drive/folders/parent'
      const remote = 'https://drive.google.com/file/d/source/view'
      const target = {
        uri: 'https://drive.google.com/file/d/copy/view',
        name: 'source.ipynb',
        parents: [parent],
      }
      const drive = {
        getMetadata: vi.fn(async (uri: string) =>
          uri === remote
            ? { uri, name: 'source.runme', parents: [parent] }
            : target
        ),
        create: vi.fn(async () => target),
        loadContent: vi.fn(async (uri: string) =>
          uri === target.uri ? previousContent : ''
        ),
        saveContent: vi.fn(
          async (_uri: string, _content: string, _mime: string) => {}
        ),
      }
      const store = createTestStore(drive)
      const getMetadataIfExists = vi.fn(drive.getMetadata)
      Object.assign(drive, { getMetadataIfExists })
      await store.folders.put({
        id: LOCAL_FOLDER_URI,
        name: 'Local',
        remoteId: '',
        children: [],
        lastSynced: '',
      })
      const created = await store.create(LOCAL_FOLDER_URI, 'source.runme')
      await store.files.update(created.uri, { remoteId: remote })
      const journal = await store.createOperationLogSaveStore(created.uri, {
        actorId: 'export-test',
      })
      const notebook = await store.load(created.uri)
      notebook.metadata[AUTO_IPYNB_KEY] = 'true'
      await journal.save(created.uri, notebook)
      expect((await store.load(created.uri)).metadata[AUTO_IPYNB_KEY]).toBe(
        'true'
      )
      expect(drive.saveContent).not.toHaveBeenCalled()
      // An old client can leave this error persisted after a V2 upgrade.
      // The current exporter must parse the saved V2 log and clear it on success.
      expect(
        parseOperationLog(await store.loadContent(created.uri)).header
          .format_version
      ).toBe(2)
      await store.files.update(created.uri, {
        ipynbExportError: 'Error: Unsupported notebook log format_version 2',
      })
      await store.syncIpynbFile(created.uri)
      expect(
        (await store.getIpynbExportState(created.uri)).error
      ).toBeUndefined()
      await store.syncIpynbFile(created.uri)
      expect(drive.create).toHaveBeenCalledTimes(1)
      expect(drive.saveContent).toHaveBeenCalledTimes(2)
      const exported = JSON.parse(drive.saveContent.mock.calls[0][1])
      expect(exported.metadata.runme.derivedFrom.uri).toBe(remote)
      expect(exported.cells[0].source).toContain('read-only')
      // A deleted copy is recreated; a relinked source never reuses the old target.
      getMetadataIfExists.mockResolvedValueOnce(null as any)
      await store.syncIpynbFile(created.uri)
      expect(drive.create).toHaveBeenCalledTimes(2)
      await store.files.update(created.uri, {
        remoteId: 'https://drive.google.com/file/d/relinked/view',
      })
      drive.getMetadata.mockResolvedValue({ ...target, name: 'source.runme' })
      const lookupsBeforeRelink = getMetadataIfExists.mock.calls.length
      await store.syncIpynbFile(created.uri)
      expect(drive.create).toHaveBeenCalledTimes(3)
      expect(getMetadataIfExists).toHaveBeenCalledTimes(lookupsBeforeRelink)
      notebook.metadata[AUTO_IPYNB_KEY] = 'false'
      await journal.save(created.uri, notebook)
      await store.syncIpynbFile(created.uri)
      expect(drive.saveContent).toHaveBeenCalledTimes(4)
      expect((await store.getIpynbExportState(created.uri)).uri).toBe(
        target.uri
      )
    }
  )

  it.each([true, false])(
    'rereads committed state before upload (enabled=%s)',
    async (enabled) => {
      const remote = 'https://drive.google.com/file/d/latest/view'
      const parent = 'https://drive.google.com/drive/folders/parent'
      let releaseMetadata!: () => void
      const ready = new Promise<void>((resolve) => {
        releaseMetadata = resolve
      })
      const target = {
        uri: 'https://drive.google.com/file/d/copy/view',
        name: 'source.ipynb',
        parents: [parent],
      }
      const drive = {
        getMetadata: vi.fn(async () => {
          await ready
          return { name: 'source.runme', parents: [parent] }
        }),
        create: vi.fn(async () => target),
        saveContent: vi.fn(
          async (_uri: string, _content: string, _mime: string) => {}
        ),
      }
      const store = createTestStore(drive)
      await store.folders.put({
        id: LOCAL_FOLDER_URI,
        name: 'Local',
        remoteId: '',
        children: [],
        lastSynced: '',
      })
      const created = await store.create(LOCAL_FOLDER_URI, 'source.runme')
      await store.files.update(created.uri, { remoteId: remote })
      const journal = await store.createOperationLogSaveStore(created.uri, {
        actorId: 'export-test',
      })
      const notebook = await store.load(created.uri)
      notebook.metadata[AUTO_IPYNB_KEY] = 'true'
      await journal.save(created.uri, notebook)
      const exporting = store.syncIpynbFile(created.uri)
      await vi.waitFor(() => expect(drive.getMetadata).toHaveBeenCalled())
      notebook.metadata[AUTO_IPYNB_KEY] = String(enabled)
      notebook.metadata.description = 'Latest committed version'
      await journal.save(created.uri, notebook)
      releaseMetadata()
      await exporting
      expect(drive.saveContent).toHaveBeenCalledTimes(enabled ? 1 : 0)
      if (enabled)
        expect(drive.saveContent.mock.calls[0][1]).toContain(
          'Latest committed version'
        )
    }
  )

  it.each([true, false])(
    'settles a lost create response before retrying (reserved IDs=%s)',
    async (reserved) => {
      const remote = 'https://drive.google.com/file/d/uncertain/view'
      const parent = 'https://drive.google.com/drive/folders/parent'
      const target = {
        uri: 'https://drive.google.com/file/d/reserved-copy/view',
        name: 'source.ipynb',
        parents: [parent],
      }
      const drive = {
        getMetadata: vi.fn(async () => ({
          name: 'source.runme',
          parents: [parent],
        })),
        getMetadataIfExists: vi.fn(
          async (): Promise<typeof target | null> => null
        ),
        waitForCreateOperation: vi.fn(
          async (): Promise<typeof target | null> => null
        ),
        canUsePreGeneratedFileId: vi.fn(async () => reserved),
        generateFileId: vi.fn(async () => 'reserved-copy'),
        createContent: vi
          .fn()
          .mockRejectedValueOnce(new Error('response lost'))
          .mockResolvedValue(target),
        saveContent: vi.fn(async () => {}),
      }
      const store = createTestStore(drive)
      await store.folders.put({
        id: LOCAL_FOLDER_URI,
        name: 'Local',
        remoteId: '',
        children: [],
        lastSynced: '',
      })
      const created = await store.create(LOCAL_FOLDER_URI, 'source.runme')
      await store.files.update(created.uri, { remoteId: remote })
      const journal = await store.createOperationLogSaveStore(created.uri, {
        actorId: 'export-test',
      })
      const notebook = await store.load(created.uri)
      notebook.metadata[AUTO_IPYNB_KEY] = 'true'
      await journal.save(created.uri, notebook)
      await expect(store.syncIpynbFile(created.uri)).rejects.toThrow(
        reserved ? 'response lost' : 'awaiting Drive confirmation'
      )
      expect(
        (await store.getIpynbExportState(created.uri)).needsCreateRecovery
      ).toBe(!reserved)
      if (reserved) {
        await store.syncIpynbFile(created.uri)
        expect(drive.generateFileId).toHaveBeenCalledTimes(1)
        expect(drive.createContent).toHaveBeenCalledTimes(2)
        for (const call of drive.createContent.mock.calls)
          expect(call[4].fileId).toBe('reserved-copy')
      } else {
        await expect(store.syncIpynbFile(created.uri)).rejects.toThrow(
          'awaiting Drive confirmation'
        )
        expect(drive.createContent).toHaveBeenCalledTimes(1)
        drive.waitForCreateOperation.mockResolvedValue(target)
        drive.getMetadataIfExists.mockResolvedValue(target)
        await store.syncIpynbFile(created.uri)
        expect(drive.createContent).toHaveBeenCalledTimes(1)
      }
      expect(drive.waitForCreateOperation).toHaveBeenCalled()
      expect(
        (await store.getFileRecord(created.uri))?.ipynbExportPendingClaim
      ).toBeUndefined()
      expect((await store.getIpynbExportState(created.uri)).uri).toBe(
        target.uri
      )
    }
  )

  it('keeps source saves independent of slow and failed derived uploads', async () => {
    const remote = 'https://drive.google.com/file/d/independent/view'
    const parent = 'https://drive.google.com/drive/folders/parent'
    let rejectUpload!: (error: Error) => void
    const upload = new Promise<void>((_, reject) => {
      rejectUpload = reject
    })
    const drive = {
      getMetadata: vi.fn(async () => ({
        name: 'source.runme',
        parents: [parent],
      })),
      create: vi.fn(async () => ({
        uri: 'https://drive.google.com/file/d/copy/view',
        name: 'source.ipynb',
        parents: [parent],
      })),
      saveContent: vi.fn(() => upload),
    }
    const store = createTestStore(drive)
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'source.runme')
    await store.files.update(created.uri, { remoteId: remote })
    const journal = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'export-test',
    })
    const notebook = await store.load(created.uri)
    notebook.metadata[AUTO_IPYNB_KEY] = 'true'
    await journal.save(created.uri, notebook)
    const exporting = store.syncIpynbFile(created.uri)
    const failure = expect(exporting).rejects.toThrow('offline')
    await vi.waitFor(() => expect(drive.saveContent).toHaveBeenCalled())
    notebook.metadata.description = 'Saved while upload is pending'
    await journal.save(created.uri, notebook)
    expect((await store.load(created.uri)).metadata.description).toBe(
      notebook.metadata.description
    )
    rejectUpload(new Error('offline'))
    await failure
    expect((await store.getIpynbExportState(created.uri)).error).toContain(
      'offline'
    )
    Object.assign(drive, {
      getMetadataIfExists: vi.fn(async () => ({
        uri: 'https://drive.google.com/file/d/copy/view',
        name: 'source.ipynb',
        parents: [parent],
      })),
    })
    drive.saveContent.mockResolvedValue(undefined)
    await store.syncIpynbFile(created.uri)
    expect((await store.getIpynbExportState(created.uri)).error).toBeUndefined()
    expect(drive.create).toHaveBeenCalledTimes(1)
  })

  it.each(['discovery', 'upload'])(
    'protects newer cross-profile exports when the old profile pauses at %s',
    async (pauseAt) => {
      const remote = 'https://drive.google.com/file/d/race-source/view'
      const copy = 'https://drive.google.com/file/d/race-copy/view'
      let sourceName = 'old.runme'
      let parent = 'https://drive.google.com/drive/folders/old'
      let targetName = 'old.ipynb'
      let targetParent = parent
      let content = '{}'
      let upstream = ''
      let version = 1
      let paused = false
      let resume!: () => void
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      const target = () => ({
        uri: copy,
        name: targetName,
        parents: [targetParent],
      })
      const drive = {
        getDerivedCopyClaim: vi.fn(async () => `f:${md5(remote)}:race-copy`),
        getDerivedCopyTarget: vi.fn(async () => {
          if (pauseAt === 'discovery' && !paused) {
            paused = true
            await gate
          }
          return target()
        }),
        getVersionMetadata: vi.fn(async () => ({
          md5Checksum: md5(content),
          version: String(version),
        })),
        getMetadata: vi.fn(async (uri: string) =>
          uri === copy ? target() : { uri, name: sourceName, parents: [parent] }
        ),
        loadContent: vi.fn(async (uri: string) =>
          uri === copy ? content : upstream
        ),
        saveContentAfterVersionCheck: vi.fn(
          async (
            _uri: string,
            bytes: string,
            _mime: string,
            expected: { version: string },
            placement: { name: string; parentUri: string }
          ) => {
            if (pauseAt === 'upload' && !paused) {
              paused = true
              await gate
            }
            if (expected.version !== String(version)) return false
            content = bytes
            targetName = placement.name
            targetParent = placement.parentUri
            version += 1
            return true
          }
        ),
      }
      const firstStorage = new MemoryOperationLogStorage()
      const first = createTestStore(drive, {
        operationLogStorage: firstStorage,
      })
      await first.folders.put({
        id: LOCAL_FOLDER_URI,
        name: 'Local',
        remoteId: '',
        children: [],
        lastSynced: '',
      })
      const created = await first.create(LOCAL_FOLDER_URI, 'old.runme')
      await first.files.update(created.uri, { remoteId: remote })
      const firstJournal = await first.createOperationLogSaveStore(
        created.uri,
        { actorId: 'first' }
      )
      const notebook = await first.load(created.uri)
      notebook.metadata[AUTO_IPYNB_KEY] = 'true'
      await firstJournal.save(created.uri, notebook)
      const record = (await first.getFileRecord(created.uri))!
      const initial = await firstStorage.read(record.operationLogRef!)
      const storage = new MemoryOperationLogStorage()
      const snapshot = await storage.initialize(created.uri, initial.document)
      const second = createTestStore(drive, { operationLogStorage: storage })
      await second.files.put({ ...record, operationLogRef: snapshot.ref })
      const oldExport = first.syncIpynbFile(created.uri)
      const oldResult = oldExport.catch((error) => error)
      await vi.waitFor(() => expect(paused).toBe(true))
      sourceName = 'new.runme'
      parent = 'https://drive.google.com/drive/folders/new'
      const secondJournal = await second.createOperationLogSaveStore(
        created.uri,
        { actorId: 'second' }
      )
      const newer = await second.load(created.uri)
      newer.metadata.description = 'newer profile content'
      await secondJournal.save(created.uri, newer)
      upstream = (
        await storage.read(
          (await second.getFileRecord(created.uri))!.operationLogRef!
        )
      ).document
      await second.syncIpynbFile(created.uri)
      resume()
      const result = await oldResult
      if (pauseAt === 'upload')
        expect(String(result)).toContain('fresh export is queued')
      expect(targetName).toBe('new.ipynb')
      expect(targetParent).toBe(parent)
      expect(content).toContain('newer profile content')
      // Even a subsequent stale mirror must not overwrite causal coverage if
      // the newer source changes have not yet reached the upstream journal.
      upstream = ''
      await expect(first.syncIpynbFile(created.uri)).rejects.toThrow(
        'contains newer changes'
      )
    }
  )

  it('initializes a Drive mirror with authoritative OPFS bytes', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    const enqueue = vi
      .spyOn(store as any, 'enqueueMarkdownSync')
      .mockImplementation(() => undefined)
    const uri = 'local://file/drive-runme'
    const document = serializeOperationLog(
      {
        record_type: 'runme.notebook',
        format_version: 1,
        notebook_id: 'notebook_drive',
        created_by: 'actor_seed',
        created_at: '2026-09-03T00:00:00Z',
      },
      []
    )
    await store.files.put({
      id: uri,
      name: 'drive.runme',
      remoteId: 'https://drive.google.com/file/d/drive-runme/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(
      store.initializeUploadedDriveNotebook(
        uri,
        create(parser_pb.NotebookSchema, { cells: [] }),
        document,
        { checksum: md5(document), revisionId: 'revision-1' }
      )
    ).resolves.toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(uri)

    expect(await store.loadContent(uri)).toBe(document)
    expect(await store.getFileRecord(uri)).toMatchObject({
      doc: '',
      md5Checksum: md5(document),
      operationLogRef: { storage: 'opfs' },
    })
  })

  it('retries first-time Drive mirror hydration until bytes match metadata', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_first_hydration_race',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const remoteOperation = createRunmeOperation({
      actorId: 'actor_remote',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: { remote: 'true' }, metadata: {} },
    })
    const staleDocument = serializeOperationLog(header, [])
    const latestDocument = serializeOperationLog(header, [remoteOperation])
    let remoteDocument = staleDocument
    let remoteVersion = {
      md5Checksum: md5(staleDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    let loadCount = 0
    const driveStore = {
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => {
        loadCount += 1
        if (loadCount === 1) {
          remoteDocument = latestDocument
          remoteVersion = {
            md5Checksum: md5(latestDocument),
            headRevisionId: 'revision-2',
            version: '2',
          }
          return staleDocument
        }
        return remoteDocument
      }),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore(driveStore, { operationLogStorage })
    const uri = 'local://file/first-hydration-race'
    await store.files.put({
      id: uri,
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/first-hydration-race/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.reconcileDriveNotebook(uri)

    expect(driveStore.loadContent).toHaveBeenCalledTimes(3)
    expect(await store.loadContent(uri)).toBe(latestDocument)
    expect(await store.getFileRecord(uri)).toMatchObject({
      md5Checksum: md5(latestDocument),
      lastRemoteChecksum: md5(latestDocument),
      lastUpstreamVersion: {
        checksum: md5(latestDocument),
        revisionId: 'revision-2',
      },
      lastSyncError: undefined,
    })
  })

  it('keeps local .runme bytes in OPFS storage instead of IndexedDB', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })

    const created = await store.create(LOCAL_FOLDER_URI, 'shared.runme')
    const record = await store.getFileRecord(created.uri)

    expect(record).toMatchObject({
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      doc: '',
      operationLogRef: {
        storage: 'opfs',
      },
    })
    expect(await store.loadContent(created.uri)).toContain(
      '"record_type":"runme.notebook"'
    )
    expect((await store.load(created.uri)).cells).toEqual([])
  })

  it('materializes a .runme OPFS snapshot without reading from Drive', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const driveStore = {
      loadContent: vi.fn(async () => {
        throw new Error('Drive should not be read')
      }),
      getVersionMetadata: vi.fn(async () => {
        throw new Error('Drive should not be read')
      }),
    }
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'shared.runme')
    const saveStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_test',
    })
    await saveStore.save(
      created.uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'cell_one',
            kind: parser_pb.CellKind.MARKUP,
            languageId: 'markdown',
            value: 'Local OPFS value',
          }),
        ],
      })
    )
    await store.files.update(created.uri, {
      remoteId: 'https://drive.google.com/file/d/shared/view',
    })

    const snapshot = await store.loadOperationLogSnapshot(created.uri)

    expect(snapshot.cells[0]?.value).toBe('Local OPFS value')
    expect(driveStore.loadContent).not.toHaveBeenCalled()
    expect(driveStore.getVersionMetadata).not.toHaveBeenCalled()
  })

  it('adapts editor snapshots into appended cell operations', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'editable.runme')
    const saveStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_test',
    })
    const edited = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'cell_one',
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: 'Written through the editor',
        }),
      ],
    })

    await saveStore.save(created.uri, edited)

    expect((await store.load(created.uri)).cells[0]).toMatchObject({
      refId: 'cell_one',
      value: 'Written through the editor',
    })
    const log = parseOperationLog(await store.loadContent(created.uri))
    expect(log.operations.map((operation) => operation.kind)).toEqual([
      'cell.create',
    ])
    expect((await store.getFileRecord(created.uri))?.doc).toBe('')
  })

  it('uses the supplied journal revision as the save adapter baseline', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'rebased.runme')
    const seedStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_seed',
    })
    await seedStore.save(
      created.uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'cell_one',
            kind: parser_pb.CellKind.MARKUP,
            languageId: 'markdown',
            value: 'Original',
          }),
        ],
      })
    )

    const loadedDocument = await store.loadContent(created.uri)
    const loadedNotebook = await store.loadOperationLogSnapshot(created.uri)
    const concurrentStore = await store.createOperationLogSaveStore(
      created.uri,
      { actorId: 'actor_concurrent' }
    )
    const concurrentNotebook = await store.loadOperationLogSnapshot(created.uri)
    concurrentNotebook.cells[0].value = 'Concurrent edit'
    await concurrentStore.save(created.uri, concurrentNotebook)

    const rebasedStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_rebased',
      initialDocument: loadedDocument,
    })
    await rebasedStore.save(created.uri, loadedNotebook)

    expect(
      (await store.loadOperationLogSnapshot(created.uri)).cells[0].value
    ).toBe('Concurrent edit')
    expect(
      parseOperationLog(await store.loadContent(created.uri)).operations
    ).toHaveLength(2)
  })

  it('retries the exact pending editor save after owner loss without duplicating or deleting unseen edits', async () => {
    const storage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage: storage })
    await store.folders.put({ id: LOCAL_FOLDER_URI, name: 'Local Notebooks', remoteId: '', children: [], lastSynced: '' })
    const created = await store.create(LOCAL_FOLDER_URI, 'resume.runme')
    const seed = await store.createOperationLogSaveStore(created.uri, {actorId: 'seed'})
    await seed.save(created.uri, create(parser_pb.NotebookSchema, {cells: [create(parser_pb.CellSchema, {
      refId: 'original', kind: parser_pb.CellKind.MARKUP, value: 'Original',
    })]}))
    let loseReply = true
    const commit = vi.fn(async (...args: Parameters<LocalNotebooks['commitEditorOperations']>) => {
      await store.commitEditorOperations(...args)
      if (loseReply) throw new Error('Worker stopped before reply')
    })
    const first = new EditorSaveSession(created.uri, await store.loadContent(created.uri), commit)
    const acknowledged = first.getObservedOperationHeads()
    const second = await store.createOperationLogSaveStore(created.uri, {actorId: 'other-editor'})
    const editor = first.initialNotebook
    editor.cells[0].value = 'Saved, acknowledgement lost'
    await expect(first.save(created.uri, editor)).rejects.toThrow('Worker stopped')
    expect(first.getObservedOperationHeads()).toEqual(acknowledged)
    const other = second.initialNotebook
    other.cells.push(create(parser_pb.CellSchema, {refId: 'unseen', kind: parser_pb.CellKind.MARKUP, value: 'Other tab added this'}))
    await second.save(created.uri, other)
    const before = await store.loadContent(created.uri)
    loseReply = false
    await first.resume()
    expect(commit.mock.calls[1]).toEqual(commit.mock.calls[0])
    expect(await store.loadContent(created.uri)).toBe(before)
    expect(first.getObservedOperationHeads()).not.toEqual(acknowledged)
    editor.cells[0].value = 'Edited after reconnect'
    await first.save(created.uri, editor)
    const result = await store.loadOperationLogSnapshot(created.uri)
    expect(result.cells.map(cell => cell.value)).toEqual(['Edited after reconnect', 'Other tab added this'])
    const saved = await store.loadContent(created.uri)
    const [uri, notebookId, operations] = commit.mock.calls[0]
    await expect(store.commitEditorOperations(uri, 'different-notebook', operations)).rejects.toThrow('identity changed')
    const conflicting = structuredClone(operations)
    conflicting[0].created_at = '2000-01-01T00:00:00Z'
    await expect(store.commitEditorOperations(uri, notebookId, conflicting)).rejects.toThrow('Conflicting operations')
    const missingHistory = structuredClone(operations)
    missingHistory[0].op_id += '-new'
    missingHistory[0].deps = ['missing-history']
    await expect(store.commitEditorOperations(uri, notebookId, missingHistory)).rejects.toThrow()
    expect(await store.loadContent(created.uri)).toBe(saved)
  })

  it('verifies acknowledged history across later commits and rejects missing commits before owner activation', async () => {
    const actor = vi.spyOn(actorIdentity, 'getNotebookActorId').mockResolvedValue('release_writer')
    const store = createTestStore({}, { operationLogStorage: new MemoryOperationLogStorage() })
    await store.folders.put({ id: LOCAL_FOLDER_URI, name: 'Local Notebooks', remoteId: '', children: [], lastSynced: '' })
    const created = await store.create(LOCAL_FOLDER_URI, 'release.runme')
    const first = await store.checkpointNotebookRevision(created.uri)
    await store.checkpointNotebookRevision(created.uri, { snapshot_heads: [first.revision_id] })
    const before = await store.loadContent(created.uri)
    await expect(store.verifyReleaseCommits([{uri: created.uri, heads: [first.revision_id]}])).resolves.toBeUndefined()
    await expect(store.verifyReleaseCommits([{uri: created.uri, heads: ['missing-acknowledged-commit']}])).rejects.toThrow('commits are missing')
    expect(await store.loadContent(created.uri)).toBe(before)
    actor.mockRestore()
  })

  it('stores a minimal snapshot frontier and reuses equivalent explicit checkpoints', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('actor_frontier')
    const store = createTestStore(
      {},
      { operationLogStorage: new MemoryOperationLogStorage() }
    )
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'frontier.runme')
    const first = await store.checkpointNotebookRevision(created.uri)
    const second = await store.checkpointNotebookRevision(created.uri, {
      snapshot_heads: [first.revision_id],
    })
    const third = await store.checkpointNotebookRevision(created.uri, {
      snapshot_heads: [first.revision_id, second.revision_id],
    })
    const operations = parseOperationLog(
      await store.loadContent(created.uri)
    ).operations
    expect(
      operations.find((op) => op.op_id === third.revision_id)?.payload
    ).toMatchObject({ snapshot_heads: [second.revision_id] })
    await expect(
      store.checkpointNotebookRevision(created.uri, {
        snapshot_heads: [second.revision_id, first.revision_id],
      })
    ).resolves.toEqual(third)
    actor.mockRestore()
  })

  it('upgrades V1 atomically on save, preserving identity, history and legacy threads', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('upgrade_writer')
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    const uri = 'local://file/v1-autosave'
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'preserve-identity',
      created_by: 'seed',
      created_at: '2026-09-09T00:00:00Z',
    }
    const legacy = createRunmeOperation({
      actorId: 'seed',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'comment.add',
      payload: {
        comment_id: 'legacy-comment',
        thread_id: 'legacy-comment',
        author: { principal_id: 'seed', display_name: 'User' },
        body: { format: 'text/markdown', value: 'Keep this discussion' },
        annotation: { motivation: 'commenting', targets: [] },
      },
    })
    const document = serializeOperationLog(header, [legacy])
    const stored = await operationLogStorage.initialize(uri, document)
    await store.files.put({
      id: uri,
      name: 'old.runme',
      remoteId: '',
      doc: '',
      lastRemoteChecksum: '',
      lastSynced: '',
      md5Checksum: stored.checksum,
      operationLogRef: stored.ref,
    })
    const first = await store.createOperationLogSaveStore(uri)
    const second = await store.createOperationLogSaveStore(uri)
    const notebook = await store.loadOperationLogSnapshot(uri)
    // A no-op save still persists and advertises the new header.
    await first.save(uri, notebook)
    expect(await store.loadContent(uri)).toBe(upgradeOperationLogToV2(document))
    expect((await store.getFileRecord(uri))?.md5Checksum).not.toBe(
      stored.checksum
    )
    const version = await store.checkpointNotebookRevision(uri)
    await Promise.all([
      second.save(uri, notebook),
      store.addAnchoredComment(uri, {
        content: 'New discussion',
        anchors: [{ kind: 'notebook', version }],
      }),
    ])
    await store.replyToOperationLogComment(uri, 'legacy-comment', 'Still works')
    await store.setOperationLogCommentResolved(uri, 'legacy-comment', true)
    const parsed = parseOperationLog(await store.loadContent(uri))
    expect(parsed.header).toEqual({ ...header, format_version: 2 })
    expect(parsed.operations[0]).toEqual(legacy)
    expect(await store.listOperationLogComments(uri)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'legacy-comment',
          resolved: true,
          replies: [expect.objectContaining({ content: 'Still works' })],
        }),
        expect.objectContaining({ content: 'New discussion' }),
      ])
    )
    actor.mockRestore()
  })

  it('upgrades a V1 file directly when creating its first revision record', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('revision_writer')
    const f = await createRecoveryFixture()
    await expect(
      f.store.checkpointNotebookRevision(f.uri, {
        snapshot_heads: ['missing:1'],
      })
    ).rejects.toThrow()
    expect(await f.store.loadContent(f.uri)).toBe(f.local.document)
    const version = await f.store.checkpointNotebookRevision(f.uri)
    const parsed = parseOperationLog(await f.store.loadContent(f.uri))
    expect(parsed.header.format_version).toBe(2)
    expect(parsed.operations[0]).toEqual(f.a)
    expect(parsed.operations.at(-1)?.op_id).toBe(version.revision_id)
    actor.mockRestore()
  })

  it('reconciles a closed filesystem log with Drive disabled and skips disconnected roots', async () => {
    const f = await createRecoveryFixture()
    const disk = f.document([f.a, f.b])
    const loadContent = vi.fn(async () => disk)
    f.store.setFilesystemStore({
      listWorkspaces: async () => [{ id: 'active', name: 'Active', mounted: true }, { id: 'old', mounted: false }],
      list: async (uri: string) => {
        if (uri.endsWith('/dir/private')) throw new DOMException('Access denied', 'NotAllowedError')
        expect(uri).toBe('fs://workspace/active/dir/')
        return [
          { type: NotebookStoreItemType.Folder, uri: 'fs://workspace/active/dir/private', name: 'private' },
          { type: NotebookStoreItemType.File, uri: 'fs://workspace/active/file/shared.runme', name: 'shared.runme' },
        ]
      },
      loadContent,
      saveContent: vi.fn(),
    } as never)
    const record = (await f.store.files.get(f.uri))!
    await f.store.files.put({ ...record, remoteId: 'fs://workspace/active/file/shared.runme', lastSynced: '' })
    await f.store.files.put({ ...record, id: 'local://file/disconnected', remoteId: 'fs://workspace/old/file/other.runme' })
    await f.store.files.put({ ...record, id: 'local://file/legacy', remoteId: 'fs://workspace/active/file/legacy.json' })
    f.store.setDriveSyncAvailable(false)
    await f.store.reconcileFilesystemFiles()
    await vi.waitFor(async () => {
      expect(parseOperationLog(await f.store.loadContent(f.uri)).operations.map(op => op.op_id))
        .toContain(f.b.op_id)
    })
    expect(loadContent.mock.calls).toEqual([['fs://workspace/active/file/shared.runme']])
    f.store.stopSyncQueue()
  })

  it.each(['local', 'upstream'])(
    'synchronizes a header-only filesystem upgrade from %s',
    async (side) => {
      const f = await createRecoveryFixture()
      let upstream = f.document([f.a])
      if (side === 'upstream') upstream = upgradeOperationLogToV2(upstream)
      else
        await f.operationLogStorage.replace(
          f.local.ref,
          upgradeOperationLogToV2(upstream)
        )
      const filesystemStore = {
        loadContent: vi.fn(async () => upstream),
        saveContent: vi.fn(async (_uri: string, content: string) => {
          upstream = content
        }),
      }
      f.store.setFilesystemStore(filesystemStore as never)
      await f.store.files.update(f.uri, {
        remoteId: 'fs://workspace/test/file/shared.runme',
      })
      await f.store.sync(f.uri)
      expect(parseOperationLog(upstream).header.format_version).toBe(2)
      expect(
        parseOperationLog(await f.store.loadContent(f.uri)).header
          .format_version
      ).toBe(2)
      expect(filesystemStore.saveContent).toHaveBeenCalledTimes(
        side === 'local' ? 1 : 0
      )
    }
  )

  it('uploads edits arriving during a filesystem header upgrade before acknowledging them', async () => {
    const f = await createRecoveryFixture()
    let upstream = upgradeOperationLogToV2(f.document([f.a]))
    f.store.setFilesystemStore({
      loadContent: async () => upstream,
      saveContent: async (_uri: string, content: string) => {
        upstream = content
      },
    } as never)
    await f.store.files.update(f.uri, {
      remoteId: 'fs://workspace/test/file/shared.runme',
    })
    const append = f.operationLogStorage.appendTransaction.bind(
      f.operationLogStorage
    )
    vi.spyOn(f.operationLogStorage, 'appendTransaction').mockImplementationOnce(
      async (ref, createRecords, options) => {
        await append(ref, () => JSON.stringify(f.c) + '\n')
        return append(ref, createRecords, options)
      }
    )
    await f.store.sync(f.uri)
    expect(f.ids(upstream)).toEqual([f.a.op_id, f.c.op_id].sort())
    expect(f.ids(await f.store.loadContent(f.uri))).toEqual(f.ids(upstream))
  })

  it('allocates unique actor sequences for concurrent editor and comment writes', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'shared.runme')
    const saveStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_same_session',
    })
    const edited = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'cell_one',
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: 'Concurrent edit',
        }),
      ],
    })

    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('actor_same_session')
    const version = await store.checkpointNotebookRevision(created.uri)
    await Promise.all([
      saveStore.save(created.uri, edited),
      store.addAnchoredComment(created.uri, {
        content: 'Concurrent comment',
        anchors: [{ kind: 'notebook', version }],
      }),
    ])
    actor.mockRestore()

    const operations = parseOperationLog(
      await store.loadContent(created.uri)
    ).operations
    expect(operations.map((operation) => operation.op_id).sort()).toEqual([
      'actor_same_session:1',
      'actor_same_session:2',
      'actor_same_session:3',
    ])
  })

  it('stores comment threads and replies as append-only operations', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('actor_comments')
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'comments.runme')
    const save = await store.createOperationLogSaveStore(created.uri)
    await save.save(
      created.uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'cell_one',
            kind: parser_pb.CellKind.MARKUP,
            value: 'Original',
          }),
        ],
      })
    )
    const anchor = JSON.stringify({
      runme: { version: 2, type: 'cell', cellId: 'cell_one' },
    })

    const comment = await store.addOperationLogComment(created.uri, {
      content: 'Please clarify this.',
      anchor,
      actorId: 'actor_comments',
    })
    await store.replyToOperationLogComment(
      created.uri,
      comment.id!,
      'Clarified.',
      { actorId: 'actor_comments' }
    )
    await store.setOperationLogCommentResolved(created.uri, comment.id!, true, {
      actorId: 'actor_comments',
    })

    expect(await store.listOperationLogComments(created.uri)).toEqual([
      expect.objectContaining({
        id: comment.id,
        content: 'Please clarify this.',
        anchor: expect.stringContaining('"cell_id":"cell_one"'),
        resolved: true,
        replies: [expect.objectContaining({ content: 'Clarified.' })],
      }),
    ])
    expect(
      parseOperationLog(await store.loadContent(created.uri)).operations.map(
        (operation) => operation.kind
      )
    ).toEqual([
      'cell.create',
      'revision.checkpoint',
      'comment.record',
      'comment.record',
      'thread.set_status',
    ])
    actor.mockRestore()
  })

  it('anchors editor comments to the view that was actually loaded in that tab', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('comment-writer')
    const store = createTestStore({})
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const { uri } = await store.create(LOCAL_FOLDER_URI, 'snapshot.runme')
    const first = await store.createOperationLogSaveStore(uri)
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'c',
          kind: parser_pb.CellKind.MARKUP,
          value: 'Seen in A',
        }),
      ],
    })
    await first.save(uri, notebook)
    const second = await store.createOperationLogSaveStore(uri)
    notebook.cells[0].value = 'Unseen change in B'
    await second.save(uri, notebook)
    const comment = await store.addOperationLogComment(uri, {
      content: 'Regarding A',
      anchor: createCellCommentAnchor('c'),
      snapshot_heads: first.getObservedOperationHeads(),
    })
    expect(JSON.parse(comment.anchor!).runme.quote).toBe('Seen in A')
    expect((await store.load(uri)).cells[0].value).toBe('Unseen change in B')
    notebook.cells[0].value = 'Another edit from A'
    await first.save(uri, notebook)
    const operations = parseOperationLog(
      await store.loadContent(uri)
    ).operations
    expect(new Set(operations.map((op) => op.actor_id)).size).toBe(3)
    for (const op of operations) {
      const previous = operations.find(
        (candidate) =>
          candidate.actor_id === op.actor_id &&
          candidate.actor_seq === op.actor_seq - 1
      )
      if (previous)
        expect(
          ancestorClosure(operations, op.deps).map(
            (candidate) => candidate.op_id
          )
        ).toContain(previous.op_id)
    }
    const visible = ancestorClosure(
      operations,
      first.getObservedOperationHeads()
    )
    expect(
      visible.some(
        (op) => (op.payload as any).cell?.value === 'Unseen change in B'
      )
    ).toBe(false)
    actor.mockRestore()
  })

  it('persists discontiguous rendered Markdown source anchors at the captured revision', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('selection-actor')
    const store = createTestStore({})
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const { uri } = await store.create(LOCAL_FOLDER_URI, 'selected.runme')
    const save = await store.createOperationLogSaveStore(uri)
    const source =
      'Read **the [migration guide](https://example.com)** today 😀👍🏽.'
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'selected',
          kind: parser_pb.CellKind.MARKUP,
          value: source,
        }),
      ],
    })
    await save.save(uri, notebook)
    const projection = buildRenderedMarkdownProjection(source)
    const ranges = sourceRangesForProjectionRange(projection, source, 5, 24)
    expect(ranges).toEqual([
      { start: 7, end: 11 },
      { start: 12, end: 27 },
    ])
    const anchors = await store.bindOperationLogCommentAnchors(uri, {
      snapshot_heads: save.getObservedOperationHeads(),
      cellId: 'selected',
      source,
      ranges,
      selectionSurface: 'rendered-markdown',
    })
    notebook.cells[0].value = 'Remote edit replaces the selected words'
    await save.save(uri, notebook)
    const comment = await store.addAnchoredComment(uri, {
      content: 'Clarify this link',
      anchors,
    })
    const reloaded = await store.listOperationLogComments(uri)
    expect(reloaded.find((item) => item.id === comment.id)?.content).toBe(
      'Clarify this link'
    )
    const view = JSON.parse(comment.anchor!).runme
    expect(view.anchors).toEqual(anchors)
    expect(
      view.anchors.every(
        (anchor: any) => anchor.selection_surface === 'rendered-markdown'
      )
    ).toBe(true)
    expect(view.anchorSources).toEqual(
      anchors.map((anchor) => ({ anchor, source }))
    )
    expect(view.quote).toBe('the ')
    const records = parseOperationLog(
      await store.loadContent(uri)
    ).operations.filter((op) => op.kind === 'comment.record')
    expect(JSON.stringify(records)).not.toContain('migration guide')
    expect((await store.load(uri)).cells[0].value).toBe(notebook.cells[0].value)
    actor.mockRestore()
  })

  it('rejects a stale displayed selection and invalid Unicode source ranges before binding', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('unicode-actor')
    const store = createTestStore({})
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const { uri } = await store.create(LOCAL_FOLDER_URI, 'unicode.runme')
    const save = await store.createOperationLogSaveStore(uri)
    const source = 'A😀👍🏽B'
    await save.save(
      uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'unicode',
            kind: parser_pb.CellKind.MARKUP,
            value: source,
          }),
        ],
      })
    )
    const heads = save.getObservedOperationHeads()
    await expect(
      store.bindOperationLogCommentAnchors(uri, {
        snapshot_heads: heads,
        cellId: 'unicode',
        source: 'other',
        ranges: [{ start: 1, end: 3 }],
      })
    ).rejects.toThrow('does not match')
    await expect(
      store.bindOperationLogCommentAnchors(uri, {
        snapshot_heads: heads,
        cellId: 'unicode',
        source,
        ranges: [{ start: 2, end: 3 }],
      })
    ).rejects.toThrow('surrogate pair')
    await expect(
      store.bindOperationLogCommentAnchors(uri, {
        snapshot_heads: heads,
        cellId: 'unicode',
        source,
        ranges: [{ start: 3, end: 5 }],
      })
    ).rejects.toThrow('grapheme')
    expect(
      parseOperationLog(await store.loadContent(uri)).operations.some(
        (operation) => operation.kind === 'revision.checkpoint'
      )
    ).toBe(false)
    const anchors = await store.bindOperationLogCommentAnchors(uri, {
      snapshot_heads: heads,
      cellId: 'unicode',
      source,
      ranges: [
        { start: 1, end: 3 },
        { start: 3, end: 7 },
      ],
    })
    expect(
      anchors.map((anchor) => anchor.kind === 'cell' && anchor.range)
    ).toEqual([
      { start_index: 1, end_index: 2, unit: 'unicode-code-point' },
      { start_index: 2, end_index: 4, unit: 'unicode-code-point' },
    ])
    actor.mockRestore()
  })

  it('persists scoped review triples and validates noncontiguous, inserted and deleted cell IDs through the API', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('scoped-review-actor')
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const { uri } = await store.create(LOCAL_FOLDER_URI, 'scope-cuj.runme')
    const save = await store.createOperationLogSaveStore(uri, {
      actorId: 'scope-editor',
    })
    const cell = (refId: string, value: string) =>
      create(parser_pb.CellSchema, {
        refId,
        value,
        kind: parser_pb.CellKind.MARKUP,
        languageId: 'markdown',
      })
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        cell('gone', 'Same'),
        cell('unrelated', 'Before'),
        cell('kept', 'Before'),
      ],
    })
    await save.save(uri, notebook)
    const startRevisionId = (await store.listNotebookRevisions(uri)).at(-1)!.id
    notebook.cells = [
      cell('new', 'Same'),
      cell('unrelated', 'After'),
      cell('kept', 'After'),
    ]
    await save.save(uri, notebook)
    const endRevisionId = (await store.listNotebookRevisions(uri)).at(-1)!.id
    const api = createNotebookCommentsRuntimeApi({
      resolveNotebook: () =>
        ({
          getUri: () => uri,
          getNotebook: () => notebook,
          flushPendingPersist: vi.fn(),
          isReadOnly: () => false,
        }) as never,
      resolveLocalNotebooks: () => store,
      resolveDriveNotebookStore: () => null,
    })
    const pair = { target: { uri }, startRevisionId, endRevisionId }
    const beforePreview = await store.loadContent(uri)
    const preview = await api.comparisons.preview({
      ...pair,
      cellIds: ['gone', 'new'],
    })
    expect(await store.loadContent(uri)).toBe(beforePreview)
    expect(preview.diff.cells.map((r) => r.kind).sort()).toEqual([
      'deleted',
      'inserted',
    ])
    const whole = await api.comparisons.comment({
      ...pair,
      content: 'Whole discussion',
    })
    const scoped = await api.comparisons.comment({
      ...pair,
      cellIds: ['gone', 'new'],
      content: 'Scoped discussion',
    })
    const other = await api.comparisons.comment({
      ...pair,
      cellIds: ['kept'],
      content: 'Other discussion',
    })
    expect(new Set([whole.id, scoped.id, other.id]).size).toBe(3)
    await api.comparisons.comment({
      ...pair,
      cellIds: ['new', 'gone', 'new'],
      content: 'Same canonical scope',
    })
    expect(await store.listNotebookComparisons(uri)).toHaveLength(3)
    for (const cellIds of [[], ['absent']]) {
      await expect(
        api.comparisons.comment({ ...pair, cellIds, content: 'Invalid' })
      ).rejects.toThrow()
      await expect(
        api.comparisons.preview({ ...pair, cellIds })
      ).rejects.toThrow()
    }
    const comment = await api.comparisons.comment({
      ...pair,
      cellIds: ['gone', 'new'],
      cellId: 'gone',
      content: 'Deletion is intentional',
      side: 'base',
    })
    expect(comment).toBeTruthy()
    await expect(
      api.comparisons.comment({
        ...pair,
        cellIds: ['gone', 'new'],
        cellId: 'unrelated',
        content: 'Outside',
      })
    ).rejects.toThrow()
    await api.comparisons.assess({
      ...pair,
      cellIds: ['gone', 'new'],
      outcome: 'good_enough',
    })
    await api.comparisons.assess({
      ...pair,
      cellIds: ['kept'],
      outcome: 'needs_more_work',
    })
    const reopened = createTestStore({}, { operationLogStorage })
    reopened.files = store.files
    reopened.folders = store.folders
    const rounds = await reopened.listNotebookComparisons(uri)
    expect(rounds.find((r) => r.threadIds.includes(scoped.id!))).toMatchObject({
      cellIds: ['gone', 'new'],
      outcome: 'good_enough',
      diff: preview.diff,
    })
    expect(rounds.find((r) => r.threadIds.includes(other.id!))?.outcome).toBe(
      'needs_more_work'
    )
    expect(
      parseOperationLog(await store.loadContent(uri)).operations.some((op) =>
        op.kind.startsWith('review.')
      )
    ).toBe(false)
    expect((await reopened.load(uri)).cells.map((c) => c.refId)).toEqual([
      'new',
      'unrelated',
      'kept',
    ])
    actor.mockRestore()
  })

  it.each(['modified', 'inserted', 'deleted', 'moved'] as const)(
    'accepts and atomically undoes a %s cell without touching its neighbors',
    async (kind) => {
      const actor = vi
        .spyOn(actorIdentity, 'getNotebookActorId')
        .mockResolvedValue('cell-reviewer')
      try {
        const operationLogStorage = new MemoryOperationLogStorage()
        const store = createTestStore({}, { operationLogStorage })
        await store.folders.put({
          id: LOCAL_FOLDER_URI,
          name: 'Local',
          remoteId: '',
          children: [],
          lastSynced: '',
        })
        const { uri } = await store.create(
          LOCAL_FOLDER_URI,
          'cell-review.runme'
        )
        const save = await store.createOperationLogSaveStore(uri, {
          actorId: 'editor',
        })
        const cell = (refId: string, value: string) =>
          create(parser_pb.CellSchema, {
            refId,
            value,
            kind: parser_pb.CellKind.MARKUP,
            languageId: 'markdown',
          })
        const notebook = create(parser_pb.NotebookSchema, {
          cells: [cell('one', 'Original'), cell('two', 'Neighbor')],
        })
        const output = (value: string) =>
          create(parser_pb.CellOutputSchema, {
            items: [
              create(parser_pb.CellOutputItemSchema, {
                mime: 'text/plain',
                data: new TextEncoder().encode(value),
              }),
            ],
          })
        if (kind === 'modified') {
          notebook.cells[0].metadata = { example: 'before' }
          notebook.cells[0].outputs = [output('before output')]
        }
        if (kind === 'inserted') notebook.cells.shift()
        await save.save(uri, notebook)
        const startRevisionId = (await store.listNotebookRevisions(uri)).at(
          -1
        )!.id
        if (kind === 'modified') {
          notebook.cells[0].value = 'Proposed'
          notebook.cells[0].metadata = { example: 'after' }
          notebook.cells[0].outputs = [output('after output')]
        }
        if (kind === 'inserted') notebook.cells.unshift(cell('one', 'Proposed'))
        if (kind === 'deleted') notebook.cells.shift()
        if (kind === 'moved') notebook.cells.reverse()
        await save.save(uri, notebook)
        const endRevisionId = (await store.listNotebookRevisions(uri)).at(
          -1
        )!.id
        const selection = { startRevisionId, endRevisionId, cellId: 'one' }
        const beforeAccept = await store.load(uri)
        const versionCount = (await store.listNotebookRevisions(uri)).length
        await decideComparisonCell(store, uri, {
          ...selection,
          decision: 'accept',
        })
        expect(await store.load(uri)).toEqual(beforeAccept)
        expect(
          new Set(
            (await store.listNotebookRevisions(uri)).map((r) =>
              JSON.stringify(r.changeIds)
            )
          ).size
        ).toBe(versionCount)
        const acceptedLog = await store.loadContent(uri)
        await decideComparisonCell(store, uri, {
          ...selection,
          decision: 'accept',
        })
        expect(await store.loadContent(uri)).toBe(acceptedLog)
        // r2 changes only a neighbor: c0 -> c1 remains accepted.
        notebook.cells.find((c) => c.refId === 'two')!.value =
          'Unrelated later edit'
        await save.save(uri, notebook)
        const laterEnd = (await store.listNotebookRevisions(uri)).at(-1)!.id
        const preview = await store.previewNotebookComparison(uri, {
          startRevisionId,
          endRevisionId: laterEnd,
        })
        const reviewed = preview.diff.cells.find(
          (r) => (r.compareCell ?? r.baseCell)?.refId === 'one'
        )!
        expect(
          cellDecisionFor(reviewed, await store.listNotebookComparisons(uri))
            ?.decision
        ).toBe('accept')
        const beforeUndo = parseOperationLog(
          await store.loadContent(uri)
        ).operations
        const preUndoNotebook = await store.load(uri)
        await decideComparisonCell(store, uri, {
          ...selection,
          decision: 'undo',
        })
        const after = await store.load(uri)
        expect(after.cells.find((c) => c.refId === 'two')!.value).toBe(
          'Unrelated later edit'
        )
        expect(after.cells.find((c) => c.refId === 'one')?.value).toBe(
          kind === 'inserted' ? undefined : 'Original'
        )
        expect(after.cells.map((c) => c.refId)).toEqual(
          kind === 'inserted' ? ['two'] : ['one', 'two']
        )
        if (kind === 'modified') {
          expect(after.cells[0].metadata.example).toBe('before')
          expect(after.cells[0].outputs).toEqual([output('before output')])
        }
        const log = await store.loadContent(uri)
        const ops = parseOperationLog(log).operations
        const added = ops.slice(beforeUndo.length)
        expect(added.at(-1)!.kind).toBe('transaction.commit')
        expect(
          new Set(added.slice(0, -1).map((op) => op.transaction_id)).size
        ).toBe(1)
        // A replica that has not received the commit sees neither inverse nor decision.
        expect(
          materializedLogToNotebook(materializeOperationLog(ops.slice(0, -1)))
            .cells
        ).toEqual(preUndoNotebook.cells)
        expect(buildComparisons([...ops].reverse())).toEqual(
          buildComparisons(ops)
        )
        await decideComparisonCell(store, uri, {
          ...selection,
          decision: 'undo',
        })
        expect(await store.loadContent(uri)).toBe(log)
        const reopened = createTestStore(
          {},
          {
            operationLogStorage,
            files: (store as any).files,
            folders: (store as any).folders,
          }
        )
        expect(await reopened.load(uri)).toEqual(after)
        expect(
          cellDecisionFor(reviewed, await reopened.listNotebookComparisons(uri))
            ?.decision
        ).toBe('undo')
      } finally {
        actor.mockRestore()
      }
    }
  )

  it('does not hide or undo a later cell revision and leaves comments open', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('cell-reviewer')
    try {
      const store = createTestStore({})
      await store.folders.put({
        id: LOCAL_FOLDER_URI,
        name: 'Local',
        remoteId: '',
        children: [],
        lastSynced: '',
      })
      const { uri } = await store.create(LOCAL_FOLDER_URI, 'cell-stale.runme')
      const save = await store.createOperationLogSaveStore(uri, {
        actorId: 'editor',
      })
      const notebook = create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'one',
            value: 'c0',
            kind: parser_pb.CellKind.MARKUP,
          }),
        ],
      })
      await save.save(uri, notebook)
      const startRevisionId = (await store.listNotebookRevisions(uri)).at(
        -1
      )!.id
      notebook.cells[0].value = 'c1'
      await save.save(uri, notebook)
      const endRevisionId = (await store.listNotebookRevisions(uri)).at(-1)!.id
      const selection = { startRevisionId, endRevisionId, cellId: 'one' }
      const comment = await store.addOperationLogComment(uri, {
        content: 'Explain',
        anchor: createCellCommentAnchor('one'),
      })
      await decideComparisonCell(store, uri, {
        ...selection,
        decision: 'accept',
      })
      notebook.cells[0].value = 'c2'
      await save.save(uri, notebook)
      const preview = await store.previewNotebookComparison(uri, {
        startRevisionId,
        endRevisionId: (await store.listNotebookRevisions(uri)).at(-1)!.id,
      })
      expect(
        cellDecisionFor(
          preview.diff.cells[0],
          await store.listNotebookComparisons(uri)
        )
      ).toBeUndefined()
      const before = await store.loadContent(uri)
      await expect(
        decideComparisonCell(store, uri, { ...selection, decision: 'undo' })
      ).rejects.toThrow('Cell changed since')
      expect(await store.loadContent(uri)).toBe(before)
      expect(
        (await store.listOperationLogComments(uri)).find(
          (c) => c.id === comment.id
        )?.resolved
      ).toBe(false)
      await expect(
        decideComparisonCell(store, uri, {
          ...selection,
          cellId: 'missing',
          decision: 'accept',
        })
      ).rejects.toThrow('Changed cell not found')
    } finally {
      actor.mockRestore()
    }
  })

  it('round trips the two-round review CUJ and suggestion discussions through the API', async () => {
    const actor = vi
      .spyOn(actorIdentity, 'getNotebookActorId')
      .mockResolvedValue('review-cuj-actor')
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const { uri } = await store.create(LOCAL_FOLDER_URI, 'review-cuj.runme')
    const target = { uri }
    const save = await store.createOperationLogSaveStore(uri, {
      actorId: 'editor',
    })
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'one',
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: 'Original',
        }),
      ],
    })
    await save.save(uri, notebook)
    const model = {
      getUri: () => uri,
      getNotebook: () => notebook,
      flushPendingPersist: vi.fn(),
      isReadOnly: () => false,
    }
    const api = createNotebookCommentsRuntimeApi({
      resolveNotebook: () => model as never,
      resolveLocalNotebooks: () => store,
      resolveDriveNotebookStore: () => null,
    })
    const initial = (await api.revisions.list({ target })).at(-1)!
    const first = {
      target,
      startRevisionId: 'revision:empty',
      endRevisionId: initial.id,
    }
    first.startRevisionId = (await api.revisions.list({ target }))[0].id
    const human = await api.comparisons.comment({
      ...first,
      cellId: 'one',
      content: 'Clarify this',
      author: { displayName: 'Ada', kind: 'human' },
    })
    await api.comparisons.assess({ ...first, outcome: 'needs_more_work' })
    notebook.cells[0].value = 'Clarified'
    await save.save(uri, notebook)
    await api.reply({
      target,
      commentId: human.id!,
      content: 'Updated',
      author: { displayName: 'Codex', kind: 'agent' },
    })
    const latest = (await api.revisions.list({ target })).at(-1)!
    const second = {
      target,
      startRevisionId: initial.id,
      endRevisionId: latest.id,
    }
    const named = await api.revisions.label({
      target,
      revisionId: initial.id,
      name: 'Initial',
      description: 'Before fixes',
      author: { displayName: 'Codex', kind: 'agent' },
    })
    expect(named).toMatchObject({
      name: 'Initial',
      description: 'Before fixes',
      lastChangedAt: initial.lastChangedAt,
    })
    const beforePreview = await store.loadContent(uri)
    const preview = await api.comparisons.preview(second)
    expect(preview.before.cells[0].value).toBe('Original')
    expect(preview.after.cells[0].value).toBe('Clarified')
    expect(await store.loadContent(uri)).toBe(beforePreview)
    await expect(
      api.comparisons.preview({
        ...second,
        startRevisionId: latest.id,
        endRevisionId: initial.id,
      })
    ).rejects.toThrow('after start')
    const selectionThreads: string[] = []
    for (const side of ['base', 'head'] as const) {
      const comment = await api.comparisons.comment({
        ...second,
        cellId: 'one',
        content: 'Selected source',
        side,
        sourceRange: { start: 1, end: 4, unit: 'utf-16' },
      })
      selectionThreads.push(comment.id!)
      expect(JSON.parse(comment.anchor!).runme.diffTarget).toMatchObject({
        cellId: 'one',
        side,
        quote: side === 'base' ? 'rig' : 'lar',
        sourceRange: { start: 1, end: 4, unit: 'utf-16' },
      })
    }
    const beforeInvalid = await store.loadContent(uri)
    await expect(
      api.comparisons.comment({
        ...second,
        cellId: 'one',
        content: 'bad',
        sourceRange: { start: 0, end: 999, unit: 'utf-16' },
      })
    ).rejects.toThrow('Invalid diff source range')
    expect(await store.loadContent(uri)).toBe(beforeInvalid)
    await api.comparisons.assess({ ...second, outcome: 'good_enough' })
    const explanation = await api.comparisons.comment({
      ...second,
      content: 'Rationale',
      author: {
        displayName: 'Codex',
        kind: 'agent',
        source: 'google-drive',
        authenticatedPrincipal: 'forged',
      },
    })
    await api.reply({
      target,
      commentId: explanation.id!,
      content: 'More context',
    })
    const blank = await api.add({
      target,
      cellId: 'one',
      content: 'Anonymous',
      author: { displayName: ' ', kind: 'human' },
    })
    expect(blank.author?.displayName).toBe('unknown')
    await expect(
      api.add({ target: undefined, cellId: 'one', content: 'bad' })
    ).rejects.toThrow('explicit notebook')
    const readback = await api.list({ target, status: 'all' })
    const root = readback.find((c) => c.id === explanation.id)!
    expect(root.author).toMatchObject({
      displayName: 'Codex',
      runmeAuthorKind: 'agent',
    })
    expect(root.author).not.toHaveProperty('runmeAuthorSource', 'google-drive')
    expect(root.replies[0]).toMatchObject({
      author: { displayName: 'unknown', runmeAuthorKind: 'unknown' },
    })
    expect(readback.find((c) => c.id === human.id)!.replies[0]).toMatchObject({
      author: { displayName: 'Codex', runmeAuthorKind: 'agent' },
    })
    const reopened = createTestStore({}, { operationLogStorage })
    reopened.files = store.files
    reopened.folders = store.folders
    const rounds = await reopened.listNotebookComparisons(uri)
    expect(rounds).toHaveLength(2)
    expect(rounds[1]).toMatchObject({ outcome: 'good_enough' })
    expect(await reopened.listOperationLogComments(uri)).toEqual(
      await store.listOperationLogComments(uri)
    )
    expect(
      (await reopened.listOperationLogComments(uri))
        .filter((c) => selectionThreads.includes(c.id!))
        .map((c) => JSON.parse(c.anchor!).runme.diffTarget.quote)
    ).toEqual(['rig', 'lar'])
    expect((await reopened.load(uri)).cells[0].value).toBe('Clarified')
    expect(
      parseOperationLog(await store.loadContent(uri)).operations.some((op) =>
        op.kind.startsWith('review.')
      )
    ).toBe(false)
    // Exercise the actual upstream reconciliation path, then a separate local
    // replica. The Drive transport is mocked; journal merging is production code.
    let remoteDocument = ''
    let remoteVersion = {
      md5Checksum: md5(''),
      headRevisionId: '1',
      version: '1',
    }
    const drive = {
      getMetadata: vi.fn(async () => ({ name: 'review-cuj.runme' })),
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mime: string,
          expected: { checksum?: string }
        ) => {
          expect(expected.checksum).toBe(remoteVersion.md5Checksum)
          remoteDocument = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: '2',
            version: '2',
          }
          return remoteVersion
        }
      ),
    }
    const writer = createTestStore(drive, { operationLogStorage })
    writer.files = store.files
    writer.folders = store.folders
    await writer.files.update(uri, {
      remoteId: 'https://drive.google.com/file/d/review-cuj/view',
    })
    await writer.reconcileDriveNotebook(uri)
    expect(drive.saveContentAfterVersionCheck).toHaveBeenCalledOnce()
    expect(
      buildComparisons(parseOperationLog(remoteDocument).operations)
    ).toEqual(rounds)
    const replicaStorage = new MemoryOperationLogStorage()
    const empty = await replicaStorage.initialize(
      uri,
      serializeOperationLog(parseOperationLog(remoteDocument).header, [])
    )
    const replica = createTestStore(drive, {
      operationLogStorage: replicaStorage,
    })
    await replica.files.put({
      ...(await writer.files.get(uri))!,
      operationLogRef: empty.ref,
      md5Checksum: empty.checksum,
      lastRemoteChecksum: '',
      lastSynced: '',
    })
    await replica.reconcileDriveNotebook(uri)
    expect(await replica.listNotebookComparisons(uri)).toEqual(rounds)
    expect(await replica.listOperationLogComments(uri)).toEqual(
      await writer.listOperationLogComments(uri)
    )
    expect((await replica.load(uri)).cells[0].value).toBe('Clarified')
    actor.mockRestore()
  })

  it('persists suggestion decisions and rematerializes rejected operations', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'review.runme')
    const saveStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_review',
    })
    await saveStore.save(
      created.uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'cell_one',
            kind: parser_pb.CellKind.MARKUP,
            languageId: 'markdown',
            value: 'Suggested',
          }),
        ],
      })
    )

    const authored = parseOperationLog(await store.loadContent(created.uri))
      .operations[0]
    await store.reviewOperationLogSuggestion(
      created.uri,
      authored.suggestion_id!,
      'reject',
      [authored.op_id],
      { actorId: 'actor_review' }
    )
    expect((await store.load(created.uri)).cells).toHaveLength(0)

    await store.reviewOperationLogSuggestion(
      created.uri,
      authored.suggestion_id!,
      'accept',
      [authored.op_id],
      { actorId: 'actor_review' }
    )
    expect((await store.load(created.uri)).cells[0].value).toBe('Suggested')
    const reviews = parseOperationLog(
      await store.loadContent(created.uri)
    ).operations.filter((operation) => operation.kind === 'suggestion.review')
    expect(reviews.map((operation) => operation.reverts)).toEqual([
      [authored.op_id],
      undefined,
    ])
  })

  it('reports an uncertain commit when bookkeeping fails after a review append', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const created = await store.create(LOCAL_FOLDER_URI, 'review-error.runme')
    const saveStore = await store.createOperationLogSaveStore(created.uri, {
      actorId: 'actor_review',
    })
    await saveStore.save(
      created.uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'cell_one',
            kind: parser_pb.CellKind.MARKUP,
            languageId: 'markdown',
            value: 'Suggested',
          }),
        ],
      })
    )
    const authored = parseOperationLog(await store.loadContent(created.uri))
      .operations[0]
    store.files.update.mockRejectedValueOnce(new Error('IndexedDB unavailable'))

    await expect(
      store.reviewOperationLogSuggestion(
        created.uri,
        authored.suggestion_id!,
        'reject',
        [authored.op_id],
        { actorId: 'actor_review' }
      )
    ).rejects.toBeInstanceOf(OperationLogMutationCommitUncertainError)

    const reviews = parseOperationLog(
      await store.loadContent(created.uri)
    ).operations.filter((operation) => operation.kind === 'suggestion.review')
    expect(reviews).toHaveLength(1)
  })

  it('opens stale local .runme data before separately merging remote operations', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_shared',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const root = createRunmeOperation({
      actorId: 'actor_seed',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: {}, metadata: {} },
      createdAt: '2026-09-03T00:00:01Z',
    })
    const alice = createRunmeOperation({
      actorId: 'actor_alice',
      actorSequence: 1,
      dependencies: [root.op_id],
      knownOperations: [root],
      kind: 'cell.create',
      payload: {
        cell_id: 'cell_alice',
        position: [[100, 'actor_alice', 1]],
        cell: {
          kind: 'markup',
          language_id: 'markdown',
          value: 'Alice',
          metadata: {},
        },
      },
      createdAt: '2026-09-03T00:00:02Z',
    })
    const bob = createRunmeOperation({
      actorId: 'actor_bob',
      actorSequence: 1,
      dependencies: [root.op_id],
      knownOperations: [root],
      kind: 'cell.create',
      payload: {
        cell_id: 'cell_bob',
        position: [[100, 'actor_bob', 1]],
        cell: {
          kind: 'markup',
          language_id: 'markdown',
          value: 'Bob',
          metadata: {},
        },
      },
      createdAt: '2026-09-03T00:00:02Z',
    })
    // The physical local append order is Bob then Alice, while canonical
    // upstream order is Alice then Bob. They must converge semantically
    // without requiring byte-identical files to report a completed sync.
    const localDocument = serializeOperationLog(header, [root, bob])
    let remoteDocument = serializeOperationLog(header, [root, alice])
    let remoteVersion = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'shared.runme' })),
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mimeType: string,
          expected: {
            checksum?: string
            revisionId?: string
            version?: string
          }
        ) => {
          if (
            expected.checksum !== remoteVersion.md5Checksum ||
            expected.revisionId !== remoteVersion.headRevisionId ||
            expected.version !== remoteVersion.version
          ) {
            return false
          }
          remoteDocument = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: 'revision-2',
            version: '2',
          }
          return true
        }
      ),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const appendOperationLog = vi.spyOn(operationLogStorage, 'append')
    const replaceOperationLog = vi.spyOn(operationLogStorage, 'replace')
    const local = await operationLogStorage.initialize(
      'local://file/shared',
      localDocument
    )
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.files.put({
      id: 'local://file/shared',
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/shared/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    const loaded = await store.load('local://file/shared')
    expect(loaded.cells.map((cell) => cell.value)).toEqual(['Bob'])
    await store.sync('local://file/shared')
    const reconciled = await store.load('local://file/shared')
    store.stopSyncQueue()

    const localAfter = await store.loadContent('local://file/shared')
    expect(new Set(reconciled.cells.map((cell) => cell.value))).toEqual(
      new Set(['Alice', 'Bob'])
    )
    expect(
      new Set(
        parseOperationLog(localAfter).operations.map(
          (operation) => operation.op_id
        )
      )
    ).toEqual(new Set([root.op_id, alice.op_id, bob.op_id]))
    expect(
      new Set(
        parseOperationLog(remoteDocument).operations.map(
          (operation) => operation.op_id
        )
      )
    ).toEqual(new Set([root.op_id, alice.op_id, bob.op_id]))
    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledTimes(1)
    expect((await store.getFileRecord('local://file/shared'))?.doc).toBe('')
    expect(await store.getFileRecord('local://file/shared')).toMatchObject({
      md5Checksum: md5(localAfter),
      lastRemoteChecksum: md5(localAfter),
    })
    expect(appendOperationLog).toHaveBeenCalledTimes(1)
    expect(replaceOperationLog).not.toHaveBeenCalled()
  })

  it('initializes an empty Drive file from the local .runme operation log', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_empty_drive',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const localDocument = serializeOperationLog(header, [])
    let remoteDocument = ''
    let remoteVersion = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'shared.runme' })),
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mimeType: string,
          expected: {
            checksum?: string
            revisionId?: string
            version?: string
          }
        ) => {
          expect(expected).toEqual({
            checksum: remoteVersion.md5Checksum,
            revisionId: remoteVersion.headRevisionId,
            version: remoteVersion.version,
          })
          remoteDocument = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: 'revision-2',
            version: '2',
          }
          return true
        }
      ),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const local = await operationLogStorage.initialize(
      'local://file/empty-drive',
      localDocument
    )
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.files.put({
      id: 'local://file/empty-drive',
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/empty-drive/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    await store.reconcileDriveNotebook('local://file/empty-drive')

    expect(remoteDocument).toBe(localDocument)
    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledOnce()
    expect(await store.getFileRecord('local://file/empty-drive')).toMatchObject(
      {
        lastRemoteChecksum: md5(localDocument),
        lastUpstreamVersion: {
          checksum: md5(localDocument),
          revisionId: 'revision-2',
        },
        lastSyncError: undefined,
      }
    )
  })

  it('creates an operation-log identity when a new Drive mirror is empty', async () => {
    let remoteDocument = ''
    let remoteVersion = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    const driveStore = {
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mimeType: string,
          expected: {
            checksum?: string
            revisionId?: string
            version?: string
          }
        ) => {
          expect(expected).toEqual({
            checksum: remoteVersion.md5Checksum,
            revisionId: remoteVersion.headRevisionId,
            version: remoteVersion.version,
          })
          remoteDocument = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: 'revision-2',
            version: '2',
          }
          return true
        }
      ),
    }
    const store = createTestStore(driveStore)
    const uri = 'local://file/new-empty-drive-mirror'
    await store.files.put({
      id: uri,
      name: 'empty.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/new-empty/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.reconcileDriveNotebook(uri)

    expect(parseOperationLog(remoteDocument).operations).toEqual([])
    expect(remoteDocument.endsWith('\n')).toBe(true)
    expect(await store.loadContent(uri)).toBe(remoteDocument)
    expect(await store.getFileRecord(uri)).toMatchObject({
      lastRemoteChecksum: md5(remoteDocument),
      lastUpstreamVersion: {
        checksum: md5(remoteDocument),
        revisionId: 'revision-2',
      },
      lastSyncError: undefined,
    })
  })

  it('does not overwrite a non-empty malformed Drive operation log', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_malformed_drive',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const localDocument = serializeOperationLog(header, [])
    const remoteDocument = '{}'
    const remoteVersion = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    const driveStore = {
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const local = await operationLogStorage.initialize(
      'local://file/malformed-drive',
      localDocument
    )
    const store = createTestStore(driveStore, { operationLogStorage })
    const uri = 'local://file/malformed-drive'
    await store.files.put({
      id: uri,
      name: 'malformed.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/malformed/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    await expect(store.reconcileDriveNotebook(uri)).rejects.toThrow(
      'Operation log must end with LF'
    )
    expect(driveStore.saveContentAfterVersionCheck).not.toHaveBeenCalled()
  })

  it('rejects stale bytes, then accepts a newer self-consistent Drive snapshot', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_drive_race',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const localOperation = createRunmeOperation({
      actorId: 'actor_local',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: { local: 'true' }, metadata: {} },
    })
    const remoteOperation = createRunmeOperation({
      actorId: 'actor_remote',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: { remote: 'true' }, metadata: {} },
    })
    const laterRemoteOperation = createRunmeOperation({
      actorId: 'actor_remote',
      actorSequence: 2,
      dependencies: [remoteOperation.op_id],
      knownOperations: [remoteOperation],
      kind: 'notebook.update',
      payload: { frontmatter: { laterRemote: 'true' }, metadata: {} },
    })
    const localDocument = serializeOperationLog(header, [localOperation])
    let remoteDocument = serializeOperationLog(header, [])
    let remoteVersion = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    let loadCount = 0
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'shared.runme' })),
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => {
        loadCount += 1
        if (loadCount > 2) return remoteDocument
        const downloaded = remoteDocument
        const operations =
          loadCount === 1
            ? [remoteOperation]
            : [remoteOperation, laterRemoteOperation]
        // On the first attempt Drive returns stale bytes alongside newer
        // metadata. On the second, the response bytes and newer metadata agree.
        remoteDocument = serializeOperationLog(header, operations)
        remoteVersion = {
          md5Checksum: md5(remoteDocument),
          headRevisionId: `revision-${loadCount + 1}`,
          version: String(loadCount + 1),
        }
        return loadCount === 1 ? downloaded : remoteDocument
      }),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mimeType: string,
          expected: {
            checksum?: string
            revisionId?: string
            version?: string
          }
        ) => {
          expect(expected).toEqual({
            checksum: remoteVersion.md5Checksum,
            revisionId: remoteVersion.headRevisionId,
            version: remoteVersion.version,
          })
          remoteDocument = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: 'revision-4',
            version: '4',
          }
          return true
        }
      ),
    }
    Object.assign(driveStore, {
      loadRevisionForRecovery: vi.fn(
        async (_uri: string, revision: { id?: string }) =>
          serializeOperationLog(
            header,
            revision.id === 'revision-1' ? [] : [remoteOperation]
          )
      ),
    })
    const operationLogStorage = new MemoryOperationLogStorage()
    const local = await operationLogStorage.initialize(
      'local://file/drive-race',
      localDocument
    )
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.files.put({
      id: 'local://file/drive-race',
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/drive-race/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    await store.reconcileDriveNotebook('local://file/drive-race')

    const localAfter = await store.loadContent('local://file/drive-race')
    const expectedOperationIds = new Set([
      localOperation.op_id,
      remoteOperation.op_id,
      laterRemoteOperation.op_id,
    ])
    expect(driveStore.loadContent).toHaveBeenCalledTimes(3)
    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledTimes(1)
    expect(
      new Set(
        parseOperationLog(remoteDocument).operations.map(
          (operation) => operation.op_id
        )
      )
    ).toEqual(expectedOperationIds)
    expect(
      new Set(
        parseOperationLog(localAfter).operations.map(
          (operation) => operation.op_id
        )
      )
    ).toEqual(expectedOperationIds)
    expect(await store.getFileRecord('local://file/drive-race')).toMatchObject({
      md5Checksum: md5(localAfter),
      lastRemoteChecksum: md5(localAfter),
      lastSyncError: undefined,
    })
  })

  it('merges every competing operation through the eighth Drive preflight attempt', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_drive_contention',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const localOperation = createRunmeOperation({
      actorId: 'actor_local',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: { local: 'true' }, metadata: {} },
    })
    const competingOperations = Array.from({ length: 7 }, (_, index) =>
      createRunmeOperation({
        actorId: `actor_remote_${index + 1}`,
        actorSequence: 1,
        dependencies: [],
        knownOperations: [],
        kind: 'notebook.update',
        payload: {
          frontmatter: { [`remote_${index + 1}`]: 'true' },
          metadata: {},
        },
      })
    )
    const localDocument = serializeOperationLog(header, [localOperation])
    let remoteDocument = serializeOperationLog(header, [])
    let remoteVersion = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    let collisions = 0
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'shared.runme' })),
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mimeType: string,
          expected: {
            checksum?: string
            revisionId?: string
            version?: string
          }
        ) => {
          expect(expected).toEqual({
            checksum: remoteVersion.md5Checksum,
            revisionId: remoteVersion.headRevisionId,
            version: remoteVersion.version,
          })
          collisions += 1
          if (collisions <= competingOperations.length) {
            remoteDocument = serializeOperationLog(
              header,
              competingOperations.slice(0, collisions)
            )
            remoteVersion = {
              md5Checksum: md5(remoteDocument),
              headRevisionId: `revision-${collisions + 1}`,
              version: String(collisions + 1),
            }
            return false
          }
          remoteDocument = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: 'revision-9',
            version: '9',
          }
          return true
        }
      ),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const local = await operationLogStorage.initialize(
      'local://file/drive-contention',
      localDocument
    )
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.files.put({
      id: 'local://file/drive-contention',
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/drive-contention/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    await expect(
      store.reconcileDriveNotebook('local://file/drive-contention')
    ).resolves.toBeUndefined()

    const localAfter = await store.loadContent('local://file/drive-contention')
    const expectedOperationIds = new Set([
      localOperation.op_id,
      ...competingOperations.map((operation) => operation.op_id),
    ])
    expect(driveStore.loadContent).toHaveBeenCalledTimes(9)
    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledTimes(8)
    expect(
      new Set(
        parseOperationLog(remoteDocument).operations.map(
          (operation) => operation.op_id
        )
      )
    ).toEqual(expectedOperationIds)
    expect(
      new Set(
        parseOperationLog(localAfter).operations.map(
          (operation) => operation.op_id
        )
      )
    ).toEqual(expectedOperationIds)
  })

  it('reports contention after all eight Drive preflight attempts are exhausted', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_drive_exhaustion',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const localOperation = createRunmeOperation({
      actorId: 'actor_local',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: { local: 'true' }, metadata: {} },
    })
    const localDocument = serializeOperationLog(header, [localOperation])
    const remoteDocument = serializeOperationLog(header, [])
    let revision = 1
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'shared.runme' })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: md5(remoteDocument),
        headRevisionId: `revision-${revision}`,
        version: String(revision),
      })),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(async () => {
        revision += 1
        return false
      }),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const local = await operationLogStorage.initialize(
      'local://file/drive-exhaustion',
      localDocument
    )
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.files.put({
      id: 'local://file/drive-exhaustion',
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'https://drive.google.com/file/d/drive-exhaustion/view',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    await expect(
      store.reconcileDriveNotebook('local://file/drive-exhaustion')
    ).rejects.toThrow(
      'Drive operation log changed during 8 merge attempts for local://file/drive-exhaustion'
    )

    expect(driveStore.loadContent).toHaveBeenCalledTimes(9)
    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledTimes(8)
  })

  it('unions concurrent local and filesystem operation logs as raw bytes', async () => {
    const header: NotebookLogHeader = {
      record_type: 'runme.notebook',
      format_version: 1,
      notebook_id: 'notebook_filesystem',
      created_by: 'actor_seed',
      created_at: '2026-09-03T00:00:00Z',
    }
    const root = createRunmeOperation({
      actorId: 'actor_seed',
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: {}, metadata: {} },
    })
    const localOperation = createRunmeOperation({
      actorId: 'actor_local',
      actorSequence: 1,
      dependencies: [root.op_id],
      knownOperations: [root],
      kind: 'cell.create',
      payload: {
        cell_id: 'cell_local',
        position: [[100, 'actor_local', 1]],
        cell: {
          kind: 'markup',
          language_id: 'markdown',
          value: 'Local',
          metadata: {},
        },
      },
    })
    const remoteOperation = createRunmeOperation({
      actorId: 'actor_remote',
      actorSequence: 1,
      dependencies: [root.op_id],
      knownOperations: [root],
      kind: 'cell.create',
      payload: {
        cell_id: 'cell_remote',
        position: [[100, 'actor_remote', 1]],
        cell: {
          kind: 'markup',
          language_id: 'markdown',
          value: 'Remote',
          metadata: {},
        },
      },
    })
    const localDocument = serializeOperationLog(header, [root, localOperation])
    let filesystemDocument = serializeOperationLog(header, [
      root,
      remoteOperation,
    ])
    const filesystemStore = {
      loadContent: vi.fn(async () => filesystemDocument),
      saveContent: vi.fn(async (_uri: string, content: string) => {
        filesystemDocument = content
      }),
    }
    const operationLogStorage = new MemoryOperationLogStorage()
    const appendOperationLog = vi.spyOn(operationLogStorage, 'append')
    const replaceOperationLog = vi.spyOn(operationLogStorage, 'replace')
    const local = await operationLogStorage.initialize(
      'local://file/filesystem',
      localDocument
    )
    const store = createTestStore({}, { operationLogStorage })
    store.setFilesystemStore(filesystemStore as never)
    await store.files.put({
      id: 'local://file/filesystem',
      name: 'shared.runme',
      mimeType: 'application/vnd.runme.notebook+jsonl',
      remoteId: 'fs://workspace/test/file/shared.runme',
      lastRemoteChecksum: md5(filesystemDocument),
      lastSynced: '',
      doc: '',
      md5Checksum: local.checksum,
      operationLogRef: local.ref,
    })

    await store.sync('local://file/filesystem')

    const localAfter = await store.loadContent('local://file/filesystem')
    expect(
      parseOperationLog(localAfter).operations.map(
        (operation) => operation.op_id
      )
    ).toEqual([root.op_id, localOperation.op_id, remoteOperation.op_id])
    expect(filesystemDocument).toBe(localAfter)
    expect(filesystemStore.saveContent).toHaveBeenCalledTimes(1)
    expect(appendOperationLog).toHaveBeenCalledTimes(1)
    expect(replaceOperationLog).not.toHaveBeenCalled()
  })
})

describe('LocalNotebooks trusted Drive snapshot import', () => {
  it('opens a shared .runme in separate clients without publishing derived files', async () => {
    const remoteUri = 'https://drive.google.com/file/d/shared-report/view'
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'heading',
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: '# Shared report',
        }),
      ],
    })
    const content = await encodeRunmeOperationLogSnapshot(notebook)
    const version = { md5Checksum: md5(content), headRevisionId: 'v1' }
    const drive = {
      getVersionMetadata: vi.fn(async () => version),
      loadContent: vi.fn(async () => content),
    }

    // Readers have independent local databases and do not know the
    // publisher's sidecar URI or its original creation operation ID.
    for (const reader of [createTestStore(drive), createTestStore(drive)]) {
      const enqueue = vi
        .spyOn(reader as any, 'enqueueMarkdownSync')
        .mockImplementation(() => undefined)
      const uri = await reader.importTrustedDriveSnapshot(
        remoteUri,
        'report.runme'
      )
      expect(await reader.loadContent(uri)).toBe(content)
      expect(await reader.listDriveBackedFilesNeedingSync()).toEqual([])
      expect(
        await reader.importTrustedDriveSnapshot(remoteUri, 'report.runme')
      ).toBe(uri)
      expect(enqueue).not.toHaveBeenCalled()
    }
  })

  it('initializes a new mirror only after the downloaded version stays stable', async () => {
    const remoteUri = 'https://drive.google.com/file/d/trusted123/view'
    const version = {
      md5Checksum: 'checksum-1',
      headRevisionId: 'revision-1',
      version: '7',
    }
    const driveStore = {
      getVersionMetadata: vi.fn(async () => version),
      loadContent: vi.fn(async () => notebookJson('trusted snapshot')),
    }
    const store = createTestStore(driveStore)

    const localUri = await store.importTrustedDriveSnapshot(
      remoteUri,
      'trusted.json',
      {
        expected: {
          checksum: 'checksum-1',
          revisionId: 'revision-1',
          version: '7',
        },
      }
    )

    const record = await store.getFileRecord(localUri)
    expect(driveStore.loadContent).toHaveBeenCalledTimes(1)
    expect(driveStore.getVersionMetadata).toHaveBeenCalledTimes(2)
    expect(record).toMatchObject({
      remoteId: remoteUri,
      lastRemoteChecksum: 'checksum-1',
      lastUpstreamVersion: {
        checksum: 'checksum-1',
        revisionId: 'revision-1',
      },
    })
    expect(record?.doc).toContain('trusted snapshot')
  })

  it('rejects a changed Drive snapshot without initializing candidate bytes', async () => {
    const remoteUri = 'https://drive.google.com/file/d/changing123/view'
    const driveStore = {
      getVersionMetadata: vi
        .fn()
        .mockResolvedValueOnce({
          md5Checksum: 'checksum-1',
          headRevisionId: 'revision-1',
          version: '7',
        })
        .mockResolvedValueOnce({
          md5Checksum: 'checksum-2',
          headRevisionId: 'revision-2',
          version: '8',
        }),
      loadContent: vi.fn(async () => notebookJson('changed snapshot')),
    }
    const store = createTestStore(driveStore)

    await expect(
      store.importTrustedDriveSnapshot(remoteUri, 'changing.json', {
        expected: {
          checksum: 'checksum-1',
          revisionId: 'revision-1',
          version: '7',
        },
      })
    ).rejects.toBeInstanceOf(DriveSnapshotChangedError)

    const [record] = await store.files.toArray()
    expect(record).toMatchObject({
      remoteId: remoteUri,
      doc: '',
      lastSynced: '',
      lastRemoteChecksum: '',
    })
  })

  it('initializes a trusted zero-byte .runme snapshot through Drive preflight', async () => {
    const remoteUri = 'https://drive.google.com/file/d/empty-trusted/view'
    let remoteDocument = ''
    let version = {
      md5Checksum: md5(remoteDocument),
      headRevisionId: 'revision-1',
      version: '1',
    }
    const driveStore = {
      getVersionMetadata: vi.fn(async () => version),
      loadContent: vi.fn(async () => remoteDocument),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          content: string,
          _mimeType: string,
          expected: {
            checksum?: string
            revisionId?: string
            version?: string
          }
        ) => {
          expect(expected).toEqual({
            checksum: version.md5Checksum,
            revisionId: version.headRevisionId,
            version: version.version,
          })
          remoteDocument = content
          version = {
            md5Checksum: md5(content),
            headRevisionId: 'revision-2',
            version: '2',
          }
          return true
        }
      ),
    }
    const store = createTestStore(driveStore)
    const enqueue = vi
      .spyOn(store as any, 'enqueueMarkdownSync')
      .mockImplementation(() => undefined)

    const localUri = await store.importTrustedDriveSnapshot(
      remoteUri,
      'empty.runme',
      {
        expected: {
          checksum: md5(''),
          revisionId: 'revision-1',
          version: '1',
        },
      }
    )

    expect(parseOperationLog(remoteDocument).operations).toEqual([])
    expect(enqueue).not.toHaveBeenCalled()
    expect(await store.loadContent(localUri)).toBe(remoteDocument)
    expect(await store.getFileRecord(localUri)).toMatchObject({
      remoteId: remoteUri,
      lastRemoteChecksum: md5(remoteDocument),
      lastSyncError: undefined,
    })
  })

  it('rejects an empty trusted .runme import if its validated revision changes', async () => {
    const remoteUri = 'https://drive.google.com/file/d/empty-racing/view'
    const emptyVersion = {
      md5Checksum: md5(''),
      headRevisionId: 'revision-1',
      version: '1',
    }
    const driveStore = {
      getVersionMetadata: vi.fn(async () => emptyVersion),
      loadContent: vi.fn(async () => ''),
      saveContentAfterVersionCheck: vi.fn(async () => false),
    }
    const store = createTestStore(driveStore)

    await expect(
      store.importTrustedDriveSnapshot(remoteUri, 'empty.runme', {
        expected: {
          checksum: md5(''),
          revisionId: 'revision-1',
          version: '1',
        },
      })
    ).rejects.toBeInstanceOf(DriveSnapshotChangedError)

    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledWith(
      remoteUri,
      expect.stringMatching(/\n$/),
      'application/vnd.runme.notebook+jsonl',
      {
        checksum: md5(''),
        revisionId: 'revision-1',
        version: '1',
      }
    )
    const [record] = await store.files.toArray()
    expect(record).toMatchObject({
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
    })
    expect(record?.operationLogRef).toBeUndefined()
  })

  it('rejects an empty trusted .runme import if its validated Drive version changes', async () => {
    const remoteUri =
      'https://drive.google.com/file/d/empty-version-racing/view'
    let remoteVersion = '1'
    const driveStore = {
      getVersionMetadata: vi.fn(async () => ({ version: remoteVersion })),
      loadContent: vi.fn(async () => ''),
      saveContentAfterVersionCheck: vi.fn(
        async (
          _uri: string,
          _content: string,
          _mimeType: string,
          expected: { version?: string }
        ) => {
          remoteVersion = '2'
          return expected.version === remoteVersion
        }
      ),
    }
    const store = createTestStore(driveStore)

    await expect(
      store.importTrustedDriveSnapshot(remoteUri, 'empty.runme', {
        expected: { version: '1' },
      })
    ).rejects.toBeInstanceOf(DriveSnapshotChangedError)

    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledWith(
      remoteUri,
      expect.stringMatching(/\n$/),
      'application/vnd.runme.notebook+jsonl',
      { checksum: undefined, revisionId: undefined, version: '1' }
    )
    const [record] = await store.files.toArray()
    expect(record?.operationLogRef).toBeUndefined()
  })
})

/** In-memory unit fixture; browser integration uses the Go fake Drive service. */
async function createRecoveryFixture(formatVersion: 1 | 2 = 1) {
  const header: NotebookLogHeader = {
    record_type: 'runme.notebook',
    format_version: formatVersion,
    notebook_id: 'notebook_recovery',
    created_by: 'actor_seed',
    created_at: '2026-09-05T00:00:00Z',
  }
  const operation = (actor: string) =>
    createRunmeOperation({
      actorId: `actor_${actor}`,
      actorSequence: 1,
      dependencies: [],
      knownOperations: [],
      kind: 'notebook.update',
      payload: { frontmatter: { [actor]: 'true' }, metadata: {} },
    })
  const a = operation('alice'),
    b = operation('bob'),
    c = operation('carol')
  const document = (ops: (typeof a)[]) => serializeOperationLog(header, ops)
  const history = new Map<string, string>([['root-opaque', document([])]])
  let head = 'root-opaque',
    generation = 1
  let beforeUpload: (() => Promise<void>) | undefined
  let afterUpload: (() => Promise<void>) | undefined
  const write = (id: string, content: string) => {
    history.set(id, content)
    head = id
    generation += 7
  }
  const metadata = () => ({
    headRevisionId: head,
    version: String(generation),
    md5Checksum: md5(history.get(head)!),
  })
  const drive = {
    getVersionMetadata: vi.fn(async () => metadata()),
    loadContent: vi.fn(async () => history.get(head)!),
    // Deliberately reverse order; revision IDs and versions have no arithmetic relationship.
    listRevisions: vi.fn(async () =>
      [...history]
        .reverse()
        .map(([id, content]) => ({ id, md5Checksum: md5(content) }))
    ),
    loadRevisionContent: vi.fn(
      async (_uri: string, id: string) => history.get(id)!
    ),
    loadRevisionForRecovery: vi.fn(
      async (_uri: string, revision: { id?: string }) => {
        const content = history.get(revision.id!)
        if (content === undefined) throw new Error('missing revision')
        return content
      }
    ),
    saveContentAfterVersionCheck: vi.fn(
      async (
        _uri: string,
        content: string,
        _mime: string,
        expected: { checksum?: string; version?: string }
      ) => {
        if (
          expected.checksum !== metadata().md5Checksum ||
          expected.version !== metadata().version
        )
          return false
        const before = beforeUpload
        beforeUpload = undefined
        await before?.()
        write(`our-${generation}-opaque`, content)
        const receipt = metadata()
        const after = afterUpload
        afterUpload = undefined
        await after?.()
        return receipt
      }
    ),
  }
  const uri = 'local://file/recovery'
  const operationLogStorage = new MemoryOperationLogStorage()
  const local = await operationLogStorage.initialize(uri, document([a]))
  const store = createTestStore(drive, { operationLogStorage })
  await store.files.put({
    id: uri,
    name: 'recovery.runme',
    remoteId: 'https://drive.google.com/file/d/recovery/view',
    lastRemoteChecksum: '',
    lastSynced: '',
    doc: '',
    md5Checksum: local.checksum,
    operationLogRef: local.ref,
  })
  return {
    store,
    drive,
    uri,
    local,
    operationLogStorage,
    a,
    b,
    c,
    document,
    history,
    write,
    head: () => head,
    metadataOnly: () => {
      generation += 19
    },
    beforeUpload: (callback: () => Promise<void>) => {
      beforeUpload = callback
    },
    afterUpload: (callback: () => Promise<void>) => {
      afterUpload = callback
    },
    ids: (text: string) =>
      parseOperationLog(text)
        .operations.map((op) => op.op_id)
        .sort(),
  }
}

describe('Drive v3 operation-log revision recovery', () => {
  it('honors the Drive availability gate without retrying a pull as a write', async () => {
    const f = await createRecoveryFixture()
    f.store.setDriveSyncAvailable(false)
    await expect(f.store.syncDriveLog(f.uri, true)).rejects.toThrow('Sync deferred')
    expect(f.drive.getVersionMetadata).not.toHaveBeenCalled()
    expect(f.drive.loadContent).not.toHaveBeenCalled()
    expect(f.drive.saveContentAfterVersionCheck).not.toHaveBeenCalled()
  })

  it('pulls the verified Drive head, including unchanged content, without uploads or retention writes', async () => {
    const f = await createRecoveryFixture()
    f.write('r1', f.document([f.a]))
    await f.store.syncDriveLog(f.uri, true)
    f.write('r2', f.document([f.a, f.b]))
    f.write('r3', f.document([f.a, f.b, f.c]))
    for (let i = 0; i < 2; i++) {
      f.drive.loadContent.mockClear()
      expect(await f.store.syncDriveLog(f.uri, true)).toEqual({
        status: 'synced',
        revisionId: 'r3',
        remoteUri: 'https://drive.google.com/file/d/recovery/view',
      })
      expect(f.drive.loadContent).toHaveBeenCalled()
    }
    expect(f.ids(await f.store.loadContent(f.uri))).toEqual(
      f.ids(f.history.get('r3')!)
    )
    expect(f.drive.loadRevisionContent).toHaveBeenCalledWith(
      expect.any(String),
      'r2'
    )
    expect(f.drive.loadRevisionForRecovery).not.toHaveBeenCalled()
    expect(f.drive.saveContentAfterVersionCheck).not.toHaveBeenCalled()
  })

  it('rejects a pull with pending operations and lets explicit two-way sync upload them', async () => {
    const f = await createRecoveryFixture()
    await expect(f.store.syncDriveLog(f.uri, true)).rejects.toThrow('pending')
    expect(f.drive.saveContentAfterVersionCheck).not.toHaveBeenCalled()
    expect(f.ids(await f.store.loadContent(f.uri))).toEqual([f.a.op_id])
    const result = await f.store.syncDriveLog(f.uri, false)
    expect(f.drive.saveContentAfterVersionCheck).toHaveBeenCalledOnce()
    expect(result.revisionId).toBe(f.head())
  })

  it('rejects an edit racing final verification without scheduling a write', async () => {
    const f = await createRecoveryFixture()
    f.write('r1', f.document([f.a]))
    await f.store.syncDriveLog(f.uri, true)
    const metadata = f.drive.getVersionMetadata.getMockImplementation()!
    // Once initialized, each pull reads metadata before and after the media,
    // then checks it a third time immediately before acknowledging the log.
    f.drive.getVersionMetadata
      .mockImplementationOnce(metadata)
      .mockImplementationOnce(metadata)
      .mockImplementationOnce(async () => {
        await f.operationLogStorage.replace(f.local.ref, f.document([f.a, f.b]))
        return metadata()
      })
    const enqueue = vi.spyOn(
      f.store as unknown as { enqueueSync(uri: string): void },
      'enqueueSync'
    )
    await expect(f.store.syncDriveLog(f.uri, true)).rejects.toThrow(
      'Pending local changes'
    )
    expect(enqueue).not.toHaveBeenCalled()
    expect(f.drive.saveContentAfterVersionCheck).not.toHaveBeenCalled()
    expect((await f.store.getSyncState(f.uri)).status).toBe('pending')
    expect(f.ids(await f.store.loadContent(f.uri))).toContain(f.b.op_id)
  })

  it('never returns an old clean receipt after a failed pull or a concurrent conflict', async () => {
    const f = await createRecoveryFixture()
    f.write('r1', f.document([f.a]))
    await f.store.syncDriveLog(f.uri, true)
    f.drive.loadContent.mockRejectedValueOnce(new Error('Drive unavailable'))
    await expect(f.store.syncDriveLog(f.uri, true)).rejects.toThrow(
      'Drive unavailable'
    )
    vi.spyOn(f.store, 'getSyncState').mockResolvedValueOnce({
      localUri: f.uri,
      remoteId: 'https://drive.google.com/file/d/recovery/view',
      status: 'conflicted',
      lastUpstreamVersion: { revisionId: 'r1' },
    })
    await expect(f.store.syncDriveLog(f.uri, true)).rejects.toThrow(
      'conflicted'
    )
    expect(f.drive.saveContentAfterVersionCheck).not.toHaveBeenCalled()
  })

  it('uploads a header-only V2 upgrade and does not downgrade after a V1 writer syncs', async () => {
    const f = await createRecoveryFixture()
    f.write('same-ops', f.document([f.a]))
    await f.operationLogStorage.replace(
      f.local.ref,
      upgradeOperationLogToV2(f.document([f.a]))
    )
    await f.store.reconcileDriveNotebook(f.uri)
    expect(
      parseOperationLog(f.history.get(f.head())!).header.format_version
    ).toBe(2)
    f.write('old-tab', f.document([f.a, f.b]))
    await f.store.reconcileDriveNotebook(f.uri)
    expect(
      parseOperationLog(f.history.get(f.head())!).header.format_version
    ).toBe(2)
    expect(f.ids(f.history.get(f.head())!)).toEqual(
      [f.a.op_id, f.b.op_id].sort()
    )
  })

  it('promotes a local V1 header when upstream is V2 with identical operations', async () => {
    const f = await createRecoveryFixture()
    f.write('upgraded', upgradeOperationLogToV2(f.document([f.a])))
    await f.store.reconcileDriveNotebook(f.uri)
    expect(
      parseOperationLog(await f.store.loadContent(f.uri)).header.format_version
    ).toBe(2)
    expect(f.drive.saveContentAfterVersionCheck).not.toHaveBeenCalled()
  })

  it('preserves first-class V2 records recovered from an overwritten revision', async () => {
    const f = await createRecoveryFixture()
    const revision = projectRecord({
      record_type: 'runme.revision',
      format_version: 2,
      actor_id: 'reviewer',
      actor_seq: 1,
      op_id: 'reviewer:1',
      deps: [f.a.op_id],
      lamport: f.a.lamport + 1,
      created_at: '2026-09-09T00:00:00Z',
      snapshot_heads: [f.a.op_id],
      name: 'Reviewed',
      author: { displayName: 'Reviewer', kind: 'human' },
    })
    f.beforeUpload(async () => {
      const header = parseOperationLog(f.document([])).header
      f.write(
        'hidden-review',
        serializeOperationLog({ ...header, format_version: 2 }, [f.a, revision])
      )
    })
    await f.store.reconcileDriveNotebook(f.uri)
    const local = await f.store.loadContent(f.uri)
    expect(f.ids(local)).toEqual([f.a.op_id, revision.op_id].sort())
    expect(
      local
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((record) => record.op_id === revision.op_id)
    ).toMatchObject({ record_type: 'runme.revision', name: 'Reviewed' })
    expect(f.ids(f.history.get(f.head())!)).toEqual(f.ids(local))
  })

  it('recovers multiple overwritten revisions even when head matches our upload', async () => {
    const f = await createRecoveryFixture()
    f.beforeUpload(async () => {
      f.write('z-hidden', f.document([f.b]))
      f.metadataOnly()
      f.write('a-hidden', f.document([f.c]))
    })
    await f.store.reconcileDriveNotebook(f.uri)
    const expected = [f.a.op_id, f.b.op_id, f.c.op_id].sort()
    expect(f.ids(f.history.get(f.head())!)).toEqual(expected)
    expect(f.ids(await f.store.loadContent(f.uri))).toEqual(expected)
    expect(
      f.drive.loadRevisionForRecovery.mock.calls
        .map((call) => call[1].id)
        .sort()
    ).toEqual(['a-hidden', 'z-hidden'])
    expect(f.drive.saveContentAfterVersionCheck).toHaveBeenCalledTimes(2)
    expect((await f.store.getFileRecord(f.uri))?.lastSyncError).toBeUndefined()
  })

  it('merges a write after our upload without treating its metadata as our receipt', async () => {
    const f = await createRecoveryFixture()
    f.afterUpload(async () => {
      f.write('late-writer', f.document([f.b]))
    })
    await f.store.reconcileDriveNotebook(f.uri)
    expect(f.ids(f.history.get(f.head())!)).toEqual(
      [f.a.op_id, f.b.op_id].sort()
    )
    expect(f.drive.saveContentAfterVersionCheck).toHaveBeenCalledTimes(2)
  })

  it('resumes persisted recovery after a pin failure and a local-store reload', async () => {
    const f = await createRecoveryFixture()
    f.beforeUpload(async () => {
      f.write('hidden', f.document([f.b]))
    })
    f.drive.loadRevisionForRecovery.mockRejectedValueOnce(
      new Error('200 retained-revision limit')
    )
    await expect(f.store.reconcileDriveNotebook(f.uri)).rejects.toThrow(
      '200 retained-revision limit'
    )
    expect(await f.store.getFileRecord(f.uri)).toMatchObject({
      lastSynced: '',
      driveRecoveryCheckpoint: { pendingRevisionIds: ['hidden'] },
    })
    const reloaded = createTestStore(f.drive, {
      files: f.store.files as any,
      operationLogStorage: f.operationLogStorage,
    })
    await reloaded.reconcileDriveNotebook(f.uri)
    expect(f.ids(f.history.get(f.head())!)).toEqual(
      [f.a.op_id, f.b.op_id].sort()
    )
    expect((await reloaded.getFileRecord(f.uri))?.lastSyncError).toBeUndefined()
  })

  it('reconciles an upload with an unknown outcome before retrying the write', async () => {
    const f = await createRecoveryFixture()
    f.beforeUpload(async () => {
      f.write('hidden', f.document([f.b]))
    })
    f.afterUpload(async () => {
      throw new Error('upload response lost')
    })
    await expect(f.store.reconcileDriveNotebook(f.uri)).rejects.toThrow(
      'upload response lost'
    )
    const reloaded = createTestStore(f.drive, {
      files: f.store.files as any,
      operationLogStorage: f.operationLogStorage,
    })
    await reloaded.reconcileDriveNotebook(f.uri)
    expect(f.ids(f.history.get(f.head())!)).toEqual(
      [f.a.op_id, f.b.op_id].sort()
    )
    expect(f.drive.saveContentAfterVersionCheck).toHaveBeenCalledTimes(2)
  })

  it('keeps an observed but purged revision pending across retries', async () => {
    const f = await createRecoveryFixture()
    f.beforeUpload(async () => {
      f.write('hidden', f.document([f.b]))
    })
    f.drive.loadRevisionForRecovery.mockRejectedValueOnce(
      new Error('download denied')
    )
    await expect(f.store.reconcileDriveNotebook(f.uri)).rejects.toThrow(
      'download denied'
    )
    f.history.delete('hidden')
    await expect(f.store.reconcileDriveNotebook(f.uri)).rejects.toThrow(
      'hidden is no longer available'
    )
    expect((await f.store.getFileRecord(f.uri))?.lastSynced).toBe('')
    expect(f.drive.saveContentAfterVersionCheck).toHaveBeenCalledTimes(1)
    expect(f.ids(await f.store.loadContent(f.uri))).toContain(f.a.op_id)
  })

  it('does not acknowledge a concurrent local append as synced during a download-only merge', async () => {
    const f = await createRecoveryFixture()
    f.write('collaborator', f.document([f.a, f.b]))
    const append = f.operationLogStorage.append.bind(f.operationLogStorage)
    vi.spyOn(f.operationLogStorage, 'append').mockImplementationOnce(
      async (ref, records, options) => {
        await append(ref, JSON.stringify(f.c) + '\n')
        return append(ref, records, options)
      }
    )
    await f.store.reconcileDriveNotebook(f.uri)
    expect(f.ids(f.history.get(f.head())!)).toEqual(
      [f.a.op_id, f.b.op_id, f.c.op_id].sort()
    )
  })

  it('retains local edits appended while an upload is in flight', async () => {
    const f = await createRecoveryFixture()
    f.afterUpload(async () => {
      await f.operationLogStorage.append(
        f.local.ref,
        JSON.stringify(f.b) + '\n'
      )
    })
    await f.store.reconcileDriveNotebook(f.uri)
    expect(f.ids(f.history.get(f.head())!)).toEqual(
      [f.a.op_id, f.b.op_id].sort()
    )
    expect(f.ids(await f.store.loadContent(f.uri))).toEqual(
      [f.a.op_id, f.b.op_id].sort()
    )
  })
})

describe('LocalNotebooks pending Drive create', () => {
  it('creates one local mirror across concurrent addFile calls', async () => {
    const store = createTestStore({})
    const remoteUri = 'https://drive.google.com/file/d/concurrent123/view'

    const [first, second] = await Promise.all([
      store.addFile(remoteUri, 'concurrent.json'),
      store.addFile(remoteUri, 'concurrent.json'),
    ])

    expect(second).toBe(first)
    const records = await store.files.toArray()
    expect(
      records.filter((record) => record.remoteId === remoteUri)
    ).toHaveLength(1)
  })

  it('initializes an uploaded Drive ipynb as a synced mirror', async () => {
    const remoteUri = 'https://drive.google.com/file/d/created123/view'
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'title-cell',
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: '# Created in Drive',
        }),
      ],
    })
    const upstreamContent = encodeIpynbNotebook(notebook).text
    const store = createTestStore({})
    const enqueueMarkdownSync = vi
      .spyOn(store as any, 'enqueueMarkdownSync')
      .mockImplementation(() => undefined)
    const localUri = await store.addFile(remoteUri, 'created.ipynb')

    await store.initializeUploadedDriveNotebook(
      localUri,
      notebook,
      upstreamContent,
      {
        checksum: 'drive-checksum-1',
        revisionId: 'drive-revision-1',
      }
    )

    await expect(store.getSyncState(localUri)).resolves.toMatchObject({
      status: 'synced',
      remoteId: remoteUri,
      lastUpstreamVersion: {
        checksum: 'drive-checksum-1',
        revisionId: 'drive-revision-1',
      },
    })
    await expect(store.load(localUri)).resolves.toMatchObject({
      cells: [
        expect.objectContaining({
          refId: 'title-cell',
          value: '# Created in Drive',
        }),
      ],
    })
    await expect(store.getFileRecord(localUri)).resolves.toMatchObject({
      conflict: undefined,
      lastRemoteChecksum: 'drive-checksum-1',
      ipynbPreservation: {
        upstreamFingerprint: 'drive-checksum-1',
        baselineNotebookChecksum: expect.any(String),
      },
    })
    await expect(store.listDriveBackedFilesNeedingSync()).resolves.toEqual([])
    expect(enqueueMarkdownSync).toHaveBeenCalledWith(localUri)
  })

  it('preserves an existing edited mirror when create is retried', async () => {
    const remoteUri = 'https://drive.google.com/file/d/created123/view'
    const initialNotebook = create(parser_pb.NotebookSchema, { cells: [] })
    const retryNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.MARKUP,
          value: '# Remote retry content',
        }),
      ],
    })
    const store = createTestStore({})
    vi.spyOn(store as any, 'enqueueMarkdownSync').mockImplementation(
      () => undefined
    )
    const localUri = await store.addFile(remoteUri, 'created.json')
    await expect(
      store.initializeUploadedDriveNotebook(
        localUri,
        initialNotebook,
        encodeRunmeNotebook(initialNotebook),
        { checksum: 'initial-remote-checksum' }
      )
    ).resolves.toBe(true)

    const editedDoc = notebookJson('# Unsynced local edit')
    await store.files.update(localUri, {
      doc: editedDoc,
      md5Checksum: md5(editedDoc),
      conflict: {
        detectedAt: '2026-08-19T00:00:00.000Z',
        upstreamChecksum: 'other-remote-checksum',
        localChecksumAtDetection: md5(editedDoc),
      },
    })

    await expect(
      store.initializeUploadedDriveNotebook(
        localUri,
        retryNotebook,
        encodeRunmeNotebook(retryNotebook),
        { checksum: 'retry-remote-checksum' }
      )
    ).resolves.toBe(false)

    await expect(store.getFileRecord(localUri)).resolves.toMatchObject({
      doc: editedDoc,
      md5Checksum: md5(editedDoc),
      lastRemoteChecksum: 'initial-remote-checksum',
      conflict: {
        upstreamChecksum: 'other-remote-checksum',
      },
    })
  })

  it('does not overwrite a local edit committed during mirror initialization', async () => {
    const remoteUri = 'https://drive.google.com/file/d/created123/view'
    const uploadedNotebook = create(parser_pb.NotebookSchema, { cells: [] })
    const editedDoc = notebookJson('# Concurrent local edit')
    const store = createTestStore({}) as any
    vi.spyOn(store, 'enqueueMarkdownSync').mockImplementation(() => undefined)
    const localUri = await store.addFile(remoteUri, 'created.json')
    store.transaction = async (
      _mode: string,
      _table: unknown,
      operation: () => Promise<unknown>
    ) => {
      await store.files.update(localUri, {
        doc: editedDoc,
        md5Checksum: md5(editedDoc),
      })
      return operation()
    }

    await expect(
      store.initializeUploadedDriveNotebook(
        localUri,
        uploadedNotebook,
        encodeRunmeNotebook(uploadedNotebook),
        { checksum: 'uploaded-checksum' }
      )
    ).resolves.toBe(false)

    await expect(store.getFileRecord(localUri)).resolves.toMatchObject({
      doc: editedDoc,
      md5Checksum: md5(editedDoc),
      lastRemoteChecksum: '',
      lastSynced: '',
    })
  })

  it('upgrades a legacy Drive placeholder folder to the remote folder name', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: parentRemoteUri,
        name: 'runme testing',
        type: NotebookStoreItemType.Folder,
        children: [],
        remoteUri: parentRemoteUri,
        parents: [],
      })),
      list: vi.fn(async () => []),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Drive',
      remoteId: parentRemoteUri,
      children: [],
      lastSynced: '',
    })

    await store.updateFolder(parentRemoteUri)

    expect(driveStore.getMetadata).toHaveBeenCalledWith(parentRemoteUri)
    await expect(
      store.folders.get('local://folder/drive')
    ).resolves.toMatchObject({
      name: 'runme testing',
      remoteId: parentRemoteUri,
    })
  })

  it('attaches a created Drive mirror to an equivalent mounted folder URI', async () => {
    const store = createTestStore({})
    await store.folders.put({
      id: 'local://folder/drive-share-link',
      name: 'Notebooks',
      remoteId:
        'https://drive.google.com/drive/folders/folder123?usp=drive_link',
      children: [],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/drive-canonical',
      name: 'Notebooks canonical',
      remoteId: 'https://drive.google.com/drive/folders/folder123',
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/created',
      name: 'created.json',
      mimeType: 'application/json',
      remoteId: 'https://drive.google.com/file/d/created123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '2026-08-20T00:00:00.000Z',
      doc: '{}',
      md5Checksum: 'checksum',
    })

    await expect(
      store.attachDriveFileToFolder(
        'https://drive.google.com/drive/folders/folder123',
        'local://file/created'
      )
    ).resolves.toBe('local://folder/drive-share-link')

    await expect(
      store.folders.get('local://folder/drive-share-link')
    ).resolves.toMatchObject({
      children: ['local://file/created'],
      provisionalChildren: ['local://file/created'],
    })
    await expect(
      store.folders.get('local://folder/drive-canonical')
    ).resolves.toMatchObject({
      children: ['local://file/created'],
      provisionalChildren: ['local://file/created'],
    })
  })

  it('preserves a direct attachment while its Drive folder is first mounted', async () => {
    const folderUri = 'https://drive.google.com/drive/folders/folder123'
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'Notebooks' })),
      list: vi.fn(async () => []),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/created-before-mount',
      name: 'created.json',
      mimeType: 'application/json',
      remoteId: 'https://drive.google.com/file/d/created123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '2026-08-20T00:00:00.000Z',
      doc: '{}',
      md5Checksum: 'checksum',
    })

    const provisionalFolderUri = await store.attachDriveFileToFolder(
      folderUri,
      'local://file/created-before-mount'
    )
    expect(provisionalFolderUri).toMatch(/^local:\/\/folder\//)

    const mountedFolderUri = await store.updateFolder(
      `${folderUri}?usp=drive_link`
    )
    expect(mountedFolderUri).toBe(provisionalFolderUri)
    await expect(store.folders.toArray()).resolves.toHaveLength(1)
    await expect(store.folders.get(mountedFolderUri)).resolves.toMatchObject({
      name: 'Notebooks',
      children: ['local://file/created-before-mount'],
      provisionalChildren: ['local://file/created-before-mount'],
    })
  })

  it('removes stale Drive folder membership before attaching a moved file', async () => {
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/moved',
      name: 'moved.json',
      remoteId: 'https://drive.google.com/file/d/moved123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '',
      doc: '{}',
      md5Checksum: 'checksum',
    })
    await store.folders.put({
      id: 'local://folder/old',
      name: 'Old',
      remoteId: 'https://drive.google.com/drive/folders/old123',
      children: ['local://file/moved'],
      provisionalChildren: ['local://file/moved'],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/new',
      name: 'New',
      remoteId: 'https://drive.google.com/drive/folders/new123',
      children: [],
      lastSynced: '',
    })

    await store.attachDriveFileToFolder(
      'https://drive.google.com/drive/folders/new123',
      'local://file/moved'
    )

    await expect(
      store.folders.get('local://folder/old')
    ).resolves.toMatchObject({
      children: [],
      provisionalChildren: [],
    })
    await expect(
      store.folders.get('local://folder/new')
    ).resolves.toMatchObject({
      children: ['local://file/moved'],
    })
  })

  it('shallow folder sync preserves descendant membership and local notebook bytes', async () => {
    const root = 'https://drive.google.com/drive/folders/root'
    const child = 'https://drive.google.com/drive/folders/child'
    const newChild = 'https://drive.google.com/drive/folders/new-child'
    const file = 'https://drive.google.com/file/d/note/view'
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'Renamed root' })),
      list: vi.fn(async () => [
        { uri: child, name: 'Child', type: NotebookStoreItemType.Folder },
        { uri: newChild, name: 'New child', type: NotebookStoreItemType.Folder },
        { uri: file, name: 'renamed.json', type: NotebookStoreItemType.File },
      ]),
      load: vi.fn(),
      save: vi.fn(),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({ id: 'local://folder/root', remoteId: root, name: 'Root', children: [], lastSynced: '' })
    await store.folders.put({ id: 'local://folder/child', remoteId: child, name: 'Child', children: ['local://file/grandchild'], lastSynced: '' })
    await store.files.put({
      id: 'local://file/edited', name: 'old.json', remoteId: file,
      doc: 'uncommitted local edits', md5Checksum: 'local', lastRemoteChecksum: 'remote', lastSynced: '',
    })
    await store.sync('local://folder/root', { recursive: false })
    expect(driveStore.list).toHaveBeenCalledOnce()
    expect(driveStore.list).toHaveBeenCalledWith(root)
    expect(await store.folders.get('local://folder/root')).toMatchObject({
      name: 'Renamed root', children: expect.arrayContaining(['local://folder/child', 'local://file/edited']),
    })
    expect(await store.folders.get('local://folder/child')).toMatchObject({ children: ['local://file/grandchild'] })
    expect(await store.folders.where('remoteId').equals(newChild).first()).toMatchObject({ children: [] })
    expect(await store.getFileRecord('local://file/edited')).toMatchObject({ doc: 'uncommitted local edits', name: 'renamed.json' })
    expect(driveStore.load).not.toHaveBeenCalled()
    expect(driveStore.save).not.toHaveBeenCalled()
  })

  it('preserves a direct attachment until a Drive listing confirms it', async () => {
    const folderUri = 'https://drive.google.com/drive/folders/folder123'
    let listedItems: Array<Record<string, unknown>> = []
    const driveStore = {
      list: vi.fn(async () => listedItems),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Notebooks',
      remoteId: folderUri,
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/created',
      name: 'created.json',
      mimeType: 'application/json',
      remoteId: 'https://drive.google.com/file/d/created123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '2026-08-20T00:00:00.000Z',
      doc: '{}',
      md5Checksum: 'checksum',
    })

    await store.attachDriveFileToFolder(folderUri, 'local://file/created')
    await store.updateFolder(folderUri, 'Notebooks')
    await expect(
      store.folders.get('local://folder/drive')
    ).resolves.toMatchObject({
      children: ['local://file/created'],
      provisionalChildren: ['local://file/created'],
    })

    listedItems = [
      {
        uri: 'https://drive.google.com/file/d/created123/view',
        name: 'created.json',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri: 'https://drive.google.com/file/d/created123/view',
        parents: [folderUri],
      },
    ]
    await store.updateFolder(folderUri, 'Notebooks')
    await expect(
      store.folders.get('local://folder/drive')
    ).resolves.toMatchObject({
      children: ['local://file/created'],
      provisionalChildren: [],
    })
  })

  it('expires a provisional child that Drive never confirms', async () => {
    const folderUri = 'https://drive.google.com/drive/folders/folder123'
    const driveStore = {
      list: vi.fn(async () => []),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Notebooks',
      remoteId: folderUri,
      children: ['local://file/created'],
      provisionalChildren: ['local://file/created'],
      provisionalChildrenAttachedAt: {
        'local://file/created': Date.now() - 120_000,
      },
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/created',
      name: 'created.json',
      mimeType: 'application/json',
      remoteId: 'https://drive.google.com/file/d/created123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '2026-08-20T00:00:00.000Z',
      doc: '{}',
      md5Checksum: 'checksum',
    })

    await store.updateFolder(folderUri, 'Notebooks')

    await expect(
      store.folders.get('local://folder/drive')
    ).resolves.toMatchObject({
      children: [],
      provisionalChildren: [],
      provisionalChildrenAttachedAt: {},
    })
  })

  it('preserves concurrent child additions in a mounted Drive folder', async () => {
    const store = createTestStore({})
    const folderUri = 'https://drive.google.com/drive/folders/folder123'
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Notebooks',
      remoteId: folderUri,
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/direct',
      name: 'direct.json',
      mimeType: 'application/json',
      remoteId: 'https://drive.google.com/file/d/direct123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '2026-08-20T00:00:00.000Z',
      doc: '{}',
      md5Checksum: 'checksum',
    })

    const [, localItem] = await Promise.all([
      store.attachDriveFileToFolder(folderUri, 'local://file/direct'),
      store.create('local://folder/drive', 'pending.json'),
    ])

    const folder = await store.folders.get('local://folder/drive')
    expect(new Set(folder?.children)).toEqual(
      new Set(['local://file/direct', localItem.uri])
    )
  })

  it('serializes mounted-folder refresh and direct file attachment', async () => {
    let releaseList!: () => void
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve
    })
    const driveStore = {
      list: vi.fn(async () => {
        await listGate
        return []
      }),
    }
    const store = createTestStore(driveStore)
    const folderUri = 'https://drive.google.com/drive/folders/folder123'
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Notebooks',
      remoteId: folderUri,
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/created',
      name: 'created.json',
      mimeType: 'application/json',
      remoteId: 'https://drive.google.com/file/d/created123/view',
      lastRemoteChecksum: 'checksum',
      lastSynced: '2026-08-20T00:00:00.000Z',
      doc: '{}',
      md5Checksum: 'checksum',
    })

    const refresh = store.updateFolder(folderUri, 'Notebooks')
    await vi.waitFor(() => expect(driveStore.list).toHaveBeenCalledTimes(1))
    const attach = store.attachDriveFileToFolder(
      folderUri,
      'local://file/created'
    )
    releaseList()
    await Promise.all([refresh, attach])

    await expect(
      store.folders.get('local://folder/drive')
    ).resolves.toMatchObject({ children: ['local://file/created'] })
  })

  it('creates a Drive-backed folder and attaches it locally', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const childRemoteUri = 'https://drive.google.com/drive/folders/child123'
    const driveStore = {
      createFolder: vi.fn(async () => ({
        uri: childRemoteUri,
        name: 'Reports',
        type: NotebookStoreItemType.Folder,
        children: [],
        remoteUri: childRemoteUri,
        parents: [parentRemoteUri],
      })),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Drive',
      remoteId: parentRemoteUri,
      children: [],
      lastSynced: '',
    })

    const item = await store.createFolder('local://folder/drive', 'Reports')

    expect(driveStore.createFolder).toHaveBeenCalledWith(
      parentRemoteUri,
      'Reports'
    )
    expect(item.type).toBe(NotebookStoreItemType.Folder)
    expect(item.remoteUri).toBe(childRemoteUri)
    const record = await store.folders.get(item.uri)
    expect(record).toMatchObject({
      name: 'Reports',
      remoteId: childRemoteUri,
      children: [],
    })
    expect(
      (await store.folders.get('local://folder/drive'))?.children
    ).toContain(item.uri)
  })

  it('moves a Drive-backed folder and updates the local folder tree', async () => {
    const sourceRemoteUri = 'https://drive.google.com/drive/folders/source123'
    const destinationRemoteUri =
      'https://drive.google.com/drive/folders/destination123'
    const itemRemoteUri = 'https://drive.google.com/drive/folders/item123'
    const driveStore = {
      move: vi.fn(async () => ({
        uri: itemRemoteUri,
        name: 'Reports',
        type: NotebookStoreItemType.Folder,
        children: [],
        remoteUri: itemRemoteUri,
        parents: [destinationRemoteUri],
      })),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/source',
      name: 'Source',
      remoteId: sourceRemoteUri,
      children: ['local://folder/item'],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/destination',
      name: 'Destination',
      remoteId: destinationRemoteUri,
      children: [],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/item',
      name: 'Reports',
      remoteId: itemRemoteUri,
      children: [],
      lastSynced: '',
    })

    const item = await store.move(
      'local://folder/item',
      'local://folder/destination'
    )

    expect(driveStore.move).toHaveBeenCalledWith(
      itemRemoteUri,
      sourceRemoteUri,
      destinationRemoteUri
    )
    expect(
      (await store.folders.get('local://folder/source'))?.children
    ).toEqual([])
    expect(
      (await store.folders.get('local://folder/destination'))?.children
    ).toEqual(['local://folder/item'])
    expect(item).toMatchObject({
      uri: 'local://folder/item',
      type: NotebookStoreItemType.Folder,
      parents: ['local://folder/destination'],
    })
  })

  it('moves a notebook markdown sidecar with its Drive-backed file', async () => {
    const sourceRemoteUri = 'https://drive.google.com/drive/folders/source123'
    const destinationRemoteUri =
      'https://drive.google.com/drive/folders/destination123'
    const itemRemoteUri = 'https://drive.google.com/file/d/item123/view'
    const markdownUri = 'https://drive.google.com/file/d/markdown123/view'
    const driveStore = {
      getDerivedCopyClaim: vi.fn(
        async () => `f:${md5(itemRemoteUri)}:markdown123`
      ),
      getDerivedCopyTarget: vi.fn(async () => ({
        uri: markdownUri,
        parents: [sourceRemoteUri],
      })),
      move: vi.fn(async () => ({})),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/source',
      name: 'Source',
      remoteId: sourceRemoteUri,
      children: ['local://file/item'],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/destination',
      name: 'Destination',
      remoteId: destinationRemoteUri,
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/item',
      name: 'notebook.json',
      remoteId: itemRemoteUri,
      markdownUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.move('local://file/item', 'local://folder/destination')

    expect(driveStore.move.mock.calls).toEqual([
      [itemRemoteUri, sourceRemoteUri, destinationRemoteUri],
      [markdownUri, sourceRemoteUri, destinationRemoteUri],
    ])
    await expect(
      store.getFileRecord('local://file/item')
    ).resolves.toMatchObject({
      markdownUri,
    })
  })

  it('keeps the linked markdown sidecar when its Drive move fails', async () => {
    const sourceRemoteUri = 'https://drive.google.com/drive/folders/source123'
    const destinationRemoteUri =
      'https://drive.google.com/drive/folders/destination123'
    const itemRemoteUri = 'https://drive.google.com/file/d/item123/view'
    const markdownUri = 'https://drive.google.com/file/d/markdown123/view'
    const driveStore = {
      getDerivedCopyClaim: vi.fn(
        async () => `f:${md5(itemRemoteUri)}:markdown123`
      ),
      getDerivedCopyTarget: vi.fn(async () => ({
        uri: markdownUri,
        parents: [sourceRemoteUri],
      })),
      move: vi
        .fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('Sidecar move failed')),
      createContent: vi.fn(),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/source',
      name: 'Source',
      remoteId: sourceRemoteUri,
      children: ['local://file/item'],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/destination',
      name: 'Destination',
      remoteId: destinationRemoteUri,
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/item',
      name: 'notebook.json',
      remoteId: itemRemoteUri,
      markdownUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: notebookJson('print("hello")'),
      md5Checksum: '',
    })

    await store.move('local://file/item', 'local://folder/destination')

    expect(driveStore.move).toHaveBeenCalledTimes(2)
    await expect(
      store.getFileRecord('local://file/item')
    ).resolves.toMatchObject({
      markdownUri,
    })
    expect(driveStore.createContent).not.toHaveBeenCalled()
    expect(
      (await store.folders.get('local://folder/destination'))?.children
    ).toEqual(['local://file/item'])
  })

  it('preserves the local folder tree when a Drive move fails', async () => {
    const sourceRemoteUri = 'https://drive.google.com/drive/folders/source123'
    const destinationRemoteUri =
      'https://drive.google.com/drive/folders/destination123'
    const itemRemoteUri = 'https://drive.google.com/file/d/item123/view'
    const driveStore = {
      move: vi.fn(async () => {
        throw new Error('Google Drive authorization is required.')
      }),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/source',
      name: 'Source',
      remoteId: sourceRemoteUri,
      children: ['local://file/item'],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/destination',
      name: 'Destination',
      remoteId: destinationRemoteUri,
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: 'local://file/item',
      name: 'notebook.json',
      remoteId: itemRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(
      store.move('local://file/item', 'local://folder/destination')
    ).rejects.toThrow('Google Drive authorization is required.')

    expect(
      (await store.folders.get('local://folder/source'))?.children
    ).toEqual(['local://file/item'])
    expect(
      (await store.folders.get('local://folder/destination'))?.children
    ).toEqual([])
  })

  it('persists pending upstream parent when Drive create fails', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const driveStore = {
      create: vi.fn(async () => {
        throw new Error('Google Drive authorization is required.')
      }),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Drive',
      remoteId: parentRemoteUri,
      children: [],
      lastSynced: '',
    })

    const item = await store.create('local://folder/drive', 'draft.json')

    expect(item.type).toBe(NotebookStoreItemType.File)
    const record = await store.getFileRecord(item.uri)
    expect(record?.remoteId).toBe('')
    expect(record?.parentRemoteIdWhenCreated).toBe(parentRemoteUri)
    expect(
      (await store.folders.get('local://folder/drive'))?.children
    ).toContain(item.uri)
  })

  it('reports pending upstream creation in sync state', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/pending',
      name: 'draft.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(
      store.getSyncState('local://file/pending')
    ).resolves.toMatchObject({
      status: 'pending-upstream-create',
      parentRemoteIdWhenCreated: parentRemoteUri,
    })
  })

  it('lists file sync status rows with local and upstream revisions', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const doc = notebookJson("print('local')")
    const checksum = md5(doc)
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/synced',
      name: 'synced.json',
      remoteId: remoteUri,
      lastRemoteChecksum: checksum,
      lastSynced: '2026-05-30T00:00:00.000Z',
      lastUpstreamVersion: {
        checksum,
        revisionId: 'revision-1',
      },
      doc,
      md5Checksum: checksum,
    })

    await expect(listStatuses(store)).resolves.toEqual([
      {
        localUri: 'local://file/synced',
        title: 'synced.json',
        googleDriveUrl: remoteUri,
        revision: checksum,
        upstreamRevision: 'revision-1',
        lastSynced: '2026-05-30T00:00:00.000Z',
        syncStatus: 'synced',
        lastError: undefined,
      },
    ])
  })

  it('caps status pages at 50 records and traverses by key without bulk values', async () => {
    const files = createMockTable<LocalFileRecord>()
    const store = createTestStore({}, { files })
    ;(store as any).runtime = { owner: true }
    for (let n = 0; n < 123; n++) {
      const id = `local://file/${String(n).padStart(3, '0')}`
      await files.put({
        id,
        name: id,
        remoteId: id,
        doc: 'payload',
        md5Checksum: 'hash',
        lastRemoteChecksum: '',
        lastSynced: '',
      })
    }
    files.toArray.mockRejectedValue(new Error('Bulk payload read'))
    const first = await store.listFileSyncStatusPage({ limit: 5000 })
    expect(first.rows).toHaveLength(50)
    expect(files.get).toHaveBeenCalledTimes(50)
    const second = await store.listFileSyncStatusPage({
      cursor: first.nextCursor,
    })
    expect(second.rows).toHaveLength(50)
    const third = await store.listFileSyncStatusPage({
      cursor: second.nextCursor,
    })
    expect(third.rows).toHaveLength(23)
    expect(
      new Set(
        [...first.rows, ...second.rows, ...third.rows].map(
          (row) => row.localUri
        )
      ).size
    ).toBe(123)
    expect(files.get).toHaveBeenCalledTimes(123)
    // The same bounded iterator serves background reconciliation with the UI closed.
    expect(await store.listDriveBackedFilesNeedingSync()).toEqual([])
  })

  it('scans status records one at a time without bulk-loading notebook payloads', async () => {
    const files = createMockTable<LocalFileRecord>()
    const store = createTestStore({}, { files })
    ;(store as any).runtime = { owner: true }
    for (const id of ['first', 'removed', 'last']) {
      await files.put({
        id: `local://file/${id}`,
        name: `${id}.json`,
        remoteId: `https://drive.google.com/file/d/${id}/view`,
        doc: 'cached notebook payload',
        md5Checksum: 'same',
        lastRemoteChecksum: 'same',
        lastSynced: '',
      })
    }
    await store.driveCreates.put({
      id: 'pending',
      folder: 'folder',
      name: 'Pending',
      notebookJson: 'creation payload',
      fingerprint: md5('creation payload'),
    })
    await store.driveCreates.put({
      id: 'complete',
      folder: 'folder',
      name: 'Complete',
      notebookJson: '',
      fingerprint: '',
      result: {
        remoteUri: 'done',
        fileId: 'done',
        fileName: 'Complete',
        localUri: 'local://file/complete',
      },
    })
    // A status page must not materialize an array of every notebook payload.
    files.toArray.mockRejectedValue(new Error('Bulk payload read'))
    vi.spyOn(store.driveCreates, 'toArray').mockRejectedValue(
      new Error('Bulk creation payload read')
    )
    const get = files.get.getMockImplementation()!
    files.get.mockImplementation(async (id) => {
      if (id === 'local://file/first') {
        // Another tab may remove a record after the key enumeration.
        await files.delete('local://file/removed')
      }
      return get(id)
    })

    const statuses = await listStatuses(store)
    expect(statuses.map((row) => [row.title, row.syncStatus])).toEqual([
      ['first.json', 'synced'],
      ['last.json', 'synced'],
      ['Pending', 'pending-upstream-create'],
    ])
    expect(files.get.mock.calls.map(([id]) => id)).toEqual([
      'local://file/first',
      'local://file/last',
      'local://file/removed',
    ])
  })

  it('creates the Drive file on sync and clears pending parent', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      create: vi.fn(async () => ({
        uri: remoteUri,
        name: 'draft.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'checksum-1',
        headRevisionId: 'revision-1',
      })),
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'draft.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      save: vi.fn(async () => ({ conflicted: false })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/pending',
      name: 'draft.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.sync('local://file/pending')

    const record = await store.getFileRecord('local://file/pending')
    expect(record?.remoteId).toBe(remoteUri)
    expect(record?.parentRemoteIdWhenCreated).toBeUndefined()
    expect(record?.lastRemoteChecksum).toBe('checksum-1')
    expect(record?.lastUpstreamVersion).toEqual({
      checksum: 'checksum-1',
      revisionId: 'revision-1',
    })
    expect(driveStore.create).toHaveBeenCalledWith(
      parentRemoteUri,
      'draft.json',
      { createOperationId: expect.any(String) }
    )
  })

  it('does not duplicate a pending Drive file if initial metadata recording fails', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      create: vi.fn(async () => ({
        uri: remoteUri,
        name: 'draft.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      getVersionMetadata: vi
        .fn()
        .mockRejectedValueOnce(new Error('metadata unavailable'))
        .mockResolvedValueOnce({
          md5Checksum: 'remote-created',
          headRevisionId: 'revision-2',
        })
        .mockResolvedValueOnce({
          md5Checksum: 'local-saved',
          headRevisionId: 'revision-3',
        }),
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'draft.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      save: vi.fn(async () => ({ conflicted: false })),
      saveContent: vi.fn(async () => undefined),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/pending',
      name: 'draft.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '{malformed-json',
      md5Checksum: 'local-checksum',
    })

    await store.sync('local://file/pending')

    const record = await store.getFileRecord('local://file/pending')
    expect(record?.remoteId).toBe(remoteUri)
    expect(record?.parentRemoteIdWhenCreated).toBeUndefined()
    expect(record?.lastRemoteChecksum).toBe('local-saved')
    expect(driveStore.create).toHaveBeenCalledTimes(1)
    expect(driveStore.saveContent).toHaveBeenCalledWith(
      remoteUri,
      '{malformed-json',
      'application/json'
    )
  })

  it('creates pending Excalidraw files with raw content and MIME type', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const content = createInitialExcalidrawDocumentJson()
    const driveStore = {
      create: vi.fn(),
      createContent: vi.fn(async () => ({
        uri: remoteUri,
        name: 'diagram.excalidraw',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri,
        mimeType: EXCALIDRAW_MIME_TYPE,
        parents: [parentRemoteUri],
      })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'remote-created',
        headRevisionId: 'revision-1',
      })),
      getMetadata: vi.fn(),
      saveContent: vi.fn(async () => undefined),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Drive',
      remoteId: parentRemoteUri,
      children: [],
      lastSynced: '',
    })

    const item = await store.createContent(
      'local://folder/drive',
      'diagram.excalidraw',
      content,
      EXCALIDRAW_MIME_TYPE
    )
    await store.sync(item.uri)

    expect(driveStore.create).not.toHaveBeenCalled()
    expect(driveStore.createContent).toHaveBeenCalledWith(
      parentRemoteUri,
      'diagram.excalidraw',
      content,
      EXCALIDRAW_MIME_TYPE,
      { createOperationId: expect.any(String) }
    )
    await expect(store.getFileRecord(item.uri)).resolves.toMatchObject({
      remoteId: remoteUri,
      mimeType: EXCALIDRAW_MIME_TYPE,
      doc: content,
      lastRemoteChecksum: 'remote-created',
    })
  })

  it('saves Drive-backed Excalidraw files as raw content without notebook loading', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const content = createInitialExcalidrawDocumentJson()
    const driveStore = {
      getVersionMetadata: vi
        .fn()
        .mockResolvedValueOnce({
          md5Checksum: 'remote-before-save',
          headRevisionId: 'revision-1',
        })
        .mockResolvedValueOnce({
          md5Checksum: 'remote-after-save',
          headRevisionId: 'revision-2',
        }),
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'diagram.excalidraw',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri,
        mimeType: EXCALIDRAW_MIME_TYPE,
        parents: [],
      })),
      load: vi.fn(),
      saveContent: vi.fn(async () => undefined),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/excalidraw',
      name: 'diagram.excalidraw',
      mimeType: EXCALIDRAW_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.saveContent(
      'local://file/excalidraw',
      content,
      EXCALIDRAW_MIME_TYPE
    )
    await store.sync('local://file/excalidraw')

    expect(driveStore.load).not.toHaveBeenCalled()
    expect(driveStore.saveContent).toHaveBeenCalledWith(
      remoteUri,
      content,
      EXCALIDRAW_MIME_TYPE
    )
    await expect(
      store.getFileRecord('local://file/excalidraw')
    ).resolves.toMatchObject({
      doc: content,
      mimeType: EXCALIDRAW_MIME_TYPE,
      lastRemoteChecksum: 'remote-after-save',
    })
  })

  it('preserves a protected file resource key through the real Drive sync path', async () => {
    setGoogleDriveBaseUrl('https://drive.example.test')
    const remoteUri =
      'https://drive.google.com/file/d/file123/view?resourcekey=file-key'
    const content = createInitialExcalidrawDocumentJson()
    let versionRequests = 0
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = new URL(String(input))
        expect(url.searchParams.get('resourceKey')).toBe('file-key')

        if (init?.method === 'GET') {
          const fields = url.searchParams.get('fields') ?? ''
          if (fields.includes('md5Checksum')) {
            versionRequests += 1
            return new Response(
              JSON.stringify({
                id: 'file123',
                name: 'diagram.excalidraw',
                mimeType: EXCALIDRAW_MIME_TYPE,
                md5Checksum:
                  versionRequests === 1
                    ? 'remote-before-save'
                    : 'remote-after-save',
                headRevisionId: `revision-${versionRequests}`,
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }
            )
          }
          return new Response(
            JSON.stringify({
              id: 'file123',
              name: 'diagram.excalidraw',
              mimeType: EXCALIDRAW_MIME_TYPE,
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          )
        }

        expect(init?.method).toBe('PATCH')
        if (url.pathname === '/drive/v3/files/file123') {
          return new Response(
            JSON.stringify({
              id: 'file123',
              name: 'diagram.excalidraw',
              mimeType: EXCALIDRAW_MIME_TYPE,
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          )
        }
        expect(url.pathname).toBe('/upload/drive/v3/files/file123')
        expect(init?.body).toBe(content)
        return new Response('', { status: 200 })
      })

    try {
      const store = createTestStore(
        new DriveNotebookStore(async () => 'access-token')
      )
      await store.files.put({
        id: 'local://file/protected-excalidraw',
        name: 'diagram.excalidraw',
        mimeType: EXCALIDRAW_MIME_TYPE,
        remoteId: remoteUri,
        lastRemoteChecksum: 'remote-before-save',
        lastSynced: '',
        doc: content,
        md5Checksum: '',
      })

      await store.sync('local://file/protected-excalidraw')

      expect(fetchMock).toHaveBeenCalledTimes(5)
      await expect(
        store.getFileRecord('local://file/protected-excalidraw')
      ).resolves.toMatchObject({
        remoteId: remoteUri,
        lastRemoteChecksum: 'remote-after-save',
      })
    } finally {
      fetchMock.mockRestore()
      clearGoogleDriveRuntime()
    }
  })

  it('hydrates raw Excalidraw content from Drive into the local mirror', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const content = createInitialExcalidrawDocumentJson()
    const driveStore = {
      loadContent: vi.fn(async () => content),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'remote-content',
        headRevisionId: 'revision-1',
      })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/excalidraw',
      name: 'diagram.excalidraw',
      mimeType: EXCALIDRAW_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(store.loadContent('local://file/excalidraw')).resolves.toBe(
      content
    )
    expect(driveStore.loadContent).toHaveBeenCalledWith(remoteUri)
    await expect(
      store.getFileRecord('local://file/excalidraw')
    ).resolves.toMatchObject({
      doc: content,
      lastRemoteChecksum: 'remote-content',
    })
  })

  it('serializes overlapping sync calls for the same pending Drive file', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    let releaseCreate!: () => void
    let createStarted!: () => void
    const createStartedPromise = new Promise<void>((resolve) => {
      createStarted = resolve
    })
    const releaseCreatePromise = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const driveStore = {
      create: vi.fn(async () => {
        createStarted()
        await releaseCreatePromise
        return {
          uri: remoteUri,
          name: 'draft.json',
          type: NotebookStoreItemType.File,
          children: [],
          parents: [parentRemoteUri],
        }
      }),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'checksum-1',
        headRevisionId: 'revision-1',
      })),
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'draft.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      save: vi.fn(async () => ({ conflicted: false })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/pending',
      name: 'draft.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    const firstSync = store.sync('local://file/pending')
    await createStartedPromise
    const secondSync = store.sync('local://file/pending')
    releaseCreate()
    await Promise.all([firstSync, secondSync])

    const record = await store.getFileRecord('local://file/pending')
    expect(record?.remoteId).toBe(remoteUri)
    expect(record?.parentRemoteIdWhenCreated).toBeUndefined()
    expect(driveStore.create).toHaveBeenCalledTimes(1)
  })

  it('serializes pending creates across independent storage instances', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const files = createMockTable<LocalFileRecord>()
    const driveSyncCoordinator = createTestDriveSyncCoordinator()
    let releaseCreate!: () => void
    let createStarted!: () => void
    const createStartedPromise = new Promise<void>((resolve) => {
      createStarted = resolve
    })
    const releaseCreatePromise = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const driveStore = {
      findByCreateOperation: vi.fn(async () => null),
      create: vi.fn(async () => {
        createStarted()
        await releaseCreatePromise
        return {
          uri: remoteUri,
          name: 'draft.json',
          type: NotebookStoreItemType.File,
          children: [],
          parents: [parentRemoteUri],
        }
      }),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'checksum-1',
        headRevisionId: 'revision-1',
      })),
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'draft.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      save: vi.fn(async () => ({ conflicted: false })),
    }
    const firstStore = createTestStore(driveStore, {
      files,
      driveSyncCoordinator,
    })
    const secondStore = createTestStore(driveStore, {
      files,
      driveSyncCoordinator,
    })
    await files.put({
      id: 'local://file/pending',
      name: 'draft.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      driveCreateOperationId: 'create-operation-1',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    const firstSync = firstStore.sync('local://file/pending')
    await createStartedPromise
    const secondSync = secondStore.sync('local://file/pending')
    releaseCreate()
    await Promise.all([firstSync, secondSync])

    expect(driveStore.create).toHaveBeenCalledTimes(1)
    expect(driveStore.findByCreateOperation).toHaveBeenCalledTimes(1)
    await expect(files.get('local://file/pending')).resolves.toMatchObject({
      remoteId: remoteUri,
      parentRemoteIdWhenCreated: undefined,
      driveCreateOperationId: 'create-operation-1',
    })
  })

  it('adopts a Drive file after a crash before recording its remote id', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const operationId = 'create-operation-1'
    const files = createMockTable<LocalFileRecord>()
    const driveSyncCoordinator = createTestDriveSyncCoordinator()
    const createdFile = {
      uri: remoteUri,
      name: 'draft.json',
      type: NotebookStoreItemType.File,
      children: [],
      parents: [parentRemoteUri],
    }
    let wasCreated = false
    const driveStore = {
      findByCreateOperation: vi.fn(async () =>
        wasCreated ? createdFile : null
      ),
      create: vi.fn(async () => {
        wasCreated = true
        return createdFile
      }),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'checksum-1',
        headRevisionId: 'revision-1',
      })),
      getMetadata: vi.fn(async () => ({
        ...createdFile,
        uri: remoteUri,
      })),
      save: vi.fn(async () => ({ conflicted: false })),
    }
    const firstStore = createTestStore(driveStore, {
      files,
      driveSyncCoordinator,
    })
    await files.put({
      id: 'local://file/pending',
      name: 'draft.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      driveCreateOperationId: operationId,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    const update = files.update
    let failRemoteIdWrite = true
    files.update = vi.fn(async (id, changes) => {
      if (failRemoteIdWrite && changes.remoteId === remoteUri) {
        failRemoteIdWrite = false
        throw new Error('simulated tab crash')
      }
      return update(id, changes)
    })

    await expect(firstStore.sync('local://file/pending')).rejects.toThrow(
      'simulated tab crash'
    )

    const restartedStore = createTestStore(driveStore, {
      files,
      driveSyncCoordinator,
    })
    await restartedStore.sync('local://file/pending')

    expect(driveStore.create).toHaveBeenCalledTimes(1)
    expect(driveStore.findByCreateOperation).toHaveBeenCalledTimes(2)
    await expect(files.get('local://file/pending')).resolves.toMatchObject({
      remoteId: remoteUri,
      parentRemoteIdWhenCreated: undefined,
      driveCreateOperationId: operationId,
    })
  })
})

describe('LocalNotebooks ipynb conversion', () => {
  it('recovers a Drive IPYNB containing Runme JSON instead of showing an empty notebook', async () => {
    const localUri = 'local://file/recover-ipynb'
    const remoteUri = 'https://drive.google.com/file/d/recover123/view'
    const source = create(parser_pb.NotebookSchema, {
      metadata: { 'runme.dev/ipynb': 'true' },
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'title',
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: '# Still here',
        }),
      ],
    })
    const malformedIpynb = encodeRunmeNotebook(source)
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'codex_instructions.ipynb',
        type: NotebookStoreItemType.File,
        children: [],
        mimeType: IPYNB_MIME_TYPE,
        parents: [],
      })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'malformed-checksum',
        headRevisionId: 'malformed-revision',
      })),
      loadContent: vi.fn(async () => malformedIpynb),
    }
    const shadowStorage = new MemoryIpynbShadowStorage()
    const store = createTestStore(driveStore, {
      ipynbShadowStorage: shadowStorage,
    })
    await store.files.put({
      id: localUri,
      name: 'codex_instructions.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })
    vi.spyOn(appLogger, 'warn').mockImplementation(() => null as never)

    const loaded = await store.load(localUri)

    expect(loaded.cells).toHaveLength(1)
    expect(loaded.cells[0]).toMatchObject({
      refId: 'title',
      kind: parser_pb.CellKind.MARKUP,
      value: '# Still here',
    })
    const preservation = (await store.getFileRecord(localUri))
      ?.ipynbPreservation
    expect(preservation).toBeDefined()
    const repaired = JSON.parse(
      await shadowStorage.read(preservation!.shadowRef)
    )
    expect(repaired).toMatchObject({ nbformat: 4, nbformat_minor: 5 })
    expect(repaired.cells).toHaveLength(1)
  })

  it('migrates cached kind-prefixed identities through the preservation map', async () => {
    const shadowStorage = new MemoryIpynbShadowStorage()
    const shadowText = JSON.stringify({
      cells: [
        {
          cell_type: 'markdown',
          id: 'intro',
          metadata: {},
          source: '# Intro',
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    })
    const shadowRef = await shadowStorage.write(
      'local://file/cached-ipynb',
      shadowText
    )
    const store = createTestStore({}, { ipynbShadowStorage: shadowStorage })
    const cached = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'markup_intro',
          kind: parser_pb.CellKind.MARKUP,
          value: '# Intro',
        }),
      ],
    })
    await store.files.put({
      id: 'local://file/cached-ipynb',
      name: 'cached.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: 'local://file/cached-ipynb',
      lastRemoteChecksum: '',
      lastSynced: new Date().toISOString(),
      doc: toJsonString(
        parser_pb.NotebookSchema,
        cached,
        NOTEBOOK_JSON_WRITE_OPTIONS
      ),
      md5Checksum: '',
      ipynbPreservation: {
        upstreamFingerprint: md5(shadowText),
        shadowRef,
        jupyterIdByRunmeRefId: { markup_intro: 'intro' },
        baselineCellHashes: {},
        baselineOutputHashes: {},
      },
    })

    const loaded = await store.load('local://file/cached-ipynb')

    expect(loaded.cells[0]?.refId).toBe('intro')
  })

  it('keeps browser-local ipynb shadows current and accepts raw ipynb updates', async () => {
    const store = createTestStore({})
    await store.folders.put({
      id: 'local://folder/local',
      name: 'Local Notebooks',
      remoteId: 'local://folder/local',
      children: [],
      lastSynced: '',
    })
    const item = await store.create(
      'local://folder/local',
      'browser-smoke.ipynb'
    )
    const notebook = await store.load(item.uri)
    notebook.cells.push(
      create(parser_pb.CellSchema, {
        kind: parser_pb.CellKind.CODE,
        languageId: 'javascript',
        value: 'console.log("from Runme")',
        metadata: { 'runme.dev/runnerName': 'appkernel-js' },
      })
    )

    await store.save(item.uri, notebook)
    await store.sync(item.uri)

    const raw = JSON.parse(await store.loadContent(item.uri))
    expect(raw).toMatchObject({
      nbformat: 4,
      cells: [
        {
          cell_type: 'code',
          source: 'console.log("from Runme")',
        },
      ],
    })
    expect(raw.cells[0].metadata.runme.cell.metadata).toMatchObject({
      'runme.dev/runnerName': 'appkernel-js',
    })

    raw.cells[0].source = 'console.log("from Jupyter")'
    await store.saveContent(
      item.uri,
      `${JSON.stringify(raw, null, 2)}\n`,
      IPYNB_MIME_TYPE
    )
    await expect(store.load(item.uri)).resolves.toMatchObject({
      cells: [
        expect.objectContaining({
          value: 'console.log("from Jupyter")',
          languageId: 'javascript',
        }),
      ],
    })
  })

  it('loads and saves ipynb while preserving Jupyter-only fields in OPFS', async () => {
    const localUri = 'local://file/ipynb'
    const remoteUri = 'https://drive.google.com/file/d/ipynb123/view'
    const source = {
      cells: [
        {
          cell_type: 'code',
          id: 'code-cell',
          metadata: { trusted: true, vendor: { folded: false } },
          execution_count: null,
          source: 'print("before")\n',
          outputs: [],
          attachments: { unexpected_but_preserved: true },
        },
      ],
      metadata: {
        kernelspec: { name: 'python3', language: 'python' },
        colab: { provenance: ['keep-me'] },
      },
      nbformat: 4,
      nbformat_minor: 5,
    }
    const sourceText = `${JSON.stringify(source, null, 2)}\n`
    let savedText = ''
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'shared.ipynb',
        type: NotebookStoreItemType.File,
        children: [],
        mimeType: IPYNB_MIME_TYPE,
        parents: [],
      })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: savedText ? 'remote-2' : 'remote-1',
        headRevisionId: savedText ? 'revision-2' : 'revision-1',
      })),
      loadContent: vi.fn(async () => sourceText),
      saveContent: vi.fn(
        async (_uri: string, content: string, _mimeType: string) => {
          savedText = content
        }
      ),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: localUri,
      name: 'shared.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.sync(localUri)
    const notebook = await store.load(localUri)
    expect(notebook.cells[0]?.value).toBe('print("before")\n')
    expect(
      (await store.getFileRecord(localUri))?.ipynbPreservation?.shadowRef
    ).toEqual(expect.objectContaining({ storage: 'opfs' }))

    notebook.cells[0]!.value = 'print("after")\n'
    await store.save(localUri, notebook)
    await store.sync(localUri)

    expect(driveStore.saveContent).toHaveBeenCalledWith(
      remoteUri,
      expect.any(String),
      IPYNB_MIME_TYPE
    )
    const saved = JSON.parse(savedText)
    expect(saved.cells[0].source).toBe('print("after")\n')
    expect(saved.cells[0].metadata).toMatchObject(source.cells[0].metadata)
    expect(saved.cells[0].attachments).toEqual(source.cells[0].attachments)
    expect(saved.metadata).toMatchObject(source.metadata)
    await expect(store.getFileRecord(localUri)).resolves.toMatchObject({
      lastRemoteChecksum: 'remote-2',
      lastUpstreamVersion: {
        checksum: 'remote-2',
        revisionId: 'revision-2',
      },
    })
  })

  it('accepts remote-only Drive ipynb edits without a false conflict', async () => {
    const localUri = 'local://file/ipynb'
    const remoteUri = 'https://drive.google.com/file/d/ipynb123/view'
    const makeSource = (value: string) =>
      `${JSON.stringify({
        cells: [
          {
            cell_type: 'code',
            id: 'code-cell',
            metadata: { vendor: { folded: false } },
            execution_count: null,
            source: value,
            outputs: [],
          },
        ],
        metadata: { kernelspec: { name: 'python3', language: 'python' } },
        nbformat: 4,
        nbformat_minor: 5,
      })}\n`
    let remoteText = makeSource('print("before")\n')
    let remoteChecksum = 'remote-1'
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'shared.ipynb',
        type: NotebookStoreItemType.File,
        children: [],
        mimeType: IPYNB_MIME_TYPE,
        parents: [],
      })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: remoteChecksum,
        headRevisionId: `${remoteChecksum}-revision`,
      })),
      loadContent: vi.fn(async () => remoteText),
    }
    const shadowStorage = new MemoryIpynbShadowStorage()
    const store = createTestStore(driveStore, {
      ipynbShadowStorage: shadowStorage,
    })
    await store.files.put({
      id: localUri,
      name: 'shared.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.sync(localUri)
    const firstShadow = (await store.getFileRecord(localUri))!
      .ipynbPreservation!.shadowRef

    remoteText = makeSource('print("after")\n')
    remoteChecksum = 'remote-2'
    await store.sync(localUri)

    await expect(store.load(localUri)).resolves.toMatchObject({
      cells: [expect.objectContaining({ value: 'print("after")\n' })],
    })
    const record = await store.getFileRecord(localUri)
    expect(record?.conflict).toBeUndefined()
    expect(record).toMatchObject({
      lastRemoteChecksum: 'remote-2',
      ipynbPreservation: {
        upstreamFingerprint: 'remote-2',
        baselineNotebookChecksum: expect.any(String),
      },
    })
    await expect(store.getSyncState(localUri)).resolves.toMatchObject({
      status: 'synced',
    })
    await expect(shadowStorage.read(firstShadow)).rejects.toThrow(
      'IPYNB shadow not found'
    )
  })

  it('loads uncached Drive ipynb bytes before creating a shadow', async () => {
    const localUri = 'local://file/ipynb'
    const remoteUri = 'https://drive.google.com/file/d/ipynb123/view'
    const sourceText = `${JSON.stringify({
      cells: [
        {
          cell_type: 'markdown',
          id: 'intro',
          metadata: { vendor: { folded: true } },
          source: '# From Drive',
        },
      ],
      metadata: { colab: { provenance: ['drive'] } },
      nbformat: 4,
      nbformat_minor: 5,
    })}\n`
    const driveStore = {
      loadContent: vi.fn(async () => sourceText),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'remote-checksum',
        headRevisionId: 'remote-revision',
      })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: localUri,
      name: 'shared.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(store.loadContent(localUri)).resolves.toBe(sourceText)
    expect(driveStore.loadContent).toHaveBeenCalledWith(remoteUri)
    await expect(store.load(localUri)).resolves.toMatchObject({
      cells: [expect.objectContaining({ value: '# From Drive' })],
    })
    await expect(store.getFileRecord(localUri)).resolves.toMatchObject({
      lastRemoteChecksum: 'remote-checksum',
      lastUpstreamVersion: {
        checksum: 'remote-checksum',
        revisionId: 'remote-revision',
      },
      ipynbPreservation: {
        upstreamFingerprint: 'remote-checksum',
        baselineNotebookChecksum: expect.any(String),
      },
    })
  })

  it('keeps both versions and reports a conflict for divergent filesystem JSON', async () => {
    const store = createTestStore({})
    const local = notebookJson('browser')
    const disk = create(parser_pb.NotebookSchema, { metadata: { edited: 'on disk' } })
    const filesystem = { load: vi.fn(async () => disk), save: vi.fn() }
    store.setFilesystemStore(filesystem as never)
    const uri = 'local://file/conflict-json'
    await store.files.put({
      id: uri, name: 'conflict.json', remoteId: 'fs://workspace/test/file/conflict.json',
      lastRemoteChecksum: md5(notebookJson('baseline')), md5Checksum: md5(local),
      lastSynced: '', doc: local,
    })
    await expect(store.sync(uri)).rejects.toThrow('Both the browser copy and the filesystem notebook changed')
    expect((await store.getSyncState(uri)).status).toBe('error')
    expect(await store.loadContent(uri)).toEqual(local)
    expect(filesystem.save).not.toHaveBeenCalled()
    store.stopSyncQueue()
  })

  it('merges filesystem ipynb changes from the freshly read shadow', async () => {
    const localUri = 'local://file/ipynb'
    const remoteUri = 'fs://workspace/test/file/notebook.ipynb'
    const makeSource = (provenance: string) =>
      `${JSON.stringify({
        cells: [
          {
            cell_type: 'code',
            id: 'code-cell',
            metadata: { vendor: { folded: false } },
            execution_count: null,
            source: 'print("same model")\n',
            outputs: [],
          },
        ],
        metadata: { colab: { provenance: [provenance] } },
        nbformat: 4,
        nbformat_minor: 5,
      })}\n`
    let filesystemText = makeSource('original')
    const filesystemStore = {
      loadContent: vi.fn(async () => filesystemText),
      saveContent: vi.fn(async (_uri: string, content: string) => {
        filesystemText = content
      }),
    }
    const store = createTestStore({})
    store.setFilesystemStore(filesystemStore as never)
    await store.files.put({
      id: localUri,
      name: 'notebook.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await store.sync(localUri)
    filesystemText = makeSource('external-update')
    await store.sync(localUri)

    expect(filesystemStore.saveContent).not.toHaveBeenCalled()
    expect(JSON.parse(await store.loadContent(localUri)).metadata.colab.provenance).toEqual([
      'external-update',
    ])
    expect(JSON.parse(filesystemText).metadata.colab.provenance).toEqual([
      'external-update',
    ])
  })

  it('rejects renaming a notebook across formats', async () => {
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/ipynb',
      name: 'shared.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: 'local://file/ipynb',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(
      store.rename('local://file/ipynb', 'shared.json')
    ).rejects.toThrow('Changing notebook formats by rename')
  })
})

describe('LocalNotebooks legacy notebook conversion', () => {
  it('creates a local .runme sibling without modifying the source', async () => {
    const store = createTestStore({})
    const sourceUri = 'local://file/source-json'
    const sourceDoc = notebookJson('echo source')
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'migration.plan.json',
      remoteId: sourceUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      LOCAL_FOLDER_URI
    )

    expect(result.name).toBe('migration.plan.runme')
    expect((await store.getFileRecord(sourceUri))?.doc).toBe(sourceDoc)
    const converted = await store.load(result.uri)
    expect(converted.cells[0]?.value).toBe('echo source')
    expect(
      converted.metadata[RunmeMetadataKey.OriginalGoogleDriveID]
    ).toBeUndefined()
  })

  it('rejects a repeated conversion in the browser-local folder', async () => {
    const store = createTestStore({})
    const sourceUri = 'local://file/repeated-local-source'
    const sourceDoc = notebookJson('echo local once')
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'repeated.json',
      remoteId: sourceUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })

    const first = await store.convertLegacyNotebookToRunme(
      sourceUri,
      LOCAL_FOLDER_URI
    )

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, LOCAL_FOLDER_URI)
    ).rejects.toThrow(
      'A file named "repeated.runme" already exists in this folder.'
    )
    expect(first.name).toBe('repeated.runme')
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('serializes concurrent local conversions that derive the same target name', async () => {
    const store = createTestStore({})
    const jsonSourceUri = 'local://file/concurrent-local-json'
    const ipynbSourceUri = 'local://file/concurrent-local-ipynb'
    const sourceDoc = notebookJson('echo concurrent local')
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [jsonSourceUri, ipynbSourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: jsonSourceUri,
      name: 'report.json',
      remoteId: jsonSourceUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: ipynbSourceUri,
      name: 'report.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: ipynbSourceUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })

    const results = await Promise.allSettled([
      store.convertLegacyNotebookToRunme(jsonSourceUri, LOCAL_FOLDER_URI),
      store.convertLegacyNotebookToRunme(ipynbSourceUri, LOCAL_FOLDER_URI),
    ])

    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1)
    expect(
      results.filter((result) => result.status === 'rejected')
    ).toHaveLength(1)
    const files = await store.files.toArray()
    expect(files.filter((file) => file.name === 'report.runme')).toHaveLength(1)
    expect(files).toHaveLength(3)
  })

  it('rejects a malformed local source instead of creating an empty notebook', async () => {
    const store = createTestStore({})
    const sourceUri = 'local://file/malformed-json'
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'malformed.json',
      remoteId: sourceUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '{not valid json',
      md5Checksum: md5('{not valid json'),
    })

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, LOCAL_FOLDER_URI)
    ).rejects.toThrow()
    await expect(store.files.toArray()).resolves.toHaveLength(1)
  })

  it('strictly validates raw Drive JSON before normal synchronization', async () => {
    const sourceUri = 'local://file/unrelated-drive-json'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/unrelated-drive-json/view'
    const parentUri = 'local://folder/unrelated-drive-json'
    const rawSource = '{"unrelated":"document"}'
    const driveStore = {
      getMetadata: vi.fn(async () => ({ name: 'unrelated.json' })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: md5(rawSource),
      })),
      load: vi.fn(async () => create(parser_pb.NotebookSchema, { cells: [] })),
      loadContent: vi.fn(async () => rawSource),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: parentUri,
      name: 'Drive folder',
      remoteId: 'https://drive.google.com/drive/folders/unrelated-drive-json',
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'unrelated.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    ).rejects.toThrow('Legacy .json file is not a Runme notebook')
    expect(driveStore.load).not.toHaveBeenCalled()
    expect(driveStore.loadContent).toHaveBeenCalledWith(sourceRemoteUri)
    await expect(store.files.toArray()).resolves.toHaveLength(1)
  })

  it('rejects a conflicted Drive IPYNB instead of converting its stale shadow', async () => {
    const sourceUri = 'local://file/conflicted-ipynb'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/conflicted-ipynb/view'
    const parentUri = 'local://folder/conflicted-ipynb'
    const shadowStorage = new MemoryIpynbShadowStorage()
    const staleNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'cell-1',
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: 'echo stale shadow',
        }),
      ],
    })
    const staleIpynb = encodeIpynbNotebook(staleNotebook)
    const shadowRef = await shadowStorage.write(sourceUri, staleIpynb.text)
    const localDoc = notebookJson('echo unsynced local edit')
    const store = createTestStore({}, { ipynbShadowStorage: shadowStorage })
    await store.folders.put({
      id: parentUri,
      name: 'Conflicted Drive folder',
      remoteId: 'https://drive.google.com/drive/folders/conflicted-ipynb',
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'conflicted.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(staleIpynb.text),
      lastSynced: new Date().toISOString(),
      conflict: {
        detectedAt: new Date().toISOString(),
        upstreamChecksum: 'upstream-conflict-checksum',
        localChecksumAtDetection: md5(localDoc),
      },
      doc: localDoc,
      md5Checksum: md5(localDoc),
      ipynbPreservation: {
        upstreamFingerprint: md5(staleIpynb.text),
        shadowRef,
        ...staleIpynb.state,
      },
    })

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    ).rejects.toThrow('Resolve the sync conflict before converting')
    await expect(store.files.toArray()).resolves.toHaveLength(1)
  })

  it('records the original Drive file ID and waits for the new file sync', async () => {
    const sourceUri = 'local://file/source-drive'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-id/view'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/converted-drive-id/view'
    const parentUri = 'local://folder/drive'
    const sourceDoc = notebookJson('echo drive')
    const store = createTestStore({
      loadContent: vi.fn(async () => sourceDoc),
    })
    await store.folders.put({
      id: parentUri,
      name: 'Drive',
      remoteId: 'https://drive.google.com/drive/folders/drive-root',
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    const syncFile = vi
      .spyOn(
        store as unknown as { syncFile(uri: string): Promise<void> },
        'syncFile'
      )
      .mockImplementation(async (uri: string) => {
        if (uri !== sourceUri) {
          await store.files.update(uri, { remoteId: destinationRemoteUri })
        }
      })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result).toMatchObject({
      name: 'source.runme',
      remoteUri: destinationRemoteUri,
    })
    expect(syncFile).toHaveBeenCalledWith(sourceUri)
    expect(syncFile).toHaveBeenCalledWith(result.uri)
    const converted = await store.load(result.uri)
    expect(converted.metadata).toMatchObject({
      [RunmeMetadataKey.OriginalGoogleDriveID]: 'original-drive-id',
    })
  })

  it('reconstructs conversion retry state from embedded Drive provenance', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/fresh-profile-source'
    const conversionUri = 'local://file/fresh-profile-conversion'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/fresh-profile-source-id/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/fresh-profile-conversion-id/view'
    const parentUri = 'local://folder/fresh-profile'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/fresh-profile'
    const sourceDoc = notebookJson('echo fresh profile')
    const conversion = await convertLegacyNotebookFileToRunme(
      notebookJson('echo target-only edit'),
      'source.json',
      { originalGoogleDriveId: 'fresh-profile-source-id' }
    )
    const store = createTestStore(
      {
        loadContent: vi.fn(async (remoteUri: string) =>
          remoteUri === conversionRemoteUri ? conversion.content : sourceDoc
        ),
      },
      { operationLogStorage }
    )
    await store.folders.put({
      id: parentUri,
      name: 'Fresh profile Drive folder',
      remoteId: parentRemoteUri,
      children: [sourceUri, conversionUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: conversionRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
      // A fresh profile mirrors the Drive document without the IndexedDB-only
      // retry marker written by the profile that originally converted it.
      legacyConversionAttempt: undefined,
    })
    vi.spyOn(
      store as unknown as { syncFile(uri: string): Promise<void> },
      'syncFile'
    ).mockImplementation(async (uri: string) => {
      if (uri !== conversionUri) return
      const snapshot = await operationLogStorage.initialize(
        conversionUri,
        conversion.content
      )
      await store.files.update(conversionUri, {
        lastRemoteChecksum: snapshot.checksum,
        lastSynced: new Date().toISOString(),
        md5Checksum: snapshot.checksum,
        operationLogRef: snapshot.ref,
      })
    })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result.uri).toBe(conversionUri)
    expect((await store.load(conversionUri)).cells[0]?.value).toBe(
      'echo target-only edit'
    )
    await expect(store.getFileRecord(conversionUri)).resolves.toMatchObject({
      legacyConversionAttempt: {
        originalGoogleDriveId: 'fresh-profile-source-id',
        sourceChecksum: md5(sourceDoc),
        completedAt: expect.any(String),
      },
    })
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('propagates a fresh-profile provenance read failure without creating a duplicate', async () => {
    const sourceUri = 'local://file/provenance-read-source'
    const conversionUri = 'local://file/provenance-read-conversion'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/provenance-read-source-id/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/provenance-read-conversion-id/view'
    const parentUri = 'local://folder/provenance-read'
    const sourceDoc = notebookJson('echo provenance read')
    const driveStore = {
      loadContent: vi.fn(async (remoteUri: string) => {
        if (remoteUri === conversionRemoteUri) {
          throw new Error('temporary Drive read failure')
        }
        return sourceDoc
      }),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: parentUri,
      name: 'Provenance read Drive folder',
      remoteId: 'https://drive.google.com/drive/folders/provenance-read',
      children: [sourceUri, conversionUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: conversionRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })
    vi.spyOn(
      store as unknown as { syncFile(uri: string): Promise<void> },
      'syncFile'
    ).mockResolvedValue()

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    ).rejects.toThrow('temporary Drive read failure')

    expect(
      (await store.getFileRecord(conversionUri))?.legacyConversionAttempt
    ).toBeUndefined()
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('reuses an unfinished reconstructed conversion after target sync fails', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/recovered-retry-source'
    const conversionUri = 'local://file/recovered-retry-conversion'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/recovered-retry-source-id/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/recovered-retry-conversion-id/view'
    const parentUri = 'local://folder/recovered-retry'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/recovered-retry'
    const sourceDoc = notebookJson('echo recovered retry')
    const conversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'recovered-retry-source-id' }
    )
    const conversionSnapshot = await operationLogStorage.initialize(
      conversionUri,
      conversion.content
    )
    const store = createTestStore(
      { loadContent: vi.fn(async () => sourceDoc) },
      { operationLogStorage }
    )
    await store.folders.put({
      id: parentUri,
      name: 'Recovered retry Drive folder',
      remoteId: parentRemoteUri,
      children: [sourceUri, conversionUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: conversionRemoteUri,
      lastRemoteChecksum: conversionSnapshot.checksum,
      lastSynced: new Date().toISOString(),
      doc: '',
      md5Checksum: conversionSnapshot.checksum,
      operationLogRef: conversionSnapshot.ref,
    })
    let targetSyncCalls = 0
    vi.spyOn(
      store as unknown as { syncFile(uri: string): Promise<void> },
      'syncFile'
    ).mockImplementation(async (uri: string) => {
      if (uri !== conversionUri) return
      targetSyncCalls += 1
      if (targetSyncCalls === 1) {
        throw new Error('temporary target sync failure')
      }
    })

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    ).rejects.toThrow('temporary target sync failure')
    await expect(store.getFileRecord(conversionUri)).resolves.toMatchObject({
      legacyConversionAttempt: {
        originalGoogleDriveId: 'recovered-retry-source-id',
        sourceChecksum: md5(sourceDoc),
        completedAt: undefined,
      },
    })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result.uri).toBe(conversionUri)
    expect(targetSyncCalls).toBe(2)
    await expect(store.getFileRecord(conversionUri)).resolves.toMatchObject({
      legacyConversionAttempt: {
        originalGoogleDriveId: 'recovered-retry-source-id',
        sourceChecksum: md5(sourceDoc),
        completedAt: expect.any(String),
      },
    })
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('reattaches a fresh Drive conversion after provisional membership expires', async () => {
    const sourceUri = 'local://file/source-drive-listing-race'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-listing-race/view'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/converted-drive-listing-race/view'
    const parentUri = 'local://folder/drive-listing-race'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/drive-listing-race'
    const sourceDoc = notebookJson('echo listing race')
    const store = createTestStore({
      loadContent: vi.fn(async () => sourceDoc),
      list: vi.fn(async () => []),
      getMetadata: vi.fn(async () => ({
        uri: destinationRemoteUri,
        name: 'source.runme',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
    })
    await store.folders.put({
      id: parentUri,
      name: 'Drive',
      remoteId: parentRemoteUri,
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })

    let notifyTargetSync!: () => void
    const targetSyncStarted = new Promise<void>((resolve) => {
      notifyTargetSync = resolve
    })
    let releaseTargetSync!: () => void
    const targetSyncReleased = new Promise<void>((resolve) => {
      releaseTargetSync = resolve
    })
    let targetSyncCalls = 0
    vi.spyOn(store, 'syncFile').mockImplementation(async (uri: string) => {
      if (uri === sourceUri) return
      targetSyncCalls += 1
      expect(
        (await store.folders.get(parentUri))?.provisionalChildren
      ).toContain(uri)
      await store.files.update(uri, { remoteId: destinationRemoteUri })
      await store.updateFolder(parentRemoteUri, 'Drive')
      notifyTargetSync()
      await targetSyncReleased
    })

    const first = store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    await targetSyncStarted
    // Simulate a sync lasting beyond the provisional-child TTL without a
    // folder refresh. The post-sync attachment must renew this timestamp.
    await store.folders.update(parentUri, {
      provisionalChildrenAttachedAt: {
        [(await store.folders.get(parentUri))!.provisionalChildren![0]]:
          Date.now() - 120_000,
      },
    })
    releaseTargetSync()
    const firstResult = await first
    await store.updateFolder(parentRemoteUri, 'Drive')
    expect((await store.folders.get(parentUri))?.children).toContain(
      firstResult.uri
    )

    const secondResult = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(secondResult.uri).toBe(firstResult.uri)
    expect(secondResult.remoteUri).toBe(destinationRemoteUri)
    expect(targetSyncCalls).toBe(2)
    await expect(store.files.toArray()).resolves.toHaveLength(2)
    await expect(store.folders.get(parentUri)).resolves.toMatchObject({
      children: [firstResult.uri],
      provisionalChildren: [firstResult.uri],
    })
  })

  it('deduplicates concurrent Drive conversions across equivalent source URLs and folder mounts', async () => {
    const firstSourceUri = 'local://file/concurrent-drive-source-1'
    const secondSourceUri = 'local://file/concurrent-drive-source-2'
    const firstSourceRemoteUri =
      'https://drive.google.com/file/d/concurrent-drive-source/view'
    const secondSourceRemoteUri =
      'https://drive.google.com/open?id=concurrent-drive-source'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/concurrent-drive-target/view'
    const firstParentUri = 'local://folder/concurrent-drive-1'
    const secondParentUri = 'local://folder/concurrent-drive-2'
    const firstParentRemoteUri =
      'https://drive.google.com/drive/folders/concurrent-drive'
    const secondParentRemoteUri =
      'https://drive.google.com/drive/folders/concurrent-drive?resourcekey=alias'
    const sourceDoc = notebookJson('echo concurrent')
    const files = createMockTable<LocalFileRecord>()
    const folders = createMockTable<LocalFolderRecord>()
    const operationLogStorage = new MemoryOperationLogStorage()
    const baseCoordinator = createTestDriveSyncCoordinator()
    let legacyLockRequests = 0
    let notifySecondLockRequest!: () => void
    const secondLockRequested = new Promise<void>((resolve) => {
      notifySecondLockRequest = resolve
    })
    const coordinator: DriveSyncCoordinator = {
      runExclusive: (key, operation) => {
        if (key === 'legacy-conversion:drive:concurrent-drive-source') {
          legacyLockRequests += 1
          if (legacyLockRequests === 2) notifySecondLockRequest()
        }
        return baseCoordinator.runExclusive(key, operation)
      },
    }
    const driveStore = {
      loadContent: vi.fn(async () => sourceDoc),
      rename: vi.fn(async (uri: string, name: string) => ({
        uri,
        name,
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri: uri,
      })),
    }
    const options = {
      files,
      folders,
      driveSyncCoordinator: coordinator,
      operationLogStorage,
    }
    const firstStore = createTestStore(driveStore, options)
    const secondStore = createTestStore(driveStore, options)
    await folders.put({
      id: firstParentUri,
      name: 'Concurrent Drive first mount',
      remoteId: firstParentRemoteUri,
      children: [firstSourceUri],
      lastSynced: '',
    })
    await folders.put({
      id: secondParentUri,
      name: 'Concurrent Drive alias mount',
      remoteId: secondParentRemoteUri,
      children: [secondSourceUri],
      lastSynced: '',
    })
    await files.put({
      id: firstSourceUri,
      name: 'source.json',
      remoteId: firstSourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await files.put({
      id: secondSourceUri,
      name: 'renamed.json',
      remoteId: secondSourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    let releaseFirstTargetSync!: () => void
    const firstTargetSyncReleased = new Promise<void>((resolve) => {
      releaseFirstTargetSync = resolve
    })
    let notifyFirstTargetSync!: () => void
    const firstTargetSyncStarted = new Promise<void>((resolve) => {
      notifyFirstTargetSync = resolve
    })
    vi.spyOn(firstStore, 'syncFile').mockImplementation(async (uri: string) => {
      if (uri === firstSourceUri || uri === secondSourceUri) return
      notifyFirstTargetSync()
      await firstTargetSyncReleased
      await files.update(uri, {
        remoteId: destinationRemoteUri,
        parentRemoteIdWhenCreated: undefined,
      })
    })
    vi.spyOn(secondStore, 'syncFile').mockImplementation(
      async (uri: string) => {
        if (uri === firstSourceUri || uri === secondSourceUri) return
        await files.update(uri, {
          remoteId: destinationRemoteUri,
          parentRemoteIdWhenCreated: undefined,
        })
      }
    )

    const first = firstStore.convertLegacyNotebookToRunme(
      firstSourceUri,
      firstParentUri
    )
    await firstTargetSyncStarted
    const second = secondStore.convertLegacyNotebookToRunme(
      secondSourceUri,
      secondParentUri
    )
    await secondLockRequested
    releaseFirstTargetSync()
    const [firstResult, secondResult] = await Promise.all([first, second])

    expect(secondResult.uri).toBe(firstResult.uri)
    expect(secondResult.name).toBe('renamed.runme')
    expect(secondResult.remoteUri).toBe(destinationRemoteUri)
    expect(driveStore.rename).toHaveBeenCalledWith(
      destinationRemoteUri,
      'renamed.runme'
    )
    await expect(files.toArray()).resolves.toHaveLength(3)
    expect((await folders.get(firstParentUri))?.children).toContain(
      firstResult.uri
    )
    expect((await folders.get(secondParentUri))?.children).toContain(
      firstResult.uri
    )
  })

  it('syncs a pending Drive source before recording its original file ID', async () => {
    const sourceUri = 'local://file/pending-source-drive'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/pending-source-drive-id/view'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/pending-source-conversion-id/view'
    const parentUri = 'local://folder/pending-source-drive'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/pending-source-drive'
    const sourceDoc = notebookJson('echo pending source')
    const store = createTestStore({
      loadContent: vi.fn(async () => sourceDoc),
    })
    await store.folders.put({
      id: parentUri,
      name: 'Pending source Drive',
      remoteId: parentRemoteUri,
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      driveCreateOperationId: 'pending-source-create-operation',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    const syncFile = vi
      .spyOn(store, 'syncFile')
      .mockImplementation(async (uri: string) => {
        if (uri === sourceUri) {
          await store.files.update(uri, {
            remoteId: sourceRemoteUri,
            parentRemoteIdWhenCreated: undefined,
          })
          return
        }
        await store.files.update(uri, { remoteId: destinationRemoteUri })
      })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(syncFile).toHaveBeenNthCalledWith(1, sourceUri)
    expect(result).toMatchObject({
      name: 'source.runme',
      remoteUri: destinationRemoteUri,
    })
    const converted = await store.load(result.uri)
    expect(converted.metadata).toMatchObject({
      [RunmeMetadataKey.OriginalGoogleDriveID]: 'pending-source-drive-id',
    })
  })

  it('keeps pending and assigned Drive source conversions under one lock', async () => {
    const sourceUri = 'local://file/transitioning-drive-source'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/transitioning-drive-source/view'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/transitioning-drive-target/view'
    const parentUri = 'local://folder/transitioning-drive'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/transitioning-drive'
    const sourceDoc = notebookJson('echo transitioning source')
    const files = createMockTable<LocalFileRecord>()
    const folders = createMockTable<LocalFolderRecord>()
    const operationLogStorage = new MemoryOperationLogStorage()
    const baseCoordinator = createTestDriveSyncCoordinator()
    let canonicalLockRequests = 0
    let notifyFirstRekeyRequested!: () => void
    const firstRekeyRequested = new Promise<void>((resolve) => {
      notifyFirstRekeyRequested = resolve
    })
    const coordinator: DriveSyncCoordinator = {
      runExclusive: (key, operation) => {
        if (key === 'legacy-conversion:drive:transitioning-drive-source') {
          canonicalLockRequests += 1
          if (canonicalLockRequests === 2) notifyFirstRekeyRequested()
        }
        return baseCoordinator.runExclusive(key, operation)
      },
    }
    const driveStore = {
      loadContent: vi.fn(async () => sourceDoc),
    }
    const options = {
      files,
      folders,
      driveSyncCoordinator: coordinator,
      operationLogStorage,
    }
    const firstStore = createTestStore(driveStore, options)
    const secondStore = createTestStore(driveStore, options)
    await folders.put({
      id: parentUri,
      name: 'Transitioning Drive source',
      remoteId: parentRemoteUri,
      children: [sourceUri],
      lastSynced: '',
    })
    await files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      driveCreateOperationId: 'transitioning-source-create-operation',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })

    let notifySourceAssigned!: () => void
    const sourceAssigned = new Promise<void>((resolve) => {
      notifySourceAssigned = resolve
    })
    let releaseFirstSourceSync!: () => void
    const firstSourceSyncReleased = new Promise<void>((resolve) => {
      releaseFirstSourceSync = resolve
    })
    vi.spyOn(firstStore, 'syncFile').mockImplementation(async (uri: string) => {
      if (uri === sourceUri) {
        await files.update(uri, {
          remoteId: sourceRemoteUri,
          parentRemoteIdWhenCreated: undefined,
        })
        notifySourceAssigned()
        await firstSourceSyncReleased
        return
      }
      await files.update(uri, { remoteId: destinationRemoteUri })
    })
    vi.spyOn(secondStore, 'syncFile').mockImplementation(
      async (uri: string) => {
        if (uri === sourceUri) return
        await files.update(uri, { remoteId: destinationRemoteUri })
      }
    )

    let notifySecondCreateStarted!: () => void
    const secondCreateStarted = new Promise<void>((resolve) => {
      notifySecondCreateStarted = resolve
    })
    let releaseSecondCreate!: () => void
    const secondCreateReleased = new Promise<void>((resolve) => {
      releaseSecondCreate = resolve
    })
    const secondCreateContent = secondStore.createContent.bind(secondStore)
    vi.spyOn(secondStore, 'createContent').mockImplementation(
      async (parent, name, content, mimeType, createOptions) => {
        notifySecondCreateStarted()
        await secondCreateReleased
        return secondCreateContent(
          parent,
          name,
          content,
          mimeType,
          createOptions
        )
      }
    )

    const first = firstStore.convertLegacyNotebookToRunme(sourceUri, parentUri)
    await sourceAssigned
    const second = secondStore.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )
    await secondCreateStarted
    releaseFirstSourceSync()
    await firstRekeyRequested
    releaseSecondCreate()
    const [firstResult, secondResult] = await Promise.all([first, second])

    expect(firstResult.uri).toBe(secondResult.uri)
    expect(firstResult.remoteUri).toBe(destinationRemoteUri)
    await expect(files.toArray()).resolves.toHaveLength(2)
  })

  it('discovers the Drive parent when one is not supplied', async () => {
    const sourceUri = 'local://file/source-drive'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-id/view'
    const remoteParentUri =
      'https://drive.google.com/drive/folders/drive-parent-id'
    const parentUri = 'local://folder/drive-parent'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/converted-drive-id/view'
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: sourceRemoteUri,
        name: 'source.ipynb',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [remoteParentUri],
      })),
      loadContent: vi.fn(async () => sourceDoc),
    }
    const store = createTestStore(driveStore)
    const sourceDoc = notebookJson('echo drive')
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    const updateFolder = vi
      .spyOn(store, 'updateFolder')
      .mockImplementation(async (remoteUri: string) => {
        expect(remoteUri).toBe(remoteParentUri)
        await store.folders.put({
          id: parentUri,
          name: 'Drive parent',
          remoteId: remoteParentUri,
          children: [sourceUri],
          lastSynced: '',
        })
        return parentUri
      })
    vi.spyOn(store, 'syncFile').mockImplementation(async (uri: string) => {
      if (uri !== sourceUri) {
        await store.files.update(uri, { remoteId: destinationRemoteUri })
      }
    })

    const result = await store.convertLegacyNotebookToRunme(sourceUri)

    expect(driveStore.getMetadata).toHaveBeenCalledWith(sourceRemoteUri)
    expect(updateFolder).toHaveBeenCalledWith(remoteParentUri)
    expect(result).toMatchObject({
      name: 'source.runme',
      remoteUri: destinationRemoteUri,
    })
  })

  it('aborts when an unfinished conversion snapshot cannot be read', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-snapshot-retry'
    const pendingUri = 'local://file/pending-drive-snapshot-retry'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-snapshot-retry/view'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/converted-drive-snapshot-retry/view'
    const parentUri = 'local://folder/drive-snapshot-retry'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/drive-snapshot-retry'
    const sourceDoc = notebookJson('echo snapshot retry')
    const store = createTestStore(
      { loadContent: vi.fn(async () => sourceDoc) },
      { operationLogStorage }
    )
    const pendingConversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-snapshot-retry' }
    )
    const pendingSnapshot = await operationLogStorage.initialize(
      pendingUri,
      pendingConversion.content
    )
    await store.folders.put({
      id: parentUri,
      name: 'Drive snapshot retry',
      remoteId: parentRemoteUri,
      children: [sourceUri, pendingUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: pendingUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: destinationRemoteUri,
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-snapshot-retry',
        sourceChecksum: md5(sourceDoc),
      },
      lastRemoteChecksum: pendingSnapshot.checksum,
      lastSynced: '',
      doc: '',
      md5Checksum: pendingSnapshot.checksum,
      operationLogRef: pendingSnapshot.ref,
    })
    const syncFile = vi.spyOn(store, 'syncFile').mockResolvedValue()
    vi.spyOn(store, 'loadOperationLogSnapshot').mockRejectedValueOnce(
      new Error('transient snapshot read failure')
    )

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    ).rejects.toThrow('transient snapshot read failure')
    expect(syncFile).not.toHaveBeenCalledWith(pendingUri)
    await expect(store.files.toArray()).resolves.toHaveLength(2)

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result.uri).toBe(pendingUri)
    expect(result.remoteUri).toBe(destinationRemoteUri)
    expect(syncFile).toHaveBeenCalledWith(pendingUri)
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('reuses a pending Drive conversion after a transient sync failure', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-retry'
    const pendingUri = 'local://file/pending-drive-retry'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-retry/view'
    const destinationRemoteUri =
      'https://drive.google.com/file/d/converted-drive-retry/view'
    const parentUri = 'local://folder/drive-retry'
    const parentRemoteUri = 'https://drive.google.com/drive/folders/drive-retry'
    const sourceDoc = notebookJson('echo retry')
    const pendingSourceDoc = notebookJson('echo before retry')
    const store = createTestStore(
      { loadContent: vi.fn(async () => sourceDoc) },
      { operationLogStorage }
    )
    const pendingConversion = await convertLegacyNotebookFileToRunme(
      pendingSourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-retry' }
    )
    const pendingSnapshot = await operationLogStorage.initialize(
      pendingUri,
      pendingConversion.content
    )
    await store.folders.put({
      id: parentUri,
      name: 'Drive retry',
      remoteId: parentRemoteUri,
      children: [sourceUri, pendingUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: pendingUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: '',
      parentRemoteIdWhenCreated: parentRemoteUri,
      driveCreateOperationId: 'stable-create-operation',
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-retry',
        sourceChecksum: md5(pendingSourceDoc),
      },
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: pendingSnapshot.checksum,
      operationLogRef: pendingSnapshot.ref,
    })
    const syncFile = vi
      .spyOn(store, 'syncFile')
      .mockImplementation(async (uri: string) => {
        if (uri === sourceUri) {
          return
        }
        expect(uri).toBe(pendingUri)
        await store.files.update(uri, {
          remoteId: destinationRemoteUri,
          parentRemoteIdWhenCreated: undefined,
        })
      })

    const attachDriveFileToFolder = store.attachDriveFileToFolder.bind(store)
    vi.spyOn(store, 'attachDriveFileToFolder')
      .mockRejectedValueOnce(new Error('transient folder attachment failure'))
      .mockImplementation(attachDriveFileToFolder)

    await expect(
      store.convertLegacyNotebookToRunme(sourceUri, parentUri)
    ).rejects.toThrow('transient folder attachment failure')
    expect(
      (await store.getFileRecord(pendingUri))?.legacyConversionAttempt
        ?.completedAt
    ).toBeUndefined()

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result).toMatchObject({
      uri: pendingUri,
      name: 'source.runme',
      remoteUri: destinationRemoteUri,
    })
    expect(syncFile).toHaveBeenCalledWith(pendingUri)
    expect((await store.load(pendingUri)).cells[0]?.value).toBe('echo retry')
    expect(
      (await store.getFileRecord(pendingUri))?.legacyConversionAttempt
    ).toMatchObject({
      originalGoogleDriveId: 'original-drive-retry',
      sourceChecksum: md5(sourceDoc),
      completedAt: expect.any(String),
    })
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('resumes and renames an uploaded unfinished conversion after the source is renamed', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-post-create'
    const conversionUri = 'local://file/conversion-drive-post-create'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-post-create/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/conversion-drive-post-create/view'
    const parentUri = 'local://folder/drive-post-create'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/drive-post-create'
    const sourceDoc = notebookJson('echo after post create failure')
    const conversionSourceDoc = notebookJson('echo before post create failure')
    const conversion = await convertLegacyNotebookFileToRunme(
      conversionSourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-post-create' }
    )
    let remoteContent = conversion.content
    let remoteVersion = {
      md5Checksum: md5(remoteContent),
      headRevisionId: 'conversion-revision-1',
      version: '1',
    }
    const driveStore = {
      getVersionMetadata: vi.fn(async () => remoteVersion),
      loadContent: vi.fn(async (uri: string) =>
        uri === sourceRemoteUri ? sourceDoc : remoteContent
      ),
      rename: vi.fn(async () => ({
        uri: conversionRemoteUri,
        name: 'renamed.runme',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri: conversionRemoteUri,
        parents: [parentRemoteUri],
      })),
      saveContentAfterVersionCheck: vi.fn(
        async (_uri: string, content: string) => {
          remoteContent = content
          remoteVersion = {
            md5Checksum: md5(content),
            headRevisionId: 'conversion-revision-2',
            version: '2',
          }
          return true
        }
      ),
    }
    const store = createTestStore(driveStore, { operationLogStorage })
    const conversionSnapshot = await operationLogStorage.initialize(
      conversionUri,
      conversion.content
    )
    await store.folders.put({
      id: parentUri,
      name: 'Drive post-create',
      remoteId: parentRemoteUri,
      children: [sourceUri, conversionUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'renamed.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: conversionRemoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-post-create',
        sourceChecksum: md5(conversionSourceDoc),
      },
      doc: '',
      md5Checksum: conversionSnapshot.checksum,
      operationLogRef: conversionSnapshot.ref,
    })
    const syncFileImplementation = store.syncFile.bind(store)
    const syncFile = vi
      .spyOn(store, 'syncFile')
      .mockImplementation(async (uri: string) => {
        if (uri === sourceUri) return
        await syncFileImplementation(uri)
      })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result).toMatchObject({
      uri: conversionUri,
      name: 'renamed.runme',
      remoteUri: conversionRemoteUri,
    })
    expect(driveStore.rename).toHaveBeenCalledWith(
      conversionRemoteUri,
      'renamed.runme'
    )
    expect(syncFile).toHaveBeenCalledWith(conversionUri)
    const refreshedLog = parseOperationLog(
      await store.loadContent(conversionUri)
    )
    expect(refreshedLog.header).toEqual(
      parseOperationLog(conversion.content).header
    )
    const uploadedBefore = parseOperationLog(conversion.content)
    const uploadedAfter = parseOperationLog(remoteContent)
    expect(
      uploadedAfter.operations.slice(0, uploadedBefore.operations.length)
    ).toEqual(uploadedBefore.operations)
    expect(
      new Set(uploadedAfter.operations.map((operation) => operation.op_id)).size
    ).toBe(uploadedAfter.operations.length)
    expect(
      materializedLogToNotebook(
        materializeOperationLog(uploadedAfter.operations)
      ).cells[0]?.value
    ).toBe('echo after post create failure')
    expect(driveStore.saveContentAfterVersionCheck).toHaveBeenCalledOnce()
    expect((await store.load(conversionUri)).cells[0]?.value).toBe(
      'echo after post create failure'
    )
    expect(
      (await store.getFileRecord(conversionUri))?.legacyConversionAttempt
    ).toMatchObject({
      originalGoogleDriveId: 'original-drive-post-create',
      sourceChecksum: md5(sourceDoc),
      completedAt: expect.any(String),
    })
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('moves an uploaded unfinished conversion after the source moves folders', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-moved'
    const conversionUri = 'local://file/conversion-drive-moved'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-moved/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/conversion-drive-moved/view'
    const oldParentUri = 'local://folder/drive-moved-old'
    const oldParentRemoteUri =
      'https://drive.google.com/drive/folders/drive-moved-old'
    const newParentUri = 'local://folder/drive-moved-new'
    const newParentRemoteUri =
      'https://drive.google.com/drive/folders/drive-moved-new'
    const sourceDoc = notebookJson('echo moved source')
    const conversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-moved' }
    )
    const conversionSnapshot = await operationLogStorage.initialize(
      conversionUri,
      conversion.content
    )
    const driveStore = {
      loadContent: vi.fn(async () => sourceDoc),
      move: vi.fn(async () => ({
        uri: conversionRemoteUri,
        name: 'source.runme',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri: conversionRemoteUri,
        parents: [newParentRemoteUri],
      })),
    }
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.folders.put({
      id: oldParentUri,
      name: 'Old Drive folder',
      remoteId: oldParentRemoteUri,
      children: [conversionUri],
      lastSynced: '',
    })
    await store.folders.put({
      id: newParentUri,
      name: 'New Drive folder',
      remoteId: newParentRemoteUri,
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: conversionRemoteUri,
      lastRemoteChecksum: conversionSnapshot.checksum,
      lastSynced: '',
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-moved',
        sourceChecksum: md5(sourceDoc),
      },
      doc: '',
      md5Checksum: conversionSnapshot.checksum,
      operationLogRef: conversionSnapshot.ref,
    })
    vi.spyOn(store, 'syncFile').mockResolvedValue()

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      newParentUri
    )

    expect(result).toMatchObject({
      uri: conversionUri,
      name: 'source.runme',
      remoteUri: conversionRemoteUri,
      parents: [newParentUri],
    })
    expect(driveStore.move).toHaveBeenCalledWith(
      conversionRemoteUri,
      oldParentRemoteUri,
      newParentRemoteUri
    )
    expect((await store.folders.get(oldParentUri))?.children).toEqual([])
    expect((await store.folders.get(newParentUri))?.children).toEqual([
      sourceUri,
      conversionUri,
    ])
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('recovers a committed pending conversion before moving it', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-pending-move'
    const conversionUri = 'local://file/conversion-drive-pending-move'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-pending-move/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/conversion-drive-pending-move/view'
    const oldParentUri = 'local://folder/drive-pending-move-old'
    const oldParentRemoteUri =
      'https://drive.google.com/drive/folders/drive-pending-move-old'
    const newParentUri = 'local://folder/drive-pending-move-new'
    const newParentRemoteUri =
      'https://drive.google.com/drive/folders/drive-pending-move-new'
    const sourceDoc = notebookJson('echo pending move')
    const conversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-pending-move' }
    )
    const conversionSnapshot = await operationLogStorage.initialize(
      conversionUri,
      conversion.content
    )
    const recoveredFile = {
      uri: conversionRemoteUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      type: NotebookStoreItemType.File,
      children: [],
      parents: [oldParentRemoteUri],
    }
    const driveStore = {
      loadContent: vi.fn(async () => sourceDoc),
      findByCreateOperation: vi.fn(async () => recoveredFile),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: conversionSnapshot.checksum,
      })),
      move: vi.fn(async () => ({
        ...recoveredFile,
        parents: [newParentRemoteUri],
      })),
      createContent: vi.fn(),
    }
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.folders.put({
      id: oldParentUri,
      name: 'Old Drive folder',
      remoteId: oldParentRemoteUri,
      children: [conversionUri],
      lastSynced: '',
    })
    await store.folders.put({
      id: newParentUri,
      name: 'New Drive folder',
      remoteId: newParentRemoteUri,
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: '',
      parentRemoteIdWhenCreated: oldParentRemoteUri,
      driveCreateOperationId: 'pending-conversion-operation',
      lastRemoteChecksum: '',
      lastSynced: '',
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-pending-move',
        sourceChecksum: md5(sourceDoc),
      },
      doc: '',
      md5Checksum: conversionSnapshot.checksum,
      operationLogRef: conversionSnapshot.ref,
    })
    vi.spyOn(store, 'syncFile').mockResolvedValue()

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      newParentUri
    )

    expect(result).toMatchObject({
      uri: conversionUri,
      remoteUri: conversionRemoteUri,
      parents: [newParentUri],
    })
    expect(driveStore.findByCreateOperation).toHaveBeenCalledWith(
      oldParentRemoteUri,
      'pending-conversion-operation'
    )
    expect(driveStore.createContent).not.toHaveBeenCalled()
    expect(driveStore.move).toHaveBeenCalledWith(
      conversionRemoteUri,
      oldParentRemoteUri,
      newParentRemoteUri
    )
    await expect(store.getFileRecord(conversionUri)).resolves.toMatchObject({
      remoteId: conversionRemoteUri,
      parentRemoteIdWhenCreated: undefined,
      legacyConversionAttempt: { completedAt: expect.any(String) },
    })
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('resolves the remote parent when an unfinished conversion has no local membership', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-orphaned-move'
    const conversionUri = 'local://file/conversion-drive-orphaned-move'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-orphaned-move/view'
    const conversionRemoteUri =
      'https://drive.google.com/file/d/conversion-drive-orphaned-move/view'
    const oldParentRemoteUri =
      'https://drive.google.com/drive/folders/drive-orphaned-move-old'
    const newParentUri = 'local://folder/drive-orphaned-move-new'
    const newParentRemoteUri =
      'https://drive.google.com/drive/folders/drive-orphaned-move-new'
    const sourceDoc = notebookJson('echo orphaned move')
    const conversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-orphaned-move' }
    )
    const conversionSnapshot = await operationLogStorage.initialize(
      conversionUri,
      conversion.content
    )
    const driveStore = {
      loadContent: vi.fn(async () => sourceDoc),
      getMetadata: vi.fn(async () => ({
        uri: conversionRemoteUri,
        name: 'source.runme',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [oldParentRemoteUri],
      })),
      move: vi.fn(async () => ({
        uri: conversionRemoteUri,
        name: 'source.runme',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [newParentRemoteUri],
      })),
    }
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.folders.put({
      id: newParentUri,
      name: 'New Drive folder',
      remoteId: newParentRemoteUri,
      children: [sourceUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: conversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: conversionRemoteUri,
      lastRemoteChecksum: conversionSnapshot.checksum,
      lastSynced: '',
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-orphaned-move',
        sourceChecksum: md5(sourceDoc),
      },
      doc: '',
      md5Checksum: conversionSnapshot.checksum,
      operationLogRef: conversionSnapshot.ref,
    })
    vi.spyOn(store, 'syncFile').mockResolvedValue()

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      newParentUri
    )

    expect(result).toMatchObject({
      uri: conversionUri,
      remoteUri: conversionRemoteUri,
      parents: [newParentUri],
    })
    expect(driveStore.getMetadata).toHaveBeenCalledWith(conversionRemoteUri)
    expect(driveStore.move).toHaveBeenCalledWith(
      conversionRemoteUri,
      oldParentRemoteUri,
      newParentRemoteUri
    )
    expect((await store.folders.get(newParentUri))?.children).toEqual([
      sourceUri,
      conversionUri,
    ])
    await expect(store.files.toArray()).resolves.toHaveLength(2)
  })

  it('does not reuse an older conversion with an unrelated sync error', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-new-attempt'
    const oldConversionUri = 'local://file/old-drive-conversion'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-new-attempt/view'
    const oldConversionRemoteUri =
      'https://drive.google.com/file/d/old-drive-conversion/view'
    const newConversionRemoteUri =
      'https://drive.google.com/file/d/new-drive-conversion/view'
    const parentUri = 'local://folder/drive-new-attempt'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/drive-new-attempt'
    const sourceDoc = notebookJson('echo new attempt')
    const store = createTestStore(
      { loadContent: vi.fn(async () => sourceDoc) },
      { operationLogStorage }
    )
    const oldConversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-new-attempt' }
    )
    const oldSnapshot = await operationLogStorage.initialize(
      oldConversionUri,
      oldConversion.content
    )
    await store.folders.put({
      id: parentUri,
      name: 'Drive new attempt',
      remoteId: parentRemoteUri,
      children: [sourceUri, oldConversionUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: oldConversionUri,
      name: 'source.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: oldConversionRemoteUri,
      lastRemoteChecksum: oldSnapshot.checksum,
      lastSynced: new Date().toISOString(),
      lastSyncError: 'unrelated later failure',
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-new-attempt',
        sourceChecksum: md5(sourceDoc),
        completedAt: '2026-09-03T00:00:00.000Z',
      },
      doc: '',
      md5Checksum: oldSnapshot.checksum,
      operationLogRef: oldSnapshot.ref,
    })
    vi.spyOn(store, 'syncFile').mockImplementation(async (uri: string) => {
      if (uri !== sourceUri) {
        await store.files.update(uri, { remoteId: newConversionRemoteUri })
      }
    })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result.uri).not.toBe(oldConversionUri)
    expect(result.remoteUri).toBe(newConversionRemoteUri)
    await expect(store.files.toArray()).resolves.toHaveLength(3)
  })

  it('preserves a user-renamed completed Drive conversion', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const sourceUri = 'local://file/source-drive-user-rename'
    const customConversionUri = 'local://file/custom-drive-conversion'
    const sourceRemoteUri =
      'https://drive.google.com/file/d/original-drive-user-rename/view'
    const customConversionRemoteUri =
      'https://drive.google.com/file/d/custom-drive-conversion/view'
    const newConversionRemoteUri =
      'https://drive.google.com/file/d/new-drive-user-rename/view'
    const parentUri = 'local://folder/drive-user-rename'
    const parentRemoteUri =
      'https://drive.google.com/drive/folders/drive-user-rename'
    const sourceDoc = notebookJson('echo user rename')
    const customConversion = await convertLegacyNotebookFileToRunme(
      sourceDoc,
      'source.json',
      { originalGoogleDriveId: 'original-drive-user-rename' }
    )
    const customSnapshot = await operationLogStorage.initialize(
      customConversionUri,
      customConversion.content
    )
    const driveStore = {
      loadContent: vi.fn(async () => sourceDoc),
      rename: vi.fn(),
    }
    const store = createTestStore(driveStore, { operationLogStorage })
    await store.folders.put({
      id: parentUri,
      name: 'Drive user rename',
      remoteId: parentRemoteUri,
      children: [sourceUri, customConversionUri],
      lastSynced: '',
    })
    await store.files.put({
      id: sourceUri,
      name: 'source.json',
      remoteId: sourceRemoteUri,
      lastRemoteChecksum: md5(sourceDoc),
      lastSynced: new Date().toISOString(),
      doc: sourceDoc,
      md5Checksum: md5(sourceDoc),
    })
    await store.files.put({
      id: customConversionUri,
      name: 'custom.runme',
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      remoteId: customConversionRemoteUri,
      lastRemoteChecksum: customSnapshot.checksum,
      lastSynced: new Date().toISOString(),
      legacyConversionAttempt: {
        originalGoogleDriveId: 'original-drive-user-rename',
        sourceChecksum: md5(sourceDoc),
        completedAt: '2026-09-03T00:00:00.000Z',
      },
      doc: '',
      md5Checksum: customSnapshot.checksum,
      operationLogRef: customSnapshot.ref,
    })
    vi.spyOn(store, 'syncFile').mockImplementation(async (uri: string) => {
      if (uri !== sourceUri) {
        await store.files.update(uri, { remoteId: newConversionRemoteUri })
      }
    })

    const result = await store.convertLegacyNotebookToRunme(
      sourceUri,
      parentUri
    )

    expect(result.uri).not.toBe(customConversionUri)
    expect(result.name).toBe('source.runme')
    expect(result.remoteUri).toBe(newConversionRemoteUri)
    expect(driveStore.rename).not.toHaveBeenCalled()
    await expect(
      store.getFileRecord(customConversionUri)
    ).resolves.toMatchObject({
      name: 'custom.runme',
      remoteId: customConversionRemoteUri,
    })
    await expect(store.files.toArray()).resolves.toHaveLength(3)
  })
})

describe('LocalNotebooks rename', () => {
  it('preserves the runme extension when an extensionless name is used', async () => {
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/runme',
      name: 'original.runme',
      remoteId: 'local://file/runme',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    const result = await store.rename('local://file/runme', 'renamed')

    expect(result.name).toBe('renamed.runme')
    expect((await store.getFileRecord('local://file/runme'))?.name).toBe(
      'renamed.runme'
    )
  })

  it('renames Drive-backed files upstream before updating the local mirror', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      rename: vi.fn(async () => ({
        uri: remoteUri,
        name: 'renamed.json',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri,
        parents: [],
      })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/drive',
      name: 'original.json',
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Drive',
      remoteId: 'https://drive.google.com/drive/folders/folder123',
      children: ['local://file/drive'],
      lastSynced: '',
    })

    const result = await store.rename('local://file/drive', 'renamed.json')

    expect(driveStore.rename).toHaveBeenCalledWith(remoteUri, 'renamed.json')
    expect(result).toMatchObject({
      uri: 'local://file/drive',
      name: 'renamed.json',
      remoteUri,
      parents: ['local://folder/drive'],
    })
    expect((await store.getFileRecord('local://file/drive'))?.name).toBe(
      'renamed.json'
    )
  })

  it('uses a resolved Drive URI when the local mirror upstream metadata is stale', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      rename: vi.fn(async () => ({
        uri: remoteUri,
        name: 'renamed.json',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri,
        parents: [],
      })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/drive',
      name: 'original.json',
      remoteId: '',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    const result = await store.rename(
      'local://file/drive',
      'renamed.json',
      remoteUri
    )

    expect(driveStore.rename).toHaveBeenCalledWith(remoteUri, 'renamed.json')
    expect(result).toMatchObject({
      uri: 'local://file/drive',
      name: 'renamed.json',
      remoteUri,
    })
    expect((await store.getFileRecord('local://file/drive'))?.remoteId).toBe(
      remoteUri
    )
  })

  it('renames Drive-backed folders upstream before updating the local mirror', async () => {
    const remoteUri = 'https://drive.google.com/drive/folders/folder123'
    const renamedRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const driveStore = {
      rename: vi.fn(async () => ({
        uri: renamedRemoteUri,
        name: 'Renamed Folder',
        type: NotebookStoreItemType.Folder,
        children: [],
        remoteUri: renamedRemoteUri,
        parents: [],
      })),
    }
    const store = createTestStore(driveStore)
    await store.folders.put({
      id: 'local://folder/parent',
      name: 'Parent',
      remoteId: 'https://drive.google.com/drive/folders/parent123',
      children: ['local://folder/drive'],
      lastSynced: '',
    })
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'New Folder',
      remoteId: remoteUri,
      children: [],
      lastSynced: '',
    })

    const result = await store.rename('local://folder/drive', 'Renamed Folder')

    expect(driveStore.rename).toHaveBeenCalledWith(remoteUri, 'Renamed Folder')
    expect(result).toMatchObject({
      uri: 'local://folder/drive',
      name: 'Renamed Folder',
      type: NotebookStoreItemType.Folder,
      remoteUri: renamedRemoteUri,
      parents: ['local://folder/parent'],
    })
    expect((await store.folders.get('local://folder/drive'))?.name).toBe(
      'Renamed Folder'
    )
  })

  it('does not update Drive-backed local metadata when the upstream rename fails', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      rename: vi.fn(async () => {
        throw new Error('permission denied')
      }),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/drive',
      name: 'original.json',
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    })

    await expect(
      store.rename('local://file/drive', 'renamed.json')
    ).rejects.toThrow('permission denied')

    expect((await store.getFileRecord('local://file/drive'))?.name).toBe(
      'original.json'
    )
  })
})

describe('LocalNotebooks moveToTrash', () => {
  it('trashes Drive-backed files upstream and removes the local mirror from its parent', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      moveToTrash: vi.fn(async () => ({
        uri: remoteUri,
        name: 'untitled.json',
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri,
        parents: [],
      })),
    }
    const shadowStorage = new MemoryIpynbShadowStorage()
    const shadowRef = await shadowStorage.write(
      'local://file/drive',
      JSON.stringify({
        cells: [],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      })
    )
    const store = createTestStore(driveStore, {
      ipynbShadowStorage: shadowStorage,
    })
    await store.files.put({
      id: 'local://file/drive',
      name: 'untitled.ipynb',
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
      ipynbPreservation: {
        upstreamFingerprint: '',
        baselineNotebookChecksum: '',
        shadowRef,
        jupyterIdByRunmeRefId: {},
        baselineCellHashes: {},
        baselineOutputHashes: {},
      },
    })
    await store.folders.put({
      id: 'local://folder/drive',
      name: 'Drive',
      remoteId: 'https://drive.google.com/drive/folders/folder123',
      children: ['local://file/drive'],
      lastSynced: '',
    })

    await store.moveToTrash('local://file/drive')

    expect(driveStore.moveToTrash).toHaveBeenCalledWith(remoteUri)
    await expect(
      store.getFileRecord('local://file/drive')
    ).resolves.toBeUndefined()
    expect(
      (await store.folders.get('local://folder/drive'))?.children
    ).not.toContain('local://file/drive')
    await expect(shadowStorage.read(shadowRef)).rejects.toThrow(
      'IPYNB shadow not found'
    )
  })

  it('deletes a trashed .runme notebook from OPFS storage', async () => {
    const remoteUri = 'https://drive.google.com/file/d/runme123/view'
    const operationLogStorage = new MemoryOperationLogStorage()
    const stored = await operationLogStorage.initialize(
      'local://file/shared',
      serializeOperationLog(
        {
          record_type: 'runme.notebook',
          format_version: 1,
          notebook_id: 'notebook_shared',
          created_by: 'actor_seed',
          created_at: '2026-09-03T00:00:00Z',
        },
        []
      )
    )
    const store = createTestStore(
      { moveToTrash: vi.fn(async () => undefined) },
      { operationLogStorage }
    )
    await store.files.put({
      id: 'local://file/shared',
      name: 'shared.runme',
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: stored.checksum,
      operationLogRef: stored.ref,
    })

    await store.moveToTrash('local://file/shared')

    await expect(operationLogStorage.read(stored.ref)).rejects.toThrow(
      'Operation log not found'
    )
  })
})

describe('LocalNotebooks Drive conflict resolution', () => {
  it('loads the current Drive upstream document without creating a conflict', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const upstreamNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: "print('upstream')",
        }),
      ],
    })
    const driveStore = {
      load: vi.fn(async () => upstreamNotebook),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'upstream-checksum',
        headRevisionId: 'upstream-revision',
      })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/drive',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '2026-05-01T00:00:00.000Z',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
    })

    await expect(
      store.getDriveUpstreamDoc('local://file/drive')
    ).resolves.toEqual({
      doc: toJsonString(
        parser_pb.NotebookSchema,
        upstreamNotebook,
        NOTEBOOK_JSON_WRITE_OPTIONS
      ),
      version: {
        checksum: 'upstream-checksum',
        revisionId: 'upstream-revision',
      },
    })
    const record = await store.getFileRecord('local://file/drive')
    expect(record?.conflict).toBeUndefined()
    expect(driveStore.load).toHaveBeenCalledWith(remoteUri)
    expect(driveStore.getVersionMetadata).toHaveBeenCalledWith(remoteUri)
  })

  it('stores selected Drive revisions in revision document storage', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const revisionNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: "print('revision')",
        }),
      ],
    })
    const driveStore = {
      loadRevision: vi.fn(async () => revisionNotebook),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/drive',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '2026-05-01T00:00:00.000Z',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
    })

    await expect(
      store.getDriveRevisionDoc('local://file/drive', 'revision-1')
    ).resolves.toBe(
      toJsonString(
        parser_pb.NotebookSchema,
        revisionNotebook,
        NOTEBOOK_JSON_WRITE_OPTIONS
      )
    )
    await expect(
      store.getDriveRevisionDoc('local://file/drive', 'revision-1')
    ).resolves.toContain("print('revision')")
    expect(driveStore.loadRevision).toHaveBeenCalledTimes(1)
    expect(driveStore.loadRevision).toHaveBeenCalledWith(
      remoteUri,
      'revision-1',
      'notebook.json'
    )
  })

  it('routes cached IPYNB revision diffs through format-aware loading', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const revisionNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          value: 'echo historical runme json',
        }),
      ],
    })
    const driveStore = {
      loadRevision: vi.fn(async () => revisionNotebook),
      loadRevisionContent: vi.fn(),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/drive',
      name: 'notebook.ipynb',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '2026-05-01T00:00:00.000Z',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
    })

    await expect(
      store.getDriveRevisionDoc('local://file/drive', 'revision-1')
    ).resolves.toContain('echo historical runme json')
    expect(driveStore.loadRevision).toHaveBeenCalledWith(
      remoteUri,
      'revision-1',
      'notebook.ipynb'
    )
    expect(driveStore.loadRevisionContent).not.toHaveBeenCalled()
  })

  it('records a conflict instead of creating a timestamped Drive copy', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const localDoc = notebookJson("print('local')")
    const upstreamNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: "print('upstream')",
        }),
      ],
    })
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'notebook.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: ['https://drive.google.com/drive/folders/folder123'],
      })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'upstream-checksum',
        headRevisionId: 'upstream-revision',
      })),
      load: vi.fn(async () => upstreamNotebook),
      create: vi.fn(),
      save: vi.fn(),
      saveContent: vi.fn(),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastUpstreamVersion: {
        checksum: 'base-checksum',
        revisionId: 'base-revision',
      },
      lastSynced: '2026-05-01T00:00:00.000Z',
      doc: localDoc,
      md5Checksum: 'local-checksum',
    })

    await store.sync('local://file/conflict')

    const record = await store.getFileRecord('local://file/conflict')
    expect(record?.remoteId).toBe(remoteUri)
    expect(record?.name).toBe('notebook.json')
    expect(record?.lastRemoteChecksum).toBe('base-checksum')
    expect(record?.conflict).toMatchObject({
      upstreamChecksum: 'upstream-checksum',
      upstreamVersion: {
        checksum: 'upstream-checksum',
        revisionId: 'upstream-revision',
      },
      localChecksumAtDetection: 'local-checksum',
    })
    expect(record?.conflict?.upstreamDoc).toBeUndefined()
    expect(record?.conflict?.upstreamDocRef).toMatchObject({
      storage: 'opfs',
      sizeBytes: expect.any(Number),
      checksum: expect.any(String),
    })
    await expect(
      store.getConflictUpstreamDoc('local://file/conflict')
    ).resolves.toBe(
      toJsonString(
        parser_pb.NotebookSchema,
        upstreamNotebook,
        NOTEBOOK_JSON_WRITE_OPTIONS
      )
    )
    await expect(
      store.getSyncState('local://file/conflict')
    ).resolves.toMatchObject({
      status: 'conflicted',
      remoteId: remoteUri,
      conflict: {
        upstreamDocSizeBytes: expect.any(Number),
      },
    })
    await expect(store.listDriveBackedFilesNeedingSync()).resolves.toEqual([])
    expect(driveStore.create).not.toHaveBeenCalled()
    expect(driveStore.save).not.toHaveBeenCalled()
    expect(driveStore.saveContent).not.toHaveBeenCalled()
  })

  it('keeps local edits local while a Drive conflict is active', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const store = createTestStore({})
    const nextNotebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: "print('resolved locally')",
        }),
      ],
    })
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
      conflict: {
        detectedAt: '2026-05-30T00:00:00.000Z',
        upstreamChecksum: 'upstream-checksum',
        upstreamDoc: notebookJson("print('upstream')"),
        localChecksumAtDetection: 'local-checksum',
      },
    })

    await store.save('local://file/conflict', nextNotebook)

    const record = await store.getFileRecord('local://file/conflict')
    expect(record?.doc).toBe(
      toJsonString(
        parser_pb.NotebookSchema,
        nextNotebook,
        NOTEBOOK_JSON_WRITE_OPTIONS
      )
    )
    expect(record?.conflict).toBeTruthy()
    expect((store as any).syncSubjects.size).toBe(0)
    expect((store as any).markdownSyncSubjects.size).toBe(0)
  })

  it('does not expose legacy inline upstreamDoc in passive sync state', async () => {
    const hugeUpstreamDoc = 'x'.repeat(1024 * 1024)
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: 'https://drive.google.com/file/d/file123/view',
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
      conflict: {
        detectedAt: '2026-05-30T00:00:00.000Z',
        upstreamChecksum: 'upstream-checksum',
        upstreamDoc: hugeUpstreamDoc,
        localChecksumAtDetection: 'local-checksum',
      },
    })

    const syncState = await store.getSyncState('local://file/conflict')

    expect(syncState.status).toBe('conflicted')
    expect(syncState.conflict).toMatchObject({
      upstreamChecksum: 'upstream-checksum',
      upstreamDocSizeBytes: hugeUpstreamDoc.length,
    })
    expect(JSON.stringify(syncState)).not.toContain(hugeUpstreamDoc)
  })

  it('migrates a legacy inline upstreamDoc into conflict document storage on demand', async () => {
    const legacyUpstreamDoc = notebookJson("print('legacy upstream')")
    const store = createTestStore({})
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: 'https://drive.google.com/file/d/file123/view',
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
      conflict: {
        detectedAt: '2026-05-30T00:00:00.000Z',
        upstreamChecksum: 'upstream-checksum',
        upstreamDoc: legacyUpstreamDoc,
        localChecksumAtDetection: 'local-checksum',
      },
    })

    await expect(
      store.getConflictUpstreamDoc('local://file/conflict')
    ).resolves.toBe(legacyUpstreamDoc)

    const record = await store.getFileRecord('local://file/conflict')
    expect(record?.conflict?.upstreamDoc).toBeUndefined()
    expect(record?.conflict?.upstreamDocRef).toMatchObject({
      storage: 'opfs',
      checksum: md5(legacyUpstreamDoc),
    })
  })

  it('saves the local version to the original Drive URI and clears conflict', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const localDoc = notebookJson("print('local wins')")
    const savedChecksum = md5(localDoc)
    const driveStore = {
      getVersionMetadata: vi
        .fn()
        .mockResolvedValueOnce({
          md5Checksum: 'upstream-checksum',
          headRevisionId: 'upstream-revision',
        })
        .mockResolvedValueOnce({
          md5Checksum: savedChecksum,
          headRevisionId: 'saved-revision',
        }),
      saveContent: vi.fn(async () => undefined),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: localDoc,
      md5Checksum: 'local-checksum',
      conflict: {
        detectedAt: '2026-05-30T00:00:00.000Z',
        upstreamChecksum: 'upstream-checksum',
        upstreamVersion: {
          checksum: 'upstream-checksum',
          revisionId: 'upstream-revision',
        },
        upstreamDoc: notebookJson("print('upstream')"),
        localChecksumAtDetection: 'local-checksum',
      },
    })

    await store.resolveConflictWithLocal('local://file/conflict')

    const record = await store.getFileRecord('local://file/conflict')
    expect(driveStore.saveContent).toHaveBeenCalledWith(
      remoteUri,
      localDoc,
      'application/json'
    )
    expect(record?.remoteId).toBe(remoteUri)
    expect(record?.conflict).toBeUndefined()
    expect(record?.lastRemoteChecksum).toBe(savedChecksum)
    expect(record?.lastUpstreamVersion).toEqual({
      checksum: savedChecksum,
      revisionId: 'saved-revision',
    })
    await expect(
      store.getSyncState('local://file/conflict')
    ).resolves.toMatchObject({
      status: 'synced',
    })
  })

  it('saves the local conflict winner as nbformat for an IPYNB file', async () => {
    const remoteUri = 'https://drive.google.com/file/d/ipynb123/view'
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'local-cell',
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: "print('local wins')",
        }),
      ],
    })
    const localDoc = encodeRunmeNotebook(notebook)
    let savedContent = ''
    const driveStore = {
      getVersionMetadata: vi
        .fn()
        .mockResolvedValueOnce({ md5Checksum: 'upstream-checksum' })
        .mockResolvedValueOnce({ md5Checksum: 'saved-checksum' }),
      saveContent: vi.fn(
        async (uri: string, content: string, mimeType: string) => {
          expect(uri).toBe(remoteUri)
          expect(mimeType).toBe(IPYNB_MIME_TYPE)
          savedContent = content
        }
      ),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/ipynb-conflict',
      name: 'notebook.ipynb',
      mimeType: IPYNB_MIME_TYPE,
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: localDoc,
      md5Checksum: 'local-checksum',
      conflict: {
        detectedAt: '2026-09-01T00:00:00.000Z',
        upstreamChecksum: 'upstream-checksum',
        upstreamDoc: encodeRunmeNotebook(
          create(parser_pb.NotebookSchema, { cells: [] })
        ),
        localChecksumAtDetection: 'local-checksum',
      },
    })

    await store.resolveConflictWithLocal('local://file/ipynb-conflict')

    expect(driveStore.saveContent).toHaveBeenCalledWith(
      remoteUri,
      expect.any(String),
      IPYNB_MIME_TYPE
    )
    const saved = JSON.parse(savedContent)
    expect(saved).toMatchObject({ nbformat: 4, nbformat_minor: 5 })
    expect(saved.cells[0]).toMatchObject({
      cell_type: 'code',
      id: 'local-cell',
      source: "print('local wins')",
    })
    expect(saved.cells[0]).not.toHaveProperty('kind')
  })

  it('requires force when upstream changed again before saving local version', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const driveStore = {
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: 'newer-upstream-checksum',
        headRevisionId: 'newer-upstream-revision',
      })),
      saveContent: vi.fn(async () => undefined),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: notebookJson("print('local')"),
      md5Checksum: 'local-checksum',
      conflict: {
        detectedAt: '2026-05-30T00:00:00.000Z',
        upstreamChecksum: 'upstream-checksum',
        upstreamDoc: notebookJson("print('upstream')"),
        localChecksumAtDetection: 'local-checksum',
      },
    })

    await expect(
      store.resolveConflictWithLocal('local://file/conflict')
    ).rejects.toBeInstanceOf(NotebookConflictChangedError)
    expect(driveStore.saveContent).not.toHaveBeenCalled()

    await store.resolveConflictWithLocal('local://file/conflict', {
      force: true,
    })
    expect(driveStore.saveContent).toHaveBeenCalledWith(
      remoteUri,
      expect.any(String),
      'application/json'
    )
  })

  it('refreshes conflict metadata with the latest Drive head', async () => {
    const remoteUri = 'https://drive.google.com/file/d/file123/view'
    const upstreamHeadDoc = notebookJson("print('upstream head')")
    const driveStore = {
      load: vi.fn(async () =>
        create(parser_pb.NotebookSchema, {
          cells: [
            create(parser_pb.CellSchema, {
              kind: parser_pb.CellKind.CODE,
              languageId: 'python',
              value: "print('upstream head')",
            }),
          ],
        })
      ),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: md5(upstreamHeadDoc),
        headRevisionId: 'head-revision',
      })),
    }
    const store = createTestStore(driveStore)
    await store.files.put({
      id: 'local://file/conflict',
      name: 'notebook.json',
      remoteId: remoteUri,
      lastRemoteChecksum: 'base-checksum',
      lastSynced: '',
      doc: notebookJson("print('local')"),
      md5Checksum: '',
      conflict: {
        detectedAt: '2026-05-30T00:00:00.000Z',
        upstreamChecksum: 'old-upstream-checksum',
        upstreamDoc: notebookJson("print('old upstream')"),
        localChecksumAtDetection: 'old-local-checksum',
      },
    })

    const conflict = await store.refreshConflictWithLatestUpstream(
      'local://file/conflict'
    )

    const record = await store.getFileRecord('local://file/conflict')
    expect(driveStore.load).toHaveBeenCalledWith(remoteUri)
    expect(conflict.upstreamChecksum).toBe(md5(upstreamHeadDoc))
    expect(conflict.upstreamVersion).toEqual({
      checksum: md5(upstreamHeadDoc),
      revisionId: 'head-revision',
    })
    expect(conflict.upstreamDoc).toBeUndefined()
    expect(conflict.upstreamDocRef).toMatchObject({
      storage: 'opfs',
      sizeBytes: expect.any(Number),
      checksum: md5(upstreamHeadDoc),
    })
    await expect(
      store.getConflictUpstreamDoc('local://file/conflict')
    ).resolves.toBe(upstreamHeadDoc)
    expect(conflict.localChecksumAtDetection).toBe(md5(record?.doc ?? ''))
    expect(record?.conflict).toEqual(conflict)
  })
})

describe('LocalNotebooks markdown sidecar sync', () => {
  it.each([false, true])(
    'rechecks source placement before publishing (linked=%s)',
    async (linked) => {
      const source = 'https://drive.google.com/file/d/source/view'
      const uri = 'local://file/moving'
      let claim = linked ? `f:${md5(source)}:index` : undefined
      const drive = {
        getMetadata: vi
          .fn()
          .mockResolvedValueOnce({
            name: 'moving.json',
            parents: ['https://drive.google.com/drive/folders/old'],
          })
          .mockResolvedValue({
            name: 'moving.json',
            parents: ['https://drive.google.com/drive/folders/new'],
          }),
        getDerivedCopyClaim: vi.fn(async () => claim),
        updateDerivedCopyClaimAfterCheck: vi.fn(
          async (
            _source: string,
            expected: string | undefined,
            next: string | null
          ) => {
            if (claim !== expected) return false
            claim = next ?? undefined
            return true
          }
        ),
        getDerivedCopyTarget: vi.fn(async () => ({
          uri: 'https://drive.google.com/file/d/index/view',
        })),
        checkMarkdownNameAvailable: vi.fn(),
        createContent: vi.fn(),
        saveContent: vi.fn(),
      }
      const store = createTestStore(drive)
      await store.files.put({
        id: uri,
        remoteId: source,
        name: 'moving.json',
        lastRemoteChecksum: '',
        lastSynced: '',
        doc: notebookJson('example'),
        md5Checksum: '',
      })
      await expect(store.syncMarkdownFile(uri)).rejects.toThrow(
        'Source changed'
      )
      expect(drive.createContent).not.toHaveBeenCalled()
      expect(drive.saveContent).not.toHaveBeenCalled()
      expect(claim).toBe(linked ? `f:${md5(source)}:index` : undefined)
      store.stopSyncQueue()
    }
  )

  it('reuses one Drive index on first journal edits from independent profiles', async () => {
    const source = 'https://drive.google.com/file/d/report/view'
    const index = 'https://drive.google.com/file/d/index/view'
    const parent = 'https://drive.google.com/drive/folders/parent'
    const content = await encodeRunmeOperationLogSnapshot(
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'heading',
            kind: parser_pb.CellKind.MARKUP,
            value: '# Title',
          }),
        ],
      })
    )
    const drive = {
      getMetadata: vi.fn(async () => ({
        name: 'report.runme',
        parents: [parent],
      })),
      getVersionMetadata: vi.fn(async (uri: string) =>
        uri === source
          ? { md5Checksum: md5(content), headRevisionId: 'v1' }
          : { version: '2', properties: { runmeMarkdownFrom: 'report' } }
      ),
      loadContent: vi.fn(async () => content),
      checkMarkdownNameAvailable: vi.fn(),
      getMetadataIfExists: vi.fn(async () => ({
        uri: index,
        parents: [parent],
      })),
      createContent: vi.fn(async () => ({ uri: index, parents: [parent] })),
      saveContent: vi.fn(),
    }
    for (const actorId of ['first', 'second']) {
      const store = createTestStore(drive, {
        operationLogStorage: new MemoryOperationLogStorage(),
      })
      vi.spyOn(store as any, 'enqueueSync').mockImplementation(() => undefined)
      const enqueue = vi
        .spyOn(store as any, 'enqueueMarkdownSync')
        .mockImplementation(() => undefined)
      const uri = await store.importTrustedDriveSnapshot(source, 'report.runme')
      expect(enqueue).not.toHaveBeenCalled()
      const notebook = await store.load(uri)
      notebook.cells[0].value = '# ' + actorId
      const journal = await store.createOperationLogSaveStore(uri, { actorId })
      await journal.save(uri, notebook)
      expect(enqueue).toHaveBeenCalledWith(uri)
      await store.syncMarkdownFile(uri)
      expect(drive.saveContent).toHaveBeenLastCalledWith(
        index,
        expect.stringContaining(actorId),
        'text/markdown'
      )
    }
    expect(drive.createContent).toHaveBeenCalledTimes(1)
    expect(drive.createContent).toHaveBeenCalledWith(
      parent,
      'report.index.md',
      expect.stringContaining('first'),
      'text/markdown',
      { derivedFromSourceId: 'report', derivedKind: 'markdown' }
    )
  })

  it('serializes notebooks to markdown locally before uploading the sidecar', async () => {
    const markdownUri = 'https://drive.google.com/file/d/sidecar123/view'
    const remoteUri = 'https://drive.google.com/file/d/notebook123/view'
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        name: 'notebook.json',
        parents: ['https://drive.google.com/drive/folders/parent'],
      })),
      getDerivedCopyClaim: vi.fn(async () => `f:${md5(remoteUri)}:sidecar123`),
      getDerivedCopyTarget: vi.fn(async () => ({ uri: markdownUri })),
      getVersionMetadata: vi.fn(async () => ({
        version: '1',
        properties: { runmeMarkdownFrom: 'notebook123' },
      })),
      saveContent: vi.fn(async () => undefined),
    }
    const store = createTestStore(driveStore)
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          value: '# Searchable title',
        }),
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: 'print("hello")',
          outputs: [
            create(parser_pb.CellOutputSchema, {
              items: [
                create(parser_pb.CellOutputItemSchema, {
                  mime: MimeType.VSCodeNotebookStdOut,
                  type: 'Buffer',
                  data: new TextEncoder().encode('hello\n'),
                }),
              ],
            }),
          ],
        }),
      ],
    })

    await store.files.put({
      id: 'local://file/notebook',
      name: 'notebook.json',
      remoteId: remoteUri,
      markdownUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: toJsonString(
        parser_pb.NotebookSchema,
        notebook,
        NOTEBOOK_JSON_WRITE_OPTIONS
      ),
      md5Checksum: '',
    })

    await store.syncMarkdownFile('local://file/notebook')

    expect(driveStore.saveContent).toHaveBeenCalledWith(
      markdownUri,
      [
        '# Searchable title',
        '',
        '```python',
        'print("hello")',
        '```',
        '',
        '```stdout',
        'hello',
        '```',
        '',
      ].join('\n'),
      'text/markdown'
    )
  })

  it('creates one sidecar across independent storage instances', async () => {
    const parentRemoteUri = 'https://drive.google.com/drive/folders/folder123'
    const remoteUri = 'https://drive.google.com/file/d/notebook123/view'
    const markdownUri = 'https://drive.google.com/file/d/sidecar123/view'
    const files = createMockTable<LocalFileRecord>()
    const driveSyncCoordinator = createTestDriveSyncCoordinator()
    let releaseCreate!: () => void
    let createStarted!: () => void
    const createStartedPromise = new Promise<void>((resolve) => {
      createStarted = resolve
    })
    const releaseCreatePromise = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const driveStore = {
      getMetadata: vi.fn(async () => ({
        uri: remoteUri,
        name: 'notebook.json',
        type: NotebookStoreItemType.File,
        children: [],
        parents: [parentRemoteUri],
      })),
      checkMarkdownNameAvailable: vi.fn(),
      getMetadataIfExists: vi.fn(async () => ({ uri: markdownUri })),
      getVersionMetadata: vi.fn(async () => ({
        version: '1',
        properties: { runmeMarkdownFrom: 'notebook123' },
      })),
      create: vi.fn(async () => {
        createStarted()
        await releaseCreatePromise
        return {
          uri: markdownUri,
          name: 'notebook.index.md',
          type: NotebookStoreItemType.File,
          children: [],
          parents: [parentRemoteUri],
        }
      }),
      saveContent: vi.fn(async () => undefined),
    }
    const firstStore = createTestStore(driveStore, {
      files,
      driveSyncCoordinator,
    })
    const secondStore = createTestStore(driveStore, {
      files,
      driveSyncCoordinator,
    })
    await files.put({
      id: 'local://file/notebook',
      name: 'notebook.json',
      remoteId: remoteUri,
      markdownCreateOperationId: 'markdown-operation-1',
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: notebookJson('print("hello")'),
      md5Checksum: '',
    })

    const firstSync = firstStore.syncMarkdownFile('local://file/notebook')
    await createStartedPromise
    const secondSync = secondStore.syncMarkdownFile('local://file/notebook')
    releaseCreate()
    await Promise.all([firstSync, secondSync])

    expect(driveStore.create).toHaveBeenCalledTimes(1)
    expect(driveStore.checkMarkdownNameAvailable).toHaveBeenCalledTimes(1)
    expect(driveStore.saveContent).toHaveBeenCalledTimes(2)
    await expect(files.get('local://file/notebook')).resolves.toMatchObject({
      markdownUri,
      markdownCreateOperationId: undefined,
    })
  })
})

it.each(['finish', 'start'])(
  'opens, edits, saves and reruns a .runme notebook with conflicting execution %s records',
  async (kind) => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local Notebooks',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const file = await store.create(LOCAL_FOLDER_URI, 'recovered.runme')
    const initialWriter = await store.createOperationLogSaveStore(file.uri, {
      actorId: 'initial',
    })
    const output = (text: string) =>
      create(parser_pb.CellOutputSchema, {
        items: [
          create(parser_pb.CellOutputItemSchema, {
            mime: MimeType.VSCodeNotebookStdOut,
            type: 'Buffer',
            data: new TextEncoder().encode(text),
          }),
        ],
      })
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'recovery-cell',
          kind: parser_pb.CellKind.CODE,
          languageId: 'javascript',
          value: 'console.log("original")',
          metadata: {
            [RunmeMetadataKey.LastRunID]: 'run-1',
            [RunmeMetadataKey.ExecutionState]: 'completed',
          },
          outputs: [output('left')],
        }),
      ],
    })
    await initialWriter.save(file.uri, notebook)
    const original = parseOperationLog(await store.loadContent(file.uri))
    const start = original.operations.find(
      (op) => op.kind === 'execution.start'
    )!
    const finish = original.operations.find(
      (op) => op.kind === 'execution.finish'
    )!
    const conflict = createRunmeOperation({
      actorId: 'concurrent',
      actorSequence: 1,
      dependencies: [start.op_id],
      knownOperations: original.operations,
      kind: `execution.${kind}`,
      payload:
        kind === 'start'
          ? { ...(start.payload as object), input_sha256: 'conflicting-source' }
          : {
              ...(finish.payload as object),
              outputs: [
                JSON.parse(
                  toJsonString(parser_pb.CellOutputSchema, output('right'))
                ),
              ],
            },
    })
    const record = (await store.getFileRecord(file.uri))!
    await operationLogStorage.appendTransaction(
      record.operationLogRef!,
      async () => `${JSON.stringify(conflict)}\n`
    )

    const reopened = await store.load(file.uri)
    const text = (nb: parser_pb.Notebook) =>
      nb.cells[0]!.outputs.flatMap((o) =>
        o.items.map((i) => new TextDecoder().decode(i.data))
      ).join('')
    expect(text(reopened)).toContain('conflicting')
    const writer = await store.createOperationLogSaveStore(file.uri, {
      actorId: 'recovery-editor',
    })
    reopened.cells[0]!.value = 'console.log("edited")'
    await writer.save(file.uri, reopened)
    const saved = await store.load(file.uri)
    expect(saved.cells[0]!.value).toBe('console.log("edited")')
    expect(text(saved)).toContain('conflicting')
    const history = parseOperationLog(await store.loadContent(file.uri))
    expect(history.operations).toEqual(
      expect.arrayContaining([...original.operations, conflict])
    )
    expect(
      history.operations.filter((op) => op.kind === `execution.${kind}`)
    ).toHaveLength(2)
    expect(JSON.stringify(history.operations)).not.toContain(
      'The saved output cannot be determined'
    )

    saved.cells[0]!.metadata[RunmeMetadataKey.LastRunID] = 'run-2'
    saved.cells[0]!.metadata[RunmeMetadataKey.ExecutionState] = 'running'
    saved.cells[0]!.outputs = []
    await writer.save(file.uri, saved)
    expect((await store.load(file.uri)).cells[0]!.outputs).toEqual([])
    saved.cells[0]!.metadata[RunmeMetadataKey.ExecutionState] = 'completed'
    saved.cells[0]!.outputs = [output('fresh output')]
    await writer.save(file.uri, saved)
    expect(text(await store.load(file.uri))).toBe('fresh output')
  }
)

describe('LocalNotebooks level-based Drive recovery', () => {
  function record(id: string, name = 'notebook.json'): LocalFileRecord {
    return {
      id: `local://file/${id}`,
      name,
      remoteId: `https://drive.google.com/file/d/${id}/view`,
      doc: '',
      md5Checksum: 'saved',
      lastRemoteChecksum: 'saved',
      lastSynced: '2026-09-18T21:01:31Z',
    }
  }

  it.each(['json', 'ipynb', 'runme'])(
    'requeues unchanged %s files with a saved error, but not healthy or conflicted files',
    async (extension) => {
      const store = createTestStore({})
      const base = record('failed', `notebook.${extension}`)
      if (extension === 'ipynb') {
        base.lastRemoteChecksum = 'raw-ipynb-bytes'
        base.ipynbPreservation = { baselineNotebookChecksum: 'saved' } as any
      }
      if (extension === 'runme')
        base.lastUpstreamVersion = {
          checksum: 'different-canonical-drive-order',
        }
      await store.files.put({
        ...base,
        lastSyncError: 'Google Drive authorization is required.',
      })
      await store.files.put({ ...base, id: 'local://file/healthy' })
      await store.files.put({
        ...base,
        id: 'local://file/conflict',
        lastSyncError: 'failed',
        conflict: {} as any,
      })
      await store.files.put({
        ...base,
        id: 'local://file/local',
        remoteId: 'local://file/local',
        lastSyncError: 'failed',
      })
      expect(await store.listDriveBackedFilesNeedingSync()).toEqual([base.id])
    }
  )

  it('retries an empty failed initial download without requiring a local edit', async () => {
    const store = createTestStore({})
    const base = {
      ...record('download'),
      md5Checksum: '',
      lastRemoteChecksum: '',
      lastSynced: '',
      lastSyncError: 'unauthorized',
    }
    await store.files.put(base)
    expect(await store.listDriveBackedFilesNeedingSync()).toEqual([base.id])
  })

  it('backfills a missing .runme checksum from OPFS and leaves healthy hashes cached', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    const base = record('opfs', 'notebook.runme')
    const snapshot = await operationLogStorage.initialize(
      base.id,
      '{"fixture":true}\n'
    )
    const read = vi.spyOn(operationLogStorage, 'read')
    await store.files.put({
      ...base,
      md5Checksum: '',
      operationLogRef: snapshot.ref,
    })
    expect(await store.listDriveBackedFilesNeedingSync()).toEqual([base.id])
    expect((await store.getFileRecord(base.id))?.md5Checksum).toBe(
      snapshot.checksum
    )
    expect((await store.getFileRecord(base.id))?.doc).toBe('')
    await store.listDriveBackedFilesNeedingSync()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps reconciling other files when an OPFS checksum cannot be read', async () => {
    const store = createTestStore({})
    const corrupt = {
      ...record('corrupt', 'corrupt.runme'),
      md5Checksum: '',
      operationLogRef: { storage: 'opfs' as const, path: 'missing' },
    }
    await store.files.put(corrupt)
    await store.files.put({ ...record('dirty'), md5Checksum: 'new' })
    expect(await store.listDriveBackedFilesNeedingSync()).toEqual([
      corrupt.id,
      'local://file/dirty',
    ])
    const statuses = await listStatuses(store)
    expect(
      statuses.find(
        (row: { localUri: string; syncStatus: string }) =>
          row.localUri === corrupt.id
      )?.syncStatus
    ).toBe('error')
    expect(statuses).toHaveLength(2)
  })

  it('rebuilds pending work after restart without persisting retry deadlines', async () => {
    const files = createMockTable<LocalFileRecord>()
    const first = createTestStore({}, { files })
    const base = { ...record('retry'), md5Checksum: 'new' }
    await files.put(base)
    Object.assign(first, {
      syncFileInner: vi.fn().mockRejectedValue(new Error('offline')),
    })
    await expect(first.sync(base.id)).rejects.toThrow('offline')
    expect(await files.get(base.id)).toMatchObject({
      lastSyncError: 'Error: offline',
      lastSynced: base.lastSynced,
    })
    expect(await files.get(base.id)).not.toHaveProperty('nextSyncAttemptAt')
    expect(await files.get(base.id)).not.toHaveProperty('syncFailureCount')
    first.stopSyncQueue()
    const reloaded = createTestStore({}, { files })
    const sync = vi.fn(async () => {
      await files.update(base.id, { lastRemoteChecksum: 'new' })
    })
    Object.assign(reloaded, {
      syncFileInner: sync,
      enqueueMarkdownSync: vi.fn(),
      enqueueIpynbSync: vi.fn(),
    })
    expect(await reloaded.reconcileDriveBackedFiles()).toEqual([base.id])
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1))
    await vi.waitFor(async () =>
      expect((await files.get(base.id))?.lastSyncError).toBeUndefined()
    )
    expect(await reloaded.listDriveBackedFilesNeedingSync()).toEqual([])
    reloaded.stopSyncQueue()
  })

  it('enqueues while signed out and wakes the same work after auth recovery', async () => {
    const store = createTestStore({})
    const base = { ...record('auth'), lastSyncError: 'unauthorized' }
    await store.files.put(base)
    const sync = vi.fn(async () => {
      await store.files.update(base.id, {
        lastRemoteChecksum: base.md5Checksum,
      })
    })
    Object.assign(store, {
      syncFileInner: sync,
      enqueueMarkdownSync: vi.fn(),
      enqueueIpynbSync: vi.fn(),
    })
    store.setDriveSyncAvailable(false)
    expect(await store.reconcileDriveBackedFiles()).toEqual([base.id])
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(sync).not.toHaveBeenCalled()
    store.setDriveSyncAvailable(true)
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1))
    store.stopSyncQueue()
  })

  it('honors a one-slot configuration and keeps queued work after auth loss', async () => {
    const store = createTestStore({}, { driveSyncConcurrency: 1 })
    for (const id of ['one', 'two', 'three'])
      await store.files.put({ ...record(id), md5Checksum: 'new' })
    const releases: Array<() => void> = []
    const sync = vi.fn(
      () => new Promise<void>((resolve) => releases.push(resolve))
    )
    Object.assign(store, {
      syncFileInner: sync,
      enqueueMarkdownSync: vi.fn(),
      enqueueIpynbSync: vi.fn(),
    })
    expect(await store.reconcileDriveBackedFiles()).toHaveLength(3)
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1))
    store.setDriveSyncAvailable(false)
    releases.shift()!()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(sync).toHaveBeenCalledTimes(1)
    store.setDriveSyncAvailable(true)
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2))
    releases.shift()!()
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(3))
    releases.shift()!()
    store.stopSyncQueue()
  })
  it('recovers a failed first download after reload without an edit or an upload', async () => {
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          kind: parser_pb.CellKind.MARKUP,
          value: 'recovered remote content',
        }),
      ],
    })
    const remote = toJsonString(parser_pb.NotebookSchema, notebook)
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('authorization required'))
      .mockResolvedValue(notebook)
    const drive = {
      getMetadata: vi.fn(async () => ({ name: 'notebook.json' })),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: md5(remote),
        headRevisionId: 'r1',
      })),
      load,
      saveContent: vi.fn(),
    }
    const files = createMockTable<LocalFileRecord>()
    const initial = createTestStore(drive, { files })
    const base = {
      ...record('download'),
      md5Checksum: '',
      lastRemoteChecksum: '',
      lastSynced: '',
    }
    await files.put(base)
    await expect(initial.sync(base.id)).rejects.toThrow(
      'authorization required'
    )
    const restored = createTestStore(drive, { files })
    Object.assign(restored, {
      enqueueMarkdownSync: vi.fn(),
      enqueueIpynbSync: vi.fn(),
    })
    await restored.reconcileDriveBackedFiles({ retryErrors: true })
    expect((await restored.load(base.id)).cells[0].value).toBe(
      'recovered remote content'
    )
    await vi.waitFor(async () =>
      expect((await files.get(base.id))?.lastSyncError).toBeUndefined()
    )
    expect((await files.get(base.id))?.lastSynced).toBeTruthy()
    expect(drive.saveContent).not.toHaveBeenCalled()
    expect(await restored.listDriveBackedFilesNeedingSync()).toEqual([])
  })

  it('serializes independent controllers and continues past a failed file', async () => {
    const files = createMockTable<LocalFileRecord>()
    const coordinator = createTestDriveSyncCoordinator()
    const first = createTestStore(
      {},
      { files, driveSyncCoordinator: coordinator }
    )
    const second = createTestStore(
      {},
      { files, driveSyncCoordinator: coordinator }
    )
    await files.put({ ...record('failure'), md5Checksum: 'new' })
    await files.put({ ...record('success'), md5Checksum: 'new' })
    const inner = vi.fn(async (uri: string) => {
      if (uri.endsWith('failure')) throw new Error('unavailable')
      await files.update(uri, { lastRemoteChecksum: 'new' })
    })
    for (const store of [first, second])
      Object.assign(store, {
        syncFileInner: inner,
        enqueueMarkdownSync: vi.fn(),
        enqueueIpynbSync: vi.fn(),
      })
    await Promise.all([
      first.reconcileDriveBackedFiles(),
      second.reconcileDriveBackedFiles(),
    ])
    await vi.waitFor(() =>
      expect(
        inner.mock.calls.filter(([uri]) => uri.endsWith('failure'))
      ).toHaveLength(2)
    )
    await vi.waitFor(async () =>
      expect(
        (await files.get('local://file/success'))?.lastRemoteChecksum
      ).toBe('new')
    )
    expect((await files.get('local://file/success'))?.lastRemoteChecksum).toBe(
      'new'
    )
    expect((await files.get('local://file/failure'))?.lastSyncError).toContain(
      'unavailable'
    )
  })

  it('does not overwrite a newer checksum published while OPFS backfill is reading', async () => {
    const operationLogStorage = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage })
    const base = record('race', 'notebook.runme')
    const snapshot = await operationLogStorage.initialize(
      base.id,
      '{"older":true}\n'
    )
    await store.files.put({
      ...base,
      md5Checksum: '',
      operationLogRef: snapshot.ref,
    })
    vi.spyOn(operationLogStorage, 'read').mockImplementationOnce(async () => {
      await store.files.update(base.id, { md5Checksum: 'newer-append' })
      return snapshot
    })
    await store.listDriveBackedFilesNeedingSync()
    expect((await store.getFileRecord(base.id))?.md5Checksum).toBe(
      'newer-append'
    )
  })
})

describe('durable direct Drive creation', () => {
  it('persists input before I/O and replays it after controller restart without opening a tab', async () => {
    const first = createTestStore({})
    const notebook = create(parser_pb.NotebookSchema, { cells: [] })
    const result = {
      fileId: 'created',
      fileName: 'created.runme',
      remoteUri: 'https://drive.google.com/file/d/created/view',
      localUri: 'local://file/created',
    }
    const replay = vi
      .spyOn(driveTransfer, 'completeDriveNotebookCreation')
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValue(result)
    try {
      await expect(
        first.createDriveNotebookRequest(
          notebook,
          'folder',
          'created.runme',
          'key'
        )
      ).rejects.toThrow('lost response')
      const pending = await first.driveCreates.get('key')
      expect(pending!.notebookJson).toBe('')
      expect(
        JSON.parse(
          await (first as any).payloadStorage.read(pending!.payloadRef)
        )
      ).toEqual({})
      expect(pending?.lastError).toContain('lost response')
      first.stopSyncQueue()
      const second = createTestStore({})
      second.driveCreates = first.driveCreates
      ;(second as any).defaultPayloadStorage = (first as any).payloadStorage
      await second.reconcileDriveBackedFiles()
      await vi.waitFor(async () =>
        expect((await second.driveCreates.get('key'))?.result).toEqual(result)
      )
      expect(replay).toHaveBeenLastCalledWith(
        expect.anything(),
        'folder',
        'created.runme',
        { createOperationId: 'key', background: true }
      )
      expect((await second.driveCreates.get('key'))?.notebookJson).toBe('')
      second.stopSyncQueue()
    } finally {
      replay.mockRestore()
      first.stopSyncQueue()
    }
  })

  it('rejects key reuse with changed input before another Drive mutation', async () => {
    const store = createTestStore({})
    const replay = vi
      .spyOn(driveTransfer, 'completeDriveNotebookCreation')
      .mockRejectedValue(new Error('offline'))
    try {
      const notebook = create(parser_pb.NotebookSchema, { cells: [] })
      await expect(
        store.createDriveNotebookRequest(notebook, 'folder', 'a.runme', 'same')
      ).rejects.toThrow('offline')
      await expect(
        store.createDriveNotebookRequest(notebook, 'folder', 'b.runme', 'same')
      ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
      expect(replay).toHaveBeenCalledTimes(1)
    } finally {
      store.stopSyncQueue()
      replay.mockRestore()
    }
  })
})

describe('creation recovery safety', () => {
  it('retains corrupt payloads, displays the failure, and never calls Drive', async () => {
    const store = createTestStore({})
    const replay = vi.spyOn(driveTransfer, 'completeDriveNotebookCreation')
    const request = {
      id: 'corrupt',
      folder: 'folder',
      name: 'a.runme',
      notebookJson: 'damaged',
      fingerprint: 'original',
    }
    await store.driveCreates.put(request)
    try {
      await expect(store.sync('drive-create:corrupt')).rejects.toThrow(
        'checksum mismatch'
      )
      expect(replay).not.toHaveBeenCalled()
      expect((await store.driveCreates.get('corrupt'))?.notebookJson).toBe(
        'damaged'
      )
      expect(await listStatuses(store)).toContainEqual(
        expect.objectContaining({
          localUri: 'drive-create:corrupt',
          syncStatus: 'error',
          lastError: expect.stringContaining('checksum mismatch'),
        })
      )
    } finally {
      store.stopSyncQueue()
      replay.mockRestore()
    }
  })

  it('retains unfinished requests but expires completed receipts after seven days', async () => {
    const store = createTestStore({})
    store.setDriveSyncAvailable(false)
    const request = {
      id: 'pending',
      folder: 'folder',
      name: 'a.runme',
      notebookJson: '{}',
      fingerprint: 'hash',
    }
    await store.driveCreates.put(request)
    await store.driveCreates.put({
      ...request,
      id: 'complete',
      completedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
      result: { fileId: 'done' } as any,
    })
    try {
      await store.reconcileDriveBackedFiles()
      expect(await store.driveCreates.get('pending')).toEqual(request)
      expect(await store.driveCreates.get('complete')).toBeUndefined()
    } finally {
      store.stopSyncQueue()
    }
  })
})

it('allows unrelated source, export, and creation across controllers sharing an origin lock', async () => {
  const coordinator = createTestDriveSyncCoordinator()
  const a = createTestStore({}, { driveSyncCoordinator: coordinator })
  const b = createTestStore({}, { driveSyncCoordinator: coordinator })
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const source = vi
    .spyOn(a as any, 'performSyncFile')
    .mockImplementation(async () => {
      await blocked
    })
  const exporting = vi
    .spyOn(b as any, 'performIpynbSync')
    .mockResolvedValue(undefined)
  const creating = vi
    .spyOn(b as any, 'performDriveCreate')
    .mockResolvedValue({})
  try {
    const first = a.sync('local://file/source')
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce())
    const others = [
      b.syncIpynbFile('local://file/export'),
      b.sync('drive-create:pending'),
    ]
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(exporting).toHaveBeenCalledOnce()
    expect(creating).toHaveBeenCalledOnce()
    release()
    await Promise.all([first, ...others])
    expect(exporting).toHaveBeenCalledOnce()
    expect(creating).toHaveBeenCalledOnce()
  } finally {
    release()
    a.stopSyncQueue()
    b.stopSyncQueue()
  }
})

it('uses the default ten-slot pool but shares a claim across source and exports', async () => {
  const store = createTestStore({})
  const starts: string[] = []
  let releaseA!: () => void, releaseB!: () => void
  const run = (kind: string, uri: string, operation: () => Promise<void>) =>
    (store as any).queueDriveWork(kind, uri, operation, {
      immediate: true,
    }) as Promise<void>
  const a = run('source', 'local://file/a', async () => {
    starts.push('source:a')
    await new Promise<void>((r) => {
      releaseA = r
    })
  })
  await vi.waitFor(() => expect(starts).toEqual(['source:a']))
  const same = run('source', 'local://file/a', async () => {
    starts.push('duplicate')
  })
  const derived = run('ipynb', 'local://file/a', async () => {
    starts.push('export:a')
  })
  const b = run('source', 'local://file/b', async () => {
    starts.push('source:b')
    await new Promise<void>((r) => {
      releaseB = r
    })
  })
  try {
    await vi.waitFor(() => expect(starts).toContain('source:b'))
    expect(starts).not.toContain('export:a')
    expect(await store.getDriveQueueMetrics()).toMatchObject({
      active: 2,
      depth: 1,
      blockedByFile: 1,
      concurrency: 10,
    })
    releaseA()
    await Promise.all([a, same, derived])
    expect(starts).toEqual(['source:a', 'source:b', 'export:a'])
  } finally {
    releaseA()
    releaseB()
    await Promise.all([a, same, derived, b])
    store.stopSyncQueue()
  }
})

it('retains same-creation exclusion across controllers after removing the global lock', async () => {
  const coordinator = createTestDriveSyncCoordinator()
  const a = createTestStore({}, { driveSyncCoordinator: coordinator })
  const b = createTestStore({}, { driveSyncCoordinator: coordinator })
  let release!: () => void
  const firstCreate = vi
    .spyOn(a as any, 'performDriveCreate')
    .mockImplementation(
      () =>
        new Promise((r) => {
          release = () => r({})
        })
    )
  const secondCreate = vi
    .spyOn(b as any, 'performDriveCreate')
    .mockResolvedValue({})
  const first = a.sync('drive-create:one-id')
  await vi.waitFor(() => expect(firstCreate).toHaveBeenCalledOnce())
  const second = b.sync('drive-create:one-id')
  try {
    await new Promise((r) => setTimeout(r, 10))
    expect(secondCreate).not.toHaveBeenCalled()
    release()
    await Promise.all([first, second])
    expect(secondCreate).toHaveBeenCalledOnce()
  } finally {
    release()
    a.stopSyncQueue()
    b.stopSyncQueue()
  }
})

describe('SharedWorker metadata discovery', () => {
  it('deduplicates edits and scans while preserving an explicit source sync', async () => {
    const store = createTestStore({}, { driveSyncConcurrency: 1 })
    const makeRecord = (id: string) => ({
      id: `local://file/${id}`,
      name: `${id}.json`,
      remoteId: `https://drive.google.com/file/d/${id}/view`,
      doc: '{}',
      md5Checksum: 'new',
      lastRemoteChecksum: 'old',
      lastSynced: new Date().toISOString(),
    })
    const first = makeRecord('blocker'),
      target = makeRecord('target')
    await store.files.put(first)
    await store.files.put(target)
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const inner = vi.fn(async (uri: string) => {
      if (uri === first.id) await blocked
      await store.files.update(uri, { lastRemoteChecksum: 'new' })
    })
    Object.assign(store, {
      syncFileInner: inner,
      enqueueIpynbSync: vi.fn(),
      enqueueMarkdownSync: vi.fn(),
    })
    const active = store.sync(first.id)
    try {
      await vi.waitFor(() => expect(inner).toHaveBeenCalledWith(first.id))
      const manual = store.sync(target.id)
      for (let i = 0; i < 3; i++) {
        await store.reconcileDriveBackedFiles()
        ;(store as any).enqueueSync(target.id)
      }
      expect(await store.getDriveQueueMetrics()).toMatchObject({
        depth: 1,
        active: 1,
      })
      release()
      await vi.waitFor(() => expect(inner).toHaveBeenCalledWith(target.id))
      await Promise.all([active, manual])
      expect(inner).toHaveBeenCalledTimes(2)
      expect((await store.getDriveQueueMetrics()).depth).toBe(0)
    } finally {
      release()
      store.stopSyncQueue()
      await active
    }
  })

  it('preserves terminal failures and local bytes without reconstructing their retries', async () => {
    const files = createMockTable<LocalFileRecord>()
    const store = createTestStore({}, { files })
    const uri = 'local://file/conversion'
    const error = new Error(
      'Drive request failed (400 ): ' +
        JSON.stringify({
          error: {
            errors: [{ reason: 'conversionUnsupportedConversionPath' }],
          },
        })
    )
    const base = {
      id: uri,
      name: 'example.json',
      remoteId: 'https://drive.google.com/file/d/conversion/view',
      doc: '{"cells":[]}',
      md5Checksum: 'new',
      lastRemoteChecksum: 'old',
      lastSynced: '',
    }
    await files.put(base)
    const sync = vi.fn().mockRejectedValue(error)
    Object.assign(store, {
      syncFileInner: sync,
      enqueueIpynbSync: vi.fn(),
      enqueueMarkdownSync: vi.fn(),
    })
    try {
      await expect(store.sync(uri)).rejects.toThrow(
        'conversionUnsupportedConversionPath'
      )
      expect((await store.getDriveQueueMetrics()).depth).toBe(0)
      expect(
        await store.reconcileDriveBackedFiles({ retryErrors: true })
      ).toEqual([])
      expect(await files.get(uri)).toMatchObject({
        doc: base.doc,
        lastSyncError: String(error),
      })
      expect((await store.getSyncState(uri)).status).toBe('error')
    } finally {
      store.stopSyncQueue()
    }
    const restarted = createTestStore({}, { files })
    try {
      expect(await restarted.reconcileDriveBackedFiles()).toEqual([])
      expect((await restarted.getDriveQueueMetrics()).depth).toBe(0)
      const repaired = vi.fn().mockResolvedValue(undefined)
      Object.assign(restarted, {
        syncFileInner: repaired,
        enqueueIpynbSync: vi.fn(),
      })
      await restarted.sync(uri)
      expect(repaired).toHaveBeenCalledOnce()
      expect((await files.get(uri))?.lastSyncError).toBeUndefined()
    } finally {
      restarted.stopSyncQueue()
    }
  })

  it('stops a legacy upload when fresh metadata identifies a native destination', async () => {
    const getMetadata = vi.fn().mockResolvedValue({
      name: 'Native Doc',
      mimeType: 'application/vnd.google-apps.document',
    })
    const upload = vi.fn()
    const store = createTestStore({ getMetadata, saveContent: upload })
    const uri = 'local://file/unknown-type'
    await store.files.put({
      id: uri,
      name: 'legacy.json',
      remoteId: 'https://drive.google.com/file/d/native/view',
      doc: '{}',
      md5Checksum: 'dirty',
      lastRemoteChecksum: '',
      lastSynced: '',
    })
    try {
      await expect(store.sync(uri)).rejects.toThrow(
        'RUNME_UNSUPPORTED_DRIVE_FILE'
      )
      expect(getMetadata).toHaveBeenCalledOnce()
      expect(upload).not.toHaveBeenCalled()
      expect((await store.files.get(uri))?.mimeType).toBe(
        'application/vnd.google-apps.document'
      )
      expect(await store.reconcileDriveBackedFiles()).toEqual([])
    } finally {
      store.stopSyncQueue()
    }
  })

  it('does not resurrect rejected creation requests on reconciliation', async () => {
    const store = createTestStore({})
    const lastError =
      'Error: Drive request failed (400 ): {"error":{"errors":[{"reason":"conversionUnsupportedConversionPath"}]}}'
    await store.driveCreates.put({
      id: 'rejected',
      folder: 'folder',
      name: 'a.runme',
      notebookJson: 'preserved payload',
      fingerprint: 'hash',
      lastError,
    })
    try {
      await store.reconcileDriveBackedFiles({ retryErrors: true })
      expect((await store.getDriveQueueMetrics()).depth).toBe(0)
      expect(await store.driveCreates.get('rejected')).toMatchObject({
        notebookJson: 'preserved payload',
        lastError,
      })
      expect(await listStatuses(store)).toContainEqual(
        expect.objectContaining({
          localUri: 'drive-create:rejected',
          syncStatus: 'error',
          lastError,
        })
      )
    } finally {
      store.stopSyncQueue()
    }
  })

  it('never uploads native Workspace files, even with notebook extensions or an old retry error', async () => {
    const upload = vi.fn()
    const store = createTestStore({ saveContent: upload })
    const uri = 'local://file/native'
    await store.files.put({
      id: uri,
      name: 'looks-like-a-notebook.runme',
      mimeType: 'application/vnd.google-apps.document',
      remoteId: 'https://drive.google.com/file/d/native/view',
      doc: 'keep these local bytes',
      md5Checksum: 'dirty',
      lastRemoteChecksum: '',
      lastSynced: '',
      lastSyncError: 'old error',
    })
    try {
      expect(await store.reconcileDriveBackedFiles()).toEqual([])
      await expect(store.sync(uri)).rejects.toThrow(
        'RUNME_UNSUPPORTED_DRIVE_FILE'
      )
      expect(upload).not.toHaveBeenCalled()
      expect((await store.files.get(uri))?.doc).toBe('keep these local bytes')
      expect((await store.getDriveQueueMetrics()).depth).toBe(0)
    } finally {
      store.stopSyncQueue()
    }
  })

  it('does not enqueue a large folder of untouched Drive placeholders', async () => {
    const logs = new MemoryOperationLogStorage()
    const read = vi.spyOn(logs, 'read')
    const store = createTestStore({}, { operationLogStorage: logs })
    ;(store as any).runtime = { owner: true }
    for (let i = 0; i < 1_000; i++) {
      await store.addFile(
        `https://drive.google.com/file/d/listed-${i}/view`,
        `listed-${i}.runme`
      )
    }
    expect(await store.reconcileDriveBackedFiles()).toEqual([])
    expect(await store.reconcileDriveBackedFiles()).toEqual([])
    expect((await store.getDriveQueueMetrics()).depth).toBe(0)
    const statuses = await listStatuses(store)
    expect(statuses).toHaveLength(1_000)
    expect(statuses.every((row) => row.syncStatus === 'not-downloaded')).toBe(
      true
    )
    expect(read).not.toHaveBeenCalled()
    store.stopSyncQueue()
  })

  it('retains materialized, dirty, failed and pending-create records without scanning OPFS', async () => {
    const logs = new MemoryOperationLogStorage()
    const read = vi.spyOn(logs, 'read')
    const store = createTestStore({}, { operationLogStorage: logs })
    ;(store as any).runtime = { owner: true }
    const base = {
      name: 'notebook.runme',
      remoteId: 'https://drive.google.com/file/d/a/view',
      doc: '',
      md5Checksum: '',
      lastRemoteChecksum: '',
      lastSynced: '',
    }
    const records: LocalFileRecord[] = [
      {
        ...base,
        id: 'local://file/opfs',
        operationLogRef: {
          storage: 'opfs',
          path: 'missing-must-report-on-processing',
        },
      },
      {
        ...base,
        id: 'local://file/json',
        name: 'legacy.json',
        doc: '{"cells":[]}',
      },
      {
        ...base,
        id: 'local://file/ipynb',
        name: 'legacy.ipynb',
        doc: '{"cells":[]}',
      },
      {
        ...base,
        id: 'local://file/error',
        lastSyncError: 'Failed first download',
      },
      {
        ...base,
        id: 'local://file/create',
        remoteId: '',
        parentRemoteIdWhenCreated:
          'https://drive.google.com/drive/folders/parent',
      },
      {
        ...base,
        id: 'local://file/dirty',
        md5Checksum: 'new',
        lastRemoteChecksum: 'old',
      },
    ]
    for (const record of records) await store.files.put(record)
    await store.files.put({
      ...base,
      id: 'local://file/clean',
      md5Checksum: 'same',
      lastRemoteChecksum: 'same',
    })
    await store.files.put({
      ...records[0],
      id: 'local://file/conflict',
      conflict: {
        detectedAt: '2026-09-23T00:00:00Z',
        upstreamChecksum: 'remote',
        localChecksumAtDetection: 'local',
      },
    })
    expect(await store.listDriveBackedFilesNeedingSync()).toEqual(
      records.map((record) => record.id).sort()
    )
    expect(read).not.toHaveBeenCalled()
  })

  it('selects unknown checksums without reading OPFS or marking the mirror clean', async () => {
    const logs = new MemoryOperationLogStorage()
    const read = vi.spyOn(logs, 'read')
    const store = createTestStore({}, { operationLogStorage: logs })
    ;(store as any).runtime = { owner: true }
    const uri = 'local://file/unread-first-download'
    await store.files.put({
      id: uri,
      name: 'pending.runme',
      remoteId: 'https://drive.google.com/file/d/pending/view',
      doc: '',
      md5Checksum: '',
      lastRemoteChecksum: '',
      lastSynced: '',
      operationLogRef: { storage: 'opfs', path: 'missing' },
    })
    expect((await store.getSyncState(uri)).status).toBe('pending')
    expect(await store.listDriveBackedFilesNeedingSync()).toContain(uri)
    await listStatuses(store)
    expect(read).not.toHaveBeenCalled()
  })
})

describe('LocalNotebooks local-first open', () => {
  /** Seed a real local journal, then make its Drive baseline stale. */
  async function cachedNotebook() {
    const store = createTestStore({})
    await store.folders.put({
      id: LOCAL_FOLDER_URI,
      name: 'Local',
      remoteId: '',
      children: [],
      lastSynced: '',
    })
    const file = await store.create(LOCAL_FOLDER_URI, 'cached.runme')
    const journal = await store.createOperationLogSaveStore(file.uri, {
      actorId: 'local-first-test',
    })
    await journal.save(
      file.uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'cell',
            kind: parser_pb.CellKind.CODE,
            languageId: 'python',
            value: 'print("local")',
          }),
        ],
      })
    )
    store.stopSyncQueue()
    await store.files.update(file.uri, {
      remoteId: 'https://drive.google.com/file/d/cached/view',
      lastSynced: '2020-01-01T00:00:00Z',
    })
    return { store, uri: file.uri }
  }

  it('keeps edits made through a captured view without deleting later unseen cells', async () => {
    const { store, uri } = await cachedNotebook()
    store.setDriveSyncAvailable(false)
    try {
      const view = await store.createOperationLogSaveStore(uri, {
        actorId: 'view',
      })
      const other = await store.createOperationLogSaveStore(uri, {
        actorId: 'other',
      })
      other.initialNotebook.cells.push(
        create(parser_pb.CellSchema, {
          refId: 'unseen-cell',
          kind: parser_pb.CellKind.MARKUP,
          value: 'appended after the view was captured',
        })
      )
      await other.save(uri, other.initialNotebook)
      // Mutating the returned snapshot must not mutate the adapter baseline.
      view.initialNotebook.cells[0].value = 'edited captured cell'
      await view.save(uri, view.initialNotebook)

      const reopened = await store.load(uri)
      expect(reopened.cells.map((cell) => cell.value)).toEqual([
        'edited captured cell',
        'appended after the view was captured',
      ])
    } finally {
      store.stopSyncQueue()
    }
  })

  it.each(['json', 'ipynb'])(
    'opens a newly created empty %s notebook while offline',
    async (format) => {
      const drive = { create: vi.fn() }
      const store = createTestStore(drive)
      store.setDriveSyncAvailable(false)
      const parent = 'local://folder/drive'
      await store.folders.put({
        id: parent,
        name: 'Drive',
        remoteId: 'https://drive.google.com/drive/folders/parent',
        children: [],
        lastSynced: '',
      })
      const sync = vi
        .spyOn(store as any, 'syncFile')
        .mockImplementation(() => new Promise(() => {}))
      try {
        const file = await store.create(parent, `empty.${format}`)
        sync.mockClear() // Creation itself schedules an asynchronous sync.
        const opened = vi.fn()
        const load = store.load(file.uri).then(opened)
        await vi.waitFor(() => expect(opened).toHaveBeenCalled())
        await load
        expect(opened.mock.calls[0][0].cells).toEqual([])
        expect(sync).not.toHaveBeenCalled()
        expect(drive.create).not.toHaveBeenCalled()
        expect((await store.getSyncState(file.uri)).status).toBe(
          'pending-upstream-create'
        )
      } finally {
        store.stopSyncQueue()
      }
    }
  )

  it('opens cached OPFS content while an unrelated Drive queue item is blocked', async () => {
    const { store, uri } = await cachedNotebook()
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const run = vi.fn(() => blocked)
    const sync = (store as any).queueDriveWork('source', 'other', run, {
      immediate: true,
    })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    try {
      const opened = vi.fn()
      const load = store.load(uri).then(opened)
      await vi.waitFor(() => expect(opened).toHaveBeenCalled())
      expect(opened.mock.calls[0][0].cells[0].value).toBe('print("local")')
      await load
    } finally {
      store.stopSyncQueue()
      release()
      await sync
    }
  })

  it('opens offline without calling Drive and preserves a pending reconciliation', async () => {
    const { store, uri } = await cachedNotebook()
    store.setDriveSyncAvailable(false)
    const source = vi.spyOn(store as any, 'performSyncFile')
    try {
      expect((await store.load(uri)).cells[0].value).toBe('print("local")')
      expect(source).not.toHaveBeenCalled()
      expect(
        (store as any).workQueue.nextAttempt(`source:${uri}`)
      ).toBeDefined()
    } finally {
      store.stopSyncQueue()
    }
  })

  it('creates, opens, edits and reopens locally while upstream creation is blocked', async () => {
    const drive = { create: vi.fn(() => new Promise(() => {})) }
    const store = createTestStore(drive)
    store.setDriveSyncAvailable(false)
    const parent = 'local://folder/drive'
    await store.folders.put({
      id: parent,
      name: 'Drive',
      remoteId: 'https://drive.google.com/drive/folders/parent',
      children: [],
      lastSynced: '',
    })
    try {
      const file = await store.create(parent, 'new.runme')
      const opened = vi.fn()
      const load = store.load(file.uri).then(opened)
      await vi.waitFor(() => expect(opened).toHaveBeenCalled())
      await load
      const notebook = opened.mock.calls[0][0]
      const journal = await store.createOperationLogSaveStore(file.uri, {
        actorId: 'offline-editor',
      })
      notebook.cells.push(
        create(parser_pb.CellSchema, {
          refId: 'offline-cell',
          kind: parser_pb.CellKind.MARKUP,
          value: 'written before Drive creation',
        })
      )
      await journal.save(file.uri, notebook)
      expect((await store.load(file.uri)).cells[0].value).toBe(
        'written before Drive creation'
      )
      expect((await store.getSyncState(file.uri)).status).toBe(
        'pending-upstream-create'
      )
      expect(drive.create).not.toHaveBeenCalled()
      expect(
        (await store.getFileRecord(file.uri))?.driveCreateOperationId
      ).toBeTruthy()
    } finally {
      store.stopSyncQueue()
    }
  })

  it.each(['json', 'ipynb'])(
    'opens a cached %s notebook without awaiting sync',
    async (format) => {
      const store = createTestStore({})
      const uri = await store.addFile(
        'https://drive.google.com/file/d/cached/view',
        `cached.${format}`
      )
      await store.files.update(uri, {
        doc: notebookJson('cached legacy content'),
      })
      const sync = vi
        .spyOn(store as any, 'syncFile')
        .mockImplementation(() => new Promise(() => {}))
      try {
        const opened = vi.fn()
        const load = store.load(uri).then(opened)
        await vi.waitFor(() => expect(opened).toHaveBeenCalled())
        await load
        expect(opened.mock.calls[0][0].cells[0].value).toBe(
          'cached legacy content'
        )
        expect(sync).not.toHaveBeenCalled()
      } finally {
        store.stopSyncQueue()
      }
    }
  )

  it.each(['runme', 'json', 'ipynb'])(
    'propagates a first-download failure for uncached %s instead of returning an empty notebook',
    async (format) => {
      const store = createTestStore({})
      const uri = await store.addFile(
        'https://drive.google.com/file/d/uncached/view',
        `uncached.${format}`
      )
      // A metadata timestamp alone cannot establish that content is cached.
      await store.files.update(uri, { lastSynced: new Date().toISOString() })
      vi.spyOn(store as any, 'syncFile').mockRejectedValue(
        new Error('offline first download')
      )
      await expect(store.load(uri)).rejects.toThrow('offline first download')
    }
  )
})

describe('OPFS notebook payload migration', () => {
  const uri = 'local://file/payload'
  const baseline = (name = 'payload.json'): LocalFileRecord => ({
    id: uri,
    name,
    remoteId: uri,
    doc: notebookJson('original'),
    md5Checksum: 'local',
    lastRemoteChecksum: '',
    lastSynced: '',
  })

  it.each(['payload.json', 'payload.ipynb'])(
    'migrates %s without changing bytes and reopens/edits it',
    async (name) => {
      const store = createTestStore({})
      const record = baseline(name)
      await store.files.put(record)
      await (store as any).migrateFilePayloads()
      const raw = await store.files.get(uri)
      expect(raw?.doc).toBe('')
      expect(raw?.contentRef?.storage).toBe('opfs')
      expect((await store.getFileRecord(uri))?.doc).toBe(record.doc)
      const next = createTestStore({}, { files: store.files as any })
      expect((await next.getFileRecord(uri))?.doc).toBe(record.doc)
      const notebook = create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            refId: 'edited',
            kind: parser_pb.CellKind.CODE,
            languageId: 'python',
            value: 'print("edited")',
          }),
        ],
      })
      await next.save(uri, notebook)
      expect((await next.getFileRecord(uri))?.doc).toContain('edited')
      expect((await next.files.get(uri))?.doc).toBe('')
      // The previous immutable generation stays readable after a new save.
      expect(await (next as any).payloadStorage.read(raw!.contentRef)).toBe(
        record.doc
      )
      next.stopSyncQueue()
    }
  )

  it('serializes a slow save before a newer full-content save', async () => {
    const store = createTestStore({})
    await store.files.put(baseline())
    const payloads = (store as any).payloadStorage as MemoryFilePayloadStorage
    const write = payloads.write.bind(payloads)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const writes = vi
      .spyOn(payloads, 'write')
      .mockImplementationOnce(async (content) => {
        await gate
        return write(content)
      })
    const first = store.save(
      uri,
      create(parser_pb.NotebookSchema, {
        cells: [
          create(parser_pb.CellSchema, {
            value: 'older',
            kind: parser_pb.CellKind.CODE,
          }),
        ],
      })
    )
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1))
    const second = store.saveContent(
      uri,
      notebookJson('newer'),
      'application/json'
    )
    try {
      // A later invocation must not publish while the earlier write is suspended.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(writes).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await Promise.all([first, second])
      store.stopSyncQueue()
    }
    expect((await store.getFileRecord(uri))?.doc).toContain('newer')
  })

  it('continues queued saves after a failed write and captures the submitted notebook', async () => {
    const store = createTestStore({})
    await store.files.put(baseline())
    vi.spyOn((store as any).payloadStorage, 'write').mockRejectedValueOnce(
      new Error('interrupted')
    )
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          value: 'submitted',
          kind: parser_pb.CellKind.CODE,
        }),
      ],
    })
    const first = store.saveContent(
      uri,
      notebookJson('failed'),
      'application/json'
    )
    const second = store.save(uri, notebook)
    notebook.cells[0].value = 'not yet saved'
    try {
      await expect(first).rejects.toThrow('interrupted')
      await second
      expect((await store.load(uri)).cells[0].value).toBe('submitted')
    } finally {
      store.stopSyncQueue()
    }
  })

  it('saves recovered content without reading the damaged previous payload', async () => {
    const store = createTestStore({})
    await store.files.put(baseline())
    await (store as any).migrateFilePayloads()
    const payloads = (store as any).payloadStorage as MemoryFilePayloadStorage
    payloads.values.clear()
    const read = vi.spyOn(payloads, 'read')
    try {
      await store.saveContent(
        uri,
        notebookJson('recovered'),
        'application/json'
      )
      expect(read).not.toHaveBeenCalled()
      expect((await store.load(uri)).cells[0].value).toBe('recovered')
      await store.save(
        uri,
        create(parser_pb.NotebookSchema, {
          cells: [
            create(parser_pb.CellSchema, {
              value: 'rerun',
              kind: parser_pb.CellKind.CODE,
            }),
          ],
        })
      )
      expect((await store.load(uri)).cells[0].value).toBe('rerun')
    } finally {
      store.stopSyncQueue()
    }
  })

  it('opens, edits, and reopens a healthy log despite a missing pending initialization payload', async () => {
    const logs = new MemoryOperationLogStorage()
    const store = createTestStore({}, { operationLogStorage: logs })
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          value: 'healthy',
          kind: parser_pb.CellKind.CODE,
        }),
      ],
    })
    const conversion = await convertLegacyNotebookFileToRunme(
      encodeRunmeNotebook(notebook),
      'source.json'
    )
    const stored = await logs.initialize(uri, conversion.content)
    const payloads = (store as any).payloadStorage as MemoryFilePayloadStorage
    const pendingInitializationRef = await payloads.write(
      'unreadable pending bytes'
    )
    payloads.values.clear()
    await store.files.put({
      ...baseline('payload.runme'),
      doc: '',
      operationLogRef: stored.ref,
      pendingInitializationRef,
    })
    try {
      expect((await store.load(uri)).cells[0].value).toBe('healthy')
      const editor = await store.createOperationLogSaveStore(uri, {
        actorId: 'recovery-test',
      })
      editor.initialNotebook.cells[0].value = 'edited and rerun'
      await editor.save(uri, editor.initialNotebook)
      expect((await store.load(uri)).cells[0].value).toBe('edited and rerun')
      expect((await store.files.get(uri))?.pendingInitializationRef).toEqual(
        pendingInitializationRef
      )
    } finally {
      store.stopSyncQueue()
    }
  })

  it('returns a completed creation receipt without writing another payload', async () => {
    const store = createTestStore({})
    const notebook = create(parser_pb.NotebookSchema, {})
    const result = {
      fileId: 'done',
      fileName: 'a.runme',
      remoteUri: 'remote',
      localUri: uri,
    }
    await store.driveCreates.put({
      id: 'done',
      folder: 'folder',
      name: 'a.runme',
      notebookJson: '',
      fingerprint: md5('{}'),
      result,
    })
    vi.spyOn((store as any).payloadStorage, 'write').mockRejectedValue(
      new Error('quota')
    )
    await expect(
      store.createDriveNotebookRequest(notebook, 'folder', 'a.runme', 'done')
    ).resolves.toEqual(result)
  })

  it('moves pending initialization, conflict, and creation payloads out of metadata', async () => {
    const store = createTestStore({})
    await store.files.put({
      ...baseline(),
      pendingOperationLogInitialization: 'initial bytes',
      conflict: {
        detectedAt: 'now',
        upstreamChecksum: 'upstream',
        localChecksumAtDetection: 'local',
        upstreamDoc: 'conflict bytes',
      },
    })
    await store.driveCreates.put({
      id: 'create',
      folder: 'folder',
      name: 'new.json',
      notebookJson: '{}',
      fingerprint: md5('{}'),
    })
    await (store as any).migrateFilePayloads()
    const raw = await store.files.get(uri)
    expect(raw?.doc).toBe('')
    expect(raw?.pendingOperationLogInitialization).toBeUndefined()
    expect(raw?.conflict?.upstreamDoc).toBeUndefined()
    expect(
      await (store as any).payloadStorage.read(raw!.pendingInitializationRef)
    ).toBe('initial bytes')
    expect(await store.getConflictUpstreamDoc(uri)).toBe('conflict bytes')
    const request = await store.driveCreates.get('create')
    expect(request?.notebookJson).toBe('')
    expect(await (store as any).payloadStorage.read(request!.payloadRef)).toBe(
      '{}'
    )
  })

  it('preserves inline data when OPFS fails and retries without changing identity', async () => {
    const store = createTestStore({})
    const original = baseline()
    await store.files.put(original)
    const write = vi
      .spyOn((store as any).payloadStorage, 'write')
      .mockRejectedValueOnce(new Error('quota'))
    await (store as any).migrateFilePayloads()
    expect(await store.files.get(uri)).toEqual(original)
    await (store as any).migrateFilePayloads()
    expect((await store.files.get(uri))?.doc).toBe('')
    expect((await store.getFileRecord(uri))?.doc).toBe(original.doc)
    expect(write).toHaveBeenCalledTimes(2)
  })

  it('preserves inline data after a failed metadata commit and resumes on retry', async () => {
    const store = createTestStore({})
    const original = baseline()
    await store.files.put(original)
    vi.spyOn(store.files, 'put').mockRejectedValueOnce(
      new Error('commit failed')
    )
    await (store as any).migrateFilePayloads()
    expect(await store.files.get(uri)).toEqual(original)
    await (store as any).migrateFilePayloads()
    expect((await store.getFileRecord(uri))?.doc).toBe(original.doc)
    expect((await store.files.get(uri))?.doc).toBe('')
  })

  it('never overwrites an edit made during migration', async () => {
    const store = createTestStore({})
    await store.files.put(baseline())
    const payloads = (store as any).payloadStorage as MemoryFilePayloadStorage
    const write = payloads.write.bind(payloads)
    vi.spyOn(payloads, 'write').mockImplementationOnce(async (content) => {
      await store.files.update(uri, { doc: notebookJson('concurrent edit') })
      return write(content)
    })
    await (store as any).migrateFilePayloads()
    expect((await store.getFileRecord(uri))?.doc).toContain('concurrent edit')
  })

  it('keeps a missing payload reference and reports corruption instead of an empty notebook', async () => {
    const store = createTestStore({})
    await store.files.put(baseline())
    await (store as any).migrateFilePayloads()
    const raw = await store.files.get(uri)
    ;((store as any).payloadStorage as MemoryFilePayloadStorage).values.clear()
    await expect(store.getFileRecord(uri)).rejects.toThrow('missing or corrupt')
    expect(await store.files.get(uri)).toEqual(raw)
    ;(store as any).runtime = { owner: true }
    // Status/reconciliation can still use metadata with an unreadable payload.
    expect((await store.listFileSyncStatusPage()).rows).toHaveLength(1)
    // Metadata operations remain available without loading the broken body.
    await store.rename(uri, 'renamed.json')
    expect((await store.files.get(uri))?.contentRef).toEqual(raw?.contentRef)
    expect((await store.files.get(uri))?.name).toBe('renamed.json')
  })
})

describe('LocalNotebooks missing OPFS recovery', () => {
  const uri = 'local://file/lost-opfs'
  const remoteId = 'https://drive.google.com/file/d/recoverable/view'

  /** Keep IndexedDB locators while removing the durable bytes, as after OPFS loss. */
  async function fixture(format = 'runme') {
    const notebook = create(parser_pb.NotebookSchema, {
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'recover-cell',
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: 'print("from Drive")',
        }),
      ],
    })
    const content =
      format === 'runme'
        ? (
            await convertLegacyNotebookFileToRunme(
              encodeRunmeNotebook(notebook),
              'source.json'
            )
          ).content
        : format === 'ipynb'
          ? encodeIpynbNotebook(notebook).text
          : encodeRunmeNotebook(notebook)
    const drive = {
      loadContent: vi.fn(async () => content),
      getVersionMetadata: vi.fn(async () => ({
        md5Checksum: md5(content),
        version: '1',
      })),
      saveContent: vi.fn(),
      save: vi.fn(),
    }
    const logs = new MemoryOperationLogStorage()
    const store = createTestStore(drive, { operationLogStorage: logs })
    const payloads = (store as any).payloadStorage as MemoryFilePayloadStorage
    const operationLogRef =
      format === 'runme' ? (await logs.initialize(uri, content)).ref : undefined
    const contentRef =
      format !== 'runme'
        ? await payloads.write(encodeRunmeNotebook(notebook))
        : undefined
    await store.files.put({
      id: uri,
      name: `lost.${format}`,
      remoteId,
      doc: '',
      operationLogRef,
      contentRef,
      md5Checksum: 'lost-local-version',
      lastRemoteChecksum: 'old-upstream',
      lastSynced: new Date().toISOString(),
    })
    if (operationLogRef) await logs.delete(operationLogRef)
    payloads.values.clear()
    return { store, drive, logs, payloads, content, operationLogRef }
  }

  it.each([
    'load',
    'loadContent',
    'loadOperationLogSnapshot',
    'createOperationLogSaveStore',
  ] as const)(
    'restores a missing journal through %s, preserving history and subsequent edits',
    async (method) => {
      const f = await fixture()
      try {
        if (method === 'createOperationLogSaveStore')
          await f.store.createOperationLogSaveStore(uri, {
            actorId: 'open-test',
          })
        else await f.store[method](uri)
        expect(await f.store.loadContent(uri)).toBe(f.content)
        expect(f.drive.loadContent).toHaveBeenCalledTimes(1)
        expect(f.drive.saveContent).not.toHaveBeenCalled()
        expect((await f.store.files.get(uri))?.id).toBe(uri)
        const editor = await f.store.createOperationLogSaveStore(uri, {
          actorId: 'recovered-editor',
        })
        editor.initialNotebook.cells[0].value = 'print("edited")'
        await editor.save(uri, editor.initialNotebook)
        expect((await f.store.load(uri)).cells[0].value).toBe('print("edited")')
        // A new execution must persist fresh output in the recovered journal.
        editor.initialNotebook.cells[0].metadata = {
          ...editor.initialNotebook.cells[0].metadata,
          [RunmeMetadataKey.LastRunID]: 'recovered-run',
          [RunmeMetadataKey.ExecutionState]: 'completed',
        }
        editor.initialNotebook.cells[0].outputs = [
          create(parser_pb.CellOutputSchema, {
            items: [
              create(parser_pb.CellOutputItemSchema, {
                mime: 'text/plain',
                data: new TextEncoder().encode('edited\n'),
              }),
            ],
          }),
        ]
        await editor.save(uri, editor.initialNotebook)
        const reopened = await f.store.load(uri)
        expect(
          new TextDecoder().decode(reopened.cells[0].outputs[0].items[0].data)
        ).toBe('edited\n')
        const before = parseOperationLog(f.content)
        const after = parseOperationLog(await f.store.loadContent(uri))
        expect(after.header.notebook_id).toBe(before.header.notebook_id)
        for (const op of before.operations)
          expect(after.operations).toContainEqual(op)
        expect(f.drive.loadContent).toHaveBeenCalledTimes(1)
      } finally {
        f.store.stopSyncQueue()
      }
    }
  )

  it.each(['json', 'ipynb'])(
    'restores missing %s payloads and persists edits',
    async (format) => {
      const f = await fixture(format)
      try {
        const loaded = await f.store.load(uri)
        expect(loaded.cells[0].value).toBe('print("from Drive")')
        loaded.cells[0].value = 'edited'
        await f.store.save(uri, loaded)
        expect((await f.store.load(uri)).cells[0].value).toBe('edited')
        expect(f.drive.loadContent).toHaveBeenCalledTimes(1)
      } finally {
        f.store.stopSyncQueue()
      }
    }
  )

  it.each([
    '',
    '{"error":"upstream failure"}',
    '{"cells":[],"unrecognized":"data"}',
  ])(
    'does not turn invalid Drive JSON %j into an empty recovered notebook',
    async (content) => {
      const f = await fixture('json')
      const original = await f.store.files.get(uri)
      f.drive.loadContent.mockResolvedValue(content)
      f.drive.getVersionMetadata.mockResolvedValue({
        md5Checksum: md5(content),
        version: '1',
      })
      try {
        await expect(f.store.load(uri)).rejects.toThrow()
        expect(await f.store.files.get(uri)).toEqual(original)
        expect(f.payloads.values.size).toBe(0)
        expect(f.drive.saveContent).not.toHaveBeenCalled()
      } finally {
        f.store.stopSyncQueue()
      }
    }
  )

  it('restores through the storage owner without acknowledging an intervening edit', async () => {
    const f = await fixture()
    const generations = new Map<string, { path: string; generation: number }>()
    Object.assign(f.store.files, {
      db: {
        transaction: async (...args: unknown[]) =>
          (args.at(-1) as () => Promise<unknown>)(),
      },
    })
    const owner = new OwnedOperationLogs(
      f.logs,
      f.store.files,
      {
        get: async (path: string) => generations.get(path),
        put: async (value: { path: string; generation: number }) =>
          generations.set(value.path, value),
      } as any,
      (id, changes) => (f.store as any).updateFile(id, changes)
    )
    Object.assign(f.store, {
      ownedLogs: owner,
      operationLogStorage: owner,
      runtime: { owner: true },
    })
    const initialize = owner.initialize.bind(owner)
    vi.spyOn(owner, 'initialize').mockImplementationOnce(
      async (id, content) => {
        const restored = await initialize(id, content)
        const editor = await f.store.createOperationLogSaveStore(uri, {
          actorId: 'concurrent-editor',
          initialDocument: content,
        })
        editor.initialNotebook.cells[0].value = 'new edit during recovery'
        await editor.save(uri, editor.initialNotebook)
        return restored
      }
    )
    try {
      expect((await f.store.load(uri)).cells[0].value).toBe(
        'new edit during recovery'
      )
      const record = await f.store.files.get(uri)
      expect(record?.md5Checksum).toBe('')
      expect(record?.lastRemoteChecksum).toBe(md5(f.content))
      expect(record?.pendingInitializationRef).toBeUndefined()
    } finally {
      f.store.stopSyncQueue()
    }
  })

  it('recovers when the journal and pending initialization payload are both missing', async () => {
    const f = await fixture()
    const ref = await f.payloads.write(f.content)
    await f.store.files.update(uri, { pendingInitializationRef: ref })
    f.payloads.values.clear()
    try {
      expect((await f.store.load(uri)).cells[0].value).toBe(
        'print("from Drive")'
      )
      expect(
        (await f.store.files.get(uri))?.pendingInitializationRef
      ).toBeUndefined()
      expect(await f.store.loadContent(uri)).toBe(f.content)
    } finally {
      f.store.stopSyncQueue()
    }
  })

  it('downloads once when two opens encounter the same missing file', async () => {
    const f = await fixture()
    try {
      const results = await Promise.all([f.store.load(uri), f.store.load(uri)])
      expect(results.map((n) => n.cells[0].value)).toEqual([
        'print("from Drive")',
        'print("from Drive")',
      ])
      expect(f.drive.loadContent).toHaveBeenCalledTimes(1)
    } finally {
      f.store.stopSyncQueue()
    }
  })

  it.each(['offline', '404', 'malformed', 'empty', 'changed'])(
    'preserves the reference if Drive is %s',
    async (failure) => {
      const f = await fixture()
      const original = await f.store.files.get(uri)
      if (failure === 'offline' || failure === '404')
        f.drive.loadContent.mockRejectedValue(new Error(failure))
      else {
        const content = failure === 'empty' ? '' : 'not a notebook'
        f.drive.loadContent.mockResolvedValue(content)
        if (failure !== 'changed')
          f.drive.getVersionMetadata.mockResolvedValue({
            md5Checksum: md5(content),
            version: '1',
          })
      }
      try {
        await expect(f.store.load(uri)).rejects.toThrow()
        expect(await f.store.files.get(uri)).toEqual(original)
        await expect(f.logs.read(f.operationLogRef!)).rejects.toMatchObject({
          name: 'NotFoundError',
        })
        expect(f.drive.saveContent).not.toHaveBeenCalled()
      } finally {
        f.store.stopSyncQueue()
      }
    }
  )

  it.each(['local-only', 'healthy', 'corrupt', 'permission'])(
    'does not download for %s storage',
    async (state) => {
      const f = await fixture()
      try {
        if (state === 'local-only')
          await f.store.files.update(uri, { remoteId: uri })
        if (state === 'healthy') await f.logs.initialize(uri, f.content)
        if (state === 'corrupt')
          await f.logs.initialize(uri, 'invalid history\n')
        if (state === 'permission')
          vi.spyOn(f.logs, 'read').mockRejectedValue(
            new DOMException('permission denied', 'NotAllowedError')
          )
        if (state === 'healthy')
          expect((await f.store.load(uri)).cells).toHaveLength(1)
        else await expect(f.store.load(uri)).rejects.toThrow()
        expect(f.drive.loadContent).not.toHaveBeenCalled()
        if (state === 'corrupt')
          expect((await f.logs.read(f.operationLogRef!)).document).toBe(
            'invalid history\n'
          )
      } finally {
        f.store.stopSyncQueue()
      }
    }
  )

  it('keeps a journal recreated while Drive downloads', async () => {
    const f = await fixture()
    const localContent = (
      await convertLegacyNotebookFileToRunme(
        notebookJson('new local content'),
        'local.json'
      )
    ).content
    f.drive.loadContent.mockImplementationOnce(async () => {
      await f.logs.initialize(uri, localContent)
      return f.content
    })
    try {
      expect((await f.store.load(uri)).cells[0].value).toBe('new local content')
      expect(await f.store.loadContent(uri)).toBe(localContent)
    } finally {
      f.store.stopSyncQueue()
    }
  })
})
