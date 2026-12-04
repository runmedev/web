import type { OnProposalCommit } from '../lib/operationLog/editorJournal'
import { create, fromJsonString, toJsonString } from '@bufbuild/protobuf'
import Dexie, { Table } from 'dexie'
import md5 from 'md5'
import { v4 as uuidv4 } from 'uuid'

import { migrateNotebookCellIds } from '../lib/cellIdentity'
import { encodeDerivedIpynb } from '../lib/derivedIpynb'
import { AUTO_IPYNB_KEY } from '../lib/derivedNotebook'
import { IPYNB_MIME_TYPE } from '../lib/ipynb'
import { appLogger } from '../lib/logging/runtime'
import { serializeNotebookToMarkdown } from '../lib/markdown/serializeNotebookToMarkdown'
import {
  RUNME_OPERATION_LOG_MIME_TYPE,
  convertLegacyNotebookFileToRunme,
  createInitialNotebookFile,
  decodeNotebookFile,
  detectNotebookFileFormat,
  encodeIpynbNotebook,
  inspectRunmeNotebookJsonShape,
  isNotebookFileName,
  notebookFileExtension,
  validateNotebookRenameFormat,
} from '../lib/notebookFormat'
import {
  type CommentAddPayload,
  type CommentReplyPayload,
  type JsonValue,
  type ParsedOperationLog,
  type RunmeOperation,
  type SuggestionDecision,
  type SuggestionReviewPayload,
  allocatePositionBetween,
  buildOperationLogDiff,
  canonicalJson,
  causalHeads,
  cloneNotebook,
  createRunmeOperation,
  getNotebookActorId,
  highestActorSequence,
  materializeOperationLog,
  materializedLogToNotebook,
  mergeOperationSets,
  parseOperationLog,
  serializeOperationLog,
} from '../lib/operationLog'
import { sourceAnchorsFromLegacy } from '../lib/operationLog/anchorConversion'
import { cellDecisionFor } from '../lib/operationLog/cellReview'
import { cellStateKey } from '../lib/operationLog/cellReviewIdentity'
import {
  encodeOperation,
  upgradeOperationLogToV2,
} from '../lib/operationLog/codec'
import {
  type ComparisonSelection,
  buildComparisons,
  previewComparison,
} from '../lib/operationLog/comparisons'
import { committedOperationIds } from '../lib/operationLog/order'
import { isSuggestibleOperation, suggestionId as groupId } from '../lib/operationLog/suggestions'
import { migrateOperationLogV2 } from '../lib/operationLog/migrateV2'
import {
  type Anchor,
  type Assessment,
  type CommentRecord,
  type ComparisonContext,
  type RevisionRecord,
  type VersionRef,
  projectRecord,
} from '../lib/operationLog/records'
import {
  type Attribution,
  normalizeAttribution,
} from '../lib/operationLog/records'
import {
  buildNotebookRevisions,
  notebookRevisionForVersion,
} from '../lib/operationLog/revisions'
import {
  ancestorClosure,
  anchorSource,
  codePointRange,
  snapshotHeads,
} from '../lib/operationLog/versions'
import { captureCommittedRevision as captureReviewRevision } from '../lib/operationLog/versions'
import {
  formatOutputReference,
  parseOutputReference,
  referenceForOutput,
  resolveOutputReference,
} from '../lib/outputReference'
import { appState } from '../lib/runtime/AppState'
import type { ExampleJob } from '../lib/trainingExamples/protocol'
import { registerReleaseDatabase } from '../releases/databases'
import { RunmeMetadataKey, parser_pb } from '../runme/client'
import {
  type ConflictDocStorage,
  type ConflictDocumentRef,
  createDefaultConflictDocStorage,
} from './conflictDocs'
import { UnconfirmedDerivedCopyError, ensureDerivedCopy } from './derivedCopy'
import {
  type DriveComment,
  DriveNotebookStore,
  type DriveRevision,
  type DriveVersionMetadata,
  driveFileUrl,
  driveFolderUrl,
  isDriveItemUri,
  parseDriveItem,
} from './drive'
import {
  type DriveRecoveryCheckpoint,
  DriveRevisionRecovery,
} from './driveRevisionRecovery'
import {
  type DriveSyncCoordinator,
  browserDriveSyncCoordinator,
} from './driveSyncCoordinator'
import {
  UnsupportedDriveSyncError,
  driveSyncErrorText,
  isNativeDriveFile,
  isPermanentDriveSyncError,
} from './driveSyncPolicy'
import { EXCALIDRAW_MIME_TYPE, isExcalidrawFileName } from './excalidraw'
import {
  type FilePayloadRef,
  type FilePayloadStorage,
  OpfsFilePayloadStorage,
  filePayloadChecksum,
} from './filePayloads'
import {
  buildFsUri,
  buildWorkspaceRootUri,
  FilesystemEntryAlreadyExistsError,
  parseFsUri,
  type FilesystemNotebookStore,
} from './fs'
import {
  type IpynbPreservationState,
  type IpynbShadowStorage,
  createDefaultIpynbShadowStorage,
} from './ipynbShadows'
import { NotebookStoreItem, NotebookStoreItemType } from './notebook'
import {
  type OperationLogRef,
  type OperationLogSnapshot,
  type OperationLogStorage,
  createDefaultOperationLogStorage,
} from './operationLogs'
import {
  type ContentGeneration,
  OwnedOperationLogs,
} from './ownedOperationLogs'
import { OwnerCommitQueue } from './ownerCommitQueue'
import {
  type RevisionDocStorage,
  createDefaultRevisionDocStorage,
} from './revisionDocs'
import { traceStorage } from './storageTrace'
import { SyncDeferred, SyncWorkQueue } from './syncWorkQueue'
import { readTablePage, scanTable, tableHasRecords } from './tableScan'

/** DOMException identity does not survive every worker boundary; use its name. */
function isMissingOpfsFile(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      error.name === 'NotFoundError'
  )
}

// Local folder URI is a special folder that contains all notebooks which are local (i.e. not synced to Drive)
export const LOCAL_FOLDER_URI = 'local://folder/local'

const NOTEBOOK_JSON_WRITE_OPTIONS = {
  emitDefaultValues: true,
} as unknown as Parameters<typeof toJsonString>[2]

const NOTEBOOK_MIME_TYPE = 'application/json'

// A Drive folder listing can briefly lag a successful file create. Preserve a
// directly attached child long enough for that index to settle, but eventually
// let authoritative listings remove files that were moved or trashed elsewhere.
const PROVISIONAL_DRIVE_CHILD_TTL_MS = 60_000

// A collaborator can write several Drive revisions in a row while
// both sessions are actively editing. Each attempt performs network I/O, so a
// larger bounded budget improves convergence without creating a tight loop.
const DRIVE_OPERATION_LOG_MERGE_ATTEMPTS = 8

/** Identity and an immutable OPFS payload reference commit atomically in IndexedDB. */
export interface PendingDriveCreate {
  id: string
  folder: string
  name: string
  notebookJson: string
  payloadRef?: FilePayloadRef
  fingerprint: string
  result?: import('../lib/driveTransfer').DriveNotebookCreationResult
  completedAt?: number
  lastError?: string
}

/**
 * LocalFileRecord captures the information needed to persist a notebook locally.
 *
 * The split between `id` and `remoteId` allows us to keep one stable local
 * identity while tracking the upstream URI that owns the authoritative external
 * resource. Browser-only notebooks use the local URI as their upstream URI.
 */
export interface LocalFileRecord {
  /** Stable local identifier (formatted as local://file/<uuid>). */
  id: string
  /** Friendly name for the notebook, used when rendering the UI. */
  name: string
  /** Temporary creation payload, retained until OPFS initialization commits. */
  pendingOperationLogInitialization?: string
  /** Content MIME type used to select the document renderer. */
  mimeType?: string
  /** Upstream URI. Browser-only notebooks use the same local://file/... URI. */
  remoteId: string
  /** Creation-time upstream parent URI used to finish a pending remote create. */
  parentRemoteIdWhenCreated?: string
  /** Stable idempotency key for creating the primary Drive file. */
  driveCreateOperationId?: string
  /** Retry/deduplication state for a legacy-to-Runme Drive copy. */
  legacyConversionAttempt?: {
    originalGoogleDriveId: string
    sourceChecksum: string
    /** Set after sync so callers already waiting on the same lock reuse it. */
    completedAt?: string
  }
  /** Remote Drive URI of the Markdown sidecar (e.g. *.index.md) if present. */
  markdownUri?: string
  /** Derived Colab copy identity and last export outcome; source option lives in the journal. */
  ipynbExportUri?: string
  ipynbExportSourceUri?: string
  /** The exact upstream claim that an explicit recovery action may clear. */
  ipynbExportPendingClaim?: string
  ipynbExportError?: string
  ipynbExportedAt?: string
  /** Stable idempotency key for creating the Markdown sidecar. */
  markdownCreateOperationId?: string
  /**
   * Checksum returned by the most recent Drive sync. Empty string means the
   * notebook has never been uploaded or the checksum was unavailable.
   */
  lastRemoteChecksum: string
  /** ISO timestamp of the last successful sync with Drive (empty if never). */
  lastSynced: string
  /** Last successfully observed upstream revision/checksum metadata. */
  lastUpstreamVersion?: UpstreamVersion
  /** Diagnostic attempt time; retry counters/deadlines belong to the live queue. */
  lastSyncAttemptedAt?: string
  /** Last sync failure, if any. Cleared after successful sync. */
  lastSyncError?: string
  /** Durable local-vs-upstream conflict snapshot, if upstream sync is blocked. */
  conflict?: NotebookConflictState
  /**
   * Legacy inline notebook bytes, or hydrated content returned by getFileRecord.
   * New IndexedDB writes keep this empty and point to immutable OPFS content.
   */
  doc: string
  contentRef?: FilePayloadRef
  pendingInitializationRef?: FilePayloadRef
  /**
   * Local content checksum: serialized model for snapshots; OPFS bytes for
   * .runme logs. Persisted so reconciliation does not re-hash healthy files.
   */
  md5Checksum: string
  /** Lossless .ipynb merge metadata. The complete shadow lives in OPFS. */
  ipynbPreservation?: IpynbPreservationState
  /** Authoritative .runme document location. IndexedDB never stores its bytes. */
  operationLogRef?: OperationLogRef
  /** Durable history boundary and unfinished .runme recovery work (no media bytes). */
  driveRecoveryCheckpoint?: DriveRecoveryCheckpoint
}

export interface UpstreamVersion {
  checksum?: string
  revisionId?: string
  modifiedTime?: string
  sizeBytes?: number
}

export interface NotebookConflictState {
  detectedAt: string
  upstreamChecksum: string
  upstreamVersion?: UpstreamVersion
  upstreamDocRef?: ConflictDocumentRef
  /** @deprecated Legacy inline conflict payload. New records store this in OPFS. */
  upstreamDoc?: string
  localChecksumAtDetection: string
}

export interface NotebookConflictSummary {
  detectedAt: string
  upstreamChecksum: string
  upstreamVersion?: UpstreamVersion
  upstreamDocRef?: ConflictDocumentRef
  upstreamDocSizeBytes?: number
  localChecksumAtDetection: string
}

export type NotebookSyncStatus =
  | 'not-downloaded'
  | 'local-only'
  | 'synced'
  | 'pending'
  | 'pending-upstream-create'
  | 'syncing'
  | 'conflicted'
  | 'error'

export interface NotebookSyncState {
  status: NotebookSyncStatus
  localUri: string
  remoteId: string
  parentRemoteIdWhenCreated?: string
  lastSynced?: string
  lastSyncAttemptedAt?: string
  nextSyncAttemptAt?: string
  lastUpstreamVersion?: UpstreamVersion
  conflict?: NotebookConflictSummary
  lastError?: string
}

export interface NotebookSyncStatusRow {
  localUri: string
  title: string
  googleDriveUrl: string
  revision: string
  upstreamRevision: string
  lastSynced?: string
  lastSyncAttemptedAt?: string
  nextSyncAttemptAt?: string
  syncStatus: NotebookSyncStatus
  lastError?: string
}

export interface NotebookSyncStatusPage {
  rows: NotebookSyncStatusRow[]
  nextCursor?: { table: 'files' | 'creates'; after?: string }
}

export class NotebookConflictChangedError extends Error {
  constructor(
    readonly localUri: string,
    readonly conflictChecksum: string,
    readonly currentUpstreamChecksum: string
  ) {
    super(
      `Upstream changed after conflict detection for ${localUri}: ` +
        `${conflictChecksum} -> ${currentUpstreamChecksum}`
    )
    this.name = 'NotebookConflictChangedError'
  }
}

/** A journal mutation produced records, but a later failure obscured commit state. */
export class OperationLogMutationCommitUncertainError extends Error {
  constructor(
    readonly uri: string,
    readonly operationKind: string,
    readonly cause: unknown
  ) {
    super(
      `The ${operationKind} operation may already be committed for ${uri}: ${String(cause)}`
    )
    this.name = 'OperationLogMutationCommitUncertainError'
  }
}

export class DriveSnapshotChangedError extends Error {
  constructor(readonly remoteUri: string) {
    super(`Google Drive changed while importing ${remoteUri}. Please retry.`)
    this.name = 'DriveSnapshotChangedError'
  }
}

function driveVersionMatches(
  actual: DriveVersionMetadata | null,
  expected: { checksum?: string; revisionId?: string; version?: string }
): boolean {
  return (
    (expected.checksum === undefined ||
      actual?.md5Checksum === expected.checksum) &&
    (expected.revisionId === undefined ||
      actual?.headRevisionId === expected.revisionId) &&
    (expected.version === undefined || actual?.version === expected.version)
  )
}

function sameDriveVersion(
  before: DriveVersionMetadata | null,
  after: DriveVersionMetadata | null
): boolean {
  return (
    before?.md5Checksum === after?.md5Checksum &&
    before?.headRevisionId === after?.headRevisionId &&
    before?.version === after?.version
  )
}

/**
 * LocalFolderRecord represents a folder in the mirrored hierarchy.
 *
 * Children entries always use *local* URIs so the UI can work offline. When a
 * remote Drive folder exists we also track its origin through `remoteId`.
 */
export interface LocalFolderRecord {
  /** Stable local identifier (formatted as local://folder/<uuid>). */
  id: string
  /** Friendly name for the folder when displayed locally. */
  name: string
  /** Remote Drive URI if the folder is mirrored, otherwise an empty string. */
  remoteId: string
  /**
   * Local URIs for the children contained in this folder. The array keeps the
   * ordering stable and allows quick traversal when rendering the notebook tree.
   */
  children: string[]
  /**
   * Children attached by a direct Drive create but not yet observed in a Drive
   * folder listing. A stale eventual-consistency response must not remove them.
   */
  provisionalChildren?: string[]
  /** Creation time for each provisional attachment, used to bound retention. */
  provisionalChildrenAttachedAt?: Record<string, number>
  /** ISO timestamp of the last successful sync with Drive (empty if never). */
  lastSynced: string
}

// TODO(jlewi): I believe LocalNotebooks is improperly named at this point.
// I think at this point it is providing a unified interface for both local and
// remote storage systems. I believe at this point all the different parts of the
// app that need to read and write notebooks should be using this class.
// This class then hides caching the notebooks locally in IndexedDB and syncing them
// to the remote store (e.g. Google Drive).

/**
 * LocalNotebooks provides a thin Dexie wrapper around the two IndexedDB tables
 * we use to mirror Drive content. Higher level services are responsible for the
 * actual sync logic; this class only defines the storage schema and exposes the
 * typed table handles.
 */
export class LocalNotebooks extends Dexie {
  /** IndexedDB table where notebook files are stored. */
  files!: Table<LocalFileRecord, string>
  driveCreates!: Table<PendingDriveCreate, string>
  readonly ready: Promise<unknown>
  /** Corrupt legacy creation identities must not block ordinary notebook edits. */
  driveCreationRecoveryError?: string
  contentGenerations!: Table<ContentGeneration, string>
  driveCreateAttempts!: Table<
    {
      id: string
      requestId: string
      attempt: import('../lib/driveTransfer').DurableDriveCreateAttempt
    },
    string
  >
  private readonly runtime: {
    driveSyncConcurrency?: number
    owner?: boolean
    client?: boolean
    payloadStorage?: FilePayloadStorage
    onChange?: (uri: string) => void
    onEvent?: (type: string, detail: unknown) => void
  }
  private ownedLogs?: OwnedOperationLogs

  /** Local writes remain pending; only reconciliation publishes a checksum. */
  private localWriteChecksum(snapshot: { checksum: string }): string {
    return this.runtime?.owner ? '' : snapshot.checksum
  }

  /** IndexedDB table where folder metadata is stored. */
  folders!: Table<LocalFolderRecord, string>

  private readonly driveStore: DriveNotebookStore
  private readonly driveSyncCoordinator: DriveSyncCoordinator
  private filesystemStore: FilesystemNotebookStore | null = null
  private readonly conflictDocStorage: ConflictDocStorage
  private readonly revisionDocStorage: RevisionDocStorage
  private readonly ipynbShadowStorage: IpynbShadowStorage
  private readonly operationLogStorage: OperationLogStorage

  // Queue local replacements before any asynchronous payload/shadow I/O. Otherwise
  // a slower earlier save can publish after a newer one. SharedWorker RPCs share
  // this queue; operation-log appends retain their own causal commit queue.
  private localSaveQueue?: OwnerCommitQueue
  private serializeLocalSave<T>(
    uri: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return (this.localSaveQueue ??= new OwnerCommitQueue()).run(uri, operation)
  }

  private workQueue?: SyncWorkQueue
  private driveAvailable = true

  /** Store the exact input before attempting creation; a crash can replay it. */
  async createDriveNotebookRequest(
    notebook: parser_pb.Notebook,
    folder: string,
    name: string,
    id: string
  ): Promise<import('../lib/driveTransfer').DriveNotebookCreationResult> {
    if (!detectNotebookFileFormat(name))
      throw new Error('Notebook name must end in .runme, .ipynb, or .json')
    const notebookJson = serializeNotebook(notebook)
    const request: PendingDriveCreate = {
      id,
      folder,
      name,
      notebookJson,
      fingerprint: md5(notebookJson),
    }
    const validateExisting = (existing: PendingDriveCreate | undefined) => {
      if (
        existing &&
        (existing.folder !== folder ||
          existing.name !== name ||
          existing.fingerprint !== request.fingerprint)
      )
        throw new Error(
          'IDEMPOTENCY_CONFLICT: creation key already has different input'
        )
    }
    // Replays already have durable input. They must also succeed when storage
    // is full; do not allocate another immutable payload for the same request.
    const existing = await this.driveCreates.get(id)
    validateExisting(existing)
    if (existing?.result) return existing.result
    if (!existing) {
      const durableRequest = await this.prepareCreation(request)
      await this.transaction('rw', this.driveCreates, async () => {
        const current = await this.driveCreates.get(id)
        validateExisting(current)
        if (!current) await this.driveCreates.put(durableRequest)
      })
    }
    await this.queueDriveWork(
      'create',
      id,
      async () => {
        await this.performDriveCreate(id)
      },
      { immediate: true }
    )
    const result = (await this.driveCreates.get(id))?.result
    if (!result) throw new Error('Drive creation has not completed')
    return result
  }

  private async performDriveCreate(
    id: string
  ): Promise<import('../lib/driveTransfer').DriveNotebookCreationResult> {
    const stored = await this.driveCreates.get(id)
    if (!stored) throw new Error('Pending Drive creation request missing')
    if (stored.result) return stored.result
    try {
      const request = await this.hydrateCreation(stored)
      if (this.driveCreationRecoveryError)
        throw new Error(this.driveCreationRecoveryError)
      if (md5(request.notebookJson) !== request.fingerprint)
        throw new Error(
          'Creation payload checksum mismatch; preserving request for recovery'
        )
      const parsed = parseSerializedNotebook(request.notebookJson)
      if (!parsed.ok)
        throw new Error(
          'Creation payload is corrupt; preserving request for recovery'
        )
      const { completeDriveNotebookCreation } = await import(
        '../lib/driveTransfer'
      )
      const result = await completeDriveNotebookCreation(
        parsed.notebook,
        request.folder,
        request.name,
        {
          createOperationId: request.id,
          background: true,
          ...(this.runtime?.owner
            ? {
                journal: {
                  read: async (key: string) => ({
                    available: true,
                    attempt: (await this.driveCreateAttempts.get(key))?.attempt,
                  }),
                  write: async (
                    key: string,
                    attempt: import('../lib/driveTransfer').DurableDriveCreateAttempt
                  ) => {
                    await this.driveCreateAttempts.put({
                      id: key,
                      requestId: request.id,
                      attempt,
                    })
                    return true
                  },
                  remove: async (key: string) => {
                    await this.driveCreateAttempts.delete(key)
                  },
                },
              }
            : {}),
        }
      )
      await this.driveCreates.update(id, {
        result,
        completedAt: Date.now(),
        notebookJson: '',
        payloadRef: undefined,
        lastError: undefined,
      })
      if (this.runtime?.owner) {
        // The durable completion is authoritative; cleanup cannot turn it into
        // a failed creation that callers might repeat with a new operation ID.
        await this.driveCreateAttempts
          .where('requestId')
          .equals(id)
          .delete()
          .catch((error) =>
            appLogger.warn('Completed creation journal cleanup deferred', {
              attrs: { scope: 'storage.owner', error: String(error) },
            })
          )
      }
      return result
    } catch (error) {
      await this.driveCreates.update(id, {
        lastError: driveSyncErrorText(error),
      })
      throw error
    }
  }

  /** Authentication gates I/O, never local persistence or enqueueing. */
  setDriveSyncAvailable(available: boolean): void {
    const recovered = available && !this.driveAvailable
    this.driveAvailable = available
    if (recovered) this.workQueue?.wake()
  }

  /** Timers are ephemeral; the next controller rebuilds work from stored state. */
  stopSyncQueue(): void {
    this.workQueue?.close()
    this.workQueue = undefined
  }

  /** Quiesce background work without replacing the closed queue during worker shutdown. */
  async drainForStorageRestart(): Promise<void> {
    this.workQueue?.close()
    await this.payloadMaintenance
    await this.workQueue?.drain()
    await Promise.allSettled([...this.inFlightSyncs.values()])
  }
  private payloadMaintenance: Promise<void> = Promise.resolve()

  /** Read bounded owner-side diagnostics without scanning files or touching OPFS. */
  async getDriveQueueMetrics() {
    return this.getWorkQueue().getMetrics()
  }

  private getWorkQueue(): SyncWorkQueue {
    return (this.workQueue ??= new SyncWorkQueue({
      concurrency: this.runtime?.driveSyncConcurrency ?? 10,
      // A notebook's source and all derived exports share one active claim.
      groupKey: (key) =>
        key.startsWith('create:') ? key : key.slice(key.indexOf(':') + 1),
      shouldRetry: (error) => !isPermanentDriveSyncError(error),
      onChange: (key) => this.notifySync(key.slice(key.indexOf(':') + 1)),
    }))
  }

  /** Bounded parallelism across files; the queue and inner locks exclude same-file work. */
  private queueDriveWork(
    kind: string,
    uri: string,
    operation: () => Promise<void>,
    options: {
      immediate?: boolean
      delayMs?: number
      discovered?: boolean
    } = {}
  ): Promise<void> {
    const run = async () => {
      const record = kind === 'create' ? undefined : await this.files.get(uri)
      const usesDrive =
        kind === 'create' ||
        (record &&
          (isDriveUri(record.remoteId) || record.parentRemoteIdWhenCreated))
      if (usesDrive && record) {
        if (kind !== 'source' && isNativeDriveFile(record.mimeType))
          throw new UnsupportedDriveSyncError()
        const previousError =
          kind === 'source'
            ? record.lastSyncError
            : kind === 'ipynb'
              ? record.ipynbExportError
              : undefined
        if (!options.immediate && isPermanentDriveSyncError(previousError))
          throw new Error(previousError)
      }
      if (
        usesDrive &&
        (this.driveAvailable === false ||
          (typeof navigator !== 'undefined' && navigator.onLine === false))
      ) {
        throw new SyncDeferred(120_000)
      }
      if (!options.immediate && record) {
        const succeededAt =
          kind === 'source'
            ? record.lastSynced
            : kind === 'ipynb'
              ? record.ipynbExportedAt
              : undefined
        const remaining = Date.parse(succeededAt ?? '') + 120_000 - Date.now()
        if (remaining > 0) throw new SyncDeferred(remaining)
      }
      // Creation has no notebook URI yet. Use its durable operation ID across
      // controllers; source/export operations retain their existing per-file locks.
      if (kind === 'create')
        await this.driveSyncCoordinator.runExclusive(
          `drive-create:${uri}`,
          operation
        )
      else await operation()
    }
    const queue = this.getWorkQueue()
    if (options.immediate) return queue.run(`${kind}:${uri}`, run)
    if (options.discovered)
      queue.ensure(`${kind}:${uri}`, run, options.delayMs ?? 0)
    else queue.add(`${kind}:${uri}`, run, options.delayMs ?? 0)
    return Promise.resolve()
  }
  private readonly inFlightSyncs = new Map<string, Promise<void>>()
  private readonly syncListeners = new Map<string, Set<() => void>>()

  constructor(
    driveStore: DriveNotebookStore,
    databaseName: string = 'runme-local-notebooks',
    conflictDocStorage: ConflictDocStorage = createDefaultConflictDocStorage(),
    revisionDocStorage: RevisionDocStorage = createDefaultRevisionDocStorage(),
    driveSyncCoordinator: DriveSyncCoordinator = browserDriveSyncCoordinator,
    ipynbShadowStorage: IpynbShadowStorage = createDefaultIpynbShadowStorage(),
    operationLogStorage: OperationLogStorage = createDefaultOperationLogStorage(),
    runtime: {
      driveSyncConcurrency?: number
      owner?: boolean
      client?: boolean
      payloadStorage?: FilePayloadStorage
      onChange?: (uri: string) => void
      onEvent?: (type: string, detail: unknown) => void
    } = {}
  ) {
    super(databaseName)
    registerReleaseDatabase(this)
    this.runtime = runtime

    // Define the database schema. Version(1) gives us a clear starting point
    // for future migrations. Both tables are keyed by the `id` property.
    this.version(1).stores({
      files: '&id, remoteId, lastRemoteChecksum, name',
      folders: '&id, remoteId, name',
    })
    this.version(2)
      .stores({
        files: '&id, remoteId, lastRemoteChecksum, name, lastSynced',
        folders: '&id, remoteId, name, lastSynced',
      })
      .upgrade(async (tx) => {
        await tx
          .table('files')
          .toCollection()
          .modify((file: Partial<LocalFileRecord>) => {
            if (typeof file.lastSynced !== 'string') {
              file.lastSynced = ''
            }
          })
        await tx
          .table('folders')
          .toCollection()
          .modify((folder: Partial<LocalFolderRecord>) => {
            if (typeof folder.lastSynced !== 'string') {
              folder.lastSynced = ''
            }
          })
      })
    this.version(3)
      .stores({
        files:
          '&id, remoteId, lastRemoteChecksum, md5Checksum, name, lastSynced',
        folders: '&id, remoteId, name, lastSynced',
      })
      .upgrade(async (tx) => {
        await tx
          .table('files')
          .toCollection()
          .modify((file: Partial<LocalFileRecord>) => {
            if (typeof file.md5Checksum !== 'string') {
              // Lazy backfill: keep migration cheap and compute missing checksums
              // when we evaluate whether a file needs syncing.
              file.md5Checksum = ''
            }
          })
      })
    this.version(4)
      .stores({
        files:
          '&id, remoteId, lastRemoteChecksum, md5Checksum, name, lastSynced',
        folders: '&id, remoteId, name, lastSynced',
      })
      .upgrade(async (tx) => {
        await tx
          .table('files')
          .toCollection()
          .modify((file: Partial<LocalFileRecord>) => {
            if (typeof file.remoteId !== 'string' || file.remoteId === '') {
              file.remoteId = file.id ?? ''
            }
          })
      })
    this.version(5)
      .stores({
        files:
          '&id, remoteId, lastRemoteChecksum, md5Checksum, name, lastSynced',
        folders: '&id, remoteId, name, lastSynced',
      })
      .upgrade(async (tx) => {
        await tx
          .table('files')
          .toCollection()
          .modify((file: Partial<LocalFileRecord>) => {
            delete file.lastUpstreamVersion
            delete file.lastSyncError
            delete file.parentRemoteIdWhenCreated
          })
      })
    this.version(6).stores({
      files: '&id, remoteId, lastRemoteChecksum, md5Checksum, name, lastSynced',
      folders: '&id, remoteId, name, lastSynced',
    })

    this.version(7).stores({ driveCreates: '&id' })
    this.version(8).stores({
      contentGenerations: '&path',
      driveCreateAttempts: '&id, requestId',
    })

    this.version(9).stores({
      files: '&id, remoteId, lastRemoteChecksum, md5Checksum, name, lastSynced',
    })

    // Bind the table helpers so callers can access them directly.
    this.files = this.table('files')
    this.folders = this.table('folders')
    this.driveCreates = this.table('driveCreates')
    this.contentGenerations = this.table('contentGenerations')
    this.driveCreateAttempts = this.table('driveCreateAttempts')

    if (runtime.owner) {
      // Protect references synchronously when Dexie materializes a record, before
      // any async consumer can retain it. Startup GC cannot race such consumers.
      this.files.hook?.('reading', (record: LocalFileRecord) => {
        if (!record) return record
        for (const ref of [
          record.contentRef,
          record.pendingInitializationRef,
          record.conflict?.upstreamDocRef,
        ]) {
          if (ref) this.payloadStorage.protect?.(ref)
        }
        return record
      })
      this.driveCreates.hook?.('reading', (request: PendingDriveCreate) => {
        if (!request) return request
        if (request.payloadRef)
          this.payloadStorage.protect?.(request.payloadRef)
        return request
      })
    }

    this.driveStore = driveStore
    this.driveSyncCoordinator = driveSyncCoordinator
    this.conflictDocStorage = conflictDocStorage
    this.revisionDocStorage = revisionDocStorage
    this.ipynbShadowStorage = ipynbShadowStorage
    this.ownedLogs = runtime.owner
      ? new OwnedOperationLogs(
          operationLogStorage,
          this.files,
          this.contentGenerations,
          (uri, changes) => this.updateFile(uri, changes)
        )
      : undefined
    this.operationLogStorage = this.ownedLogs ?? operationLogStorage

    this.ready = runtime.client
      ? Promise.resolve()
      : this.ensureFolderRecord(LOCAL_FOLDER_URI, 'Local Notebooks').then(
          () => {
            // Large legacy databases must not block the hello handshake. Immutable
            // writes and per-record CAS let migration coexist with normal saves.
            this.payloadMaintenance = this.migrateFilePayloads()
              .then(async () => {
                // Migration visits every durable reference. Only a single owner
                // may collect, and only once per worker lifetime: references used
                // during this session remain protected until the next restart.
                if (runtime.owner)
                  await this.payloadStorage.collectUnreferenced?.()
              })
              .catch((error) => {
                appLogger.error(
                  'Notebook payload migration interrupted; reload to retry',
                  {
                    attrs: { scope: 'storage.payloads', error: String(error) },
                  }
                )
              })
          }
        )
  }

