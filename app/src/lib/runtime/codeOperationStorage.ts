import Dexie, { type Table } from 'dexie'

import { registerReleaseDatabase } from '../../releases/databases'
import { boundedTransaction } from '../boundedStorage'
import type {
  ExecuteCodeOperationRecord,
  ExecuteCodeOutputEvent,
} from './codeOperationTypes'

// The page size also limits the number of tiny events in a single write.
export const OUTPUT_PAGE_EVENTS = 128

export interface CodeOperationStorageLike {
  checkHistory(signal: AbortSignal): Promise<void>
  /** Return a prior reservation, or null once the new row has committed. */
  reserve(
    record: ExecuteCodeOperationRecord,
    signal: AbortSignal
  ): Promise<ExecuteCodeOperationRecord | null>
  getOperation(operationId: string): Promise<ExecuteCodeOperationRecord | null>
  putOperation(
    record: ExecuteCodeOperationRecord,
    signal: AbortSignal
  ): Promise<void>
  appendOutputEvents(
    events: ExecuteCodeOutputEvent[],
    signal: AbortSignal
  ): Promise<void>
  getOutputEvents(
    operationId: string,
    afterSequence: number
  ): Promise<ExecuteCodeOutputEvent[]>
}

// This metadata row has no sessionId or key, so old releases cannot enumerate
// it via their session indexes. No version upgrade competes with running tabs.
const HISTORY_ID = 'runme/code-operations/history/v1'
type History = { id: typeof HISTORY_ID; generation: string }
type OperationRow = ExecuteCodeOperationRecord | History

class CodeOperationDatabase extends Dexie {
  declare operations: Table<OperationRow, string>
  declare outputEvents: Table<ExecuteCodeOutputEvent, [string, number]>

  constructor() {
    super('runme-code-operations')
    this.version(1).stores({
      operations:
        '&id, sessionId, status, updatedAt, expiresAt, [sessionId+idempotencyKey]',
      outputEvents: '[operationId+sequence], operationId, createdAt',
    })
  }
}

/** Fail closed if a previously observed database has been replaced. An intact
 * legacy database has no marker yet. A read-only check never creates one. */
class CodeOperationStorage implements CodeOperationStorageLike {
  private connection?: CodeOperationDatabase
  private generation?: string

  constructor() {
    registerReleaseDatabase(this)
  }

  close(): void {
    const db = this.connection
    this.connection = undefined
    if (db?.isOpen()) db.close()
  }

  /** A stalled open leaves Dexie waiting on the same promise indefinitely.
   * Abandon that handle on timeout. Close the browser connection if it ever
   * arrives, without closing a newer attempt or aborting unrelated writes. */
  private async transaction<T>(
    mode: 'r' | 'rw',
    table: 'operations' | 'outputEvents',
    stage: string,
    work: (db: CodeOperationDatabase) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (!this.connection) {
      const db = new CodeOperationDatabase()
      db.on('ready', () => {
        if (this.connection !== db) db.close()
      })
      this.connection = db
    }
    const db = this.connection
    try {
      return await boundedTransaction(
        db,
        mode,
        [table],
        stage,
        () => work(db),
        signal
      )
    } catch (error) {
      if (db === this.connection && !db.isOpen()) this.close()
      throw error
    }
  }

  private async readGeneration(
    db: CodeOperationDatabase
  ): Promise<string | undefined> {
    const row = await db.operations.get(HISTORY_ID)
    const expected = localStorage.getItem(HISTORY_ID)
    const generation = row && 'generation' in row ? row.generation : undefined
    if (
      (row && !generation) ||
      (expected !== null && generation !== expected) ||
      (this.generation && generation !== this.generation)
    ) {
      throw new DOMException(
        'The saved operation history changed.',
        'InvalidStateError'
      )
    }
    return generation
  }

  async checkHistory(signal: AbortSignal): Promise<void> {
    await this.transaction(
      'r',
      'operations',
      'check-history',
      async (db) => {
        await this.readGeneration(db)
      },
      signal
    )
  }

  async reserve(
    record: ExecuteCodeOperationRecord,
    signal: AbortSignal
  ): Promise<ExecuteCodeOperationRecord | null> {
    const { generation, existing } = await this.transaction(
      'rw',
      'operations',
      'reserve',
      async (db) => {
        if (!record.idempotencyKey) {
          await db.operations.add(record)
          return { generation: undefined, existing: null }
        }

        let generation = await this.readGeneration(db)
        if (!generation) {
          generation = crypto.randomUUID()
          await db.operations.add({ id: HISTORY_ID, generation })
        }
        // All claimants read and add in the same serialized transaction.
        // An index lookup alone followed by a separate put would race.
        const row = await db.operations
          .where('[sessionId+idempotencyKey]')
          .equals([record.sessionId, record.idempotencyKey])
          .first()
        if (row) {
          if (!('sessionId' in row)) throw new Error('Invalid operation record')
          return { generation, existing: row }
        }
        await db.operations.add(record)
        return { generation, existing: null }
      },
      signal
    )
    signal.throwIfAborted()
    if (generation) {
      // Mirror *after* commit so an aborted first reservation cannot leave a
      // dangling marker. If this fails no new code may run. A retry can read
      // the original reservation and establish the mirror without replaying.
      this.generation = generation
      const expected = localStorage.getItem(HISTORY_ID)
      if (expected === null) localStorage.setItem(HISTORY_ID, generation)
      else if (expected !== generation) {
        throw new DOMException(
          'The saved operation history changed.',
          'InvalidStateError'
        )
      }
    }
    return existing
  }

  async getOperation(
    operationId: string
  ): Promise<ExecuteCodeOperationRecord | null> {
    return this.transaction('r', 'operations', 'get-operation', async (db) => {
      const row = await db.operations.get(operationId)
      return row && 'sessionId' in row ? row : null
    })
  }

  async putOperation(
    record: ExecuteCodeOperationRecord,
    signal: AbortSignal
  ): Promise<void> {
    await this.transaction(
      'rw',
      'operations',
      'put-operation',
      async (db) => {
        // A status update must never re-create a reservation in an empty store.
        const saved = await db.operations.get(record.id)
        if (
          !saved ||
          !('sessionId' in saved) ||
          saved.sessionId !== record.sessionId ||
          saved.idempotencyKey !== record.idempotencyKey ||
          saved.codeHash !== record.codeHash
        ) {
          throw new Error('The saved operation is missing or changed.')
        }
        await db.operations.put(record)
      },
      signal
    )
  }

  async appendOutputEvents(
    events: ExecuteCodeOutputEvent[],
    signal: AbortSignal
  ): Promise<void> {
    await this.transaction(
      'rw',
      'outputEvents',
      'append-output',
      async (db) => {
        await db.outputEvents.bulkPut(events)
      },
      signal
    )
  }

  /** The extra row is a lookahead to report hasMore without a count query. */
  async getOutputEvents(
    operationId: string,
    afterSequence: number
  ): Promise<ExecuteCodeOutputEvent[]> {
    return this.transaction('r', 'outputEvents', 'read-output', async (db) =>
      db.outputEvents
        .where('[operationId+sequence]')
        .between(
          [operationId, afterSequence],
          [operationId, Infinity],
          false,
          true
        )
        .limit(OUTPUT_PAGE_EVENTS + 1)
        .toArray()
    )
  }
}

export const codeOperationStorage: CodeOperationStorageLike =
  new CodeOperationStorage()