  private get payloadStorage(): FilePayloadStorage {
    return (
      this.runtime?.payloadStorage ??
      (this.defaultPayloadStorage ??= new OpfsFilePayloadStorage())
    )
  }
  private defaultPayloadStorage?: FilePayloadStorage

  /** Keep an existing Dexie transaction alive across durable filesystem operations. */
  private payloadIO<T>(operation: Promise<T>): Promise<T> {
    return Dexie.currentTransaction ? Dexie.waitFor(operation) : operation
  }

  /** Only explicit content consumers hydrate file bytes; scans use this.files. */
  async getFileRecord(uri: string): Promise<LocalFileRecord | undefined> {
    const record = await this.files.get(uri)
    return record ? this.hydrateFile(record) : undefined
  }
  private async hydrateFile(record: LocalFileRecord): Promise<LocalFileRecord> {
    return {
      ...record,
      doc:
        record.doc ||
        (record.contentRef
          ? await this.payloadIO(this.payloadStorage.read(record.contentRef))
          : ''),
    }
  }

  /** Retry an explicit open once, and only for a filesystem missing-file error. */
  private async withMissingOpfsRecovery<T>(
    uri: string,
    read: () => Promise<T>
  ): Promise<T> {
    try {
      return await read()
    } catch (error) {
      if (!isMissingOpfsFile(error)) throw error
      const recovered = await this.serializeLocalSave(uri, () =>
        this.driveSyncCoordinator.runExclusive(uri, () =>
          this.restoreMissingOpfsFile(uri)
        )
      )
      if (!recovered) throw error
      return read()
    }
  }

  /**
   * Restore the existing mirror identity after OPFS loss. The caller holds the
   * local-save queue and Drive lock, so recovery cannot race a save or sync.
   * Present but invalid files are never replaced by this missing-file path.
   */
  private async restoreMissingOpfsFile(uri: string): Promise<boolean> {
    const record = await this.files.get(uri)
    if (
      !record ||
      !isDriveUri(record.remoteId) ||
      !isNotebookFileName(record.name)
    )
      return false
    const operationLog =
      detectNotebookFileFormat(record.name) === 'runme-operation-log'
    const readLocal = async () => {
      if (operationLog && record.operationLogRef)
        await this.operationLogStorage.read(record.operationLogRef)
      else if (record.contentRef) await this.hydrateFile(record)
      else return false
      return true
    }
    try {
      // A concurrent open may already have recovered the same file.
      if (await readLocal()) return true
      return false
    } catch (error) {
      if (!isMissingOpfsFile(error)) throw error
    }

    const snapshot = await this.loadConsistentDriveOperationLogSnapshot(
      record.remoteId
    )
    if (!snapshot) throw new DriveSnapshotChangedError(record.remoteId)
    // Decode before writing, retaining the missing reference if Drive is empty,
    // malformed, unavailable, or changes during the download.
    if (
      !snapshot.content.trim() ||
      (detectNotebookFileFormat(record.name) === 'runme-json' &&
        !inspectRunmeNotebookJsonShape(snapshot.content))
    ) {
      throw new Error(
        `Drive recovery source is not a notebook: ${record.remoteId}`
      )
    }
    const decoded = decodeNotebookFile(snapshot.content, record.name)
    const latest = await this.files.get(uri)
    if (
      !latest ||
      latest.remoteId !== record.remoteId ||
      latest.name !== record.name ||
      latest.contentRef?.path !== record.contentRef?.path ||
      latest.operationLogRef?.path !== record.operationLogRef?.path ||
      latest.md5Checksum !== record.md5Checksum
    )
      throw new Error(`Notebook changed during OPFS recovery: ${uri}`)
    try {
      if (await readLocal()) return true
    } catch (error) {
      if (!isMissingOpfsFile(error)) throw error
    }

    const upstreamChecksum = md5(snapshot.content)
    const baseline = {
      lastRemoteChecksum: upstreamChecksum,
      lastUpstreamVersion: driveMetadataToUpstreamVersion(snapshot.version),
      lastSynced: nowIsoString(),
      lastSyncError: undefined,
    }
    if (operationLog) {
      // initialize refuses to overwrite a journal that appeared meanwhile.
      // Keep the exact Drive history, including its notebook and operation IDs.
      const stored = await this.operationLogStorage.initialize(
        uri,
        snapshot.content
      )
      if (this.ownedLogs) {
        await this.ownedLogs.acknowledge(uri, stored, record.remoteId, baseline)
      } else {
        await this.updateFile(uri, {
          ...baseline,
          operationLogRef: stored.ref,
          md5Checksum: stored.checksum,
        })
      }
      await this.updateFile(uri, {
        doc: '',
        pendingOperationLogInitialization: undefined,
      })
    } else {
      const restored = decoded.ipynb
        ? await this.decodeUpstreamNotebook({
            localUri: uri,
            record,
            content: snapshot.content,
            upstreamFingerprint: upstreamChecksum,
          })
        : {
            serialized: serializeNotebook(decoded.notebook),
            ipynbPreservation: undefined,
          }
      await this.updateFile(uri, {
        ...baseline,
        doc: restored.serialized,
        md5Checksum: checksumForSerializedNotebook(restored.serialized),
        ipynbPreservation: restored.ipynbPreservation,
      })
    }
    appLogger.warn('Restored missing OPFS notebook from Google Drive', {
      attrs: {
        scope: 'storage.drive.recovery',
        code: 'NOTEBOOK_OPFS_RESTORED',
        localUri: uri,
        remoteUri: record.remoteId,
      },
    })
    this.notifySync(uri)
    return true
  }

  /** Initialization bytes are recovery input, not part of ordinary content reads. */
  private async readPendingInitialization(
    record: LocalFileRecord | undefined
  ): Promise<string | undefined> {
    return (
      record?.pendingOperationLogInitialization ??
      (record?.pendingInitializationRef
        ? this.payloadIO(
            this.payloadStorage.read(record.pendingInitializationRef)
          )
        : undefined)
    )
  }

  /** Empty fields remove a reference; absent fields leave the current content intact. */
  private async prepareFile(
    changes: Partial<LocalFileRecord>
  ): Promise<Partial<LocalFileRecord>> {
    const result = { ...changes }
    if (Object.prototype.hasOwnProperty.call(changes, 'doc')) {
      result.contentRef = changes.doc
        ? changes.contentRef &&
          (await this.payloadIO(filePayloadChecksum(changes.doc))) ===
            changes.contentRef.checksum
          ? changes.contentRef
          : await this.payloadIO(this.payloadStorage.write(changes.doc))
        : undefined
      result.doc = ''
    }
    if (
      Object.prototype.hasOwnProperty.call(
        changes,
        'pendingOperationLogInitialization'
      )
    ) {
      result.pendingInitializationRef =
        changes.pendingOperationLogInitialization
          ? await this.payloadIO(
              this.payloadStorage.write(
                changes.pendingOperationLogInitialization
              )
            )
          : undefined
      result.pendingOperationLogInitialization = undefined
    }
    if (changes.conflict?.upstreamDoc) {
      const ref = await this.payloadIO(
        this.payloadStorage.write(changes.conflict.upstreamDoc)
      )
      result.conflict = {
        ...changes.conflict,
        upstreamDoc: undefined,
        upstreamDocRef: ref,
      }
    }
    return result
  }
  private async putFile(record: LocalFileRecord): Promise<string> {
    return this.files.put((await this.prepareFile(record)) as LocalFileRecord)
  }
  private async updateFile(
    uri: string,
    changes: Partial<LocalFileRecord>
  ): Promise<number> {
    return this.files.update(uri, await this.prepareFile(changes))
  }
  private async prepareCreation(
    request: PendingDriveCreate
  ): Promise<PendingDriveCreate> {
    if (!request.notebookJson) return request
    const payloadRef = await this.payloadIO(
      this.payloadStorage.write(request.notebookJson)
    )
    return { ...request, notebookJson: '', payloadRef }
  }
  private async hydrateCreation(
    request: PendingDriveCreate
  ): Promise<PendingDriveCreate> {
    return {
      ...request,
      notebookJson: request.payloadRef
        ? await this.payloadIO(this.payloadStorage.read(request.payloadRef))
        : request.notebookJson,
    }
  }

  /** Bounded background migration. Failed writes leave the original row intact. */
  private async migrateFilePayloads(): Promise<void> {
    for await (const record of scanTable(this.files)) {
      if (
        !record.doc &&
        !record.pendingOperationLogInitialization &&
        !record.conflict?.upstreamDoc
      )
        continue
      try {
        const prepared = {
          ...record,
          ...(await this.prepareFile({
            ...(record.doc ? { doc: record.doc } : {}),
            ...(record.pendingOperationLogInitialization
              ? {
                  pendingOperationLogInitialization:
                    record.pendingOperationLogInitialization,
                }
              : {}),
            ...(record.conflict?.upstreamDoc
              ? { conflict: record.conflict }
              : {}),
          })),
        }
        await this.transaction('rw', this.files, async () => {
          const current = await this.files.get(record.id)
          // Never replace a record changed while OPFS was being written.
          if (sameStoredRecord(current, record))
            await this.files.put(prepared as LocalFileRecord)
        })
      } catch (error) {
        appLogger.error(
          'Notebook payload migration deferred; original record preserved',
          {
            attrs: {
              scope: 'storage.payloads',
              uri: record.id,
              error: String(error),
            },
          }
        )
      }
    }
    for await (const request of scanTable(this.driveCreates)) {
      if (!request.notebookJson) continue
      try {
        const prepared = await this.prepareCreation(request)
        await this.transaction('rw', this.driveCreates, async () => {
          const current = await this.driveCreates.get(request.id)
          if (sameStoredRecord(current, request))
            await this.driveCreates.put(prepared)
        })
      } catch (error) {
        appLogger.error(
          'Creation payload migration deferred; original request preserved',
          {
            attrs: {
              scope: 'storage.payloads',
              id: request.id,
              error: String(error),
            },
          }
        )
      }
    }
  }

  setFilesystemStore(store: FilesystemNotebookStore | null): void {
    this.filesystemStore = store
  }

  /**
   * Ensure that the given remote file has a local representation and return its
   * local URI. If the file has already been mirrored we simply hand back the
   * existing identifier.
   */
  async addFile(
    remoteUri: string,
    name?: string,
    options?: { mimeType?: string }
  ): Promise<string> {
    if (!remoteUri) {
      throw new Error('addFile requires a non-empty remote URI')
    }

    return this.driveSyncCoordinator.runExclusive(
      this.fileMirrorLockKey(remoteUri),
      () => this.addFileInner(remoteUri, name, options)
    )
  }

  /**
   * Import one stable Drive snapshot without exposing candidate bytes to the
   * notebook UI. This is the shared-link boundary: metadata is checked before
   * and after the download, and only a consistent snapshot initializes the
   * local mirror that openNotebook can render.
   */
  async importTrustedDriveSnapshot(
    remoteUri: string,
    name: string,
    options: {
      mimeType?: string
      expected?: { checksum?: string; revisionId?: string; version?: string }
    } = {}
  ): Promise<string> {
    const localUri = await this.addFile(remoteUri, name, {
      mimeType: options.mimeType,
    })
    const record = await this.getFileRecord(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }

    // Existing mirrors have already crossed a user- or policy-authorized
    // import boundary. Preserve possible local edits and let normal sync and
    // conflict handling own subsequent refreshes.
    if (!isUninitializedDriveMirror(record)) {
      return localUri
    }

    const expected = options.expected ?? {}
    const before = await this.driveStore.getVersionMetadata(remoteUri)
    if (!driveVersionMatches(before, expected)) {
      throw new DriveSnapshotChangedError(remoteUri)
    }

    const content = await this.driveStore.loadContent(remoteUri)
    const after = await this.driveStore.getVersionMetadata(remoteUri)
    if (
      !sameDriveVersion(before, after) ||
      !driveVersionMatches(after, expected)
    ) {
      throw new DriveSnapshotChangedError(remoteUri)
    }

    if (
      content === '' &&
      detectNotebookFileFormat(record.name) === 'runme-operation-log'
    ) {
      // Preserve the validated trust boundary: claim exactly the Drive
      // revision checked above rather than starting an unconstrained refresh.
      const initialDocument = createInitialNotebookFile(record.name)
      const saved = await this.driveStore.saveContentAfterVersionCheck(
        remoteUri,
        initialDocument,
        RUNME_OPERATION_LOG_MIME_TYPE,
        {
          checksum: after?.md5Checksum,
          revisionId: after?.headRevisionId,
          version: after?.version,
        }
      )
      if (!saved) {
        throw new DriveSnapshotChangedError(remoteUri)
      }
      const initializedSnapshot =
        await this.loadConsistentDriveOperationLogSnapshot(remoteUri)
      if (
        !initializedSnapshot ||
        initializedSnapshot.content !== initialDocument
      ) {
        throw new DriveSnapshotChangedError(remoteUri)
      }
      await this.initializeUploadedDriveNotebook(
        localUri,
        create(parser_pb.NotebookSchema, { cells: [] }),
        initialDocument,
        driveMetadataToUpstreamVersion(initializedSnapshot.version)
      )
      return localUri
    }

    const decoded = decodeNotebookFile(content, name)
    await this.initializeUploadedDriveNotebook(
      localUri,
      decoded.notebook,
      content,
      driveMetadataToUpstreamVersion(after)
    )
    return localUri
  }

  private fileMirrorLockKey(remoteUri: string): string {
    try {
      const item = parseDriveItem(remoteUri)
      if (item.type === NotebookStoreItemType.File) {
        return `file-mirror:${driveFileUrl(item.id)}`
      }
    } catch {
      // Non-Drive upstreams still receive deterministic in-process locking.
    }
    return `file-mirror:${remoteUri}`
  }

  private async addFileInner(
    remoteUri: string,
    name?: string,
    options?: { mimeType?: string }
  ): Promise<string> {
    const existing = await this.files
      .where('remoteId')
      .equals(remoteUri)
      .first()
    if (existing) {
      const changes: Partial<LocalFileRecord> = {}
      if (name && name !== existing.name) {
        changes.name = name
      }
      const mimeType = resolveDocumentMimeType(name, options?.mimeType)
      if (mimeType && mimeType !== existing.mimeType) {
        changes.mimeType = mimeType
      }
      if (Object.keys(changes).length > 0) {
        await this.updateFile(existing.id, changes)
      }
      return existing.id
    }

    if (isFilesystemUri(remoteUri) && detectNotebookFileFormat(parseFsUri(remoteUri).relativePath) !== 'runme-operation-log') {
      throw new Error('Mounted local folders support .runme notebooks only.')
    }

    const id = this.generateLocalUri('file')
    const resolvedName =
      name ?? this.deriveDisplayNameFromUri(remoteUri) ?? 'Untitled Notebook'
    const mimeType = resolveDocumentMimeType(resolvedName, options?.mimeType)

    const record: LocalFileRecord = {
      id,
      name: resolvedName,
      mimeType,
      remoteId: remoteUri,
      lastRemoteChecksum: '',
      lastSynced: '',
      doc: '',
      md5Checksum: '',
    }

    await this.putFile(record)
    return id
  }

  /**
   * Attach an already-created Drive mirror to every matching mounted folder.
   * Folder membership uses a Drive-ID comparison so share-link query variants
   * and canonical folder URLs resolve to the same Drive folder. Multiple local
   * records can exist for equivalent mounts, and each visible tree must receive
   * the new child and its update event.
   */
  async attachDriveFileToFolder(
    remoteFolderUri: string,
    localFileUri: string,
    options: { renewProvisionalAttachment?: boolean } = {}
  ): Promise<string | null> {
    const target = parseDriveItem(remoteFolderUri)
    if (target.type !== NotebookStoreItemType.Folder) {
      throw new Error('attachDriveFileToFolder requires a Drive folder URI')
    }

    return this.driveSyncCoordinator.runExclusive(
      `file-parent:${localFileUri}`,
      async () => {
        const file = await this.files.get(localFileUri)
        if (!file) {
          throw new Error(`Local file record not found for ${localFileUri}`)
        }
        const currentParents = await this.folders
          .filter((record) => record.children.includes(localFileUri))
          .toArray()
        for (const currentParent of currentParents) {
          let isDifferentDriveFolder = false
          try {
            const candidate = parseDriveItem(currentParent.remoteId)
            isDifferentDriveFolder =
              candidate.type === NotebookStoreItemType.Folder &&
              candidate.id !== target.id
          } catch {
            // Non-Drive folder membership is outside this reconciliation path.
          }
          if (isDifferentDriveFolder) {
            await this.mutateFolderChildren(currentParent.id, (children) =>
              children.filter((childUri) => childUri !== localFileUri)
            )
          }
        }

        return this.driveSyncCoordinator.runExclusive(
          this.folderMembershipLockKey(remoteFolderUri),
          async () => {
            let folders = await this.folders
              .filter((record) => {
                try {
                  const candidate = parseDriveItem(record.remoteId)
                  return (
                    candidate.type === NotebookStoreItemType.Folder &&
                    candidate.id === target.id
                  )
                } catch {
                  return false
                }
              })
              .toArray()
            if (folders.length === 0) {
              // Direct creation can overlap the first mount of this Drive folder.
              // Materialize the local folder now so a stale first Drive listing
              // cannot discard the new child's only parent association.
              const canonicalRemoteUri = driveFolderUrl(target.id)
              const provisionalFolder: LocalFolderRecord = {
                id: this.generateLocalUri('folder'),
                name:
                  this.deriveDisplayNameFromUri(canonicalRemoteUri) ??
                  'Untitled Folder',
                remoteId: canonicalRemoteUri,
                children: [],
                lastSynced: '',
              }
              await this.folders.put(provisionalFolder)
              folders = [provisionalFolder]
            }

            for (const folder of folders) {
              const attachedAt = {
                ...(folder.provisionalChildrenAttachedAt ?? {}),
                [localFileUri]: options.renewProvisionalAttachment
                  ? Date.now()
                  : (folder.provisionalChildrenAttachedAt?.[localFileUri] ??
                    Date.now()),
              }
              if (!folder.children.includes(localFileUri)) {
                await this.folders.update(folder.id, {
                  children: [...folder.children, localFileUri],
                  provisionalChildren: [
                    ...new Set([
                      ...(folder.provisionalChildren ?? []),
                      localFileUri,
                    ]),
                  ],
                  provisionalChildrenAttachedAt: attachedAt,
                  lastSynced: nowIsoString(),
                })
              } else if (
                options.renewProvisionalAttachment ||
                !(folder.provisionalChildren ?? []).includes(localFileUri) ||
                folder.provisionalChildrenAttachedAt?.[localFileUri] ===
                  undefined
              ) {
                await this.folders.update(folder.id, {
                  provisionalChildren: [
                    ...new Set([
                      ...(folder.provisionalChildren ?? []),
                      localFileUri,
                    ]),
                  ],
                  provisionalChildrenAttachedAt: attachedAt,
                })
              }
              if (this.canDispatchStorageEvents()) {
                this.dispatchStorageEvent(
                  new CustomEvent('local-notebook-updated', {
                    detail: {
                      uri: localFileUri,
                      name: file.name,
                      remoteUri: publicRemoteUri(file),
                      parentUri: folder.id,
                    },
                  })
                )
              }
            }
            return folders[0].id
          }
        )
      }
    )
  }

  /**
   * Ensure that a loaded notebook from an upstream file has a local editable
   * mirror and return the local URI for editor/tab state.
   */
  async addNotebook(
    upstreamUri: string,
    name: string,
    notebook: parser_pb.Notebook
  ): Promise<string> {
    if (!upstreamUri) {
      throw new Error('addNotebook requires a non-empty upstream URI')
    }

    const serialized = serializeNotebook(notebook)
    const checksum = checksumForSerializedNotebook(serialized)
    const metadata = await this.files
      .where('remoteId')
      .equals(upstreamUri)
      .first()

    const existing = metadata ? await this.hydrateFile(metadata) : undefined
    if (existing) {
      const existingChecksum = await this.getOrBackfillLocalChecksum(
        existing.id,
        existing
      )
      const existingBaseline = existing.lastRemoteChecksum ?? ''
      const hasLocalChanges =
        existing.doc !== '' && existingChecksum !== existingBaseline
      if (hasLocalChanges) {
        appLogger.warn(
          'Preserving local mirror while opening changed upstream notebook',
          {
            attrs: {
              scope: 'storage.local.mirror',
              localUri: existing.id,
              upstreamUri,
              localChecksum: existingChecksum,
              upstreamChecksum: checksum,
              lastRemoteChecksum: existingBaseline,
            },
          }
        )
        const changes: Partial<LocalFileRecord> = { name }
        if (checksum !== existingBaseline) {
          changes.conflict = await this.createConflictState({
            localUri: existing.id,
            upstreamDoc: serialized,
            upstreamChecksum: checksum,
            upstreamVersion: { checksum },
            localChecksumAtDetection: existingChecksum,
          })
          changes.lastSyncError = undefined
        }
        await this.updateFile(existing.id, changes)
      } else {
        await this.updateFile(existing.id, {
          name,
          doc: serialized,
          md5Checksum: checksum,
          lastRemoteChecksum: checksum,
          lastUpstreamVersion: { checksum },
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
          conflict: undefined,
        })
      }
      return existing.id
    }

    const id = this.generateLocalUri('file')
    const record: LocalFileRecord = {
      id,
      name,
      mimeType: NOTEBOOK_MIME_TYPE,
      remoteId: upstreamUri,
      lastRemoteChecksum: checksum,
      lastUpstreamVersion: { checksum },
      lastSynced: nowIsoString(),
      doc: serialized,
      md5Checksum: checksum,
    }

    await this.putFile(record)
    return id
  }

  /**
   * Initialize the local mirror immediately after this client uploaded a new
   * Drive notebook. Recording both the raw upstream fingerprint and the
   * decoded notebook baseline prevents the first editor load from treating the
   * two representations as concurrent edits.
   */
  async initializeUploadedDriveNotebook(
    localUri: string,
    notebook: parser_pb.Notebook,
    upstreamContent: string,
    upstreamVersion: UpstreamVersion = {}
  ): Promise<boolean> {
    return this.driveSyncCoordinator.runExclusive(localUri, async () => {
      const record = await this.getFileRecord(localUri)
      if (!record) {
        throw new Error(`Local notebook record not found for ${localUri}`)
      }
      if (!isDriveUri(record.remoteId)) {
        throw new Error(
          `Uploaded notebook mirror requires a Drive remote URI; got ${record.remoteId}`
        )
      }

      // addFile returns an existing mirror for an already-known remote URI. An
      // idempotent create retry must never reset that mirror because it may hold
      // unsynced edits or an active conflict. The caller reconciles it through
      // the normal Drive sync path instead.
      if (!isUninitializedDriveMirror(record)) {
        return false
      }

      const upstreamChecksum = upstreamVersion.checksum ?? md5(upstreamContent)
      const format = detectNotebookFileFormat(record.name)
      let operationLogRef: OperationLogRef | undefined
      let initializedGeneration: number | undefined
      const decoded =
        format === 'ipynb'
          ? await this.decodeUpstreamNotebook({
              localUri,
              record,
              content: upstreamContent,
              upstreamFingerprint: upstreamChecksum,
            })
          : format === 'runme-operation-log'
            ? {
                notebook: decodeNotebookFile(upstreamContent, record.name)
                  .notebook,
                serialized: '',
              }
            : { notebook, serialized: serializeNotebook(notebook) }
      if (format === 'runme-operation-log') {
        const initializedLog = await this.operationLogStorage.initialize(
          localUri,
          upstreamContent
        )
        operationLogRef = initializedLog.ref
        initializedGeneration = initializedLog.generation
      }
      const localChecksum =
        format === 'runme-operation-log'
          ? md5(upstreamContent)
          : checksumForSerializedNotebook(decoded.serialized)
      let initialized = false

      // The Web Lock serializes Drive sync work across tabs. The IndexedDB
      // transaction also re-checks the record immediately before updating so a
      // local edit that does not take that lock cannot be overwritten.
      await this.transaction(
        'rw',
        this.ownedLogs ? [this.files, this.contentGenerations] : [this.files],
        async () => {
          const current = await this.getFileRecord(localUri)
          if (
            this.ownedLogs &&
            operationLogRef &&
            (await this.contentGenerations.get(operationLogRef.path))
              ?.generation !== initializedGeneration
          )
            return
          if (
            !current ||
            current.remoteId !== record.remoteId ||
            current.name !== record.name ||
            !isUninitializedDriveMirror(current)
          ) {
            return
          }
          await this.updateFile(localUri, {
            doc: decoded.serialized,
            md5Checksum: localChecksum,
            lastRemoteChecksum: upstreamChecksum,
            lastUpstreamVersion: {
              ...upstreamVersion,
              checksum: upstreamChecksum,
            },
            lastSynced: nowIsoString(),
            lastSyncError: undefined,
            conflict: undefined,
            ipynbPreservation: decoded.ipynbPreservation,
            operationLogRef,
          })
          initialized = true
        }
      )

      if (!initialized) {
        const latest = await this.getFileRecord(localUri)
        const unusedShadow = decoded.ipynbPreservation?.shadowRef
        if (
          unusedShadow &&
          latest?.ipynbPreservation?.shadowRef.path !== unusedShadow.path
        ) {
          await this.ipynbShadowStorage.delete(unusedShadow).catch(() => {})
        }
        return false
      }

      await this.deleteReplacedIpynbShadow(
        record.ipynbPreservation,
        decoded.ipynbPreservation
      )
      this.notifySync(localUri)
      this.enqueueMarkdownSync(localUri)
      return true
    })
  }

  /** Reconcile an existing Drive mirror without discarding local edits. */
  async reconcileDriveNotebook(localUri: string): Promise<void> {
    await this.syncFile(localUri)
  }

  /**
   * Mirror the contents of a remote folder into IndexedDB. Every Drive file
   * discovered is guaranteed to have a local entry afterwards and the folder's
   * `children` array is updated to reflect the latest local URIs.
   */
  async updateFolder(
    remoteUri: string,
    name?: string,
    options: { recursive?: boolean } = {}
  ): Promise<string> {
    if (!remoteUri) {
      throw new Error('updateFolder requires a non-empty remote URI')
    }

    return this.driveSyncCoordinator.runExclusive(
      this.folderMembershipLockKey(remoteUri),
      () => this.updateFolderInner(remoteUri, name, options.recursive !== false)
    )
  }

  async mountFilesystemFolder(handle: FileSystemDirectoryHandle): Promise<string> {
    if (!this.filesystemStore) throw new Error('Filesystem storage is unavailable')
    const uri = await this.filesystemStore.mountDirectory(handle)
    return this.updateFolder(uri, handle.name)
  }

  async restoreFilesystemFolder(uri: string): Promise<string> {
    if (!this.filesystemStore) throw new Error('Filesystem storage is unavailable')
    await this.filesystemStore.restoreWorkspace(uri)
    return this.updateFolder(uri)
  }

  async unmountFolder(localUri: string): Promise<void> {
    const folder = await this.folders.get(localUri)
    if (folder && isFilesystemUri(folder.remoteId) && !parseFsUri(folder.remoteId).relativePath) {
      if (!this.filesystemStore) throw new Error('Filesystem storage is unavailable')
      await this.filesystemStore.unmount(folder.remoteId)
    }
  }

  private folderUpstream(uri: string) {
    if (!isFilesystemUri(uri)) return this.driveStore
    if (!this.filesystemStore) throw new Error('Filesystem storage is unavailable')
    return this.filesystemStore
  }

  private folderMembershipLockKey(remoteUri: string): string {
    if (isFilesystemUri(remoteUri)) return `folder-membership:${remoteUri}`
    const item = parseDriveItem(remoteUri)
    if (item.type !== NotebookStoreItemType.Folder) {
      throw new Error('Drive folder membership requires a folder URI')
    }
    return `folder-membership:${driveFolderUrl(item.id)}`
  }

  private async mutateFolderChildren(
    folderId: string,
    mutate: (children: string[]) => string[]
  ): Promise<void> {
    const initial = await this.folders.get(folderId)
    if (!initial) {
      throw new Error(`Local folder record not found for ${folderId}`)
    }
    const lockKey = isDriveUri(initial.remoteId) || isFilesystemUri(initial.remoteId)
      ? this.folderMembershipLockKey(initial.remoteId)
      : `folder-membership:${initial.id}`
    await this.driveSyncCoordinator.runExclusive(lockKey, async () => {
      const current = await this.folders.get(folderId)
      if (!current) {
        throw new Error(`Local folder record not found for ${folderId}`)
      }
      const nextChildren = mutate([...current.children])
      const nextProvisionalChildren = (
        current.provisionalChildren ?? []
      ).filter((childUri) => nextChildren.includes(childUri))
      const nextProvisionalChildrenAttachedAt = Object.fromEntries(
        nextProvisionalChildren.map((childUri) => [
          childUri,
          current.provisionalChildrenAttachedAt?.[childUri] ?? Date.now(),
        ])
      )
      await this.folders.update(folderId, {
        children: nextChildren,
        provisionalChildren: nextProvisionalChildren,
        provisionalChildrenAttachedAt: nextProvisionalChildrenAttachedAt,
        lastSynced: nowIsoString(),
      })
    })
  }

  /** Called under the folder membership lock; never enumerates descendants. */
  private async ensureFolderMirror(remoteUri: string, name?: string) {
    let existingFolder = await this.folders
      .where('remoteId')
      .equals(remoteUri)
      .first()
    if (!existingFolder && isDriveUri(remoteUri)) {
      const target = parseDriveItem(remoteUri)
      existingFolder = await this.folders
        .filter((record) => {
          try {
            const candidate = parseDriveItem(record.remoteId)
            return (
              target.type === NotebookStoreItemType.Folder &&
              candidate.type === NotebookStoreItemType.Folder &&
              candidate.id === target.id
            )
          } catch {
            return false
          }
        })
        .first()
    }

    const folderId = existingFolder?.id ?? this.generateLocalUri('folder')
    const fallbackName =
      this.deriveDisplayNameFromUri(remoteUri) ?? 'Untitled Folder'
    let resolvedName = name ?? existingFolder?.name ?? fallbackName

    // When callers don't provide a name, resolve the remote folder metadata so
    // new mounts use the human-readable Drive name instead of an id-derived
    // fallback. If an existing record still has that fallback name, upgrade it.
    if (
      !name &&
      (!existingFolder ||
        existingFolder.name === fallbackName ||
        existingFolder.name === 'Drive')
    ) {
      try {
        const metadata = await this.folderUpstream(remoteUri).getMetadata(remoteUri)
        const remoteName = metadata?.name?.trim()
        if (remoteName) {
          resolvedName = remoteName
        }
      } catch (error) {
        console.error(
          'Failed to resolve folder name from metadata',
          remoteUri,
          error
        )
      }
    }

    // Ensure the folder exists locally before we populate it.
    if (!existingFolder) {
      const initialRecord: LocalFolderRecord = {
        id: folderId,
        name: resolvedName,
        remoteId: remoteUri,
        children: [],
        lastSynced: '',
      }
      await this.folders.put(initialRecord)
    } else if (existingFolder.name !== resolvedName) {
      await this.folders.update(folderId, { name: resolvedName })
    }

    return { folderId, resolvedName, existingFolder }
  }

  private async updateFolderInner(
    remoteUri: string,
    name?: string,
    recursive = true
  ): Promise<string> {
    const { folderId, resolvedName, existingFolder } =
      await this.ensureFolderMirror(remoteUri, name)
    // Refresh only the requested level for explorer polling. Child mirrors keep
    // their existing membership until expanded, avoiding a full Drive crawl.
    let items: NotebookStoreItem[]
    try {
      items = await this.folderUpstream(remoteUri).list(remoteUri)
    } catch (error) {
      // During a crawl a child can disappear or have stricter permissions.
      // Preserve its last membership and continue indexing accessible siblings.
      if (isFilesystemUri(remoteUri) && parseFsUri(remoteUri).relativePath &&
          error instanceof DOMException &&
          (error.name === 'NotAllowedError' || error.name === 'NotFoundError')) {
        appLogger.warn('Skipped unavailable mounted subdirectory', {
          attrs: { scope: 'storage.filesystem.sync', remoteUri, error: error.name },
        })
        return folderId
      }
      throw error
    }
    const childUris: string[] = []

    for (const item of items) {
      if (item.type === NotebookStoreItemType.File) {
        const localUri = await this.addFile(item.uri, item.name, {
          mimeType: item.mimeType,
        })
        childUris.push(localUri)
        if (recursive && isFilesystemUri(remoteUri)) this.enqueueSync(localUri, true)
      } else if (item.type === NotebookStoreItemType.Folder) {
        const localFolderUri = recursive
          ? await this.updateFolder(item.uri, item.name)
          : await this.driveSyncCoordinator.runExclusive(
              this.folderMembershipLockKey(item.uri),
              async () =>
                (await this.ensureFolderMirror(item.uri, item.name)).folderId
            )
        childUris.push(localFolderUri)
      }
    }

    const existingChildren = existingFolder?.children ?? []
    for (const childUri of existingChildren) {
      const childRecord = childUri.startsWith('local://file/')
        ? await this.files.get(childUri)
        : null
      if (
        childRecord?.remoteId === '' &&
        childRecord.parentRemoteIdWhenCreated === remoteUri &&
        !childUris.includes(childUri)
      ) {
        childUris.push(childUri)
      }
    }

    // Drive folder listings can lag a successful create. Keep direct
    // attachments until at least one listing confirms them, then clear the
    // provisional marker so later refreshes reflect Drive normally.
    const listedChildren = new Set(childUris)
    const now = Date.now()
    const provisionalChildren = (
      existingFolder?.provisionalChildren ?? []
    ).filter((childUri) => {
      if (listedChildren.has(childUri)) {
        return false
      }
      const attachedAt =
        existingFolder?.provisionalChildrenAttachedAt?.[childUri] ?? now
      return now - attachedAt < PROVISIONAL_DRIVE_CHILD_TTL_MS
    })
    const provisionalChildrenAttachedAt = Object.fromEntries(
      provisionalChildren.map((childUri) => [
        childUri,
        existingFolder?.provisionalChildrenAttachedAt?.[childUri] ?? now,
      ])
    )
    for (const childUri of provisionalChildren) {
      if (!childUris.includes(childUri) && (await this.files.get(childUri))) {
        childUris.push(childUri)
      }
    }

    await this.folders.update(folderId, {
      name: resolvedName,
      children: childUris,
      provisionalChildren,
      provisionalChildrenAttachedAt,
    })

    return folderId
  }

  async sync(
    localUri: string,
    options: { recursive?: boolean } = {}
  ): Promise<void> {
    if (localUri.startsWith('drive-create:')) {
      const id = localUri.slice('drive-create:'.length)
      await this.queueDriveWork(
        'create',
        id,
        async () => {
          await this.performDriveCreate(id)
        },
        { immediate: true }
      )
      return
    }
    if (localUri.startsWith('local://file/')) {
      await this.syncFile(localUri)
      return
    }

    if (localUri.startsWith('local://folder/')) {
      await this.syncFolder(localUri, options.recursive !== false)
      return
    }

    throw new Error(`Unsupported local URI format: ${localUri}`)
  }

  subscribeSync(localUri: string, listener: () => void): () => void {
    let listeners = this.syncListeners.get(localUri)
    if (!listeners) {
      listeners = new Set()
      this.syncListeners.set(localUri, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.syncListeners.get(localUri)
      if (!current) {
        return
      }
      current.delete(listener)
      if (current.size === 0) {
        this.syncListeners.delete(localUri)
      }
    }
  }

  async getSyncState(localUri: string): Promise<NotebookSyncState> {
    const record = await this.files.get(localUri)
    if (!record) {
      return {
        status: 'error',
        localUri,
        remoteId: '',
        lastError: `Local notebook record not found for ${localUri}`,
      }
    }

    return this.getSyncStateForRecord(record)
  }

  /** Reuse a captured record so listing status does not clone its payload twice. */
  private async getSyncStateForRecord(
    record: LocalFileRecord
  ): Promise<NotebookSyncState> {
    if (this.inFlightSyncs.has(record.id)) {
      return syncStateForRecord(record, 'syncing')
    }

    if (record.conflict) {
      return syncStateForRecord(record, 'conflicted')
    }

    if (record.remoteId === '' && record.parentRemoteIdWhenCreated) {
      return syncStateForRecord(
        record,
        record.lastSyncError ? 'error' : 'pending-upstream-create'
      )
    }

    if (record.remoteId === '') {
      return syncStateForRecord(record, 'error', 'Missing upstream URI')
    }

    if (isLocalFileUpstream(record.remoteId, record.id)) {
      return syncStateForRecord(record, 'local-only')
    }

    if (isDriveUri(record.remoteId) && isNativeDriveFile(record.mimeType)) {
      if (
        !record.lastSyncError &&
        !record.doc &&
        !record.contentRef &&
        !record.operationLogRef
      )
        return syncStateForRecord(record, 'not-downloaded')
      return syncStateForRecord(
        {
          ...record,
          lastSyncError: [
            String(new UnsupportedDriveSyncError()),
            record.lastSyncError,
          ]
            .filter(Boolean)
            .join('\n'),
        },
        'error'
      )
    }
    if (record.lastSyncError) {
      return syncStateForRecord(record, 'error')
    }

    // Folder discovery is not a local edit. Keep the status table's bulk-sync
    // action from recreating the placeholder backlog excluded by reconciliation.
    if (
      isDriveUri(record.remoteId) &&
      !record.md5Checksum &&
      !record.operationLogRef &&
      !record.doc &&
      !record.contentRef
    ) {
      return syncStateForRecord(record, 'not-downloaded')
    }

    const localChecksum = this.runtime?.owner
      ? record.md5Checksum
      : await this.getOrBackfillLocalChecksum(record.id, record)
    const upstreamChecksum =
      detectNotebookFileFormat(record.name) === 'ipynb'
        ? (record.ipynbPreservation?.baselineNotebookChecksum ?? '')
        : (record.lastRemoteChecksum ?? '')
    return syncStateForRecord(
      { ...record, md5Checksum: localChecksum },
      localChecksum && localChecksum === upstreamChecksum ? 'synced' : 'pending'
    )
  }

  /** Retain only keys and display rows, not every cached notebook's payload. */
  private async fileSyncStatusRow(
    record: LocalFileRecord
  ): Promise<NotebookSyncStatusRow> {
    // A missing/corrupt OPFS log must not hide the status of every other file.
    let state: NotebookSyncState
    let localRevision = record.md5Checksum ?? ''
    try {
      state = await this.getSyncStateForRecord(record)
      if (!this.runtime?.owner)
        localRevision = await this.getOrBackfillLocalChecksum(record.id, record)
    } catch (error) {
      state = syncStateForRecord(record, 'error', String(error))
    }
    const upstreamVersion = state.lastUpstreamVersion
    return {
      localUri: record.id,
      title: record.name,
      googleDriveUrl: isDriveUri(state.remoteId) ? state.remoteId : '',
      revision: localRevision,
      upstreamRevision:
        upstreamVersion?.revisionId ??
        upstreamVersion?.checksum ??
        record.lastRemoteChecksum ??
        '',
      lastSynced: state.lastSynced,
      lastSyncAttemptedAt: state.lastSyncAttemptedAt,
      nextSyncAttemptAt: this.workQueue?.nextAttempt(`source:${record.id}`),
      syncStatus: state.status,
      lastError: state.lastError,
    }
  }

  private creationSyncStatusRow(
    request: PendingDriveCreate
  ): NotebookSyncStatusRow {
    return {
      localUri: `drive-create:${request.id}`,
      title: request.name,
      googleDriveUrl: '',
      revision: '',
      upstreamRevision: '',
      lastSynced: '',
      nextSyncAttemptAt: this.workQueue?.nextAttempt(`create:${request.id}`),
      syncStatus: request.lastError ? 'error' : 'pending-upstream-create',
      lastError: request.lastError,
    }
  }

  /** Read at most one page of records, including filtered-out completed receipts. */
  async listFileSyncStatusPage(
    options: {
      cursor?: { table: 'files' | 'creates'; after?: string }
      limit?: number
    } = {}
  ): Promise<NotebookSyncStatusPage> {
    const table = options.cursor?.table ?? 'files'
    const pageOptions = { after: options.cursor?.after, limit: options.limit }
    if (table === 'files') {
      const page = await readTablePage(
        this.files,
        (record) => this.fileSyncStatusRow(record),
        pageOptions
      )
      return {
        rows: page.rows,
        nextCursor:
          page.nextAfter !== undefined
            ? { table, after: page.nextAfter }
            : (await tableHasRecords(this.driveCreates))
              ? { table: 'creates' }
              : undefined,
      }
    }
    const page = await readTablePage(
      this.driveCreates,
      (request) =>
        request.result ? undefined : this.creationSyncStatusRow(request),
      pageOptions
    )
    return {
      rows: page.rows,
      nextCursor:
        page.nextAfter !== undefined
          ? { table, after: page.nextAfter }
          : undefined,
    }
  }

  async getMetadata(uri: string): Promise<NotebookStoreItem | null> {
    if (!uri.startsWith('local://')) {
      throw new Error('getMetadata expects a local:// URI')
    }

    if (uri === LOCAL_FOLDER_URI) {
      const children: string[] = []
      for await (const file of scanTable(this.files)) {
        if (isLocalFileUpstream(file.remoteId, file.id)) children.push(file.id)
      }
      return {
        uri,
        name: 'Local Notebooks',
        type: NotebookStoreItemType.Folder,
        children,
        remoteUri: undefined,
        parents: [],
      }
    }

    if (uri.startsWith('local://file/')) {
      const record = await this.files.get(uri)
      if (!record) {
        return null
      }
      const parentFolder = await this.findParentFolder(record.id)
      return {
        uri: record.id,
        name: record.name,
        mimeType: record.mimeType,
        type: NotebookStoreItemType.File,
        children: [],
        remoteUri: publicRemoteUri(record),
        parents: parentFolder ? [parentFolder.id] : [],
      }
    }

    if (uri.startsWith('local://folder/')) {
      const record = await this.folders.get(uri)
      if (!record) {
        return null
      }
      const parentFolder = await this.findParentFolder(record.id)
      return {
        uri: record.id,
        name: record.name,
        type: NotebookStoreItemType.Folder,
        children: [...record.children],
        remoteUri: publicRemoteUri(record),
        parents: parentFolder ? [parentFolder.id] : [],
      }
    }

    throw new Error(`Unsupported local URI format: ${uri}`)
  }

  /**
   * Persist a notebook into the local store. The caller provides a local URI
   * (e.g. `local://file/<uuid>`) that acts as the primary key for the record.
   */
  async save(uri: string, notebook: parser_pb.Notebook): Promise<void> {
    // Preserve the caller's stable cell identities before taking a queued snapshot.
    migrateNotebookCellIds(notebook)
    const snapshot = cloneNotebook(notebook)
    return this.serializeLocalSave(uri, () =>
      this.saveNotebookInner(uri, snapshot)
    )
  }

  private async saveNotebookInner(
    uri: string,
    notebook: parser_pb.Notebook
  ): Promise<void> {
    if (!uri.startsWith('local://file/')) {
      throw new Error(
        'LocalNotebooks.save expects a local://file/ URI; got ' + uri
      )
    }

    await this.persistNotebook(uri, notebook)
    const record = await this.files.get(uri)
    if (!record?.conflict) {
      this.enqueueSync(uri)
      this.enqueueMarkdownSync(uri)
    }
  }

  /** Create a tab-local snapshot adapter that appends .runme operations. */
  async createOperationLogSaveStore(
    uri: string,
    options: {
      actorId?: string
      initialDocument?: string
    } = {}
  ): Promise<{
    supportsProposalRequest: true
    save(saveUri: string, notebook: parser_pb.Notebook, proposalRequest?: RunmeOperation['proposal_request'], onCommitted?: OnProposalCommit): Promise<void>
    getObservedOperationHeads(): string[]
    initialNotebook: parser_pb.Notebook
  }> {
    const record = await this.files.get(uri)
    if (!record || !record.operationLogRef) {
      throw new Error(`Operation-log reference missing for ${uri}`)
    }
    if (detectNotebookFileFormat(record.name) !== 'runme-operation-log') {
      throw new Error(`Notebook ${uri} is not a .runme operation log`)
    }

    const initialDocument =
      options.initialDocument ?? (await this.loadContent(uri))
    let view: ParsedOperationLog = parseOperationLog(initialDocument)
    let previous = materializedLogToNotebook(
      materializeOperationLog(view.operations)
    )
    // This mounted view observes only its own captured history. Annotation and
    // checkpoint writers observe the merged OPFS history, so sharing their actor
    // would either break the prior-actor dependency chain or import unseen edits.
    const actorId =
      options.actorId ?? `${await getNotebookActorId(uri)}:view:${uuidv4()}`
    let queue = Promise.resolve()

    return {
      // Render the same captured history used as the first save baseline. Keep
      // it detached because editors mutate their notebook model in place.
      supportsProposalRequest: true,
      initialNotebook: cloneNotebook(previous),
      getObservedOperationHeads: () =>
        snapshotHeads(view.operations, captureReviewRevision(view.operations)),
      save: async (saveUri, notebook, proposalRequest, onCommitted) => {
        if (saveUri !== uri) {
          throw new Error(
            `Operation-log save URI changed from ${uri} to ${saveUri}`
          )
        }
        const next = cloneNotebook(notebook)
        const operation = queue.then(async () => {
          const baseline = previous
          let created: RunmeOperation[] = []
          let upgraded = false
          const stored = await this.operationLogStorage.appendTransaction(
            record.operationLogRef!,
            async (currentDocument) => {
              const currentLog = parseOperationLog(currentDocument)
              if (currentLog.header.notebook_id !== view.header.notebook_id) {
                throw new Error(
                  `Operation-log notebook identity changed for ${uri}`
                )
              }
              created = await buildOperationLogDiff({
                proposalRequest,
                previous,
                next,
                observedOperations: view.operations,
                actorId,
                firstActorSequence:
                  highestActorSequence(currentLog.operations, actorId) + 1,
              })
              return created.length === 0
                ? ''
                : `${created.map((item) => encodeOperation(item)).join('\n')}\n`
            },
            {
              prepareDocument: (document) => {
                const prepared = upgradeOperationLogToV2(document)
                upgraded = prepared !== document
                return prepared
              },
              validate: (document) => void parseOperationLog(document),
            }
          )
          if (created.length === 0 && !upgraded) {
            previous = next
            return
          }
          view = {
            header: view.header,
            operations: [...view.operations, ...created],
          }
          previous = next
          await this.updateFile(uri, {
            doc: '',
            md5Checksum: this.localWriteChecksum(stored),
            operationLogRef: stored.ref,
          })
          this.notifySync(uri)
          if (!record.conflict) {
            this.enqueueSync(uri)
            this.enqueueMarkdownSync(uri)
          }
          if (created.length) onCommitted?.(view.header.notebook_id, created, baseline, next)
        })
        queue = operation.catch(() => undefined)
        await operation
      },
    }
  }

  /** Commit a tab-prepared batch by identity, including after a lost reply.
   * The tab retains the exact bytes and causal baseline. Matching operations
   * are acknowledged without duplication; conflicting IDs or missing history
   * fail before writing. No editor identity is used to infer what it saw.
   */
  async commitEditorOperations(
    uri: string,
    notebookId: string,
    operations: RunmeOperation[]
  ): Promise<void> {
    const record = await this.files.get(uri)
    if (
      !record?.operationLogRef ||
      detectNotebookFileFormat(record.name) !== 'runme-operation-log'
    )
      throw new Error(`Operation-log reference missing for ${uri}`)
    const stored = await this.operationLogStorage.appendTransaction(
      record.operationLogRef,
      (document) => {
        const current = parseOperationLog(document)
        if (current.header.notebook_id !== notebookId)
          throw new Error(`Operation-log notebook identity changed for ${uri}`)
        // mergeOperationSets rejects different contents under the same ID.
        const merged = mergeOperationSets(current.operations, operations)
        const observed = ancestorClosure(
          merged,
          operations.map((op) => op.op_id)
        )
        snapshotHeads(
          observed,
          observed.map((op) => op.op_id)
        )
        const existing = new Set(current.operations.map((op) => op.op_id))
        const missing = operations.filter((op) => !existing.has(op.op_id))
        return missing.length
          ? `${missing.map(encodeOperation).join('\n')}\n`
          : ''
      },
      {
        prepareDocument: upgradeOperationLogToV2,
        validate: (document) => void parseOperationLog(document),
      }
    )
    // Repeat metadata repair even when the OPFS append already succeeded. A
    // previous worker may have stopped between these two durable writes.
    await this.updateFile(uri, {
      doc: '',
      md5Checksum: this.localWriteChecksum(stored),
      operationLogRef: stored.ref,
    })
    this.notifySync(uri)
    if (!record.conflict) {
      this.enqueueSync(uri)
      this.enqueueMarkdownSync(uri)
    }
  }

  operationLogSupportsConcurrentWriters(): boolean {
    return this.operationLogStorage.supportsConcurrentWriters()
  }

  async isOperationLogNotebook(uri: string): Promise<boolean> {
    const record = await this.files.get(uri)
    return (
      Boolean(record?.operationLogRef) &&
      detectNotebookFileFormat(record?.name ?? '') === 'runme-operation-log'
    )
  }

  async listOperationLogComments(uri: string): Promise<DriveComment[]> {
    const { parsed, materialized } =
      await this.readMaterializedOperationLog(uri)
    const operations = new Map(
      parsed.operations.map((operation) => [operation.op_id, operation])
    )
    const repliesByThread = new Map<string, DriveComment['replies']>()
    for (const comment of materialized.comments) {
      if (!comment.parent_comment_id) continue
      const replies = repliesByThread.get(comment.thread_id) ?? []
      const operation = operations.get(comment.operation_id)
      const replyTarget = comment.payload.annotation.targets[0]
      replies.push({
        id: comment.comment_id,
        anchor:
          replyTarget &&
          typeof replyTarget === 'object' &&
          !Array.isArray(replyTarget) &&
          typeof replyTarget.anchor === 'string'
            ? replyTarget.anchor
            : undefined,
        content: comment.payload.body.value,
        createdTime: operation?.created_at,
        modifiedTime: operation?.created_at,
        author: {
          displayName: comment.payload.author.display_name,
          runmeAuthorKind: comment.payload.author.kind,
          runmeAuthorSource: comment.payload.author.source,
          runmeAuthenticatedPrincipal:
            comment.payload.author.authenticated_principal,
          runmeActorId: operation?.actor_id,
        },
        runmeOperationId: comment.operation_id,
      })
      repliesByThread.set(comment.thread_id, replies)
    }
    return materialized.comments.flatMap((comment) => {
      if (comment.parent_comment_id) return []
      const operation = operations.get(comment.operation_id)
      const target = comment.payload.annotation.targets[0]
      const anchor =
        target &&
        typeof target === 'object' &&
        !Array.isArray(target) &&
        typeof target.anchor === 'string'
          ? target.anchor
          : undefined
      return [
        {
          id: comment.comment_id,
          content: comment.payload.body.value,
          createdTime: operation?.created_at,
          modifiedTime: operation?.created_at,
          resolved: materialized.threadStatus[comment.thread_id] === 'resolved',
          anchor,
          author: {
            displayName: comment.payload.author.display_name,
            runmeAuthorKind: comment.payload.author.kind,
            runmeAuthorSource: comment.payload.author.source,
            runmeAuthenticatedPrincipal:
              comment.payload.author.authenticated_principal,
            runmeActorId: operation?.actor_id,
          },
          replies: repliesByThread.get(comment.thread_id) ?? [],
          runmeOperationId: comment.operation_id,
        },
      ]
    })
  }

  async addOperationLogComment(
    uri: string,
    input: {
      content: string
      anchor: string
      motivation?: CommentAddPayload['annotation']['motivation']
      actorId?: string
      commentId?: string
      author?: Attribution
      snapshot_heads?: string[]
    }
  ): Promise<DriveComment> {
    const { parsed } = await this.readMaterializedOperationLog(uri)
    if (parsed.header.format_version === 2) {
      const view = JSON.parse(input.anchor).runme
      if (!view?.cellId || !['cell', 'cell-text'].includes(view.type))
        throw new Error('Use version-bound anchors for this comment')
      const visibleOperations = input.snapshot_heads
        ? ancestorClosure(parsed.operations, input.snapshot_heads)
        : parsed.operations
      const current = materializeOperationLog(
        visibleOperations
      ).notebook.cells.find((c) => c.cell_id === view.cellId)
      if (!current || (view.quote && view.quote !== current.value))
        throw new Error('Comment source changed; select the text again')
      const version = await this.checkpointNotebookRevision(uri, {
        snapshot_heads: snapshotHeads(
          visibleOperations,
          captureReviewRevision(visibleOperations)
        ),
        author: input.author,
      })
      const updated = (await this.readMaterializedOperationLog(uri)).parsed
        .operations
      const anchors = await sourceAnchorsFromLegacy(updated, view, version)
      return this.addAnchoredComment(uri, {
        content: input.content,
        author: input.author,
        anchors,
      })
    }
    const actorId = input.actorId ?? (await getNotebookActorId(uri))
    const commentId = input.commentId ?? crypto.randomUUID()
    const author = normalizeAttribution(input.author, true)
    const payload: CommentAddPayload = {
      comment_id: commentId,
      thread_id: commentId,
      author: {
        principal_id: actorId,
        display_name: author.displayName,
        kind: author.kind,
        ...(author.source
          ? {
              source: author.source,
              authenticated_principal: author.authenticatedPrincipal,
            }
          : {}),
      },
      body: { format: 'text/markdown', value: input.content },
      annotation: {
        motivation: input.motivation ?? 'commenting',
        targets: [{ anchor: input.anchor }],
      },
    }
    await this.appendOperationLogMutation(
      uri,
      'comment.add',
      payload as unknown as JsonValue,
      actorId
    )
    return (await this.listOperationLogComments(uri)).find(
      (comment) => comment.id === commentId
    )!
  }

  async replyToOperationLogComment(
    uri: string,
    parentCommentId: string,
    content: string,
    options: { actorId?: string; author?: Attribution; anchors?: Anchor[] } = {}
  ): Promise<DriveComment> {
    const { materialized } = await this.readMaterializedOperationLog(uri)
    const parent = materialized.comments.find(
      (comment) => comment.comment_id === parentCommentId
    )
    if (!parent) {
      throw new Error(`Operation-log comment ${parentCommentId} was not found`)
    }
    const actorId = options.actorId ?? (await getNotebookActorId(uri))
    const author = normalizeAttribution(options.author, true)
    const { parsed } = await this.readMaterializedOperationLog(uri)
    // Header promotion preserves legacy thread IDs (which are not operation
    // IDs). Replies to those threads must keep the legacy record shape.
    if (
      parsed.operations.find((op) => op.op_id === parent.operation_id)?.kind ===
      'comment.record'
    ) {
      await this.appendFirstClassRecord(uri, (_operations, envelope) => {
        const { kind: _kind, payload: _payload, ...causal } = envelope
        return {
          ...causal,
          format_version: 2,
          record_type: 'runme.comment',
          thread_id: parent.thread_id,
          parent_comment_id: parentCommentId,
          ...(options.anchors ? { anchors: options.anchors } : {}),
          author,
          body: { format: 'text/markdown', value: content },
        }
      })
      return (await this.listOperationLogComments(uri)).find(
        (c) => c.id === parent.thread_id
      )!
    }
    if (options.anchors)
      throw new Error(
        'Version-bound reply anchors require a native V2 comment thread'
      )
    const payload: CommentReplyPayload = {
      comment_id: crypto.randomUUID(),
      thread_id: parent.thread_id,
      parent_comment_id: parentCommentId,
      author: {
        principal_id: actorId,
        display_name: author.displayName,
        kind: author.kind,
        ...(author.source
          ? {
              source: author.source,
              authenticated_principal: author.authenticatedPrincipal,
            }
          : {}),
      },
      body: { format: 'text/markdown', value: content },
      annotation: { motivation: 'commenting', targets: [] },
    }
    await this.appendOperationLogMutation(
      uri,
      'comment.reply',
      payload as unknown as JsonValue,
      actorId
    )
    return (await this.listOperationLogComments(uri)).find(
      (comment) => comment.id === parent.thread_id
    )!
  }

  async setOperationLogCommentResolved(
    uri: string,
    commentId: string,
    resolved: boolean,
    options: { actorId?: string } = {}
  ): Promise<DriveComment> {
    const { materialized } = await this.readMaterializedOperationLog(uri)
    const comment = materialized.comments.find(
      (candidate) => candidate.comment_id === commentId
    )
    if (!comment) {
      throw new Error(`Operation-log comment ${commentId} was not found`)
    }
    await this.appendOperationLogMutation(
      uri,
      'thread.set_status',
      {
        thread_id: comment.thread_id,
        status: resolved ? 'resolved' : 'open',
      },
      options.actorId
    )
    return (await this.listOperationLogComments(uri)).find(
      (candidate) => candidate.id === comment.thread_id
    )!
  }

  /** Append a durable accept/reject decision for an operation-log suggestion. */
  async reviewOperationLogSuggestion(
    uri: string,
    suggestionId: string,
    decision: SuggestionDecision,
    operationIds: string[],
    options: { actorId?: string; author?: Attribution; graderExposure?: 'displayed' | 'unknown' } = {}
  ): Promise<void> {
    if (operationIds.length === 0) {
      throw new Error(`Suggestion ${suggestionId} has no operations to review`)
    }
    const payload: SuggestionReviewPayload = {
      suggestion_id: suggestionId,
      decision,
      operation_ids: [...operationIds],
      author: normalizeAttribution(options.author, true),
      grader_exposure: options.graderExposure === 'displayed' ? 'displayed' : 'unknown',
    }
    await this.appendOperationLogMutation(
      uri,
      'suggestion.review',
      payload as unknown as JsonValue,
      options.actorId,
      decision === 'reject' ? payload.operation_ids : undefined,
      operations => {
        const committed = committedOperationIds(operations)
        const group = operations.filter(op => committed.has(op.op_id) &&
          isSuggestibleOperation(op) && groupId(op) === suggestionId)
        const selected = new Set(operationIds)
        if (selected.size !== operationIds.length || group.length !== selected.size ||
            group.some(op => !selected.has(op.op_id)))
          throw new Error('The reviewed operations must match the complete suggestion.')
      }
    )
  }

  /** Comparison state is derived from comments, never persisted as a Review. */
  async listNotebookComparisons(uri: string) {
    return buildComparisons(
      (await this.readMaterializedOperationLog(uri)).parsed.operations
    )
  }

  /** Names annotate existing revisions; they do not change the notebook or its date. */
  async listNotebookRevisions(uri: string) {
    return buildNotebookRevisions(
      (await this.readMaterializedOperationLog(uri)).parsed.operations
    )
  }

  /** Append first-class entities under the same lock that allocates actor IDs.
   * Promote V1 headers atomically with the write, preserving all existing records.
   */
  private async appendFirstClassRecord(
    uri: string,
    build: (
      operations: RunmeOperation[],
      envelope: RunmeOperation
    ) => RevisionRecord | CommentRecord
  ): Promise<RunmeOperation> {
    const file = await this.getFileRecord(uri)
    if (!file?.operationLogRef)
      throw new Error('Operation-log reference missing')
    const actorId = await getNotebookActorId(uri)
    let written: RunmeOperation | undefined
    try {
      const stored = await this.operationLogStorage.appendTransaction(
        file.operationLogRef,
        (document) => {
          const parsed = parseOperationLog(document)
          if (
            captureReviewRevision(parsed.operations).length !==
            parsed.operations.length
          )
            throw new Error(
              'Complete pending operations/transactions before writing revision or comment records'
            )
          const envelope = createRunmeOperation({
            actorId,
            actorSequence: highestActorSequence(parsed.operations, actorId) + 1,
            dependencies: causalHeads(parsed.operations),
            knownOperations: parsed.operations,
            kind: 'entity',
            payload: {},
          })
          const candidate = projectRecord(build(parsed.operations, envelope))
          const line = encodeOperation(candidate) + '\n'
          parseOperationLog(document + line)
          written = candidate
          return line
        },
        {
          prepareDocument: upgradeOperationLogToV2,
          validate: (document) => void parseOperationLog(document),
        }
      )
      await this.updateFile(uri, {
        doc: '',
        md5Checksum: this.localWriteChecksum(stored),
        operationLogRef: stored.ref,
      })
      this.notifySync(uri)
      if (!file.conflict) {
        this.enqueueSync(uri)
        this.enqueueMarkdownSync(uri)
      }
      return written!
    } catch (error) {
      if (written)
        throw new OperationLogMutationCommitUncertainError(
          uri,
          written.kind,
          error
        )
      throw error
    }
  }

  /** Freeze supplied heads, or the current committed view, without copying content. */
  async checkpointNotebookRevision(
    uri: string,
    input: {
      snapshot_heads?: string[]
      name?: string
      description?: string
      author?: Attribution
    } = {}
  ) {
    if (
      input.snapshot_heads &&
      input.name === undefined &&
      input.description === undefined
    ) {
      const { parsed } = await this.readMaterializedOperationLog(uri)
      const key = JSON.stringify(
        snapshotHeads(
          parsed.operations,
          ancestorClosure(parsed.operations, input.snapshot_heads).map(
            (op) => op.op_id
          )
        ).sort()
      )
      const existing = parsed.operations.find(
        (op) =>
          op.kind === 'revision.checkpoint' &&
          JSON.stringify([...(op.payload as any).snapshot_heads].sort()) === key
      )
      if (existing)
        return { kind: 'revision' as const, revision_id: existing.op_id }
    }
    const op = await this.appendFirstClassRecord(
      uri,
      (operations, envelope) => {
        const committed = captureReviewRevision(operations)
        const heads = snapshotHeads(
          operations,
          input.snapshot_heads
            ? ancestorClosure(operations, input.snapshot_heads).map(
                (op) => op.op_id
              )
            : committed
        )
        const { kind: _kind, payload: _payload, ...causal } = envelope
        return {
          ...causal,
          format_version: 2,
          record_type: 'runme.revision',
          snapshot_heads: [...heads].sort(),
          ...(input.name ? { name: input.name } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          author: normalizeAttribution(input.author, true),
        }
      }
    )
    return { kind: 'revision' as const, revision_id: op.op_id }
  }

  /** Bind a displayed cell selection to historical source before composition can
   * outlive subsequent edits. The source is used only to verify the visible
   * snapshot; the saved anchors contain a revision and source offsets alone.
   */
  async bindOperationLogCommentAnchors(
    uri: string,
    input: {
      snapshot_heads: string[]
      cellId: string
      source: string
      ranges?: { start: number; end: number }[]
      selectionSurface?: 'source' | 'rendered-markdown'
    }
  ): Promise<Anchor[]> {
    const { parsed } = await this.readMaterializedOperationLog(uri)
    const visible = ancestorClosure(parsed.operations, input.snapshot_heads)
    const cell = materializeOperationLog(visible).notebook.cells.find(
      (candidate) => candidate.cell_id === input.cellId
    )
    if (!cell || cell.value !== input.source)
      throw new Error(
        'The displayed cell does not match its captured revision. Select the text again.'
      )
    if (input.ranges && !input.ranges.length)
      throw new Error('Rendered selection has no source mapping')
    const ranges = input.ranges?.map(({ start, end }) =>
      codePointRange(cell.value, start, end)
    )
    const version = await this.checkpointNotebookRevision(uri, {
      snapshot_heads: input.snapshot_heads,
    })
    const anchors: Anchor[] = (ranges ?? [undefined]).map((range) => ({
      kind: 'cell',
      cell_id: input.cellId,
      version,
      surface: 'source',
      ...(range ? { range } : {}),
      ...(range && input.selectionSurface
        ? { selection_surface: input.selectionSurface }
        : {}),
    }))
    const updated = (await this.readMaterializedOperationLog(uri)).parsed
      .operations
    for (const anchor of anchors) anchorSource(updated, anchor)
    return anchors
  }

  /** Explicit conversion exports a local copy and never changes the source/Drive file. */
  async migrateNotebookToV2(uri: string, input: { name?: string } = {}) {
    const source = await this.getFileRecord(uri)
    if (!source) throw new Error('Notebook not found')
    const result = await migrateOperationLogV2(
      await this.loadContent(uri),
      `notebook_${uuidv4()}`
    )
    if (!result.document) return { warnings: result.warnings }
    const parent = await this.findParentFolder(uri)
    if (!parent || parent.id === LOCAL_FOLDER_URI) {
      throw new Error('Mount the source folder before creating a migrated notebook')
    }
    const copy = await this.createContent(
      parent.id,
      input.name ?? source.name.replace(/\.runme$/i, '') + '-v2.runme',
      result.document,
      RUNME_OPERATION_LOG_MIME_TYPE
    )
    return {
      uri: copy.uri,
      warnings: result.warnings,
      commentIds: result.commentIds,
      revisionIds: result.revisionIds,
    }
  }

  /** Store a root message with immutable version-bound anchors; no review record. */
  async addAnchoredComment(
    uri: string,
    input: {
      anchors: Anchor[]
      comparison?: ComparisonContext
      content: string
      cell_revision_request?: CommentRecord['cell_revision_request']
      blind_review?: CommentRecord['blind_review']
      blind_observation?: CommentRecord['blind_observation']
      assessment?: Assessment
      author?: Attribution
    }
  ) {
    const op = await this.appendFirstClassRecord(
      uri,
      (_operations, envelope) => {
        const { kind: _kind, payload: _payload, ...causal } = envelope
        return {
          ...causal,
          format_version: 2,
          record_type: 'runme.comment',
          thread_id: envelope.op_id,
          author: normalizeAttribution(input.author, true),
          body: { format: 'text/markdown', value: input.content },
          anchors: input.anchors,
          ...(input.comparison
            ? {
                comparison: {
                  ...input.comparison,
                  ...(input.comparison.cell_ids
                    ? {
                        cell_ids: [
                          ...new Set(input.comparison.cell_ids),
                        ].sort(),
                      }
                    : {}),
                },
              }
            : {}),
          ...(input.cell_revision_request && { cell_revision_request: input.cell_revision_request }),
          ...(input.blind_review && { blind_review: input.blind_review }),
          ...(input.blind_observation && { blind_observation: input.blind_observation }),
          ...(input.assessment ? { assessment: input.assessment } : {}),
        }
      }
    )
    return (await this.listOperationLogComments(uri)).find(
      (c) => c.id === op.op_id
    )!
  }

  async labelNotebookRevision(
    uri: string,
    input: {
      revisionId?: string
      revision?: VersionRef
      name: string
      description?: string
      author?: Attribution
    }
  ) {
    if (
      typeof input.name !== 'string' ||
      !input.name.trim() ||
      input.name.length > 200 ||
      (input.description !== undefined &&
        (typeof input.description !== 'string' ||
          input.description.length > 2000))
    )
      throw new Error(
        'Provide a revision name (up to 200 characters) and description (up to 2000 characters)'
      )
    const revision = input.revision
      ? notebookRevisionForVersion(
          (await this.readMaterializedOperationLog(uri)).parsed.operations,
          input.revision
        )
      : (await this.listNotebookRevisions(uri)).find(
          (r) => r.id === input.revisionId
        )
    if (!revision) throw new Error('Revision not found')
    if (revision.version?.kind !== 'revision') {
      const { parsed } = await this.readMaterializedOperationLog(uri)
      const ref = await this.checkpointNotebookRevision(uri, {
        snapshot_heads: snapshotHeads(parsed.operations, revision.operationIds),
        name: input.name.trim(),
        description: input.description ?? '',
        author: input.author,
      })
      return (await this.listNotebookRevisions(uri)).find(
        (r) => r.id === ref.revision_id
      )!
    }
    await this.appendOperationLogMutation(uri, 'revision.label', {
      revision: revision.version,
      name: input.name.trim(),
      description: input.description ?? '',
      author: normalizeAttribution(input.author, true),
    } as unknown as JsonValue)
    return (await this.listNotebookRevisions(uri)).find(
      (r) => r.id === revision.id
    )!
  }

  /** Read-only preview uses exactly the selected revisions, never the live head. */
  async previewNotebookComparison(uri: string, input: ComparisonSelection) {
    return previewComparison(
      (await this.readMaterializedOperationLog(uri)).parsed.operations,
      input
    )
  }

  /** Validate and undo under the same OPFS writer lock. Content operations and
   * the decision share a commit envelope so replicas never see a partial undo.
   */
  async decideNotebookComparisonCell(
    uri: string,
    input: {
      startRevisionId: string
      endRevisionId: string
      cellIds?: string[]
      cellId: string
      decision: 'accept' | 'undo'
      author?: Attribution
    }
  ) {
    if (!['accept', 'undo'].includes(input.decision))
      throw new Error('Invalid cell decision')
    const record = await this.getFileRecord(uri)
    if (!record?.operationLogRef)
      throw new Error('Operation-log reference missing')
    const actorId = await getNotebookActorId(uri)
    let mutationCreated = false
    try {
      const stored = await this.operationLogStorage.appendTransaction(
        record.operationLogRef,
        async (document) => {
          const parsed = parseOperationLog(document)
          if (
            captureReviewRevision(parsed.operations).length !==
            parsed.operations.length
          )
            throw new Error(
              'Complete pending operations/transactions before recording decisions'
            )
          const rounds = buildComparisons(parsed.operations)
          const preview = previewComparison(parsed.operations, input)
          const round = {
            ...preview,
            baseOperationIds: preview.start.operationIds,
            headOperationIds: preview.end.operationIds,
          }
          const row = round?.diff.cells.find(
            (r) => (r.compareCell ?? r.baseCell)?.refId === input.cellId
          )
          if (!round || !row || row.kind === 'unchanged')
            throw new Error('Changed cell not found in review scope')
          const prior = cellDecisionFor(row, rounds)
          if (prior?.decision === input.decision) return ''
          if (prior?.decision === 'undo')
            throw new Error(
              'These cell changes were already undone; select a new comparison'
            )
          const operations = [...parsed.operations]
          const baseIdsForUndo = new Set(round.baseOperationIds)
          const revertedIds = round.headOperationIds.filter(
            (id) =>
              !baseIdsForUndo.has(id) &&
              parsed.operations.some(
                (op) =>
                  op.op_id === id &&
                  op.kind.startsWith('cell.') &&
                  (op.payload as any).cell_id === input.cellId
              )
          )
          const firstSequence = highestActorSequence(operations, actorId) + 1
          const transactionId = `${actorId}:cell-review:${firstSequence}`
          const created: RunmeOperation[] = []
          if (input.decision === 'undo') {
            const headIds = new Set(round.headOperationIds)
            const head = materializeOperationLog(
              operations.filter((op) => headIds.has(op.op_id))
            )
            const current = materializeOperationLog(operations)
            const cellAt = (log: typeof head) =>
              log.notebook.cells.find((c) => c.cell_id === input.cellId) ?? null
            if (
              operations.some(
                (op) =>
                  !headIds.has(op.op_id) &&
                  op.kind.startsWith('cell.') &&
                  (op.payload as any).cell_id === input.cellId
              ) ||
              cellStateKey(cellAt(head)) !== cellStateKey(cellAt(current))
            )
              throw new Error(
                'Cell changed since the reviewed revision. Refresh and compare the latest revision before undoing.'
              )
            // Diff one cell only. Other cells, notebook metadata and concurrent
            // additions are not part of this mutation.
            const previous = cloneNotebook(round.after)
            const next = cloneNotebook(round.after)
            previous.cells = row.compareCell ? [row.compareCell] : []
            next.cells = row.baseCell ? [row.baseCell] : []
            const inverse = await buildOperationLogDiff({
              previous,
              next,
              observedOperations: operations,
              actorId,
              firstActorSequence: firstSequence,
            })
            const baseIds = new Set(round.baseOperationIds)
            const baseCell = materializeOperationLog(
              operations.filter((op) => baseIds.has(op.op_id))
            ).notebook.cells.find((c) => c.cell_id === input.cellId)
            const baseIndex = round.before.cells.findIndex(
              (c) => c.refId === input.cellId
            )
            const neighbors = current.notebook.cells.filter(
              (c) => c.cell_id !== input.cellId
            )
            const following = round.before.cells
              .slice(baseIndex + 1)
              .map((c) => c.refId)
            const rightId = following.find((id) =>
              neighbors.some((c) => c.cell_id === id)
            )
            const rightIndex = rightId
              ? neighbors.findIndex((c) => c.cell_id === rightId)
              : neighbors.length
            const restoredPosition =
              baseCell && (row.moved || !row.compareCell)
                ? allocatePositionBetween({
                    left: neighbors[rightIndex - 1]?.position ?? null,
                    right: neighbors[rightIndex]?.position ?? null,
                    actorId,
                    actorSequence: firstSequence,
                  })
                : baseCell?.position
            for (const op of inverse) {
              if (op.kind === 'cell.restore' && baseCell)
                (op.payload as any).position = restoredPosition
              op.transaction_id = transactionId
              op.reverts = revertedIds
              created.push(op)
            }
            operations.push(...created)
            // A one-cell snapshot does not encode its surrounding position.
            if (
              baseCell &&
              row.compareCell &&
              (row.moved ||
                canonicalJson(baseCell.position as unknown as JsonValue) !==
                  canonicalJson(cellAt(head)!.position as unknown as JsonValue))
            ) {
              const move = createRunmeOperation({
                actorId,
                actorSequence: highestActorSequence(operations, actorId) + 1,
                dependencies: causalHeads(operations),
                knownOperations: operations,
                kind: 'cell.move',
                payload: {
                  cell_id: input.cellId,
                  position: restoredPosition,
                } as unknown as JsonValue,
                transactionId,
                reverts: revertedIds,
              })
              created.push(move)
              operations.push(move)
            }
          }
          const comparison = {
            start: {
              kind: 'revision' as const,
              revision_id: input.startRevisionId,
            },
            end: {
              kind: 'revision' as const,
              revision_id: input.endRevisionId,
            },
            ...(input.cellIds ? { cell_ids: input.cellIds } : {}),
          }
          const envelope = createRunmeOperation({
            actorId,
            actorSequence: highestActorSequence(operations, actorId) + 1,
            dependencies: causalHeads(operations),
            knownOperations: operations,
            kind: 'entity',
            payload: {},
            transactionId,
          })
          const { kind: _kind, payload: _payload, ...causal } = envelope
          const decision = projectRecord({
            ...causal,
            format_version: 2,
            record_type: 'runme.comment',
            thread_id: envelope.op_id,
            author: normalizeAttribution(input.author, true),
            body: {
              format: 'text/markdown',
              value:
                input.decision === 'accept'
                  ? 'Accepted cell changes.'
                  : 'Undid cell changes.',
            },
            comparison,
            anchors: [
              ...(row.baseCell
                ? [
                    {
                      kind: 'cell' as const,
                      cell_id: input.cellId,
                      version: comparison.start,
                      surface: 'source' as const,
                    },
                  ]
                : []),
              ...(row.compareCell
                ? [
                    {
                      kind: 'cell' as const,
                      cell_id: input.cellId,
                      version: comparison.end,
                      surface: 'source' as const,
                    },
                  ]
                : []),
            ],
            assessment: {
              kind: 'cell',
              cell_id: input.cellId,
              decision: input.decision,
            },
          })
          created.push(decision)
          operations.push(decision)
          const commit = createRunmeOperation({
            actorId,
            actorSequence: highestActorSequence(operations, actorId) + 1,
            dependencies: causalHeads(operations),
            knownOperations: operations,
            kind: 'transaction.commit',
            payload: {
              transaction_id: transactionId,
              members: created.map((op) => op.op_id),
            },
          })
          created.push(commit)
          const appended =
            created.map((op) => encodeOperation(op)).join('\n') + '\n'
          parseOperationLog(document + appended)
          mutationCreated = true
          return appended
        },
        {
          prepareDocument: upgradeOperationLogToV2,
          validate: (document) => {
            const parsed = parseOperationLog(document)
            materializeOperationLog(parsed.operations)
            buildComparisons(parsed.operations)
          },
        }
      )
      await this.updateFile(uri, {
        doc: '',
        md5Checksum: this.localWriteChecksum(stored),
        operationLogRef: stored.ref,
      })
      this.notifySync(uri)
      if (!record.conflict) {
        this.enqueueSync(uri)
        this.enqueueMarkdownSync(uri)
      }
    } catch (error) {
      if (mutationCreated)
        throw new OperationLogMutationCommitUncertainError(
          uri,
          'comment.record',
          error
        )
      throw error
    }
  }

  /** Read immutable output history without changing the active notebook version. */
  async resolveOutputReference(uri: string, source: string) {
    if (!(await this.isOperationLogNotebook(uri)))
      throw new Error('Output references require a .runme notebook.')
    const parsed = parseOperationLog(await this.loadContent(uri))
    return resolveOutputReference(
      parsed.operations,
      parseOutputReference(source)
    )
  }

  /** Pin the existing autosaved finish, with no named revision or manual save. */
  async createOutputReference(
    uri: string,
    cellId: string,
    outputIndex: number,
    itemIndex: number
  ) {
    if (!(await this.isOperationLogNotebook(uri)))
      throw new Error('Output references require a .runme notebook.')
    const parsed = parseOperationLog(await this.loadContent(uri))
    return formatOutputReference(
      referenceForOutput(parsed.operations, cellId, outputIndex, itemIndex)
    )
  }

  /** Verify saved causal references before committing a new owner epoch. Read
   * authoritative local history only: a remote refetch must not hide lost commits.
   * Newer operations may supersede these heads without invalidating their history.
   */
  async verifyReleaseCommits(
    refs: { uri: string; heads: string[] }[]
  ): Promise<void> {
    const byUri = new Map<string, Set<string>>()
    for (const ref of refs) {
      if (!ref.heads.length) continue
      const heads = byUri.get(ref.uri) ?? new Set<string>()
      ref.heads.forEach((head) => heads.add(head))
      byUri.set(ref.uri, heads)
    }
    for (const [uri, heads] of byUri) {
      const record = await this.files.get(uri)
      if (!record?.operationLogRef)
        throw new Error(`Confirmed notebook history is unavailable for ${uri}`)
      const stored = await this.operationLogStorage.read(record.operationLogRef)
      const operations = new Set(
        parseOperationLog(stored.document).operations.map((op) => op.op_id)
      )
      if ([...heads].some((head) => !operations.has(head)))
        throw new Error(
          `Confirmed notebook commits are missing for ${uri}; preserve the existing data and use recovery`
        )
    }
  }

  private async readMaterializedOperationLog(uri: string) {
    const record = await this.files.get(uri)
    if (!record?.operationLogRef) {
      throw new Error(`Operation-log reference missing for ${uri}`)
    }
    const stored = await this.operationLogStorage.read(record.operationLogRef)
    const parsed = parseOperationLog(stored.document)
    return { parsed, materialized: materializeOperationLog(parsed.operations) }
  }

  private async appendOperationLogMutation(
    uri: string,
    kind: string,
    payload: JsonValue,
    suppliedActorId?: string,
    reverts?: string[],
    validateScope?: (operations: RunmeOperation[]) => void
  ): Promise<void> {
    const record = await this.files.get(uri)
    if (!record?.operationLogRef) {
      throw new Error(`Operation-log reference missing for ${uri}`)
    }
    const actorId = suppliedActorId ?? (await getNotebookActorId(uri))
    let mutationCreated = false
    try {
      const stored = await this.operationLogStorage.appendTransaction(
        record.operationLogRef,
        (currentDocument) => {
          const parsed = parseOperationLog(currentDocument)
          validateScope?.(parsed.operations)
          const operation = createRunmeOperation({
            actorId,
            actorSequence: highestActorSequence(parsed.operations, actorId) + 1,
            dependencies: causalHeads(parsed.operations),
            knownOperations: parsed.operations,
            kind,
            payload,
            reverts,
          })
          mutationCreated = true
          return `${encodeOperation(operation)}\n`
        },
        {
          prepareDocument: upgradeOperationLogToV2,
          validate: (document) => void parseOperationLog(document),
        }
      )
      await this.updateFile(uri, {
        doc: '',
        md5Checksum: this.localWriteChecksum(stored),
        operationLogRef: stored.ref,
      })
      this.notifySync(uri)
      if (!record.conflict) {
        this.enqueueSync(uri)
        this.enqueueMarkdownSync(uri)
      }
    } catch (error) {
      if (mutationCreated) {
        throw new OperationLogMutationCommitUncertainError(uri, kind, error)
      }
      throw error
    }
  }

  /** Read local content, restoring missing OPFS bytes from Drive when necessary. */
  async loadContent(uri: string): Promise<string> {
    return this.withMissingOpfsRecovery(uri, () => this.loadContentInner(uri))
  }

  private async loadContentInner(uri: string): Promise<string> {
    await this.recoverLocalInitialization(uri)
    if (!uri.startsWith('local://file/')) {
      throw new Error(
        'LocalNotebooks.loadContent expects a local://file/ URI; got ' + uri
      )
    }

    const record = await this.getFileRecord(uri)
    if (!record) {
      throw new Error(`Local file record not found for ${uri}`)
    }
    if (detectNotebookFileFormat(record.name) === 'runme-operation-log') {
      if (!record.operationLogRef) {
        throw new Error(`Operation-log reference missing for ${uri}`)
      }
      return (await this.operationLogStorage.read(record.operationLogRef))
        .document
    }
    if (detectNotebookFileFormat(record.name) === 'ipynb') {
      if (isLocalFileUpstream(record.remoteId, uri)) {
        const preservation = await this.refreshLocalIpynbShadow(uri, record)
        return this.ipynbShadowStorage.read(preservation.shadowRef)
      }
      if (record.ipynbPreservation) {
        return this.ipynbShadowStorage.read(record.ipynbPreservation.shadowRef)
      }
      if (isDriveUri(record.remoteId) && !record.doc) {
        const content = await this.driveStore.loadContent(record.remoteId)
        let upstreamVersion: UpstreamVersion = {}
        try {
          upstreamVersion = driveMetadataToUpstreamVersion(
            await this.driveStore.getVersionMetadata(record.remoteId)
          )
        } catch (error) {
          appLogger.warn(
            'Failed to record version metadata for uncached Drive ipynb',
            {
              attrs: {
                scope: 'storage.drive.sync',
                localUri: uri,
                remoteUri: record.remoteId,
                error: String(error),
              },
            }
          )
        }
        const upstreamFingerprint = upstreamVersion.checksum ?? md5(content)
        const decoded = await this.decodeUpstreamNotebook({
          localUri: uri,
          record,
          content,
          upstreamFingerprint,
        })
        await this.updateFile(uri, {
          doc: decoded.serialized,
          md5Checksum: checksumForSerializedNotebook(decoded.serialized),
          lastRemoteChecksum: upstreamFingerprint,
          lastUpstreamVersion: upstreamVersion,
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
          ipynbPreservation: decoded.ipynbPreservation,
        })
        return content
      }
      const preservation = await this.refreshLocalIpynbShadow(uri, record)
      return this.ipynbShadowStorage.read(preservation.shadowRef)
    }
    if (record.doc || !isDriveUri(record.remoteId)) {
      return record.doc ?? ''
    }

    const content = await this.driveStore.loadContent(record.remoteId)
    let upstreamVersion: UpstreamVersion = {}
    try {
      upstreamVersion = driveMetadataToUpstreamVersion(
        await this.driveStore.getVersionMetadata(record.remoteId)
      )
    } catch (error) {
      appLogger.warn(
        'Failed to record version metadata for raw Drive content',
        {
          attrs: {
            scope: 'storage.drive.sync',
            localUri: uri,
            remoteUri: record.remoteId,
            error: String(error),
          },
        }
      )
    }
    await this.updateFile(uri, {
      doc: content,
      md5Checksum: md5(content),
      lastRemoteChecksum: upstreamVersion.checksum ?? '',
      lastUpstreamVersion: upstreamVersion,
      lastSynced: nowIsoString(),
      lastSyncError: undefined,
    })
    return content
  }

  /** Materialize the local journal, downloading it only when OPFS lost the file. */
  async loadOperationLogSnapshot(uri: string): Promise<parser_pb.Notebook> {
    return this.withMissingOpfsRecovery(uri, () =>
      this.loadOperationLogSnapshotInner(uri)
    )
  }

  /** Resolve a mirrored file against mounted roots using IndexedDB metadata only. */
  private async mountedRubricFolder(file: LocalFileRecord, roots: Set<string>): Promise<string | undefined> {
    if (!file.operationLogRef || detectNotebookFileFormat(file.name) !== 'runme-operation-log') return
    if (roots.has(file.id)) return ''
    if (roots.has(LOCAL_FOLDER_URI) && isLocalFileUpstream(file.remoteId, file.id)) return 'Local Notebooks'
    if (file.remoteId.startsWith('fs://workspace/')) {
      const source = parseFsUri(file.remoteId)
      for (const uri of roots) {
        if (!uri.startsWith('fs://workspace/')) continue
        const root = parseFsUri(uri)
        if (source.workspaceId === root.workspaceId && root.kind === 'directory' &&
            (!root.relativePath || source.relativePath.startsWith(root.relativePath + '/'))) {
          return [root.workspaceId, ...source.relativePath.split('/').slice(0,-1)].join('/')
        }
      }
    }
    const names: string[] = []
    const seen = new Set<string>()
    let current = file.id
    while (!seen.has(current)) {
      seen.add(current)
      const parent = await this.findParentFolder(current)
      if (!parent) return
      names.unshift(parent.name)
      current = parent.id
      if (roots.has(current)) return names.join('/')
    }
  }

  /** Project one bounded metadata page. Notebook bytes stay in OPFS. */
  async listMountedRubrics(mountedRoots: string[], after?: string) {
    const roots = new Set(mountedRoots)
    return readTablePage(this.files, async file => {
      const folder = await this.mountedRubricFolder(file, roots)
      return folder === undefined ? undefined : {uri:file.id, name:file.name, folder}
    }, {after})
  }

  async readGradingInstructions(uri: string, mountedRoots: string[]): Promise<string> {
    return (await this.resolveGradingInstructions(uri, mountedRoots)).instructions
  }

  /** Resolve the selected prompt and its provenance from the same OPFS snapshot. */
  async resolveGradingInstructions(uri: string, mountedRoots: string[]) {
    const file = await this.files.get(uri)
    if (!file || await this.mountedRubricFolder(file, new Set(mountedRoots)) === undefined)
      throw new Error('Mount and sync the instructions notebook in Explorer.')
    const notebook = await this.loadOperationLogSnapshotInner(uri)
    const markdown = notebook.cells.filter(cell => cell.kind === parser_pb.CellKind.MARKUP &&
      (!cell.languageId || cell.languageId === 'markdown') && cell.value.trim())
    const marker = /^<!-- runme:active-grading-instructions -->[^\S\r\n]*(?:\r?\n|$)/u
    const active = markdown.filter(cell => marker.test(cell.value.trimStart()))
    if (active.length > 1) throw new Error('Multiple active grading instructions cells.')
    if (active.length) {
      const cell = active[0]
      const instructions = cell.value.trimStart().replace(marker, '').trim()
      if (!instructions) throw new Error('The active grading instructions cell is empty.')
      if (instructions.split(/\r?\n/).some(line => marker.test(line.trim()))) throw new Error('Duplicate active grading instructions marker.')
      return { instructions, sourceCount: 1, selectedCellId: cell.refId }
    }
    if (!markdown.length) throw new Error('Add Markdown instructions to the selected notebook.')
    return { instructions: markdown.map(cell => cell.value).join('\n\n'),
      sourceCount: markdown.length, selectedCellId: null }
  }

  private async loadOperationLogSnapshotInner(
    uri: string
  ): Promise<parser_pb.Notebook> {
    if (!uri.startsWith('local://file/')) {
      throw new Error(
        'LocalNotebooks.loadOperationLogSnapshot expects a local://file/ URI; got ' +
          uri
      )
    }
    const record = await this.files.get(uri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${uri}`)
    }
    if (detectNotebookFileFormat(record.name) !== 'runme-operation-log') {
      throw new Error(`Notebook is not an operation log: ${uri}`)
    }
    if (!record.operationLogRef) {
      throw new Error(`Operation-log reference missing for ${uri}`)
    }
    const content = (
      await this.operationLogStorage.read(record.operationLogRef)
    ).document
    return decodeNotebookFile(content, record.name).notebook
  }

  /** Expose only the worker's source locator; notebook history stays in OPFS. */
  async trainingExampleJob(uri: string): Promise<ExampleJob> {
    const record = await this.files.get(uri)
    if (!record?.operationLogRef)
      throw new Error('Training examples require a .runme notebook in OPFS')
    return {
      localUri: uri,
      sourcePath: record.operationLogRef.path,
      name: record.name,
      ...(isDriveItemUri(record.remoteId)
        ? { driveFileId: parseDriveItem(record.remoteId).id }
        : {}),
    }
  }

  async saveContent(
    uri: string,
    content: string,
    mimeType: string
  ): Promise<void> {
    return this.serializeLocalSave(uri, () =>
      this.saveContentInner(uri, content, mimeType)
    )
  }

  private async saveContentInner(
    uri: string,
    content: string,
    mimeType: string
  ): Promise<void> {
    if (!uri.startsWith('local://file/')) {
      throw new Error(
        'LocalNotebooks.saveContent expects a local://file/ URI; got ' + uri
      )
    }

    const record = await this.files.get(uri)
    if (!record) {
      throw new Error(`Local file record not found for ${uri}`)
    }

    const format = detectNotebookFileFormat(record.name)
    if (format === 'runme-operation-log') {
      content = upgradeOperationLogToV2(content)
      const decoded = decodeNotebookFile(content, record.name)
      if (!decoded.operationLog) {
        throw new Error(`Expected operation-log content for ${record.name}`)
      }
      const stored = record.operationLogRef
        ? await this.operationLogStorage.replace(
            record.operationLogRef,
            content
          )
        : await this.operationLogStorage.initialize(uri, content)
      await this.updateFile(uri, {
        doc: '',
        md5Checksum: this.localWriteChecksum(stored),
        mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
        operationLogRef: stored.ref,
      })
    } else if (format === 'ipynb') {
      const decoded = decodeNotebookFile(content, record.name)
      if (!decoded.ipynb) {
        throw new Error(`Expected ipynb content for ${record.name}`)
      }
      const serialized = serializeNotebook(decoded.notebook)
      const shadowRef = await this.ipynbShadowStorage.write(
        uri,
        decoded.ipynb.shadowText
      )
      const previousRef = record.ipynbPreservation?.shadowRef
      await this.updateFile(uri, {
        doc: serialized,
        md5Checksum: checksumForSerializedNotebook(serialized),
        mimeType: IPYNB_MIME_TYPE,
        ipynbPreservation: {
          upstreamFingerprint: md5(content),
          baselineNotebookChecksum:
            record.ipynbPreservation?.baselineNotebookChecksum,
          shadowRef,
          jupyterIdByRunmeRefId: decoded.ipynb.jupyterIdByRunmeRefId,
          baselineCellHashes: decoded.ipynb.baselineCellHashes,
          baselineOutputHashes: decoded.ipynb.baselineOutputHashes,
        },
      })
      if (previousRef && previousRef.path !== shadowRef.path) {
        await this.ipynbShadowStorage.delete(previousRef).catch(() => {})
      }
    } else {
      const checksum = md5(content)
      await this.updateFile(uri, {
        doc: content,
        md5Checksum: checksum,
        mimeType,
      })
    }
    this.notifySync(uri)
    if (!record.conflict) {
      this.enqueueSync(uri)
    }
  }

  async resolveConflictWithLocal(
    localUri: string,
    options: { force?: boolean } = {}
  ): Promise<void> {
    if (!localUri.startsWith('local://file/')) {
      throw new Error('resolveConflictWithLocal expects a local://file/ URI')
    }

    const record = await this.getFileRecord(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (!record.conflict) {
      throw new Error(`Local notebook ${localUri} does not have a conflict`)
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Conflict resolution is only supported for Drive-backed notebooks; got ${record.remoteId}`
      )
    }

    const currentVersion = driveMetadataToUpstreamVersion(
      await this.driveStore.getVersionMetadata(record.remoteId)
    )
    const currentChecksum = currentVersion.checksum ?? ''
    if (
      currentChecksum &&
      currentChecksum !== record.conflict.upstreamChecksum &&
      !options.force
    ) {
      throw new NotebookConflictChangedError(
        localUri,
        record.conflict.upstreamChecksum,
        currentChecksum
      )
    }

    const localDoc =
      record.doc ||
      serializeNotebook(create(parser_pb.NotebookSchema, { cells: [] }))
    if (detectNotebookFileFormat(record.name) === 'ipynb') {
      await this.saveLocalDocToDrive(
        localUri,
        record.remoteId,
        localDoc,
        record.mimeType
      )
    } else {
      await this.driveStore.saveContent(
        record.remoteId,
        localDoc,
        NOTEBOOK_MIME_TYPE
      )
    }

    const updatedVersion = driveMetadataToUpstreamVersion(
      await this.driveStore.getVersionMetadata(record.remoteId)
    )
    const updatedChecksum =
      updatedVersion.checksum ?? checksumForSerializedNotebook(localDoc)
    const refreshedPreservation = (await this.getFileRecord(localUri))
      ?.ipynbPreservation
    await this.updateFile(localUri, {
      conflict: undefined,
      lastRemoteChecksum: updatedChecksum,
      lastUpstreamVersion: updatedVersion,
      md5Checksum: checksumForSerializedNotebook(localDoc),
      lastSynced: nowIsoString(),
      lastSyncError: undefined,
      ipynbPreservation: refreshedPreservation
        ? {
            ...refreshedPreservation,
            upstreamFingerprint: updatedChecksum,
          }
        : undefined,
    })
    await this.deleteConflictDoc(record.conflict)
    this.notifySync(localUri)
  }

  async refreshConflictWithLatestUpstream(
    localUri: string
  ): Promise<NotebookConflictState> {
    if (!localUri.startsWith('local://file/')) {
      throw new Error(
        'refreshConflictWithLatestUpstream expects a local://file/ URI'
      )
    }

    const record = await this.getFileRecord(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (!record.conflict) {
      throw new Error(`Local notebook ${localUri} does not have a conflict`)
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Conflict refresh is only supported for Drive-backed notebooks; got ${record.remoteId}`
      )
    }

    const upstreamVersion = driveMetadataToUpstreamVersion(
      await this.driveStore.getVersionMetadata(record.remoteId)
    )
    const upstream = await this.loadDriveNotebookDocument(
      localUri,
      record,
      upstreamVersion.checksum ?? ''
    )
    const upstreamDoc = upstream.serialized
    const upstreamChecksum =
      upstreamVersion.checksum ?? checksumForSerializedNotebook(upstreamDoc)
    const localChecksum = await this.getOrBackfillLocalChecksum(
      localUri,
      record
    )
    const conflict = await this.createConflictState({
      localUri,
      upstreamDoc,
      upstreamChecksum,
      upstreamVersion,
      localChecksumAtDetection: localChecksum,
    })

    await this.updateFile(localUri, {
      conflict,
      lastSyncError: undefined,
    })
    this.notifySync(localUri)
    return conflict
  }

  async getConflictUpstreamDoc(localUri: string): Promise<string> {
    const record = await this.files.get(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    const conflict = record.conflict
    if (!conflict) {
      throw new Error(`Local notebook ${localUri} does not have a conflict`)
    }

    if (conflict.upstreamDocRef) {
      return conflict.upstreamDocRef.path.startsWith('runme/file-payloads/')
        ? this.payloadStorage.read(conflict.upstreamDocRef)
        : this.getConflictDocStorage().read(conflict.upstreamDocRef)
    }

    if (typeof conflict.upstreamDoc === 'string') {
      const legacyDoc = conflict.upstreamDoc
      const migrated = await this.createConflictState({
        localUri,
        upstreamDoc: legacyDoc,
        upstreamChecksum: conflict.upstreamChecksum,
        upstreamVersion: conflict.upstreamVersion,
        localChecksumAtDetection: conflict.localChecksumAtDetection,
        detectedAt: conflict.detectedAt,
      })
      await this.updateFile(localUri, { conflict: migrated })
      return legacyDoc
    }

    throw new Error(
      `Conflict upstream document is missing for local notebook ${localUri}`
    )
  }

  async getDriveUpstreamDoc(
    localUri: string
  ): Promise<{ doc: string; version?: UpstreamVersion }> {
    const record = await this.files.get(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Drive upstream loading is only supported for Drive-backed notebooks; got ${record.remoteId}`
      )
    }
    if (record.conflict) {
      return {
        doc: await this.getConflictUpstreamDoc(localUri),
        version: record.conflict.upstreamVersion,
      }
    }

    const upstreamVersion = driveMetadataToUpstreamVersion(
      await this.driveStore.getVersionMetadata(record.remoteId)
    )
    const upstream = await this.loadDriveNotebookDocument(
      localUri,
      record,
      upstreamVersion.checksum ?? ''
    )
    return {
      doc: upstream.serialized,
      version: upstreamVersion,
    }
  }

  async listDriveRevisions(localUri: string): Promise<DriveRevision[]> {
    const record = await this.files.get(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Drive revisions are only supported for Drive-backed notebooks; got ${record.remoteId}`
      )
    }
    return this.driveStore.listRevisions(record.remoteId)
  }

  async getDriveRevisionDoc(
    localUri: string,
    revisionId: string
  ): Promise<string> {
    const normalizedRevisionId = revisionId.trim()
    if (!normalizedRevisionId) {
      throw new Error('getDriveRevisionDoc requires a revision id')
    }
    const record = await this.files.get(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Drive revision loading is only supported for Drive-backed notebooks; got ${record.remoteId}`
      )
    }

    try {
      return await this.getRevisionDocStorage().read(
        localUri,
        normalizedRevisionId
      )
    } catch {
      // Revisions are immutable, so a cache miss can be repaired by fetching
      // the exact Drive revision and storing it in OPFS for future diffs.
    }

    const revisionDoc = serializeNotebook(
      await this.driveStore.loadRevision(
        record.remoteId,
        normalizedRevisionId,
        record.name
      )
    )
    await this.getRevisionDocStorage().write(
      localUri,
      normalizedRevisionId,
      revisionDoc
    )
    return this.getRevisionDocStorage().read(localUri, normalizedRevisionId)
  }

  private async persistNotebook(
    uri: string,
    notebook: parser_pb.Notebook
  ): Promise<void> {
    const record = await this.files.get(uri)
    if (!record) {
      throw new Error(
        `Local notebook record not found for ${uri}. Call addFile first.`
      )
    }
    if (detectNotebookFileFormat(record.name) === 'runme-operation-log') {
      throw new Error(
        'Runme operation-log notebooks must persist mutations through their journal'
      )
    }

    migrateNotebookCellIds(notebook)
    const serialized = serializeNotebook(notebook)
    const checksum = checksumForSerializedNotebook(serialized)

    await this.updateFile(uri, { doc: serialized, md5Checksum: checksum })
    this.notifySync(uri)
  }

  /** Keep healthy opens local; a missing OPFS file can be restored from Drive. */
  async load(uri: string): Promise<parser_pb.Notebook> {
    return this.withMissingOpfsRecovery(uri, () => this.loadInner(uri))
  }

  private async loadInner(uri: string): Promise<parser_pb.Notebook> {
    await this.recoverLocalInitialization(uri)
    if (!uri.startsWith('local://file/')) {
      throw new Error(
        'LocalNotebooks.load expects a local://file/ URI; got ' + uri
      )
    }

    const existing = await this.getFileRecord(uri)
    if (!existing) {
      throw new Error(
        `Local notebook record not found for ${uri}; call addFile first.`
      )
    }

    const operationLog =
      detectNotebookFileFormat(existing.name) === 'runme-operation-log'
    // A .runme file keeps its content in OPFS, not the empty IndexedDB doc
    // placeholder. Pending Drive creation does not make that local log a miss.
    const hasLocalContent = operationLog
      ? Boolean(existing.operationLogRef)
      : Boolean(existing.doc) ||
        isLocalFileUpstream(existing.remoteId, uri) ||
        (existing.remoteId === '' &&
          Boolean(existing.parentRemoteIdWhenCreated))

    let record = existing
    if (hasLocalContent) {
      // Reconciliation must never gate offline editing. Use the background queue
      // so auth deferrals/backoff survive opening a tab, and do not replace its
      // mounted causal view when upstream work eventually completes.
      if (
        needsSync(existing.lastSynced, 8 * 60 * 60 * 1000) &&
        !isLocalFileUpstream(existing.remoteId, uri)
      ) {
        this.enqueueSync(uri)
      }
    } else {
      // Only the first download needs foreground upstream I/O. Propagate its
      // failure rather than presenting an empty notebook as a successful load.
      await this.syncFile(uri)
      const refreshed = await this.getFileRecord(uri)
      if (!refreshed) {
        throw new Error(`Local notebook record missing for ${uri} after sync.`)
      }
      record = refreshed
    }

    if (detectNotebookFileFormat(record.name) === 'runme-operation-log') {
      return this.loadOperationLogSnapshotInner(uri)
    }

    if (!record.doc) {
      return create(parser_pb.NotebookSchema, { cells: [] })
    }

    try {
      const notebook = fromJsonString(parser_pb.NotebookSchema, record.doc, {
        ignoreUnknownFields: true,
      })
      migrateNotebookCellIds(
        notebook,
        detectNotebookFileFormat(record.name) === 'ipynb'
          ? record.ipynbPreservation?.jupyterIdByRunmeRefId
          : undefined
      )
      return notebook
    } catch (error) {
      console.error('Failed to parse notebook from local store', error)
      return create(parser_pb.NotebookSchema, { cells: [] })
    }
  }

  /** Always allocate a new local identity, even for repeated fixture names. */
  async createScratch(name: string): Promise<NotebookStoreItem> {
    const filename = typeof name === 'string' ? name.trim() : ''
    if (!/^[^/\\\x00-\x1f]+\.runme$/i.test(filename)) {
      throw new Error('Expected a scratch notebook filename ending in .runme')
    }
    return this.createLocalFile(LOCAL_FOLDER_URI, filename, {
      mimeType: RUNME_OPERATION_LOG_MIME_TYPE,
      content: '',
    }, true)
  }

  async create(parentUri: string, name: string): Promise<NotebookStoreItem> {
    const format = detectNotebookFileFormat(name)
    return this.createLocalFile(parentUri, name, {
      mimeType:
        format === 'ipynb'
          ? IPYNB_MIME_TYPE
          : format === 'runme-operation-log'
            ? RUNME_OPERATION_LOG_MIME_TYPE
            : NOTEBOOK_MIME_TYPE,
      content: '',
    })
  }

  async createContent(
    parentUri: string,
    name: string,
    content: string,
    mimeType: string,
    options: {
      legacyConversionAttempt?: LocalFileRecord['legacyConversionAttempt']
      autoSync?: boolean
    } = {}
  ): Promise<NotebookStoreItem> {
    return this.createLocalFile(parentUri, name, {
      mimeType,
      content,
      legacyConversionAttempt: options.legacyConversionAttempt,
      autoSync: options.autoSync,
    })
  }

  /**
   * Create a sibling .runme copy of a legacy .json or .ipynb notebook.
   * Drive-backed sources produce a new Drive file and retain the source Drive
   * file ID in notebook metadata. Comments remain attached to the source file.
   */
  async convertLegacyNotebookToRunme(
    sourceUri: string,
    parentUri?: string
  ): Promise<NotebookStoreItem> {
    if (!sourceUri.startsWith('local://file/')) {
      throw new Error(
        'LocalNotebooks.convertLegacyNotebookToRunme expects a local file URI'
      )
    }
    const invokedAt = nowIsoString()
    const sourceRecord = await this.getFileRecord(sourceUri)
    const sourceLockIdentity =
      sourceRecord && isDriveUri(sourceRecord.remoteId)
        ? `drive:${parseDriveItem(sourceRecord.remoteId).id}`
        : sourceUri
    const sourceLockKey = `legacy-conversion:${sourceLockIdentity}`
    return this.driveSyncCoordinator.runExclusive(sourceLockKey, () =>
      this.convertLegacyNotebookToRunmeExclusive(
        sourceUri,
        parentUri,
        invokedAt,
        sourceLockKey
      )
    )
  }

  private async convertLegacyNotebookToRunmeExclusive(
    sourceUri: string,
    parentUri: string | undefined,
    invokedAt: string,
    heldLockKey: string,
    sourceAlreadySynced = false
  ): Promise<NotebookStoreItem> {
    let sourceRecord = await this.getFileRecord(sourceUri)
    if (!sourceRecord) {
      throw new Error(`Local notebook record not found for ${sourceUri}`)
    }
    const sourceFormat = detectNotebookFileFormat(sourceRecord.name)
    if (sourceFormat !== 'runme-json' && sourceFormat !== 'ipynb') {
      throw new Error('Only .json and .ipynb notebooks can be converted')
    }
    if (sourceRecord.conflict) {
      throw new Error(
        `Resolve the sync conflict before converting ${sourceRecord.name}`
      )
    }

    // Validate raw Drive JSON before normal synchronization can decode it into
    // the protobuf model and discard unknown fields. Conversion below reads it
    // again after sync so the produced copy still reflects the latest bytes.
    if (sourceFormat === 'runme-json' && isDriveUri(sourceRecord.remoteId)) {
      await convertLegacyNotebookFileToRunme(
        await this.driveStore.loadContent(sourceRecord.remoteId),
        sourceRecord.name
      )
    }

    if (
      !sourceAlreadySynced &&
      (isDriveUri(sourceRecord.remoteId) ||
        isDriveUri(sourceRecord.parentRemoteIdWhenCreated))
    ) {
      await this.syncFile(sourceUri)
      sourceRecord = await this.getFileRecord(sourceUri)
      if (!sourceRecord) {
        throw new Error(`Local notebook record not found for ${sourceUri}`)
      }
      if (!isDriveUri(sourceRecord.remoteId)) {
        throw new Error(
          `Google Drive source did not receive a remote ID after sync: ${sourceUri}`
        )
      }
    }
    if (sourceRecord.conflict) {
      throw new Error(
        `Resolve the sync conflict before converting ${sourceRecord.name}`
      )
    }
    if (isDriveUri(sourceRecord.remoteId)) {
      const canonicalLockKey = `legacy-conversion:drive:${parseDriveItem(sourceRecord.remoteId).id}`
      if (canonicalLockKey !== heldLockKey) {
        // A pending Drive create starts under its local URI. Retain that lock
        // while joining the stable Drive-ID lock so callers arriving after the
        // source upload cannot race destination-marker creation.
        return this.driveSyncCoordinator.runExclusive(canonicalLockKey, () =>
          this.convertLegacyNotebookToRunmeExclusive(
            sourceUri,
            parentUri,
            invokedAt,
            canonicalLockKey,
            true
          )
        )
      }
    }
    // DriveNotebookStore.load normalizes protobuf JSON with unknown fields
    // ignored. Read the raw bytes after sync rather than the normalized cache.
    const sourceContent =
      sourceFormat === 'runme-json' && isDriveUri(sourceRecord.remoteId)
        ? await this.driveStore.loadContent(sourceRecord.remoteId)
        : await this.loadContent(sourceUri)
    const originalGoogleDriveId = isDriveUri(sourceRecord.remoteId)
      ? parseDriveItem(sourceRecord.remoteId).id
      : undefined
    const converted = await convertLegacyNotebookFileToRunme(
      sourceContent,
      sourceRecord.name,
      { originalGoogleDriveId }
    )
    const sourceChecksum = md5(sourceContent)

    let destinationParentUri = parentUri
    if (!destinationParentUri) {
      destinationParentUri = (await this.findParentFolder(sourceUri))?.id
    }
    if (!destinationParentUri && isDriveUri(sourceRecord.remoteId)) {
      const sourceMetadata = await this.driveStore.getMetadata(
        sourceRecord.remoteId
      )
      const remoteParentUri = sourceMetadata?.parents?.[0]
      if (!remoteParentUri) {
        throw new Error(
          `Google Drive parent folder not found for ${sourceRecord.remoteId}`
        )
      }
      destinationParentUri = await this.updateFolder(remoteParentUri)
    }
    if (!destinationParentUri) throw new Error('Choose a mounted destination for the converted notebook')
    const destinationParent = await this.folders.get(destinationParentUri)
    if (!destinationParent) {
      throw new Error(`Parent folder not found for ${destinationParentUri}`)
    }

    if (!isDriveUri(destinationParent.remoteId)) {
      const targetLockKey = `legacy-conversion-target:${destinationParentUri}:${converted.fileName}`
      return this.driveSyncCoordinator.runExclusive(targetLockKey, async () => {
        const currentParent = await this.folders.get(destinationParentUri)
        if (!currentParent) {
          throw new Error(`Parent folder not found for ${destinationParentUri}`)
        }
        for (const childUri of currentParent.children) {
          const child = childUri.startsWith('local://file/')
            ? await this.files.get(childUri)
            : undefined
          if (child?.name === converted.fileName) {
            throw new FilesystemEntryAlreadyExistsError(converted.fileName)
          }
        }
        return this.createContent(
          destinationParentUri,
          converted.fileName,
          converted.content,
          RUNME_OPERATION_LOG_MIME_TYPE
        )
      })
    }

    if (isDriveUri(destinationParent.remoteId) && originalGoogleDriveId) {
      const destinationDriveFolder = parseDriveItem(destinationParent.remoteId)
      const equivalentDestinationParents = await this.folders
        .filter((record) => {
          try {
            const candidate = parseDriveItem(record.remoteId)
            return (
              candidate.type === NotebookStoreItemType.Folder &&
              candidate.id === destinationDriveFolder.id
            )
          } catch {
            return false
          }
        })
        .toArray()
      const candidateChildUris = new Set(
        equivalentDestinationParents.flatMap((record) => record.children)
      )
      for await (const record of scanTable(this.files)) {
        const attempt = record.legacyConversionAttempt
        if (
          attempt &&
          (!attempt.completedAt || attempt.completedAt >= invokedAt) &&
          attempt.originalGoogleDriveId === originalGoogleDriveId &&
          detectNotebookFileFormat(record.name) === 'runme-operation-log'
        ) {
          candidateChildUris.add(record.id)
        }
      }
      for (const childUri of candidateChildUris) {
        if (!childUri.startsWith('local://file/')) {
          continue
        }
        let child = await this.getFileRecord(childUri)
        let attempt = child?.legacyConversionAttempt
        let pendingNotebook: parser_pb.Notebook | undefined
        let recoveredFromNotebookMetadata = false

        // Conversion provenance lives in the .runme document as well as the
        // local retry marker. Reconstruct the marker when this Drive sibling
        // was mirrored by a fresh browser profile or after IndexedDB was
        // cleared, so retrying conversion does not upload a duplicate.
        if (
          child &&
          !attempt &&
          !child.lastSyncError &&
          child.name === converted.fileName &&
          detectNotebookFileFormat(child.name) === 'runme-operation-log'
        ) {
          // A read failure is not evidence that the same-named file is
          // unrelated. Surface it so a retry can inspect the existing Drive
          // file instead of falling through and creating a duplicate.
          pendingNotebook = child.operationLogRef
            ? await this.loadOperationLogSnapshot(childUri)
            : isDriveUri(child.remoteId)
              ? decodeNotebookFile(
                  await this.driveStore.loadContent(child.remoteId),
                  child.name
                ).notebook
              : undefined
          if (
            pendingNotebook?.metadata[
              RunmeMetadataKey.OriginalGoogleDriveID
            ] === originalGoogleDriveId
          ) {
            if (!child.operationLogRef) {
              await this.syncFile(childUri)
              const syncedChild = await this.getFileRecord(childUri)
              if (!syncedChild?.operationLogRef) {
                throw new Error(
                  `Operation-log reference missing for ${childUri} after sync`
                )
              }
              child = syncedChild
              pendingNotebook = await this.loadOperationLogSnapshot(childUri)
            }
            attempt = {
              originalGoogleDriveId,
              // The original conversion checksum is not embedded in the
              // document. Treat the recovered copy as current so conversion
              // never overwrites edits made only in the .runme target.
              sourceChecksum,
              // Keep the recovered marker unfinished until the final target
              // sync succeeds, so any failure is reusable by the next retry.
              completedAt: undefined,
            }
            await this.updateFile(childUri, {
              legacyConversionAttempt: attempt,
            })
            child = { ...child, legacyConversionAttempt: attempt }
            recoveredFromNotebookMetadata = true
          }
        }
        const completedDuringInvocation = Boolean(
          attempt?.completedAt && attempt.completedAt >= invokedAt
        )
        const isActiveConversionAttempt = Boolean(
          attempt && !attempt.completedAt
        )
        const isCompletedMatchingConversion = Boolean(
          attempt?.completedAt &&
            attempt.sourceChecksum === sourceChecksum &&
            !child?.lastSyncError
        )
        if (
          !child ||
          (!isActiveConversionAttempt &&
            !completedDuringInvocation &&
            !isCompletedMatchingConversion &&
            !recoveredFromNotebookMetadata) ||
          attempt?.originalGoogleDriveId !== originalGoogleDriveId ||
          detectNotebookFileFormat(child.name) !== 'runme-operation-log' ||
          (child.name !== converted.fileName &&
            !isActiveConversionAttempt &&
            !completedDuringInvocation)
        ) {
          continue
        }
        pendingNotebook ??= await this.loadOperationLogSnapshot(childUri)
        if (
          pendingNotebook.metadata[RunmeMetadataKey.OriginalGoogleDriveID] !==
          originalGoogleDriveId
        ) {
          continue
        }

        const currentParent = await this.findParentFolder(childUri)
        if (
          !isDriveUri(child.remoteId) &&
          child.parentRemoteIdWhenCreated &&
          parseDriveItem(child.parentRemoteIdWhenCreated).id !==
            destinationDriveFolder.id
        ) {
          // The original create may already have committed before the local
          // remote ID was persisted. Reconcile it against the original parent
          // before changing folders, otherwise the retry could create a second
          // file in the destination folder.
          await this.completePendingDriveCreate(childUri, child)
          const recoveredChild = await this.getFileRecord(childUri)
          if (!recoveredChild) {
            throw new Error(`Local notebook record not found for ${childUri}`)
          }
          child = recoveredChild
        }

        if (child.name !== converted.fileName) {
          await this.rename(childUri, converted.fileName)
          const renamedChild = await this.getFileRecord(childUri)
          if (!renamedChild) {
            throw new Error(`Local notebook record not found for ${childUri}`)
          }
          child = renamedChild
        }

        if (!isDriveUri(child.remoteId)) {
          if (child.parentRemoteIdWhenCreated !== destinationParent.remoteId) {
            await this.updateFile(childUri, {
              parentRemoteIdWhenCreated: destinationParent.remoteId,
            })
            child = {
              ...child,
              parentRemoteIdWhenCreated: destinationParent.remoteId,
            }
          }
        } else {
          let currentRemoteParent =
            currentParent && isDriveUri(currentParent.remoteId)
              ? currentParent.remoteId
              : undefined
          if (!currentRemoteParent) {
            currentRemoteParent = (
              await this.driveStore.getMetadata(child.remoteId)
            )?.parents?.[0]
          }
          if (!currentRemoteParent) {
            throw new Error(
              `Google Drive parent folder not found for ${child.remoteId}`
            )
          }
          if (
            parseDriveItem(currentRemoteParent).id !== destinationDriveFolder.id
          ) {
            if (currentParent) {
              await this.move(childUri, destinationParentUri)
            } else {
              await this.driveStore.move(
                child.remoteId,
                currentRemoteParent,
                destinationParent.remoteId
              )
            }
          }
        }

        if (attempt.sourceChecksum !== sourceChecksum) {
          if (!child.operationLogRef) {
            continue
          }
          const refreshed = await this.operationLogStorage.appendTransaction(
            child.operationLogRef,
            async (currentDocument) => {
              const currentLog = parseOperationLog(currentDocument)
              const currentNotebook = materializedLogToNotebook(
                materializeOperationLog(currentLog.operations)
              )
              const appendedOperations = await buildOperationLogDiff({
                previous: currentNotebook,
                next: converted.notebook,
                observedOperations: currentLog.operations,
                actorId: currentLog.header.created_by,
                firstActorSequence:
                  highestActorSequence(
                    currentLog.operations,
                    currentLog.header.created_by
                  ) + 1,
              })
              return appendedOperations.length === 0
                ? ''
                : `${appendedOperations
                    .map((operation) => encodeOperation(operation))
                    .join('\n')}\n`
            },
            { validate: (document) => void parseOperationLog(document) }
          )
          await this.updateFile(childUri, {
            doc: '',
            md5Checksum: this.localWriteChecksum(refreshed),
            operationLogRef: refreshed.ref,
            legacyConversionAttempt: {
              originalGoogleDriveId,
              sourceChecksum,
              completedAt: undefined,
            },
          })
          this.notifySync(childUri)
        }

        await this.attachDriveFileToFolder(destinationParent.remoteId, childUri)
        await this.syncFile(childUri)
        await this.attachDriveFileToFolder(
          destinationParent.remoteId,
          childUri,
          { renewProvisionalAttachment: true }
        )
        await this.updateFile(childUri, {
          legacyConversionAttempt: {
            originalGoogleDriveId,
            sourceChecksum,
            completedAt: nowIsoString(),
          },
        })
        return (
          (await this.getMetadata(childUri)) ?? {
            uri: childUri,
            name: child.name,
            type: NotebookStoreItemType.File,
            children: [],
            remoteUri: publicRemoteUri(child),
            mimeType: child.mimeType,
            parents: [destinationParentUri],
          }
        )
      }
    }

    const created = await this.createContent(
      destinationParentUri,
      converted.fileName,
      converted.content,
      RUNME_OPERATION_LOG_MIME_TYPE,
      {
        legacyConversionAttempt:
          isDriveUri(destinationParent.remoteId) && originalGoogleDriveId
            ? { originalGoogleDriveId, sourceChecksum }
            : undefined,
        autoSync: false,
      }
    )
    if (isDriveUri(destinationParent.remoteId)) {
      await this.attachDriveFileToFolder(
        destinationParent.remoteId,
        created.uri
      )
      await this.syncFile(created.uri)
      await this.attachDriveFileToFolder(
        destinationParent.remoteId,
        created.uri,
        { renewProvisionalAttachment: true }
      )
      await this.updateFile(created.uri, {
        legacyConversionAttempt: originalGoogleDriveId
          ? {
              originalGoogleDriveId,
              sourceChecksum,
              completedAt: nowIsoString(),
            }
          : undefined,
      })
    }
    return (await this.getMetadata(created.uri)) ?? created
  }

  private async createLocalFile(
    parentUri: string,
    name: string,
    options: {
      mimeType: string
      content: string
      legacyConversionAttempt?: LocalFileRecord['legacyConversionAttempt']
      autoSync?: boolean
    },
    scratch = false
  ): Promise<NotebookStoreItem> {
    if (!parentUri.startsWith('local://folder/')) {
      throw new Error('LocalNotebooks.create expects a folder parent URI')
    }

    const parent = await this.folders.get(parentUri)
    if (!parent) {
      throw new Error(`Parent folder not found for ${parentUri}`)
    }

    if (scratch && (parent.id !== LOCAL_FOLDER_URI || (parent.remoteId && parent.remoteId !== LOCAL_FOLDER_URI))) {
      throw new Error('Scratch notebooks require the browser-local root')
    }
    if (!scratch && this.runtime?.owner && !isDriveUri(parent.remoteId) && !isFilesystemUri(parent.remoteId)) {
      throw new Error('Choose a mounted local or Google Drive folder for the new notebook')
    }

    if (isFilesystemUri(parent.remoteId)) {
      if (detectNotebookFileFormat(name) !== 'runme-operation-log') {
        throw new Error('Choose a .runme filename for a mounted folder')
      }
      const adapter = this.folderUpstream(parent.remoteId)
      const item = options.content
        ? await adapter.createContent(parent.remoteId, name, options.content, options.mimeType)
        : await adapter.create(parent.remoteId, name)
      const uri = await this.addFile(item.uri, item.name, { mimeType: item.mimeType })
      await this.mutateFolderChildren(parentUri, children => [...new Set([...children, uri])])
      await this.syncFile(uri)
      return (await this.getMetadata(uri))!
    }

    const fileUri = this.generateLocalUri('file')
    const isDriveBackedParent = isDriveUri(parent.remoteId)
    let localContent = options.content
    let ipynbPreservation: IpynbPreservationState | undefined
    let operationLogRef: OperationLogRef | undefined
    const format = detectNotebookFileFormat(name)
    if (format === 'runme-operation-log') {
      if (this.runtime?.owner) {
        await this.putFile({
          id: fileUri,
          name,
          mimeType: options.mimeType,
          remoteId: isDriveBackedParent ? '' : fileUri,
          parentRemoteIdWhenCreated: isDriveBackedParent
            ? parent.remoteId
            : undefined,
          driveCreateOperationId: isDriveBackedParent ? uuidv4() : undefined,
          lastRemoteChecksum: '',
          lastSynced: '',
          doc: '',
          md5Checksum: '',
          lastSyncError: 'Local notebook initialization is pending',
          pendingOperationLogInitialization:
            options.content || createInitialNotebookFile(name),
        })
        await this.mutateFolderChildren(parentUri, (children) =>
          children.includes(fileUri) ? children : [...children, fileUri]
        )
      }
      const initialLog =
        (await this.readPendingInitialization(await this.files.get(fileUri))) ??
        (options.content || createInitialNotebookFile(name))
      decodeNotebookFile(initialLog, name)
      const stored = await this.operationLogStorage.initialize(
        fileUri,
        initialLog
      )
      localContent = ''
      operationLogRef = stored.ref
    } else if (format === 'ipynb') {
      const initialIpynb = options.content || createInitialNotebookFile(name)
      const decoded = decodeNotebookFile(initialIpynb, name)
      localContent = serializeNotebook(decoded.notebook)
      const shadowRef = await this.ipynbShadowStorage.write(
        fileUri,
        decoded.ipynb?.shadowText ?? initialIpynb
      )
      ipynbPreservation = {
        upstreamFingerprint: '',
        baselineNotebookChecksum: checksumForSerializedNotebook(localContent),
        shadowRef,
        jupyterIdByRunmeRefId: decoded.ipynb?.jupyterIdByRunmeRefId ?? {},
        baselineCellHashes: decoded.ipynb?.baselineCellHashes ?? {},
        baselineOutputHashes: decoded.ipynb?.baselineOutputHashes ?? {},
      }
    }
    const operationLogChecksum =
      operationLogRef && !this.runtime?.owner
        ? (await this.operationLogStorage.read(operationLogRef)).checksum
        : undefined
    const checksum =
      operationLogChecksum ?? (localContent ? md5(localContent) : '')
    const record: LocalFileRecord = {
      id: fileUri,
      name,
      mimeType: options.mimeType,
      remoteId: isDriveBackedParent ? '' : fileUri,
      parentRemoteIdWhenCreated: isDriveBackedParent
        ? parent.remoteId
        : undefined,
      driveCreateOperationId: isDriveBackedParent
        ? ((await this.getFileRecord(fileUri))?.driveCreateOperationId ??
          uuidv4())
        : undefined,
      legacyConversionAttempt: options.legacyConversionAttempt,
      lastRemoteChecksum: '',
      lastSynced: isDriveBackedParent ? '' : nowIsoString(),
      doc: localContent,
      md5Checksum: checksum,
      ipynbPreservation,
      operationLogRef,
    }
    await this.putFile(record)

    await this.mutateFolderChildren(parentUri, (children) =>
      children.includes(fileUri) ? children : [...children, fileUri]
    )

    if (this.canDispatchStorageEvents()) {
      this.dispatchStorageEvent(
        new CustomEvent('local-notebook-updated', {
          detail: { uri: fileUri, name, remoteUri: undefined },
        })
      )
    }

    if (isDriveBackedParent && options.autoSync !== false) {
      void (async () => {
        try {
          await this.syncFile(fileUri)
        } catch (error) {
          appLogger.warn('Pending Drive notebook creation did not complete', {
            attrs: {
              scope: 'storage.drive.sync',
              localUri: fileUri,
              parentRemoteUri: parent.remoteId,
              error: String(error),
            },
          })
        }
      })()
    }

    return {
      uri: fileUri,
      name,
      type: NotebookStoreItemType.File,
      children: [],
      remoteUri: undefined,
      mimeType: options.mimeType,
      parents: [parentUri],
    }
  }

  async createFolder(
    parentUri: string,
    name: string
  ): Promise<NotebookStoreItem> {
    if (!parentUri.startsWith('local://folder/')) {
      throw new Error('LocalNotebooks.createFolder expects a folder parent URI')
    }

    const parent = await this.folders.get(parentUri)
    if (!parent) {
      throw new Error(`Parent folder not found for ${parentUri}`)
    }
    if (!isDriveUri(parent.remoteId)) {
      throw new Error(
        'LocalNotebooks.createFolder expects a Drive-backed parent'
      )
    }

    const trimmedName = name.trim() || 'New Folder'
    const remoteFolder = await this.driveStore.createFolder(
      parent.remoteId,
      trimmedName
    )
    const remoteUri = remoteFolder.remoteUri ?? remoteFolder.uri
    const existingFolder = await this.folders
      .where('remoteId')
      .equals(remoteUri)
      .first()
    const folderUri = existingFolder?.id ?? this.generateLocalUri('folder')
    const folderRecord: LocalFolderRecord = {
      id: folderUri,
      name: remoteFolder.name || trimmedName,
      remoteId: remoteUri,
      children: existingFolder?.children ?? [],
      lastSynced: nowIsoString(),
    }

    await this.folders.put(folderRecord)
    await this.mutateFolderChildren(parentUri, (children) =>
      children.includes(folderUri) ? children : [...children, folderUri]
    )

    if (this.canDispatchStorageEvents()) {
      this.dispatchStorageEvent(
        new CustomEvent('local-notebook-updated', {
          detail: {
            uri: folderUri,
            name: folderRecord.name,
            remoteUri,
          },
        })
      )
    }

    return {
      uri: folderUri,
      name: folderRecord.name,
      type: NotebookStoreItemType.Folder,
      children: [],
      remoteUri,
      parents: [parentUri],
    }
  }

  /**
   * Rename a local mirror and, when known, its upstream Drive item first.
   *
   * `remoteUriOverride` lets callers that already resolved the visible Drive
   * item preserve that upstream identity when an older or partially repaired
   * local mirror has stale `remoteId` metadata. The override is accepted only
   * for a canonical Drive item URI; local-only renames remain local-only.
   */
  async rename(
    uri: string,
    name: string,
    remoteUriOverride?: string
  ): Promise<NotebookStoreItem> {
    if (uri.startsWith('local://folder/')) {
      const record = await this.folders.get(uri)
      if (!record) {
        throw new Error(`Local folder record not found for ${uri}`)
      }

      let nextName = name
      let nextRemoteId = record.remoteId

      const remoteUri = isDriveUri(remoteUriOverride)
        ? remoteUriOverride
        : isDriveUri(record.remoteId)
          ? record.remoteId
          : undefined

      appLogger.info('Resolved folder rename destination', {
        attrs: {
          scope: 'storage.rename',
          code: 'LOCAL_FOLDER_RENAME_DESTINATION_RESOLVED',
          uri,
          recordRemoteUri: record.remoteId,
          remoteUriOverride,
          remoteUri,
        },
      })

      if (remoteUri) {
        const remoteItem = await this.driveStore.rename(remoteUri, name)
        nextName = remoteItem.name || name
        nextRemoteId = remoteItem.remoteUri ?? remoteItem.uri ?? record.remoteId
      }

      await this.folders.update(uri, {
        name: nextName,
        remoteId: nextRemoteId,
      })

      const parentFolder = await this.findParentFolder(uri)

      if (this.canDispatchStorageEvents()) {
        this.dispatchStorageEvent(
          new CustomEvent('local-notebook-updated', {
            detail: {
              uri,
              name: nextName,
              remoteUri: publicRemoteUri({
                ...record,
                remoteId: nextRemoteId,
              }),
            },
          })
        )
      }

      const updatedRecord = {
        ...record,
        name: nextName,
        remoteId: nextRemoteId,
      }

      return {
        uri,
        name: nextName,
        type: NotebookStoreItemType.Folder,
        children: [...record.children],
        remoteUri: publicRemoteUri(updatedRecord),
        parents: parentFolder ? [parentFolder.id] : [],
      }
    }

    if (!uri.startsWith('local://file/')) {
      throw new Error('LocalNotebooks.rename expects a file or folder URI')
    }

    const record = await this.files.get(uri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${uri}`)
    }

    const currentFormat = detectNotebookFileFormat(record.name)
    const requestedFormat = detectNotebookFileFormat(name)
    validateNotebookRenameFormat(record.name, name)
    let nextName =
      currentFormat && !requestedFormat
        ? `${name.trim()}${notebookFileExtension(currentFormat)}`
        : name
    let nextRemoteId = record.remoteId

    const remoteUri = isDriveUri(remoteUriOverride)
      ? remoteUriOverride
      : isDriveUri(record.remoteId)
        ? record.remoteId
        : undefined

    appLogger.info('Resolved notebook rename destination', {
      attrs: {
        scope: 'storage.rename',
        code: 'LOCAL_FILE_RENAME_DESTINATION_RESOLVED',
        uri,
        recordRemoteUri: record.remoteId,
        remoteUriOverride,
        remoteUri,
        requestedName: nextName,
      },
    })

    if (isFilesystemUri(record.remoteId)) {
      const { workspaceId, relativePath } = parseFsUri(record.remoteId)
      const parentUri = buildFsUri(workspaceId, relativePath.split('/').slice(0, -1).join('/'), 'directory')
      // A scan must not publish a second mirror between a disk rename and its
      // index update. Likewise, a queued write must use the updated disk path.
      await this.driveSyncCoordinator.runExclusive(this.folderMembershipLockKey(parentUri), () =>
        this.driveSyncCoordinator.runExclusive(uri, async () => {
          const current = await this.files.get(uri)
          if (!current || current.remoteId !== record.remoteId) throw new Error('Notebook changed during rename')
          const renamed = await this.folderUpstream(current.remoteId).rename(current.remoteId, nextName)
          nextName = renamed.name
          nextRemoteId = renamed.uri
          await this.updateFile(uri, { name: nextName, remoteId: nextRemoteId })
        })
      )
    } else {
      if (remoteUri) {
        const remoteItem = await this.driveStore.rename(remoteUri, nextName)
        nextName = remoteItem.name || nextName
        nextRemoteId = remoteItem.remoteUri ?? remoteItem.uri ?? record.remoteId
      }
      await this.updateFile(uri, { name: nextName, remoteId: nextRemoteId })
    }
    if (record.operationLogRef) this.enqueueIpynbSync(uri)

    const parentFolder = await this.findParentFolder(uri)

    if (this.canDispatchStorageEvents()) {
      this.dispatchStorageEvent(
        new CustomEvent('local-notebook-updated', {
          detail: {
            uri,
            name: nextName,
            remoteUri: publicRemoteUri({ ...record, remoteId: nextRemoteId }),
          },
        })
      )
    }

    return {
      uri,
      name: nextName,
      type: NotebookStoreItemType.File,
      children: [],
      remoteUri: publicRemoteUri({ ...record, remoteId: nextRemoteId }),
      parents: parentFolder ? [parentFolder.id] : [],
    }
  }

  async move(
    uri: string,
    destinationFolderUri: string
  ): Promise<NotebookStoreItem> {
    const sourceParent = await this.findParentFolder(uri)
    const destinationFolder = await this.folders.get(destinationFolderUri)
    if (!sourceParent) {
      throw new Error(`Local parent folder not found for ${uri}`)
    }
    if (!destinationFolder) {
      throw new Error(
        `Local destination folder not found for ${destinationFolderUri}`
      )
    }
    if (
      !isDriveUri(sourceParent.remoteId) ||
      !isDriveUri(destinationFolder.remoteId)
    ) {
      throw new Error('LocalNotebooks.move only supports Drive-backed folders')
    }
    if (sourceParent.id === destinationFolder.id) {
      throw new Error('LocalNotebooks.move expects a new destination folder')
    }

    const file = uri.startsWith('local://file/')
      ? await this.files.get(uri)
      : null
    const folder = uri.startsWith('local://folder/')
      ? await this.folders.get(uri)
      : null
    const item = file ?? folder
    if (!item) {
      throw new Error(`Local Drive-backed item not found for ${uri}`)
    }
    if (!isDriveUri(item.remoteId)) {
      throw new Error('LocalNotebooks.move expects a Drive-backed item')
    }
    if (folder) {
      let ancestor: LocalFolderRecord | null = destinationFolder
      while (ancestor) {
        if (ancestor.id === folder.id) {
          throw new Error(
            'LocalNotebooks.move cannot move a folder into itself or a descendant'
          )
        }
        ancestor = await this.findParentFolder(ancestor.id)
      }
    }

    await this.driveStore.move(
      item.remoteId,
      sourceParent.remoteId,
      destinationFolder.remoteId
    )

    let clearMarkdownUri = false
    if (file?.markdownUri) {
      if (isDriveUri(file.markdownUri)) {
        try {
          await this.driveStore.move(
            file.markdownUri,
            sourceParent.remoteId,
            destinationFolder.remoteId
          )
        } catch (error) {
          clearMarkdownUri = true
          appLogger.warn(
            'Failed to move notebook markdown sidecar; it will be recreated after the notebook move',
            {
              attrs: {
                scope: 'storage.drive.move',
                code: 'DRIVE_MARKDOWN_SIDECAR_MOVE_FAILED',
                localUri: uri,
                markdownUri: file.markdownUri,
                error: String(error),
              },
            }
          )
        }
      } else {
        clearMarkdownUri = true
      }
    }
    if (clearMarkdownUri) {
      await this.updateFile(uri, { markdownUri: undefined })
    }

    await this.mutateFolderChildren(sourceParent.id, (children) =>
      children.filter((childUri) => childUri !== uri)
    )
    await this.mutateFolderChildren(destinationFolder.id, (children) =>
      children.includes(uri) ? children : [...children, uri]
    )

    if (file?.operationLogRef) this.enqueueIpynbSync(uri)
    if (clearMarkdownUri && file) {
      try {
        await this.syncMarkdownFile(uri)
      } catch (error) {
        appLogger.warn(
          'Failed to recreate notebook markdown sidecar after move',
          {
            attrs: {
              scope: 'storage.drive.move',
              code: 'DRIVE_MARKDOWN_SIDECAR_RECREATE_FAILED',
              localUri: uri,
              error: String(error),
            },
          }
        )
      }
    }

    return {
      uri,
      name: item.name,
      type: file ? NotebookStoreItemType.File : NotebookStoreItemType.Folder,
      children: folder ? [...folder.children] : [],
      remoteUri: item.remoteId,
      mimeType: file?.mimeType,
      parents: [destinationFolderUri],
    }
  }

  async moveToTrash(uri: string): Promise<void> {
    if (!uri.startsWith('local://file/')) {
      throw new Error('LocalNotebooks.moveToTrash expects a file URI')
    }

    const record = await this.files.get(uri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${uri}`)
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error('LocalNotebooks.moveToTrash expects a Drive-backed file')
    }

    await this.driveStore.moveToTrash(record.remoteId)

    const parentFolder = await this.findParentFolder(uri)
    if (parentFolder) {
      await this.mutateFolderChildren(parentFolder.id, (children) =>
        children.filter((childUri) => childUri !== uri)
      )
    }
    await this.deleteConflictDoc(record.conflict)
    await this.files.delete(uri)
    if (record.operationLogRef) {
      await this.operationLogStorage
        .delete(record.operationLogRef)
        .catch((error) => {
          appLogger.warn('Failed to delete trashed operation log from OPFS', {
            attrs: {
              scope: 'storage.local.operation-log',
              localUri: uri,
              error: String(error),
            },
          })
        })
    }
    if (record.ipynbPreservation) {
      await this.ipynbShadowStorage
        .delete(record.ipynbPreservation.shadowRef)
        .catch(() => {})
    }
  }

  /**
   * Ensure a Markdown sidecar file exists and is synced to Drive for the given file.
   * The purpose of the sidecar file is to make the content available to company knowledge for
   * indexing to make it available to ChatGPT.
   * This is a best-effort helper and does nothing for files that are not backed
   * by Google Drive.
   */
  async syncMarkdownFile(localUri: string): Promise<void> {
    return this.queueDriveWork(
      'markdown',
      localUri,
      () => this.performMarkdownSync(localUri),
      { immediate: true }
    )
  }

  private async performMarkdownSync(localUri: string): Promise<void> {
    if (!localUri.startsWith('local://file/')) {
      throw new Error('syncMarkdownFile expects a local://file/ URI')
    }

    await this.driveSyncCoordinator.runExclusive(localUri, () =>
      this.syncMarkdownFileInner(localUri)
    )
  }

  private async syncMarkdownFileInner(localUri: string): Promise<void> {
    const record = await this.getFileRecord(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }

    // Only Drive-backed files need a Markdown sidecar.
    if (!isDriveUri(record.remoteId)) {
      return
    }

    const driveStore = appState.driveNotebookStore ?? this.driveStore
    if (!driveStore) {
      console.error('No DriveNotebookStore available for syncing markdown')
      return
    }

    let markdownUri = record.markdownUri

    if (!markdownUri) {
      const metadata = await driveStore.getMetadata(record.remoteId)
      const parentUri = metadata?.parents?.[0]
      const name = metadata?.name ?? 'notebook'

      if (!parentUri) {
        console.warn('Cannot create markdown sidecar without parent folder', {
          remoteId: record.remoteId,
        })
        return
      }

      const baseName = name.replace(/\.[^.]+$/, '')
      const markdownName = `${baseName}.index.md`
      const createOperationId = record.markdownCreateOperationId ?? uuidv4()
      if (!record.markdownCreateOperationId) {
        await this.updateFile(localUri, {
          markdownCreateOperationId: createOperationId,
        })
      }
      const existingFile = await driveStore.findByCreateOperation(
        parentUri,
        createOperationId
      )
      const markdownFile =
        existingFile ??
        (await driveStore.create(parentUri, markdownName, {
          createOperationId,
        }))
      markdownUri = markdownFile.uri
      await this.updateFile(localUri, { markdownUri })
    }

    let markdownContent: string
    try {
      const notebook =
        detectNotebookFileFormat(record.name) === 'runme-operation-log'
          ? decodeNotebookFile(
              (await this.operationLogStorage.read(record.operationLogRef!))
                .document,
              record.name
            ).notebook
          : deserializeNotebook(record.doc ?? '')
      markdownContent = serializeNotebookToMarkdown(notebook)
    } catch (error) {
      appLogger.warn('Failed to serialize notebook to markdown', {
        attrs: { scope: 'storage.drive.sync', error: String(error) },
      })
      throw error
    }

    try {
      await driveStore.saveContent(
        markdownUri,
        markdownContent,
        'text/markdown'
      )
    } catch (error) {
      throw error
    }
  }

  /**
   * Generate a stable local URI for a file or folder using a random UUID.
   */
  private generateLocalUri(type: 'file' | 'folder'): string {
    const uuid = uuidv4()
    return `local://${type}/${uuid}`
  }

  /**
   * Return local URIs for Drive-backed files that currently have unapplied
   * local changes relative to the last known upstream notebook baseline. Raw
   * IPYNB fingerprints and decoded notebook checksums use different domains,
   * so IPYNB records compare against their decoded preservation baseline.
   *
   * Failed reads remain pending even without local edits. Missing cached hashes
   * are repaired from the format's authoritative storage, including OPFS logs.
   */
  async listDriveBackedFilesNeedingSync(): Promise<string[]> {
    const pending: string[] = []
    for await (const record of scanTable(this.files)) {
      if (await this.needsDriveSourceSync(record)) pending.push(record.id)
    }
    return pending
  }

  /** Read only this record at dequeue time, rather than rescanning all files per item. */
  private async needsDriveSourceSync(
    record: LocalFileRecord
  ): Promise<boolean> {
    if (record.conflict) return false
    if (
      isNativeDriveFile(record.mimeType) ||
      isPermanentDriveSyncError(record.lastSyncError)
    )
      return false
    if (record.remoteId === '' && record.parentRemoteIdWhenCreated) return true
    if (!isDriveUri(record.remoteId)) return false
    if (record.lastSyncError) return true
    try {
      if (this.runtime?.owner && !record.md5Checksum) {
        // A folder listing creates metadata-only placeholders with empty hashes.
        // Only materialized content can have an invalidated local checksum.
        // Do not read OPFS here: the owner verifies it when processing the item.
        return Boolean(
          record.operationLogRef || record.contentRef || record.doc
        )
      }
      const local = this.runtime?.owner
        ? record.md5Checksum
        : await this.getOrBackfillLocalChecksum(record.id, record)
      const baseline =
        detectNotebookFileFormat(record.name) === 'ipynb'
          ? (record.ipynbPreservation?.baselineNotebookChecksum ?? '')
          : (record.lastRemoteChecksum ?? '')
      return local !== baseline
    } catch {
      // One corrupt record must neither disappear nor abort the whole scan.
      return true
    }
  }

  /**
   * Resume source saves and failed exports when Drive becomes available.
   * Export failures are independent of source dirtiness: a saved notebook can
   * still need its derived copy retried after an app upgrade or auth recovery.
   * Returns the list of local URIs queued for either kind of work.
   */
  async enqueueDriveBackedFilesNeedingSync(): Promise<string[]> {
    const pending = await this.listDriveBackedFilesNeedingSync()
    appLogger.info('Drive resync reconciliation evaluated pending files', {
      attrs: {
        scope: 'storage.drive.sync',
        code: 'DRIVE_RESYNC_EVALUATED',
        pendingCount: pending.length,
        localUris: pending,
      },
    })
    for (const uri of pending) {
      appLogger.info('Requeued Drive-backed notebook for sync', {
        attrs: {
          scope: 'storage.drive.sync',
          code: 'DRIVE_RESYNC_REQUEUED_FILE',
          localUri: uri,
        },
      })
      this.enqueueSync(uri, true)
      this.enqueueMarkdownSync(uri, true)
    }
    const exports = await this.enqueueFailedDriveExports(pending)
    return [...new Set([...pending, ...exports])]
  }

  /** Retry derived exports independently of source dirtiness. */
  private async enqueueFailedDriveExports(
    pending: string[] = []
  ): Promise<string[]> {
    const failed: string[] = []
    for await (const record of scanTable(this.files)) {
      if (
        isDriveUri(record.remoteId) &&
        record.operationLogRef &&
        record.ipynbExportError &&
        !isPermanentDriveSyncError(record.ipynbExportError) &&
        !record.conflict &&
        !record.ipynbExportPendingClaim
      ) {
        failed.push(record.id)
        if (!pending.includes(record.id)) this.enqueueIpynbSync(record.id, true)
      }
    }
    return failed
  }

  /** Capture just the durable request ID in long-lived retry closures. */
  private enqueueDriveCreation(id: string): void {
    void this.queueDriveWork(
      'create',
      id,
      async () => {
        const request = await this.driveCreates.get(id)
        if (request && !isPermanentDriveSyncError(request.lastError))
          await this.performDriveCreate(id)
      },
      { discovered: true }
    )
  }

  /** Discover directory membership and enqueue content sync even for unopened files. */
  async reconcileFilesystemFiles(): Promise<void> {
    if (!this.filesystemStore) return
    for (const ws of await this.filesystemStore.listWorkspaces()) {
      if (!ws.mounted) continue
      try {
        await this.updateFolder(buildWorkspaceRootUri(ws.id), ws.name)
      } catch (error) {
        appLogger.warn('Could not refresh mounted directory', {
          attrs: { workspaceId: ws.id, error: String(error) },
        })
      }
    }
  }

  /**
   * Enqueue durable source/creation work for the single delaying worker. The timer is only a wake-up:
   * pending work is reconstructed from IndexedDB; retry deadlines remain in memory.
   * Manual sync may request an immediate attempt; automatic work respects
   * queue delays and the last successful save. Existing syncFile locks and format-specific conflict rules own
   * the actual upload/download decision.
   */
  async reconcileDriveBackedFiles(
    options: {
      retryErrors?: boolean
      shouldContinue?: () => boolean
    } = {}
  ): Promise<string[]> {
    const pending = await this.listDriveBackedFilesNeedingSync()
    if (options.retryErrors) this.workQueue?.wake()
    const queued: string[] = []
    for await (const request of scanTable(this.driveCreates)) {
      if (request.result) {
        if (
          request.completedAt &&
          request.completedAt < Date.now() - 7 * 86_400_000
        )
          await this.driveCreates.delete(request.id)
        continue
      }
      if (!(options.shouldContinue?.() ?? true)) break
      if (!isPermanentDriveSyncError(request.lastError))
        this.enqueueDriveCreation(request.id)
    }
    for (const uri of pending) {
      if (!(options.shouldContinue?.() ?? true)) break
      queued.push(uri)
      await this.queueDriveWork(
        'source',
        uri,
        async () => {
          // State may have changed while delayed or while another tab held the lock.
          const record = await this.files.get(uri)
          if (!record || !(await this.needsDriveSourceSync(record))) return
          await this.performSyncFile(uri)
          this.enqueueMarkdownSync(uri)
        },
        { discovered: true }
      )
    }
    if (options.shouldContinue?.() ?? true)
      await this.enqueueFailedDriveExports()
    return queued
  }

  private enqueueSync(uri: string, discovered = false): void {
    void this.queueDriveWork('source', uri, () => this.performSyncFile(uri), {
      delayMs: discovered ? 0 : 20_000,
      discovered,
    })
  }

  private dispatchStorageEvent(event: CustomEvent): void {
    this.runtime?.onEvent?.(event.type, event.detail)
    if (canDispatchWindowEvents()) window.dispatchEvent(event)
  }

  private canDispatchStorageEvents(): boolean {
    return canDispatchWindowEvents() || Boolean(this.runtime?.onEvent)
  }

  private notifySync(uri: string): void {
    this.runtime?.onChange?.(uri)
    const listeners = this.syncListeners.get(uri)
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener()
        } catch (error) {
          console.error('Local notebook sync listener failed', error)
        }
      }
    }
    if (this.canDispatchStorageEvents()) {
      this.dispatchStorageEvent(
        new CustomEvent('local-notebook-sync-updated', {
          detail: { uri },
        })
      )
    }
  }

  private enqueueMarkdownSync(uri: string, discovered = false): void {
    this.enqueueIpynbSync(uri, discovered)
    void this.queueDriveWork(
      'markdown',
      uri,
      () => this.performMarkdownSync(uri),
      { delayMs: 20_000, discovered }
    )
  }

  /** Derived failures retry independently and never reject a persisted source edit. */
  private enqueueIpynbSync(uri: string, discovered = false): void {
    void this.queueDriveWork('ipynb', uri, () => this.performIpynbSync(uri), {
      delayMs: 20_000,
      discovered,
    })
  }

  /** Publish the latest committed .runme snapshot as an optional Drive sibling. */
  async syncIpynbFile(uri: string): Promise<void> {
    return this.queueDriveWork('ipynb', uri, () => this.performIpynbSync(uri), {
      immediate: true,
    })
  }

  private async performIpynbSync(uri: string): Promise<void> {
    await this.driveSyncCoordinator.runExclusive(uri, async () => {
      try {
        const record = await this.getFileRecord(uri)
        if (
          !record?.operationLogRef ||
          record.conflict ||
          !isDriveUri(record.remoteId)
        )
          return
        const document = (
          await this.operationLogStorage.read(record.operationLogRef)
        ).document
        const log = parseOperationLog(document)
        const notebook = materializedLogToNotebook(
          materializeOperationLog(log.operations)
        )
        if (notebook.metadata[AUTO_IPYNB_KEY] !== 'true') return
        const driveStore = appState.driveNotebookStore ?? this.driveStore
        const metadata = await driveStore.getMetadata(record.remoteId)
        const parentUri = metadata?.parents?.[0]
        if (!parentUri)
          throw new Error(
            'The source notebook needs a Drive parent folder to export a Colab copy.'
          )
        const name = `${(metadata.name || record.name).replace(/\.runme$/i, '')}.ipynb`
        // A source-scoped identity survives retries and independent local mirrors.
        // Never select an unrelated user file merely because its name matches.
        const sourceUri = driveFileUrl(parseDriveItem(record.remoteId).id)
        const target = await ensureDerivedCopy(
          driveStore,
          record.remoteId,
          parentUri,
          name,
          async () => {
            const beforeCreate = await this.getFileRecord(uri)
            if (
              !beforeCreate?.operationLogRef ||
              beforeCreate.conflict ||
              beforeCreate.remoteId !== record.remoteId
            )
              return null
            const currentLog = parseOperationLog(
              (
                await this.operationLogStorage.read(
                  beforeCreate.operationLogRef
                )
              ).document
            )
            const currentNotebook = materializedLogToNotebook(
              materializeOperationLog(currentLog.operations)
            )
            if (currentNotebook.metadata[AUTO_IPYNB_KEY] !== 'true') return null
            return encodeDerivedIpynb(currentNotebook, {
              version: 1,
              uri: record.remoteId,
              notebookId: currentLog.header.notebook_id,
              generatedAt: new Date().toISOString(),
              operationIds: currentLog.operations.map((op) => op.op_id),
            })
          }
        )
        if (!target) return
        await this.updateFile(uri, {
          ipynbExportUri: target.uri,
          ipynbExportSourceUri: sourceUri,
          ipynbExportPendingClaim: undefined,
        })
        // Capture the target version BEFORE reading inputs. Metadata and media
        // publish together after a client-side version recheck. The read/write
        // gap can still race; never retry known-stale bytes.
        const targetVersion = await driveStore.getVersionMetadata(target.uri)
        if (!targetVersion)
          throw new Error('Colab copy disappeared; retry sync.')
        const currentTarget = await driveStore.getMetadata(target.uri)
        const previousContent = await driveStore.loadContent(target.uri)
        let previousCopy
        try {
          previousCopy = JSON.parse(previousContent)
        } catch {
          // A create can commit metadata before its media upload fails. The
          // source marker was verified by ensureDerivedCopy; repair those bytes
          // under the captured version rather than strand the owned target.
          previousCopy = undefined
        }
        const sourceMetadata = await driveStore.getMetadata(record.remoteId)
        const currentParent = sourceMetadata?.parents?.[0]
        if (!currentParent)
          throw new Error('Source notebook has no Drive parent.')
        const currentName = `${(sourceMetadata.name || record.name).replace(/\.runme$/i, '')}.ipynb`
        const upstreamContent = await driveStore.loadContent(record.remoteId)
        // Re-read after network work so a disabled option cancels a queued export
        // and a newer local save supersedes the initially observed snapshot.
        const latest = await this.getFileRecord(uri)
        if (
          !latest?.operationLogRef ||
          latest.conflict ||
          latest.remoteId !== record.remoteId
        )
          return
        const latestLog = parseOperationLog(
          (await this.operationLogStorage.read(latest.operationLogRef)).document
        )
        if (upstreamContent !== '') {
          const upstreamLog = parseOperationLog(upstreamContent)
          if (upstreamLog.header.notebook_id !== latestLog.header.notebook_id)
            throw new Error('Source notebook identity changed during export.')
          latestLog.operations = mergeOperationSets(
            latestLog.operations,
            upstreamLog.operations
          )
        }
        const operationIds = latestLog.operations.map((op) => op.op_id)
        const covered = new Set(operationIds)
        const previousIds =
          previousCopy?.metadata?.runme?.derivedFrom?.operationIds
        if (
          Array.isArray(previousIds) &&
          previousIds.some((id: string) => !covered.has(id))
        )
          throw new Error(
            'Colab copy contains newer changes. Sync the source notebook before exporting again.'
          )
        const latestNotebook = materializedLogToNotebook(
          materializeOperationLog(latestLog.operations)
        )
        if (latestNotebook.metadata[AUTO_IPYNB_KEY] !== 'true') return
        const generatedAt = new Date().toISOString()
        const published = await driveStore.saveContentAfterVersionCheck(
          target.uri,
          encodeDerivedIpynb(latestNotebook, {
            version: 1,
            uri: record.remoteId,
            notebookId: latestLog.header.notebook_id,
            generatedAt,
            operationIds,
          }),
          'application/x-ipynb+json',
          {
            checksum: targetVersion.md5Checksum,
            revisionId: targetVersion.headRevisionId,
            version: targetVersion.version,
          },
          {
            name: currentName,
            parentUri: currentParent,
            previousParentUri: currentTarget?.parents?.[0],
          }
        )
        if (!published) {
          this.enqueueIpynbSync(uri)
          throw new Error(
            'Colab copy changed during export; a fresh export is queued.'
          )
        }
        await this.updateFile(uri, {
          ipynbExportError: undefined,
          ipynbExportedAt: generatedAt,
        })
      } catch (error) {
        await this.updateFile(uri, {
          ipynbExportError: driveSyncErrorText(error),
          ipynbExportPendingClaim:
            error instanceof UnconfirmedDerivedCopyError
              ? error.claim
              : undefined,
        })
        appLogger.warn('Could not export Colab copy', {
          attrs: {
            scope: 'storage.local.ipynb-export',
            localUri: uri,
            error: String(error),
          },
        })
        throw error
      } finally {
        this.notifySync(uri)
      }
    })
  }

  /** Read export status separately from the primary notebook sync indicator. */
  async getIpynbExportState(uri: string): Promise<{
    uri?: string
    error?: string
    exportedAt?: string
    needsCreateRecovery?: boolean
  }> {
    const record = await this.files.get(uri)
    return {
      uri: record?.ipynbExportUri,
      error: record?.ipynbExportError,
      exportedAt: record?.ipynbExportedAt,
      needsCreateRecovery: Boolean(record?.ipynbExportPendingClaim),
    }
  }

  /** Explicit user recovery: never clear a newer claim or a confirmed copy. */
  async retryUnconfirmedIpynbCreation(uri: string): Promise<void> {
    await this.driveSyncCoordinator.runExclusive(uri, async () => {
      const record = await this.files.get(uri)
      if (!record?.ipynbExportPendingClaim || !isDriveUri(record.remoteId))
        return
      const drive = appState.driveNotebookStore ?? this.driveStore
      await drive.updateDerivedCopyClaimAfterCheck(
        record.remoteId,
        record.ipynbExportPendingClaim,
        null
      )
      await this.updateFile(uri, {
        ipynbExportPendingClaim: undefined,
        ipynbExportError: undefined,
      })
    })
    await this.syncIpynbFile(uri)
  }

  private async getOrBackfillLocalChecksum(
    localUri: string,
    record: LocalFileRecord
  ): Promise<string> {
    if (!record.doc && record.contentRef && !record.md5Checksum)
      record = await this.hydrateFile(record)
    if (this.runtime?.owner) {
      if (record.md5Checksum) return record.md5Checksum
      return record.operationLogRef
        ? (await this.operationLogStorage.read(record.operationLogRef)).checksum
        : checksumForSerializedNotebook(record.doc ?? '')
    }
    // .runme deliberately keeps doc empty; an absent cached hash must come
    // from the authoritative OPFS log, never the empty snapshot placeholder.
    if (!record.md5Checksum && record.operationLogRef) {
      const snapshot = await this.operationLogStorage.read(
        record.operationLogRef
      )
      // Do not overwrite metadata published by a concurrent append.
      await this.transaction('rw', this.files, async () => {
        const current = await this.getFileRecord(localUri)
        if (
          current &&
          !current.md5Checksum &&
          current.operationLogRef?.path === snapshot.ref.path
        ) {
          await this.updateFile(localUri, { md5Checksum: snapshot.checksum })
        }
      })
      return (
        (await this.getFileRecord(localUri))?.md5Checksum || snapshot.checksum
      )
    }
    const doc = record.doc ?? ''
    if (typeof record.md5Checksum === 'string') {
      // Empty docs intentionally hash to "" and do not need backfill writes.
      if (record.md5Checksum !== '' || doc === '') {
        return record.md5Checksum
      }
    }

    const checksum = checksumForSerializedNotebook(doc)
    await this.updateFile(localUri, { md5Checksum: checksum })
    return checksum
  }

  private async ensureFolderRecord(
    id: string,
    name: string
  ): Promise<LocalFolderRecord> {
    const existing = await traceStorage(
      'ensure-folder-read',
      () => this.folders.get(id),
      {
        database: this.name,
        store: 'folders',
      }
    )
    if (existing) {
      return existing
    }
    const record: LocalFolderRecord = {
      id,
      name,
      remoteId: id,
      children: [],
      lastSynced: '',
    }
    await traceStorage('ensure-folder-write', () => this.folders.put(record), {
      database: this.name,
      store: 'folders',
    })
    return record
  }

  private async decodeUpstreamNotebook({
    localUri,
    record,
    content,
    upstreamFingerprint,
  }: {
    localUri: string
    record: LocalFileRecord
    content: string
    upstreamFingerprint: string
  }): Promise<{
    notebook: parser_pb.Notebook
    serialized: string
    ipynbPreservation?: IpynbPreservationState
  }> {
    const decoded = decodeNotebookFile(content, record.name)
    const serialized = serializeNotebook(decoded.notebook)
    if (!decoded.ipynb) {
      return { notebook: decoded.notebook, serialized }
    }
    const shadowRef = await this.ipynbShadowStorage.write(
      localUri,
      decoded.ipynb.shadowText
    )
    return {
      notebook: decoded.notebook,
      serialized,
      ipynbPreservation: {
        upstreamFingerprint,
        baselineNotebookChecksum: checksumForSerializedNotebook(serialized),
        shadowRef,
        jupyterIdByRunmeRefId: decoded.ipynb.jupyterIdByRunmeRefId,
        baselineCellHashes: decoded.ipynb.baselineCellHashes,
        baselineOutputHashes: decoded.ipynb.baselineOutputHashes,
      },
    }
  }

  private async refreshLocalIpynbShadow(
    localUri: string,
    record: LocalFileRecord
  ): Promise<IpynbPreservationState> {
    const parseResult = parseSerializedNotebook(record.doc ?? '')
    if (!parseResult.ok) {
      throw new Error(
        `Refusing to encode unparsable Runme notebook as .ipynb: ${String(
          parseResult.error
        )}`
      )
    }
    const previousRef = record.ipynbPreservation?.shadowRef
    const shadowText = record.ipynbPreservation
      ? await this.ipynbShadowStorage.read(record.ipynbPreservation.shadowRef)
      : undefined
    const encoded = encodeIpynbNotebook(
      parseResult.notebook,
      shadowText,
      record.ipynbPreservation
    )
    const shadowRef = await this.ipynbShadowStorage.write(
      localUri,
      encoded.text
    )
    const preservation: IpynbPreservationState = {
      upstreamFingerprint: md5(encoded.text),
      baselineNotebookChecksum: checksumForSerializedNotebook(
        serializeNotebook(parseResult.notebook)
      ),
      shadowRef,
      ...encoded.state,
    }
    await this.updateFile(localUri, {
      ipynbPreservation: preservation,
    })
    if (previousRef && previousRef.path !== shadowRef.path) {
      await this.ipynbShadowStorage.delete(previousRef).catch(() => {})
    }
    return preservation
  }

  private async deleteReplacedIpynbShadow(
    previous: IpynbPreservationState | undefined,
    next: IpynbPreservationState | undefined
  ): Promise<void> {
    if (previous && previous.shadowRef.path !== next?.shadowRef.path) {
      await this.ipynbShadowStorage.delete(previous.shadowRef).catch(() => {})
    }
  }

  private async loadDriveNotebookDocument(
    localUri: string,
    record: LocalFileRecord,
    upstreamFingerprint: string
  ): Promise<{
    notebook: parser_pb.Notebook
    serialized: string
    ipynbPreservation?: IpynbPreservationState
  }> {
    if (detectNotebookFileFormat(record.name) === 'ipynb') {
      return this.decodeUpstreamNotebook({
        localUri,
        record,
        content: await this.driveStore.loadContent(record.remoteId),
        upstreamFingerprint,
      })
    }
    const notebook = await this.driveStore.load(record.remoteId)
    return { notebook, serialized: serializeNotebook(notebook) }
  }

  /**
   * Derive a fallback display name from the tail of a remote URI. This is a
   * best-effort helper and may return null if no meaningful segment exists.
   */
  private deriveDisplayNameFromUri(uri: string): string | null {
    try {
      const url = new URL(uri)
      const segments = url.pathname.split('/').filter(Boolean)
      if (segments.length > 0) {
        return decodeURIComponent(segments[segments.length - 1])
      }
    } catch {
      // Ignore parse failures and fall bacfk to the simple heuristic below.
    }

    const rawSegments = uri.split('/').filter(Boolean)
    if (rawSegments.length > 0) {
      return rawSegments[rawSegments.length - 1]
    }

    return null
  }

  private async syncFile(localUri: string): Promise<void> {
    return this.queueDriveWork(
      'source',
      localUri,
      () => this.performSyncFile(localUri),
      { immediate: true }
    )
  }

  /** Resume the exact initialization payload, preserving partial/corrupt bytes on error. */
  private async recoverLocalInitialization(uri: string): Promise<void> {
    const record = await this.files.get(uri)
    if (
      !record ||
      (!record.pendingOperationLogInitialization &&
        !record.pendingInitializationRef)
    )
      return
    let stored: OperationLogSnapshot
    try {
      stored = await this.operationLogStorage.initialize(
        uri,
        (await this.readPendingInitialization(record))!
      )
    } catch (error) {
      // A failed initialization must not hide an already readable notebook.
      // Keep the pending payload and original bytes for diagnosis, but allow
      // the existing operation log to open, accept edits and reconcile.
      if (record.operationLogRef) {
        try {
          await this.operationLogStorage.read(record.operationLogRef)
          return
        } catch {
          /* Missing/unreadable bytes still require explicit recovery. */
        }
      }
      throw error
    }
    await this.updateFile(uri, {
      operationLogRef: stored.ref,
      pendingOperationLogInitialization: undefined,
      md5Checksum: '',
      lastSyncError: undefined,
    })
  }

  private async performSyncFile(localUri: string): Promise<void> {
    const existingSync = this.inFlightSyncs.get(localUri)
    if (existingSync) {
      return existingSync
    }

    const operation = Promise.resolve().then(() =>
      this.driveSyncCoordinator.runExclusive(localUri, async () => {
        await this.updateFile(localUri, {
          lastSyncAttemptedAt: nowIsoString(),
        })
        try {
          // Re-read and reconcile only after acquiring the cross-context lock.
          // Another tab may have completed the pending create while we waited.
          await this.recoverLocalInitialization(localUri)
          await this.syncFileInner(localUri)
          if (!this.runtime?.owner)
            await this.updateFile(localUri, {
              lastSyncError: undefined,
            })
          this.enqueueIpynbSync(localUri)
        } catch (error) {
          await this.updateFile(localUri, {
            lastSyncError: driveSyncErrorText(error),
          })
          appLogger.warn(
            isPermanentDriveSyncError(error)
              ? 'Notebook sync requires action; automatic retries stopped'
              : 'Notebook sync failed; queued for retry',
            {
              attrs: {
                scope: 'storage.drive.sync',
                code: 'NOTEBOOK_SYNC_FAILED',
                localUri,
                error: String(error),
              },
            }
          )
          throw error
        }
      })
    )
    this.inFlightSyncs.set(localUri, operation)
    this.notifySync(localUri)

    const cleanup = () => {
      if (this.inFlightSyncs.get(localUri) !== operation) {
        return
      }
      this.inFlightSyncs.delete(localUri)
      this.notifySync(localUri)
    }
    void operation.then(cleanup, cleanup)
    return operation
  }

  private async syncFileInner(localUri: string): Promise<void> {
    let record = await this.getFileRecord(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (record.conflict) {
      appLogger.info('Skipping automatic sync for conflicted notebook', {
        attrs: {
          scope: 'storage.drive.sync',
          code: 'DRIVE_NOTEBOOK_CONFLICT_SYNC_SKIPPED',
          localUri,
          remoteUri: record.remoteId,
        },
      })
      return
    }

    // Native destinations also reject raw-byte creation; check before a pending
    // create can send anything. Local-only copies may still be edited offline.
    if (
      isNativeDriveFile(record.mimeType) &&
      (isDriveUri(record.remoteId) ||
        (!record.remoteId && record.parentRemoteIdWhenCreated))
    )
      throw new UnsupportedDriveSyncError()

    // Files that do not have a remote counterpart live exclusively in
    // IndexedDB. There is nothing to synchronise for those entries, so we can
    // exit early once we've confirmed the local metadata exists.
    let completedPendingCreate = false
    if (!record.remoteId) {
      if (!record.parentRemoteIdWhenCreated) {
        throw new Error(
          `Local notebook ${localUri} is missing remoteId and pending parent`
        )
      }
      await this.completePendingDriveCreate(localUri, record)
      completedPendingCreate = true
      const updated = await this.getFileRecord(localUri)
      if (!updated?.remoteId) {
        throw new Error(
          `Failed to create Drive file for pending notebook ${localUri}`
        )
      }
      record = updated
    }

    if (isLocalFileUpstream(record.remoteId, localUri)) {
      if (detectNotebookFileFormat(record.name) === 'ipynb') {
        await this.refreshLocalIpynbShadow(localUri, record)
      }
      await this.updateFile(localUri, {
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
      })
      return
    }

    if (isFilesystemUri(record.remoteId)) {
      if (detectNotebookFileFormat(record.name) === 'runme-operation-log') {
        await this.syncOperationLogFilesystem(localUri, record)
        return
      }
      // Serial formats replace the entire document. Order a disk pull with editor
      // saves and read the local snapshot only after acquiring their shared queue.
      const upstreamUri = record.remoteId
      await this.serializeLocalSave(localUri, async () => {
        const latest = await this.getFileRecord(localUri)
        if (latest && latest.remoteId === upstreamUri)
          await this.syncSerializedNotebookUpstream(localUri, latest)
      })
      return
    }

    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Unsupported upstream URI ${record.remoteId} for local notebook ${localUri}`
      )
    }

    if (detectNotebookFileFormat(record.name) === 'runme-operation-log') {
      await this.syncOperationLogDrive(localUri, record)
      return
    }

    const remoteUri = record.remoteId

    let remoteName: string | undefined
    let remoteMimeType: string | undefined
    try {
      const metadata = await this.driveStore.getMetadata(remoteUri)
      remoteName = metadata?.name
      remoteMimeType = metadata?.mimeType
    } catch (error) {
      console.error('Failed to fetch remote metadata for', remoteUri, error)
    }
    if (isNativeDriveFile(remoteMimeType)) {
      await this.updateFile(localUri, { mimeType: remoteMimeType })
      throw new UnsupportedDriveSyncError()
    }
    if (remoteName && remoteName !== record.name) {
      await this.updateFile(localUri, { name: remoteName })
    }

    // Fetch the current checksum from Drive. We treat "missing" as an empty
    // string so downstream comparisons remain simple string equality checks.
    let currentVersion: UpstreamVersion = {}
    let currentRemoteChecksum = ''
    try {
      currentVersion = driveMetadataToUpstreamVersion(
        await this.driveStore.getVersionMetadata(remoteUri)
      )
      currentRemoteChecksum = currentVersion.checksum ?? ''
    } catch (error) {
      console.error(
        'Failed to retrieve remote checksum while synchronising',
        remoteUri,
        error
      )
      throw error
    }

    const lastReadChecksum = record.lastRemoteChecksum ?? ''
    // Drive fingerprints the raw .ipynb bytes, while localChecksum fingerprints
    // the Runme model. Keep a baseline in the same domain as localChecksum so
    // a remote-only edit is not mistaken for a concurrent local edit.
    const lastReadNotebookChecksum =
      detectNotebookFileFormat(record.name) === 'ipynb'
        ? (record.ipynbPreservation?.baselineNotebookChecksum ??
          lastReadChecksum)
        : lastReadChecksum
    const localDoc = record.doc ?? ''
    const localChecksum = await this.getOrBackfillLocalChecksum(
      localUri,
      record
    )
    let synced = false

    if (
      record.mimeType &&
      record.mimeType !== NOTEBOOK_MIME_TYPE &&
      !isNotebookFileName(record.name)
    ) {
      await this.saveLocalDocToDrive(
        localUri,
        remoteUri,
        localDoc,
        record.mimeType
      )
      const updatedVersion = driveMetadataToUpstreamVersion(
        await this.driveStore.getVersionMetadata(remoteUri)
      )
      const updatedChecksum = updatedVersion.checksum ?? localChecksum
      await this.updateFile(localUri, {
        lastRemoteChecksum: updatedChecksum,
        lastUpstreamVersion: updatedVersion,
        md5Checksum: localChecksum,
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
      })
      synced = true
      return
    }

    // Case 1: The checksum reported by Drive matches the version we last
    // observed. This means no external party has modified the remote file and
    // the local content is authoritative. We can safely push our data back to
    // Drive without risking data loss.
    if (currentRemoteChecksum === lastReadChecksum) {
      await this.saveLocalDocToDrive(
        localUri,
        remoteUri,
        localDoc,
        record.mimeType
      )
      const updatedVersion = driveMetadataToUpstreamVersion(
        await this.driveStore.getVersionMetadata(remoteUri)
      )
      const updatedChecksum = updatedVersion.checksum ?? ''
      await this.updateFile(localUri, {
        lastRemoteChecksum: updatedChecksum,
        lastUpstreamVersion: updatedVersion,
        md5Checksum: localChecksum,
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
      })
      synced = true
      return
    }

    // Case 2: We have never read the remote file (the cache holds an empty
    // checksum) but Drive reports a concrete checksum. Download the remote
    // copy only if the local record has no user-authored content. Otherwise,
    // prefer the local IndexedDB content because overwriting it risks data loss.
    if (!lastReadChecksum && currentRemoteChecksum) {
      if (
        completedPendingCreate &&
        serializedNotebookHasUserContent(localDoc)
      ) {
        await this.saveLocalDocToDrive(
          localUri,
          remoteUri,
          localDoc,
          record.mimeType
        )
        const updatedVersion = driveMetadataToUpstreamVersion(
          await this.driveStore.getVersionMetadata(remoteUri)
        )
        const updatedChecksum = updatedVersion.checksum ?? ''
        await this.updateFile(localUri, {
          lastRemoteChecksum: updatedChecksum,
          lastUpstreamVersion: updatedVersion,
          md5Checksum: localChecksum,
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
        })
        synced = true
        return
      }

      if (serializedNotebookHasUserContent(localDoc)) {
        appLogger.warn(
          'Forking local notebook because Drive exists without a baseline checksum',
          {
            attrs: {
              scope: 'storage.drive.sync',
              localUri,
              remoteUri,
              remoteChecksum: currentRemoteChecksum,
              localChecksum,
            },
          }
        )
        await this.recordConflict(
          localUri,
          record,
          currentVersion,
          localChecksum
        )
        synced = true
        return
      }

      const remote = await this.loadDriveNotebookDocument(
        localUri,
        record,
        currentRemoteChecksum
      )
      const serialized = remote.serialized
      logRemoteOverwriteLocalDoc({
        localUri,
        remoteUri,
        localChecksum,
        remoteChecksum: currentRemoteChecksum,
        reason: 'no-local-baseline-checksum',
        localDoc,
        remoteDoc: serialized,
        previousUpstreamRevisionId: record.lastUpstreamVersion?.revisionId,
        upstreamRevisionId: currentVersion.revisionId,
      })
      await this.updateFile(localUri, {
        doc: serialized,
        md5Checksum: checksumForSerializedNotebook(serialized),
        lastRemoteChecksum: currentRemoteChecksum,
        lastUpstreamVersion: currentVersion,
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
        ipynbPreservation: remote.ipynbPreservation,
      })
      await this.deleteReplacedIpynbShadow(
        record.ipynbPreservation,
        remote.ipynbPreservation
      )
      synced = true
      return
    }

    // Case 3: Drive reports a different checksum than the one we last synced
    // against. If our local content still matches the old checksum, someone
    // else updated the remote file and we simply need to refresh our cache.
    if (currentRemoteChecksum && currentRemoteChecksum !== lastReadChecksum) {
      if (localChecksum === lastReadNotebookChecksum) {
        const remote = await this.loadDriveNotebookDocument(
          localUri,
          record,
          currentRemoteChecksum
        )
        const serialized = remote.serialized
        logRemoteOverwriteLocalDoc({
          localUri,
          remoteUri,
          localChecksum,
          remoteChecksum: currentRemoteChecksum,
          reason: 'local-matches-previous-remote-baseline',
          localDoc,
          remoteDoc: serialized,
          previousUpstreamRevisionId: record.lastUpstreamVersion?.revisionId,
          upstreamRevisionId: currentVersion.revisionId,
        })
        await this.updateFile(localUri, {
          doc: serialized,
          md5Checksum: checksumForSerializedNotebook(serialized),
          lastRemoteChecksum: currentRemoteChecksum,
          lastUpstreamVersion: currentVersion,
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
          ipynbPreservation: remote.ipynbPreservation,
        })
        await this.deleteReplacedIpynbShadow(
          record.ipynbPreservation,
          remote.ipynbPreservation
        )
        synced = true
        return
      }

      // The remote file changed AND we have unapplied local changes (the local
      // checksum diverges from the shared base). Record a durable conflict and
      // wait for the user to choose which version should win.
      await this.recordConflict(localUri, record, currentVersion, localChecksum)
      synced = true
      return
    }

    // Case 4: The remote file does not have a checksum (e.g. an empty file).
    // If we have local content we attempt to seed Drive with it; otherwise we
    // keep the baseline empty.
    if (!currentRemoteChecksum) {
      if (localDoc) {
        await this.saveLocalDocToDrive(
          localUri,
          remoteUri,
          localDoc,
          record.mimeType
        )
        const updatedVersion = driveMetadataToUpstreamVersion(
          await this.driveStore.getVersionMetadata(remoteUri)
        )
        const updatedChecksum = updatedVersion.checksum ?? ''
        await this.updateFile(localUri, {
          lastRemoteChecksum: updatedChecksum,
          lastUpstreamVersion: updatedVersion,
          md5Checksum: localChecksum,
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
        })
        synced = true
      } else if (lastReadChecksum) {
        await this.updateFile(localUri, {
          lastRemoteChecksum: '',
          lastUpstreamVersion: currentVersion,
          md5Checksum: localChecksum,
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
        })
        synced = true
      }
    }

    if (!synced) {
      await this.updateFile(localUri, {
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
      })
    }
  }

  private async saveLocalDocToDrive(
    localUri: string,
    remoteUri: string,
    localDoc: string,
    mimeType: string | undefined
  ): Promise<void> {
    const record = await this.getFileRecord(localUri)
    if (!record) {
      throw new Error(`Local notebook record not found for ${localUri}`)
    }
    if (
      mimeType &&
      mimeType !== NOTEBOOK_MIME_TYPE &&
      !isNotebookFileName(record.name)
    ) {
      await this.driveStore.saveContent(remoteUri, localDoc, mimeType)
      return
    }

    if (detectNotebookFileFormat(record.name) === 'ipynb') {
      const parseResult = parseSerializedNotebook(localDoc)
      if (!parseResult.ok) {
        throw new Error(
          `Refusing to save unparsable Runme notebook as .ipynb: ${String(
            parseResult.error
          )}`
        )
      }
      let shadowText: string | undefined
      if (record.ipynbPreservation) {
        shadowText = await this.ipynbShadowStorage.read(
          record.ipynbPreservation.shadowRef
        )
      }
      const encoded = encodeIpynbNotebook(
        parseResult.notebook,
        shadowText,
        record.ipynbPreservation
      )
      await this.driveStore.saveContent(
        remoteUri,
        encoded.text,
        IPYNB_MIME_TYPE
      )
      const upstreamFingerprint =
        (await this.driveStore.getVersionMetadata(remoteUri))?.md5Checksum ??
        md5(encoded.text)
      const shadowRef = await this.ipynbShadowStorage.write(
        localUri,
        encoded.text
      )
      const previousRef = record.ipynbPreservation?.shadowRef
      await this.updateFile(localUri, {
        ipynbPreservation: {
          upstreamFingerprint,
          baselineNotebookChecksum: checksumForSerializedNotebook(localDoc),
          shadowRef,
          ...encoded.state,
        },
      })
      if (previousRef && previousRef.path !== shadowRef.path) {
        await this.ipynbShadowStorage.delete(previousRef).catch(() => {})
      }
      return
    }

    if (!localDoc) {
      await this.driveStore.save(
        remoteUri,
        create(parser_pb.NotebookSchema, { cells: [] })
      )
      return
    }

    const parseResult = parseSerializedNotebook(localDoc)
    if (parseResult.ok) {
      await this.driveStore.save(remoteUri, parseResult.notebook)
      return
    }

    appLogger.warn('Saving raw local notebook JSON because parsing failed', {
      attrs: {
        scope: 'storage.drive.sync',
        localUri,
        remoteUri,
        error: String(parseResult.error),
      },
    })
    await this.driveStore.saveContent(remoteUri, localDoc, 'application/json')
  }

  /** Download .runme bytes only when they match the observed Drive version. */
  private async loadConsistentDriveOperationLogSnapshot(
    remoteId: string
  ): Promise<{
    content: string
    version: DriveVersionMetadata | null
  } | null> {
    const before = await this.driveStore.getVersionMetadata(remoteId)
    const content = await this.driveStore.loadContent(remoteId)
    const after = await this.driveStore.getVersionMetadata(remoteId)
    if (after?.md5Checksum !== undefined) {
      // When another tab saves between the first metadata read and the media
      // download, the downloaded bytes can already be the newer complete
      // revision. Accept that self-consistent snapshot instead of discarding
      // it solely because `before` is stale.
      if (md5(content) !== after.md5Checksum) return null
    } else if (!sameDriveVersion(before, after)) {
      return null
    }
    return { content, version: after }
  }

  /** Merge a raw .runme operation set with Drive using bounded client-side reconciliation. */
  private async syncOperationLogDrive(
    localUri: string,
    record: LocalFileRecord
  ): Promise<void> {
    if (!record.operationLogRef) {
      // Persist the seed before any upload, so a failed initial write does not
      // invent a second notebook identity on retry or lose its recovery state.
      let snapshot = null
      for (
        let attempt = 0;
        attempt < DRIVE_OPERATION_LOG_MERGE_ATTEMPTS;
        attempt += 1
      ) {
        snapshot = await this.loadConsistentDriveOperationLogSnapshot(
          record.remoteId
        )
        if (snapshot) break
      }
      if (!snapshot)
        throw new Error(
          `Drive operation log changed during ${DRIVE_OPERATION_LOG_MERGE_ATTEMPTS} merge attempts for ${localUri}`
        )
      const remote = parseOperationLog(
        snapshot.content || createInitialNotebookFile(record.name)
      )
      const stored = await this.operationLogStorage.initialize(
        localUri,
        serializeOperationLog(remote.header, remote.operations, {
          canonicalOrder: true,
        })
      )
      await this.updateFile(localUri, {
        doc: '',
        operationLogRef: stored.ref,
        md5Checksum: this.localWriteChecksum(stored),
      })
      record = { ...record, operationLogRef: stored.ref }
    }

    const recovery = new DriveRevisionRecovery(
      this.driveStore,
      record.remoteId,
      record.driveRecoveryCheckpoint,
      async (checkpoint) => {
        await this.updateFile(localUri, {
          driveRecoveryCheckpoint: checkpoint,
        })
      }
    )
    for (
      let attempt = 0;
      attempt <= DRIVE_OPERATION_LOG_MERGE_ATTEMPTS;
      attempt += 1
    ) {
      if (attempt > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(25 * 2 ** (attempt - 1), 200))
        )
      }
      if (!(await recovery.initialize())) continue
      const local = await this.operationLogStorage.read(record.operationLogRef!)
      const snapshot = await this.loadConsistentDriveOperationLogSnapshot(
        record.remoteId
      )
      if (!snapshot) continue
      const remoteContent = snapshot.content

      const localLog = parseOperationLog(local.document)
      // A zero-byte Drive file is an uninitialized upstream, not a malformed
      // operation log. Use the local header as its identity and force an
      // upload below. Non-empty malformed content remains a hard error.
      const remoteWasEmpty = remoteContent === ''
      const remoteLog: ParsedOperationLog = remoteWasEmpty
        ? { header: localLog.header, operations: [] }
        : parseOperationLog(remoteContent)
      if (remoteWasEmpty) {
        appLogger.info('Initializing zero-byte Drive operation log', {
          attrs: {
            scope: 'storage.drive.sync',
            code: 'DRIVE_OPERATION_LOG_INITIALIZE_EMPTY',
            localUri,
            remoteUri: record.remoteId,
            source: 'local-operation-log',
          },
        })
      }
      if (localLog.header.notebook_id !== remoteLog.header.notebook_id) {
        throw new Error(
          `Cannot merge different operation-log notebooks for ${localUri}`
        )
      }
      const history = await recovery.collect(snapshot)
      let formatVersion = Math.max(
        localLog.header.format_version,
        remoteLog.header.format_version
      )
      let mergedOperations = mergeOperationSets(
        localLog.operations,
        remoteLog.operations
      )
      for (const content of history.contents) {
        const historical = parseOperationLog(content)
        formatVersion = Math.max(
          formatVersion,
          historical.header.format_version
        )
        if (historical.header.notebook_id !== localLog.header.notebook_id) {
          throw new Error(
            `Cannot recover a different operation-log notebook for ${localUri}; local operations remain pending.`
          )
        }
        mergedOperations = mergeOperationSets(
          mergedOperations,
          historical.operations
        )
      }
      const localIds = new Set(
        localLog.operations.map((operation) => operation.op_id)
      )
      const remoteIds = new Set(
        remoteLog.operations.map((operation) => operation.op_id)
      )
      const missingLocally = mergedOperations.filter(
        (operation) => !localIds.has(operation.op_id)
      )
      let stored = local
      if (missingLocally.length > 0) {
        // Recovery can include V2 first-class records. Preserve their wire
        // shape rather than serializing the materializer's internal adapter.
        stored = await this.operationLogStorage.append(
          local.ref,
          `${missingLocally
            .map((operation) => encodeOperation(operation))
            .join('\n')}\n`,
          {
            prepareDocument:
              formatVersion === 2 ? upgradeOperationLogToV2 : undefined,
            validate: (document) => void parseOperationLog(document),
          }
        )
      } else if (localLog.header.format_version < formatVersion) {
        stored = await this.operationLogStorage.appendTransaction(
          local.ref,
          () => '',
          {
            prepareDocument: upgradeOperationLogToV2,
            validate: (document) => void parseOperationLog(document),
          }
        )
      }

      await recovery.acknowledge(
        history.revisions,
        snapshot.version!.headRevisionId!
      )

      // append() may include another local writer's edits that arrived after
      // our read. Do not acknowledge those bytes as synced without uploading
      // their operations; re-read the durable journal on the next pass.
      const mergedIds = new Set(
        mergedOperations.map((operation) => operation.op_id)
      )
      const persistedLog = parseOperationLog(stored.document)
      if (
        persistedLog.operations.some(
          (operation) => !mergedIds.has(operation.op_id)
        )
      )
        continue

      const mergedDocument = serializeOperationLog(
        persistedLog.header,
        mergedOperations,
        { canonicalOrder: true }
      )
      if (
        remoteWasEmpty ||
        remoteLog.header.format_version < persistedLog.header.format_version ||
        mergedOperations.some((operation) => !remoteIds.has(operation.op_id))
      ) {
        // Reserve the last pass for verification after the eighth upload.
        if (attempt === DRIVE_OPERATION_LOG_MERGE_ATTEMPTS) break
        const saved = await this.driveStore.saveContentAfterVersionCheck(
          record.remoteId,
          mergedDocument,
          RUNME_OPERATION_LOG_MIME_TYPE,
          {
            checksum: snapshot.version?.md5Checksum,
            revisionId: snapshot.version?.headRevisionId,
            version: snapshot.version?.version,
          }
        )
        if (!saved) continue
        await recovery.uploaded(saved)
        // Always inspect history after a write, even when head equals our
        // upload: another writer may have been overwritten in the read/write gap.
        continue
      }
      const finalMetadata = await this.driveStore.getVersionMetadata(
        record.remoteId
      )
      if (!sameDriveVersion(snapshot.version, finalMetadata)) continue
      const version = driveMetadataToUpstreamVersion(finalMetadata)
      if (this.ownedLogs) {
        const current = await this.ownedLogs.acknowledge(
          localUri,
          stored,
          record.remoteId,
          {
            lastUpstreamVersion: version,
            lastSynced: nowIsoString(),
            lastSyncError: undefined,
          }
        )
        if (!current) this.enqueueSync(localUri)
      } else {
        const latestLocal = await this.operationLogStorage.read(local.ref)
        await this.updateFile(localUri, {
          doc: '',
          operationLogRef: latestLocal.ref,
          md5Checksum: latestLocal.checksum,
          // For operation logs this is the local byte snapshot whose operation
          // set was uploaded. The upstream may use a different canonical record
          // order while representing the same set.
          lastRemoteChecksum: stored.checksum,
          lastUpstreamVersion: version,
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
        })
        if (latestLocal.checksum !== stored.checksum) {
          // An append landed while the remote save was in flight. Preserve its
          // pending status and schedule a follow-up sync instead of losing the
          // only enqueue to the in-flight promise.
          this.enqueueSync(localUri)
        }
      }
      return
    }

    throw new Error(
      `Drive operation log changed during ${DRIVE_OPERATION_LOG_MERGE_ATTEMPTS} merge attempts for ${localUri}`
    )
  }

  private async completePendingDriveCreate(
    localUri: string,
    record: LocalFileRecord
  ): Promise<void> {
    const parentRemoteUri = record.parentRemoteIdWhenCreated
    if (!parentRemoteUri) {
      throw new Error(`Missing pending Drive parent for ${localUri}`)
    }
    if (!isDriveUri(parentRemoteUri)) {
      throw new Error(
        `Pending upstream parent is not a Drive folder for ${localUri}: ${parentRemoteUri}`
      )
    }

    const createOperationId = record.driveCreateOperationId ?? uuidv4()
    if (!record.driveCreateOperationId) {
      await this.updateFile(localUri, {
        driveCreateOperationId: createOperationId,
      })
    }
    const existingFile = await this.driveStore.findByCreateOperation(
      parentRemoteUri,
      createOperationId
    )
    let newFile = existingFile
    const format = detectNotebookFileFormat(record.name)
    if (!newFile && format === 'runme-operation-log') {
      if (!record.operationLogRef) {
        throw new Error(`Operation-log reference missing for ${localUri}`)
      }
      const content = (
        await this.operationLogStorage.read(record.operationLogRef)
      ).document
      newFile = await this.driveStore.createContent(
        parentRemoteUri,
        record.name,
        content,
        RUNME_OPERATION_LOG_MIME_TYPE,
        { createOperationId }
      )
    } else if (!newFile && format === 'ipynb') {
      const shadow = record.ipynbPreservation
        ? await this.ipynbShadowStorage.read(record.ipynbPreservation.shadowRef)
        : createInitialNotebookFile(record.name)
      newFile = await this.driveStore.createContent(
        parentRemoteUri,
        record.name,
        shadow,
        IPYNB_MIME_TYPE,
        { createOperationId }
      )
    } else if (
      !newFile &&
      record.mimeType &&
      record.mimeType !== NOTEBOOK_MIME_TYPE
    ) {
      newFile = await this.driveStore.createContent(
        parentRemoteUri,
        record.name,
        record.doc ?? '',
        record.mimeType ?? 'application/octet-stream',
        { createOperationId }
      )
    } else if (!newFile) {
      newFile = await this.driveStore.create(parentRemoteUri, record.name, {
        createOperationId,
      })
    }
    let version: UpstreamVersion = {}
    try {
      version = driveMetadataToUpstreamVersion(
        await this.driveStore.getVersionMetadata(newFile.uri)
      )
    } catch (error) {
      appLogger.warn(
        'Failed to record version metadata for new Drive notebook',
        {
          attrs: {
            scope: 'storage.drive.sync',
            localUri,
            remoteUri: newFile.uri,
            error: String(error),
          },
        }
      )
    }
    const currentRecord = await this.getFileRecord(localUri)
    const localDoc = currentRecord?.doc ?? record.doc ?? ''
    const hasLocalContent = serializedNotebookHasUserContent(localDoc)

    await this.updateFile(localUri, {
      name: newFile.name ?? record.name,
      mimeType: newFile.mimeType ?? record.mimeType ?? NOTEBOOK_MIME_TYPE,
      remoteId: newFile.uri,
      parentRemoteIdWhenCreated: undefined,
      lastRemoteChecksum: version.checksum ?? '',
      lastUpstreamVersion: version,
      lastSynced: hasLocalContent ? '' : nowIsoString(),
      lastSyncError: undefined,
    })

    appLogger.info('Created pending Drive notebook upstream file', {
      attrs: {
        scope: 'storage.drive.sync',
        localUri,
        parentRemoteUri,
        remoteUri: newFile.uri,
        createOperationId,
        outcome: existingFile ? 'adopted' : 'created',
        upstreamChecksum: version.checksum,
        upstreamRevisionId: version.revisionId,
      },
    })

    if (this.canDispatchStorageEvents()) {
      this.dispatchStorageEvent(
        new CustomEvent('local-notebook-updated', {
          detail: {
            uri: localUri,
            name: newFile.name ?? record.name,
            remoteUri: newFile.uri,
          },
        })
      )
    }
  }

  private resolveSerializedNotebookStore(upstreamUri: string): {
    load(uri: string): Promise<parser_pb.Notebook>
    save(uri: string, notebook: parser_pb.Notebook): Promise<unknown>
    loadContent?(uri: string): Promise<string>
    saveContent?(uri: string, content: string): Promise<void>
  } | null {
    if (isFilesystemUri(upstreamUri)) {
      return this.filesystemStore
    }
    return null
  }

  /** Merge the browser OPFS log with a filesystem-backed .runme file. */
  private async syncOperationLogFilesystem(
    localUri: string,
    record: LocalFileRecord
  ): Promise<void> {
    const upstreamStore = this.resolveSerializedNotebookStore(record.remoteId)
    if (!upstreamStore?.loadContent || !upstreamStore.saveContent) {
      throw new Error('Filesystem store cannot synchronize raw .runme content')
    }
    if (!record.operationLogRef) {
      const upstreamDocument = await upstreamStore.loadContent(record.remoteId)
      parseOperationLog(upstreamDocument)
      const stored = await this.operationLogStorage.initialize(localUri, upstreamDocument)
      const baseline = {
        lastUpstreamVersion: { checksum: md5(upstreamDocument) },
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
      }
      if (this.ownedLogs) {
        const current = await this.ownedLogs.acknowledge(localUri, stored, record.remoteId, baseline)
        if (!current) this.enqueueSync(localUri)
      } else {
        await this.updateFile(localUri, {
          ...baseline,
          doc: '',
          operationLogRef: stored.ref,
          md5Checksum: stored.checksum,
          lastRemoteChecksum: stored.checksum,
        })
      }
      return
    }

    const local = await this.operationLogStorage.read(record.operationLogRef)
    const upstreamDocument = await upstreamStore.loadContent(record.remoteId)
    const localLog = parseOperationLog(local.document)
    const upstreamLog = parseOperationLog(upstreamDocument)
    if (localLog.header.notebook_id !== upstreamLog.header.notebook_id) {
      throw new Error(
        `Cannot merge different operation-log notebooks for ${localUri}`
      )
    }
    const mergedOperations = mergeOperationSets(
      localLog.operations,
      upstreamLog.operations
    )
    const localIds = new Set(
      localLog.operations.map((operation) => operation.op_id)
    )
    const upstreamIds = new Set(
      upstreamLog.operations.map((operation) => operation.op_id)
    )
    const missingLocally = mergedOperations.filter(
      (operation) => !localIds.has(operation.op_id)
    )
    const formatVersion = Math.max(
      localLog.header.format_version,
      upstreamLog.header.format_version
    )
    let stored = local
    if (missingLocally.length > 0) {
      stored = await this.operationLogStorage.append(
        local.ref,
        `${missingLocally
          .map((operation) => encodeOperation(operation))
          .join('\n')}\n`,
        {
          prepareDocument:
            formatVersion === 2 ? upgradeOperationLogToV2 : undefined,
          validate: (document) => void parseOperationLog(document),
        }
      )
    } else if (localLog.header.format_version < formatVersion) {
      stored = await this.operationLogStorage.appendTransaction(
        local.ref,
        () => '',
        {
          prepareDocument: upgradeOperationLogToV2,
          validate: (document) => void parseOperationLog(document),
        }
      )
    }
    // The locked upgrade/append may also observe another tab's edits. Upload
    // the exact durable snapshot we acknowledge, not the earlier operation set.
    const persistedLog = parseOperationLog(stored.document)
    const mergedDocument = serializeOperationLog(
      persistedLog.header,
      persistedLog.operations,
      { canonicalOrder: true }
    )
    if (
      upstreamLog.header.format_version < persistedLog.header.format_version ||
      persistedLog.operations.some(
        (operation) => !upstreamIds.has(operation.op_id)
      )
    ) {
      await upstreamStore.saveContent(record.remoteId, mergedDocument)
    }
    const checksum = md5(mergedDocument)
    if (this.ownedLogs) {
      const current = await this.ownedLogs.acknowledge(
        localUri,
        stored,
        record.remoteId,
        {
          lastUpstreamVersion: { checksum },
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
        }
      )
      if (!current) this.enqueueSync(localUri)
    } else {
      const latestLocal = await this.operationLogStorage.read(local.ref)
      await this.updateFile(localUri, {
        doc: '',
        operationLogRef: latestLocal.ref,
        md5Checksum: latestLocal.checksum,
        lastRemoteChecksum: stored.checksum,
        lastUpstreamVersion: { checksum },
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
      })
      if (latestLocal.checksum !== stored.checksum) {
        this.enqueueSync(localUri)
      }
    }
  }

  private async syncSerializedNotebookUpstream(
    localUri: string,
    record: LocalFileRecord
  ): Promise<void> {
    const upstreamUri = record.remoteId
    const upstreamStore = this.resolveSerializedNotebookStore(upstreamUri)
    if (!upstreamStore) {
      appLogger.warn(
        'Skipping notebook sync because upstream store is unavailable',
        {
          attrs: {
            scope: 'storage.local.sync',
            localUri,
            upstreamUri,
          },
        }
      )
      return
    }

    const localDoc = record.doc ?? ''
    const localChecksum = await this.getOrBackfillLocalChecksum(
      localUri,
      record
    )
    const lastRemoteChecksum = record.lastRemoteChecksum ?? ''
    const isIpynb = detectNotebookFileFormat(record.name) === 'ipynb'
    const readUpstream = async () => {
      if (isIpynb) {
        if (!upstreamStore.loadContent) {
          throw new Error('Filesystem store cannot read raw .ipynb content')
        }
        const content = await upstreamStore.loadContent(upstreamUri)
        return this.decodeUpstreamNotebook({
          localUri,
          record,
          content,
          upstreamFingerprint: md5(content),
        })
      }
      const notebook = await upstreamStore.load(upstreamUri)
      return { notebook, serialized: serializeNotebook(notebook) }
    }

    if (!localDoc) {
      const upstream = await readUpstream()
      const upstreamDoc = upstream.serialized
      await this.updateFile(localUri, {
        doc: upstreamDoc,
        md5Checksum: checksumForSerializedNotebook(upstreamDoc),
        lastRemoteChecksum: checksumForSerializedNotebook(upstreamDoc),
        lastUpstreamVersion: {
          checksum: checksumForSerializedNotebook(upstreamDoc),
        },
        lastSynced: nowIsoString(),
        lastSyncError: undefined,
        ipynbPreservation: upstream.ipynbPreservation,
      })
      await this.deleteReplacedIpynbShadow(
        record.ipynbPreservation,
        upstream.ipynbPreservation
      )
      return
    }

    const upstream = await readUpstream()
    const upstreamDoc = upstream.serialized
    const upstreamChecksum = checksumForSerializedNotebook(upstreamDoc)

    if (upstreamChecksum === localChecksum) {
      await this.updateFile(localUri, {
        lastRemoteChecksum: localChecksum, lastUpstreamVersion: { checksum: localChecksum },
        lastSynced: nowIsoString(), lastSyncError: undefined,
        ...(upstream.ipynbPreservation ? { ipynbPreservation: upstream.ipynbPreservation } : {}),
      })
      await this.deleteReplacedIpynbShadow(record.ipynbPreservation, upstream.ipynbPreservation)
      return
    }

    if (upstreamChecksum !== lastRemoteChecksum) {
      if (localChecksum === lastRemoteChecksum) {
        logRemoteOverwriteLocalDoc({
          localUri,
          remoteUri: upstreamUri,
          localChecksum,
          remoteChecksum: upstreamChecksum,
          reason: 'local-matches-previous-upstream-baseline',
          localDoc,
          remoteDoc: upstreamDoc,
        })
        await this.updateFile(localUri, {
          doc: upstreamDoc,
          md5Checksum: upstreamChecksum,
          lastRemoteChecksum: upstreamChecksum,
          lastUpstreamVersion: {
            checksum: upstreamChecksum,
          },
          lastSynced: nowIsoString(),
          lastSyncError: undefined,
          ipynbPreservation: upstream.ipynbPreservation,
        })
        await this.deleteReplacedIpynbShadow(
          record.ipynbPreservation,
          upstream.ipynbPreservation
        )
        return
      }

      appLogger.warn(
        'Refusing to overwrite changed local and upstream notebooks',
        {
          attrs: {
            scope: 'storage.local.sync',
            localUri,
            upstreamUri,
            localChecksum,
            upstreamChecksum,
            lastRemoteChecksum,
          },
        }
      )
      await this.deleteReplacedIpynbShadow(
        upstream.ipynbPreservation,
        record.ipynbPreservation
      )
      throw new Error('Both the browser copy and the filesystem notebook changed. Download the browser copy before resolving the conflict.')
    }

    const parseResult = parseSerializedNotebook(localDoc)
    if (!parseResult.ok) {
      appLogger.warn('Refusing to sync unparsable local notebook to upstream', {
        attrs: {
          scope: 'storage.local.sync',
          localUri,
          upstreamUri,
          error: String(parseResult.error),
        },
      })
      return
    }

    if (isIpynb) {
      if (!upstreamStore.saveContent) {
        throw new Error('Filesystem store cannot write raw .ipynb content')
      }
      const mergePreservation =
        upstream.ipynbPreservation ?? record.ipynbPreservation
      const shadowText = mergePreservation
        ? await this.ipynbShadowStorage.read(mergePreservation.shadowRef)
        : undefined
      const encoded = encodeIpynbNotebook(
        parseResult.notebook,
        shadowText,
        mergePreservation
      )
      await upstreamStore.saveContent(upstreamUri, encoded.text)
      const shadowRef = await this.ipynbShadowStorage.write(
        localUri,
        encoded.text
      )
      const preservation: IpynbPreservationState = {
        upstreamFingerprint: md5(encoded.text),
        baselineNotebookChecksum: localChecksum,
        shadowRef,
        ...encoded.state,
      }
      await this.updateFile(localUri, {
        ipynbPreservation: preservation,
      })
      await this.deleteReplacedIpynbShadow(
        record.ipynbPreservation,
        preservation
      )
      await this.deleteReplacedIpynbShadow(
        upstream.ipynbPreservation,
        preservation
      )
    } else {
      await upstreamStore.save(upstreamUri, parseResult.notebook)
    }
    await this.updateFile(localUri, {
      lastRemoteChecksum: localChecksum,
      lastUpstreamVersion: {
        checksum: localChecksum,
      },
      md5Checksum: localChecksum,
      lastSynced: nowIsoString(),
      lastSyncError: undefined,
    })
  }

  private async recordConflict(
    localUri: string,
    record: LocalFileRecord,
    upstreamVersion: UpstreamVersion,
    localChecksum: string
  ): Promise<void> {
    if (!record.remoteId) {
      throw new Error('Unable to resolve conflict without a remoteId')
    }
    if (!isDriveUri(record.remoteId)) {
      throw new Error(
        `Conflict recording is only supported for Drive-backed notebooks; got ${record.remoteId}`
      )
    }

    const upstream = await this.loadDriveNotebookDocument(
      localUri,
      record,
      upstreamVersion.checksum ?? ''
    )
    const upstreamDoc = upstream.serialized
    const upstreamChecksum =
      upstreamVersion.checksum || checksumForSerializedNotebook(upstreamDoc)
    const conflict = await this.createConflictState({
      localUri,
      upstreamDoc,
      upstreamChecksum,
      upstreamVersion,
      localChecksumAtDetection: localChecksum,
    })

    await this.updateFile(localUri, {
      conflict,
      lastSyncError: undefined,
    })

    appLogger.warn('Notebook sync conflict recorded', {
      attrs: {
        scope: 'storage.drive.sync',
        code: 'DRIVE_NOTEBOOK_CONFLICT_RECORDED',
        localUri,
        remoteUri: record.remoteId,
        lastRemoteChecksum: record.lastRemoteChecksum,
        localChecksum,
        upstreamChecksum,
        upstreamRevisionId: upstreamVersion.revisionId,
      },
    })
    this.notifySync(localUri)
  }

  private async createConflictState({
    localUri,
    upstreamDoc,
    upstreamChecksum,
    upstreamVersion,
    localChecksumAtDetection,
    detectedAt = nowIsoString(),
  }: {
    localUri: string
    upstreamDoc: string
    upstreamChecksum: string
    upstreamVersion?: UpstreamVersion
    localChecksumAtDetection: string
    detectedAt?: string
  }): Promise<NotebookConflictState> {
    const upstreamDocRef = await this.getConflictDocStorage().write(
      localUri,
      upstreamDoc
    )
    return {
      detectedAt,
      upstreamChecksum,
      upstreamVersion,
      upstreamDocRef,
      localChecksumAtDetection,
    }
  }

  private getConflictDocStorage(): ConflictDocStorage {
    return this.conflictDocStorage ?? createDefaultConflictDocStorage()
  }

  private getRevisionDocStorage(): RevisionDocStorage {
    return this.revisionDocStorage ?? createDefaultRevisionDocStorage()
  }

  private async deleteConflictDoc(
    conflict: NotebookConflictState | undefined
  ): Promise<void> {
    if (!conflict?.upstreamDocRef) {
      return
    }
    if (conflict.upstreamDocRef.path.startsWith('runme/file-payloads/')) return
    try {
      await this.getConflictDocStorage().delete(conflict.upstreamDocRef)
    } catch (error) {
      appLogger.warn('Failed to delete conflict document from OPFS', {
        attrs: {
          scope: 'storage.drive.sync',
          code: 'DRIVE_NOTEBOOK_CONFLICT_DOC_DELETE_FAILED',
          path: conflict.upstreamDocRef.path,
          error: String(error),
        },
      })
    }
  }

  private async findParentFolder(
    childUri: string
  ): Promise<LocalFolderRecord | null> {
    const folder = await this.folders
      .filter((folder) => folder.children.includes(childUri))
      .first()
    return folder ?? null
  }

  private async syncFolder(localUri: string, recursive = true): Promise<void> {
    const record = await this.folders.get(localUri)
    if (!record) {
      throw new Error(`Local folder not found for ${localUri}`)
    }

    if (!isDriveUri(record.remoteId) && !isFilesystemUri(record.remoteId)) {
      await this.folders.update(localUri, {
        lastSynced: nowIsoString(),
      })
      return
    }

    try {
      const metadata = await this.folderUpstream(record.remoteId).getMetadata(record.remoteId)
      if (metadata?.name && metadata.name !== record.name) {
        await this.folders.update(localUri, { name: metadata.name })
        record.name = metadata.name
      }
    } catch (error) {
      console.error(
        'Failed to fetch remote folder metadata for',
        record.remoteId,
        error
      )
    }

    await this.updateFolder(record.remoteId, record.name, { recursive })
    await this.folders.update(localUri, {
      lastSynced: nowIsoString(),
    })
  }
}

export default LocalNotebooks

function checksumForSerializedNotebook(serialized: string): string {
  return serialized ? md5(serialized) : ''
}

function serializeNotebook(notebook: parser_pb.Notebook): string {
  return toJsonString(
    parser_pb.NotebookSchema,
    notebook,
    NOTEBOOK_JSON_WRITE_OPTIONS
  )
}

function deserializeNotebook(json: string): parser_pb.Notebook {
  if (!json) {
    return create(parser_pb.NotebookSchema, { cells: [] })
  }
  const parsed = parseSerializedNotebook(json)
  if (parsed.ok) {
    return parsed.notebook
  }
  console.error(
    'Falling back to empty notebook due to parse failure',
    parsed.error
  )
  return create(parser_pb.NotebookSchema, { cells: [] })
}

function parseSerializedNotebook(
  json: string
): { ok: true; notebook: parser_pb.Notebook } | { ok: false; error: unknown } {
  try {
    return {
      ok: true,
      notebook: fromJsonString(parser_pb.NotebookSchema, json, {
        ignoreUnknownFields: true,
      }),
    }
  } catch (error) {
    return { ok: false, error }
  }
}

function serializedNotebookHasUserContent(json: string): boolean {
  if (!json) {
    return false
  }
  try {
    const notebook = fromJsonString(parser_pb.NotebookSchema, json, {
      ignoreUnknownFields: true,
    })
    return (
      notebook.cells.length > 0 ||
      Object.keys(notebook.metadata ?? {}).length > 0
    )
  } catch (error) {
    appLogger.warn('Preserving unparsable local notebook content', {
      attrs: {
        scope: 'storage.drive.sync',
        error: String(error),
      },
    })
    return true
  }
}

function driveMetadataToUpstreamVersion(
  metadata: DriveVersionMetadata | null
): UpstreamVersion {
  return {
    checksum: metadata?.md5Checksum,
    revisionId: metadata?.headRevisionId,
  }
}

/** Compare large inline strings directly, without creating serialized copies for CAS. */
function sameStoredRecord(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object')
    return false
  const a = left as Record<string, unknown>,
    b = right as Record<string, unknown>
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        sameStoredRecord(a[key], b[key])
    )
  )
}

function syncStateForRecord(
  record: LocalFileRecord,
  status: NotebookSyncStatus,
  fallbackError?: string
): NotebookSyncState {
  return {
    status,
    localUri: record.id,
    remoteId: record.remoteId,
    parentRemoteIdWhenCreated: record.parentRemoteIdWhenCreated,
    lastSynced: record.lastSynced || undefined,
    lastSyncAttemptedAt: record.lastSyncAttemptedAt,
    nextSyncAttemptAt: undefined,
    lastUpstreamVersion: record.lastUpstreamVersion,
    conflict: summarizeConflictForSync(record.conflict),
    lastError: record.lastSyncError || fallbackError,
  }
}

function summarizeConflictForSync(
  conflict: NotebookConflictState | undefined
): NotebookConflictSummary | undefined {
  if (!conflict) {
    return undefined
  }
  return {
    detectedAt: conflict.detectedAt,
    upstreamChecksum: conflict.upstreamChecksum,
    upstreamVersion: conflict.upstreamVersion,
    upstreamDocRef: conflict.upstreamDocRef,
    upstreamDocSizeBytes:
      conflict.upstreamDocRef?.sizeBytes ??
      (typeof conflict.upstreamDoc === 'string'
        ? new TextEncoder().encode(conflict.upstreamDoc).byteLength
        : undefined),
    localChecksumAtDetection: conflict.localChecksumAtDetection,
  }
}

function logRemoteOverwriteLocalDoc({
  localUri,
  remoteUri,
  localChecksum,
  remoteChecksum,
  previousUpstreamRevisionId,
  upstreamRevisionId,
  reason,
  localDoc,
  remoteDoc,
}: {
  localUri: string
  remoteUri: string
  localChecksum: string
  remoteChecksum: string
  previousUpstreamRevisionId?: string
  upstreamRevisionId?: string
  reason: string
  localDoc: string
  remoteDoc: string
}): void {
  if (localDoc === remoteDoc) {
    return
  }
  appLogger.warn('Overwriting local notebook content with upstream content', {
    attrs: {
      scope: 'storage.local.sync',
      localUri,
      remoteUri,
      localChecksum,
      remoteChecksum,
      previousUpstreamRevisionId,
      upstreamRevisionId,
      reason,
      localBytes: new TextEncoder().encode(localDoc).byteLength,
      remoteBytes: new TextEncoder().encode(remoteDoc).byteLength,
    },
  })
}

function nowIsoString(): string {
  return new Date().toISOString()
}

function canDispatchWindowEvents(): boolean {
  return (
    typeof window !== 'undefined' && typeof window.dispatchEvent === 'function'
  )
}

function needsSync(lastSynced: string | undefined, maxAgeMs: number): boolean {
  if (!lastSynced) {
    return true
  }
  const parsed = Date.parse(lastSynced)
  if (Number.isNaN(parsed)) {
    return true
  }
  return Date.now() - parsed > maxAgeMs
}

function isDriveUri(uri: string | undefined): boolean {
  return isDriveItemUri(uri)
}

function isLocalFileUpstream(
  upstreamUri: string | undefined,
  localUri?: string
): boolean {
  if (!upstreamUri) {
    return false
  }
  if (localUri && upstreamUri === localUri) {
    return true
  }
  return upstreamUri.startsWith('local://file/')
}

function publicRemoteUri(record: {
  id: string
  remoteId: string
}): string | undefined {
  return isLocalFileUpstream(record.remoteId, record.id)
    ? undefined
    : record.remoteId || undefined
}

/** Return whether a newly added Drive mirror is still safe to initialize. */
function isUninitializedDriveMirror(record: LocalFileRecord): boolean {
  return (
    record.doc === '' &&
    !record.contentRef &&
    record.lastSynced === '' &&
    !record.lastRemoteChecksum &&
    !record.conflict
  )
}

function resolveDocumentMimeType(
  name: string | undefined,
  mimeType: string | undefined
): string | undefined {
  if (isExcalidrawFileName(name)) {
    return EXCALIDRAW_MIME_TYPE
  }
  if (detectNotebookFileFormat(name ?? '') === 'ipynb') {
    return IPYNB_MIME_TYPE
  }
  if (detectNotebookFileFormat(name ?? '') === 'runme-json') {
    return NOTEBOOK_MIME_TYPE
  }
  if (detectNotebookFileFormat(name ?? '') === 'runme-operation-log') {
    return RUNME_OPERATION_LOG_MIME_TYPE
  }
  const trimmedMimeType = mimeType?.trim()
  if (trimmedMimeType) {
    return trimmedMimeType
  }
  return undefined
}

function isFilesystemUri(uri: string | undefined): boolean {
  return uri?.startsWith('fs://') ?? false
}
