import {
  assertReleaseWritable,
  registerUpgradeBlocker,
} from '../../releases/runtime'
import { STORAGE_WAIT_MS, boundedStorage } from '../boundedStorage'
import { appLogger } from '../logging/runtime'
import { getClaimedSessionId, hasSessionLock } from '../tabIdentity'
import type {
  CodeModeExecutionHooks,
  CodeModeExecutor,
} from './codeModeExecutor'
import {
  type CodeOperationStorageLike,
  OUTPUT_PAGE_EVENTS,
  codeOperationStorage,
} from './codeOperationStorage'
import {
  type CancelExecuteCodeOperationInput,
  DEFAULT_EXECUTE_CODE_MAX_RUNTIME_MS,
  DEFAULT_EXECUTE_CODE_OUTPUT_BYTES,
  DEFAULT_EXECUTE_CODE_POLL_BYTES,
  DEFAULT_EXECUTE_CODE_RESULT_TTL_MS,
  DEFAULT_EXECUTE_CODE_WAIT_TIMEOUT_MS,
  type ExecuteCodeOperation,
  type ExecuteCodeOperationRecord,
  type ExecuteCodeOutputEvent,
  type ExecuteCodeOutputPage,
  type GetExecuteCodeOperationInput,
  MAX_EXECUTE_CODE_MAX_RUNTIME_MS,
  MAX_EXECUTE_CODE_POLL_WAIT_MS,
  MAX_EXECUTE_CODE_WAIT_TIMEOUT_MS,
  MIN_EXECUTE_CODE_POLL_BYTES,
  type StartExecuteCodeOperationInput,
  isExecuteCodeOperationTerminal,
} from './codeOperationTypes'

const OUTPUT_EVENT_CHUNK_BYTES = MIN_EXECUTE_CODE_POLL_BYTES
const DEFAULT_POLL_AFTER_MS = 1_000
const CANCEL_GRACE_MS = 1_000

export type OperationHistoryIssue = {
  stage: 'session-claim' | 'history' | 'reserve'
  errorName: string
}

type SettledCallback = (operation: ExecuteCodeOperation) => void

type StartOptions = StartExecuteCodeOperationInput & {
  hooks?: CodeModeExecutionHooks
  onSettled?: SettledCallback
  onAccepted?: (operationId: string) => void
}

type LiveOperation = {
  abortController: AbortController
  completion: Promise<void>
  resolveCompletion: () => void
  version: number
  waiters: Set<() => void>
  persistChain: Promise<void>
  pendingOutput?: ExecuteCodeOutputEvent[]
  outputDeadline?: number
  hooks?: CodeModeExecutionHooks
  onSettled?: SettledCallback
  cancelRequested: boolean
}

type RegistryOptions = {
  executor: CodeModeExecutor
  storage?: CodeOperationStorageLike
  getSessionId?: () => Promise<string>
  ownsSession?: () => boolean
  now?: () => Date
  createId?: () => string
  maxOutputBytes?: number
  resultTtlMs?: number
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)))
}

function normalizeIdempotencyKey(
  value: string | undefined
): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed.slice(0, 128) : undefined
}

async function hashString(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('')
  }
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function createOperationId(): string {
  const id =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `exec_${id}`
}

async function completesWithin(
  completion: Promise<void>,
  delayMs: number
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      completion.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), delayMs)
      }),
    ])
  } finally {
    if (timer) {
      clearTimeout(timer)
    }
  }
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    String(error).toLowerCase().includes('cancel')
  )
}

function isRuntimeTimeout(error: unknown): boolean {
  return String(error).includes('timed out after')
}

function retainUtf8Output(
  value: string,
  maxBytes: number
): {
  chunks: Array<{ text: string; bytes: number }>
  totalBytes: number
  retainedBytes: number
} {
  const encoder = new TextEncoder()
  const totalBytes = encoder.encode(value).length
  if (maxBytes <= 0 || totalBytes === 0) {
    return { chunks: [], totalBytes, retainedBytes: 0 }
  }

  const chunks: Array<{ text: string; bytes: number }> = []
  let current = ''
  let currentBytes = 0
  let retainedBytes = 0
  for (const character of value) {
    const characterBytes = encoder.encode(character).length
    if (retainedBytes + characterBytes > maxBytes) {
      break
    }
    if (
      currentBytes > 0 &&
      currentBytes + characterBytes > OUTPUT_EVENT_CHUNK_BYTES
    ) {
      chunks.push({ text: current, bytes: currentBytes })
      current = ''
      currentBytes = 0
    }
    current += character
    currentBytes += characterBytes
    retainedBytes += characterBytes
  }
  if (current) {
    chunks.push({ text: current, bytes: currentBytes })
  }
  return { chunks, totalBytes, retainedBytes }
}

export class CodeOperationRegistry {
  private readonly executor: CodeModeExecutor
  private readonly storage: CodeOperationStorageLike
  private readonly getSessionId: () => Promise<string>
  private readonly now: () => Date
  private readonly createId: () => string
  private readonly maxOutputBytes: number
  private readonly resultTtlMs: number
  private readonly records = new Map<string, ExecuteCodeOperationRecord>()
  private readonly outputEvents = new Map<string, ExecuteCodeOutputEvent[]>()
  private readonly live = new Map<string, LiveOperation>()
  private readonly byKey = new Map<string, string>()
  private readonly memoryOnly = new Set<string>()
  private readonly ownsSession: () => boolean
  private sessionId?: string
  private claim?: Promise<string>
  private issue: OperationHistoryIssue | null = null
  private readonly historyListeners = new Set<() => void>()

  constructor(options: RegistryOptions) {
    this.executor = options.executor
    this.storage = options.storage ?? codeOperationStorage
    this.getSessionId = options.getSessionId ?? getClaimedSessionId
    this.ownsSession = options.ownsSession ?? hasSessionLock
    this.now = options.now ?? (() => new Date())
    this.createId = options.createId ?? createOperationId
    this.maxOutputBytes =
      options.maxOutputBytes ?? DEFAULT_EXECUTE_CODE_OUTPUT_BYTES
    this.resultTtlMs = options.resultTtlMs ?? DEFAULT_EXECUTE_CODE_RESULT_TTL_MS
  }

  /** Drain accepted background work before desktop shutdown saves notebooks.
   * The caller must first stop accepting new tool calls. Completion includes
   * the final operation persistence and onSettled notification.
   */
  async waitForIdle(): Promise<void> {
    await Promise.all(
      [...this.live.values()].map((operation) => operation.completion)
    )
  }

  readonly subscribeHistory = (listener: () => void) => {
    this.historyListeners.add(listener)
    return () => {
      this.historyListeners.delete(listener)
    }
  }

  readonly getHistoryIssue = () => this.issue

  /** A successful read cannot clear a write failure. Only a new durable
   * reservation proves that the registry can accept new keyed work again. */
  readonly checkHistory = async (): Promise<boolean> => {
    let stage: OperationHistoryIssue['stage'] = 'session-claim'
    try {
      await this.claimSession()
      stage = 'history'
      await this.storageCall('check-history', (signal) =>
        this.storage.checkHistory(signal)
      )
      this.assertOwner()
      if (this.issue?.stage !== 'reserve') this.setIssue(null)
      return true
    } catch (error) {
      this.reportFailure(stage, error)
      return false
    }
  }

  async start(input: StartOptions): Promise<ExecuteCodeOperation> {
    assertReleaseWritable()
    const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey)
    let sessionId: string | undefined
    try {
      sessionId = await this.claimSession()
    } catch (error) {
      if (idempotencyKey) {
        this.reportFailure('session-claim', error)
        throw this.unavailable('session-claim')
      }
    }
    assertReleaseWritable()
    const code =
      typeof input.code === 'string' ? input.code : String(input.code)
    const waitTimeoutMs = clampInteger(
      input.timeoutMs,
      DEFAULT_EXECUTE_CODE_WAIT_TIMEOUT_MS,
      1_000,
      MAX_EXECUTE_CODE_WAIT_TIMEOUT_MS
    )
    const maxRuntimeMs = clampInteger(
      input.maxRuntimeMs,
      DEFAULT_EXECUTE_CODE_MAX_RUNTIME_MS,
      1_000,
      MAX_EXECUTE_CODE_MAX_RUNTIME_MS
    )
    const timeoutBehavior =
      input.timeoutBehavior === 'cancel' ? 'cancel' : 'continue'
    const codeHash = await hashString(JSON.stringify({ code, maxRuntimeMs }))

    if (idempotencyKey) {
      if (!this.ownsSession()) {
        this.reportFailure(
          'session-claim',
          new DOMException('Lost session ownership.', 'InvalidStateError')
        )
        throw this.unavailable('session-claim')
      }
      const known = this.byKey.get(idempotencyKey)
      if (known) return this.reuse(this.records.get(known)!, codeHash)
    }

    const createdAt = this.now().toISOString()
    const operationId = this.createId()
    const record: ExecuteCodeOperationRecord = {
      id: operationId,
      // Temporary operations never access a durable session, even after the
      // original claim recovers. Their local control handles remain usable.
      sessionId: sessionId ?? 'temporary',
      status: 'queued',
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(
        this.now().getTime() + this.resultTtlMs
      ).toISOString(),
      codeHash,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      timeoutBehavior,
      waitTimeoutMs,
      maxRuntimeMs,
      outputSequence: 0,
      retainedOutputBytes: 0,
      droppedOutputBytes: 0,
      outputTruncated: false,
    }
    if (sessionId) {
      let existing: ExecuteCodeOperationRecord | null = null
      try {
        this.assertOwner()
        const started = performance.now()
        existing = await this.storageCall('reserve', (signal) =>
          this.storage.reserve(record, signal)
        )
        // A blocked event loop may deliver a commit before a due timer.
        if (performance.now() - started >= STORAGE_WAIT_MS) {
          throw new DOMException('Late reservation.', 'TimeoutError')
        }
        this.assertOwner()
        if (
          existing &&
          (existing.sessionId !== sessionId ||
            existing.idempotencyKey !== idempotencyKey)
        ) {
          throw new DOMException('Unexpected reservation.', 'InvalidStateError')
        }
        if (idempotencyKey && (!existing || this.issue?.stage !== 'reserve'))
          this.setIssue(null)
      } catch (error) {
        if (idempotencyKey) {
          this.reportFailure('reserve', error)
          throw this.unavailable('reserve')
        }
        this.memoryOnly.add(operationId)
      }
      if (existing) {
        // A racing caller may already have advanced the operation in memory.
        return this.reuse(this.records.get(existing.id) ?? existing, codeHash)
      }
    } else {
      this.memoryOnly.add(operationId)
    }

    // Publish the ID only after a confirmed commit. An uncertain write cannot
    // poison the in-memory key cache or authorize a late execution.
    assertReleaseWritable()
    this.records.set(operationId, record)
    if (idempotencyKey) this.byKey.set(idempotencyKey, operationId)
    this.outputEvents.set(operationId, [])
    let resolveCompletion = () => {}
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve
    })
    const live: LiveOperation = {
      abortController: new AbortController(),
      completion,
      resolveCompletion,
      version: 0,
      waiters: new Set(),
      persistChain: Promise.resolve(),
      hooks: input.hooks,
      onSettled: input.onSettled,
      cancelRequested: false,
    }
    this.live.set(operationId, live)
    // A synchronous cancellation from onAccepted must see the control handle.
    try {
      input.onAccepted?.(operationId)
    } catch (error) {
      appLogger.error('ExecuteCode acceptance callback failed', {
        attrs: {
          scope: 'webmcp.execute_code.operation',
          operationId,
          error: String(error),
        },
      })
    }

    void this.run(record, code, live)

    const completed = await completesWithin(completion, waitTimeoutMs)
    const latest = await this.requireOperation(operationId)
    if (completed || isExecuteCodeOperationTerminal(latest.status)) {
      return this.snapshot(latest, { waitExpired: false })
    }

    if (timeoutBehavior === 'cancel') {
      return this.cancel({ operationId })
    }

    return this.snapshot(latest, { waitExpired: true })
  }

  async get(
    input: GetExecuteCodeOperationInput
  ): Promise<ExecuteCodeOperation> {
    const operationId = String(input.operationId ?? '').trim()
    const afterSequence = clampInteger(
      input.afterSequence,
      0,
      0,
      Number.MAX_SAFE_INTEGER
    )
    const waitMs = clampInteger(
      input.waitMs,
      0,
      0,
      MAX_EXECUTE_CODE_POLL_WAIT_MS
    )
    let record = await this.requireOperation(operationId)

    if (
      waitMs > 0 &&
      !isExecuteCodeOperationTerminal(record.status) &&
      record.outputSequence <= afterSequence
    ) {
      await this.waitForChange(operationId, waitMs)
      record = await this.requireOperation(operationId)
    }

    return this.snapshot(record, {
      waitExpired: false,
      afterSequence,
      maxBytes: input.maxBytes,
    })
  }

  async cancel(
    input: CancelExecuteCodeOperationInput
  ): Promise<ExecuteCodeOperation> {
    const operationId = String(input.operationId ?? '').trim()
    let record = await this.requireOperation(operationId)
    if (isExecuteCodeOperationTerminal(record.status)) {
      return this.snapshot(record, {
        waitExpired: false,
        afterSequence: input.afterSequence,
        maxBytes: input.maxBytes,
      })
    }

    const live = this.live.get(operationId)
    if (!live) {
      // Completion may have won between the lookup and this cancellation.
      return this.snapshot(await this.requireOperation(operationId), {
        waitExpired: false,
        afterSequence: input.afterSequence,
        maxBytes: input.maxBytes,
      })
    }

    live.cancelRequested = true
    // Deliver cancellation before waiting for optional persistence. Otherwise a
    // stalled running-state write can finish and start the snippet first.
    live.abortController.abort(new DOMException('Cancelled', 'AbortError'))
    await this.updateRecord(operationId, { status: 'cancel_requested' })
    await completesWithin(live.completion, CANCEL_GRACE_MS)
    record = await this.requireOperation(operationId)
    return this.snapshot(record, {
      waitExpired: false,
      afterSequence: input.afterSequence,
      maxBytes: input.maxBytes,
    })
  }

  private async run(
    record: ExecuteCodeOperationRecord,
    code: string,
    live: LiveOperation
  ): Promise<void> {
    const operationId = record.id
    const releaseBlocker = registerUpgradeBlocker(
      () => 'Wait for running code operations before upgrading',
      true
    )
    try {
      assertReleaseWritable()
      await this.updateRecord(operationId, {
        status: 'running',
        startedAt: this.now().toISOString(),
      })
      live.abortController.signal.throwIfAborted()
      // A pagehide can relinquish ownership during the running-state write.
      // Keep the committed reservation, but never launch after losing its lock.
      if (record.idempotencyKey && !this.ownsSession()) {
        this.reportFailure(
          'session-claim',
          new DOMException('Lost session ownership.', 'InvalidStateError')
        )
        await this.updateRecord(operationId, {
          status: 'interrupted',
          completedAt: this.now().toISOString(),
          error: {
            code: 'IDEMPOTENCY_UNAVAILABLE',
            message:
              'Runme lost session ownership before execution. Check the saved request before retrying.',
          },
        })
        return
      }
      const result = await this.executor.execute({
        code,
        source: 'webmcp',
        timeoutMs: record.maxRuntimeMs,
        signal: live.abortController.signal,
        hooks: {
          onStdout: (chunk) => {
            this.appendOutput(operationId, 'stdout', chunk)
            live.hooks?.onStdout?.(chunk)
          },
          onStderr: (chunk) => {
            this.appendOutput(operationId, 'stderr', chunk)
            live.hooks?.onStderr?.(chunk)
          },
        },
      })
      const completedAt = this.now().toISOString()
      if (live.cancelRequested || live.abortController.signal.aborted) {
        await this.updateRecord(operationId, {
          status: 'cancelled',
          exitCode: 1,
          completedAt,
          error: {
            code: 'EXECUTION_CANCELLED',
            message: 'ExecuteCode was cancelled.',
            downstreamMayContinue: true,
          },
        })
        return
      }
      await this.updateRecord(operationId, {
        status: result.exitCode === 0 ? 'succeeded' : 'failed',
        exitCode: result.exitCode,
        completedAt,
        ...(result.exitCode === 0
          ? { error: undefined }
          : {
              error: {
                code: 'EXECUTION_FAILED',
                message: `ExecuteCode exited with code ${result.exitCode}.`,
              },
            }),
      })
    } catch (error) {
      const completedAt = this.now().toISOString()
      const cancelled = live.cancelRequested || isAbortError(error)
      await this.updateRecord(operationId, {
        status: cancelled ? 'cancelled' : 'failed',
        exitCode: 1,
        completedAt,
        error: cancelled
          ? {
              code: 'EXECUTION_CANCELLED',
              message: 'ExecuteCode was cancelled.',
              downstreamMayContinue: true,
            }
          : {
              code: isRuntimeTimeout(error)
                ? 'MAX_RUNTIME_EXCEEDED'
                : 'EXECUTION_FAILED',
              message: error instanceof Error ? error.message : String(error),
              ...(isRuntimeTimeout(error)
                ? { downstreamMayContinue: true }
                : {}),
            },
      })
    } finally {
      await live.persistChain
      const finalRecord = this.records.get(operationId)
      if (finalRecord) {
        try {
          live.onSettled?.(
            await this.snapshot(finalRecord, { waitExpired: false })
          )
        } catch (error) {
          appLogger.error('ExecuteCode settlement callback failed', {
            attrs: {
              scope: 'webmcp.execute_code.operation',
              operationId,
              error: String(error),
            },
          })
        }
      }
      live.resolveCompletion()
      this.notify(operationId)
      releaseBlocker()
      this.live.delete(operationId)
    }
  }

  private appendOutput(
    operationId: string,
    stream: ExecuteCodeOutputEvent['stream'],
    chunk: string
  ): void {
    if (!chunk) {
      return
    }
    const record = this.records.get(operationId)
    const live = this.live.get(operationId)
    if (!record || !live) {
      return
    }

    const remaining = Math.max(
      0,
      this.maxOutputBytes - record.retainedOutputBytes
    )
    const retained = retainUtf8Output(chunk, remaining)
    for (const part of retained.chunks) {
      const sequence = record.outputSequence + 1
      record.outputSequence = sequence
      const event: ExecuteCodeOutputEvent = {
        operationId,
        sequence,
        stream,
        text: part.text,
        createdAt: this.now().toISOString(),
      }
      record.retainedOutputBytes += part.bytes
      const events = this.outputEvents.get(operationId) ?? []
      events.push(event)
      this.outputEvents.set(operationId, events)
      if (
        !this.memoryOnly.has(operationId) &&
        !record.outputPersistenceFailed
      ) {
        this.queueOutput(live, event)
      }
    }
    const dropped = retained.totalBytes - retained.retainedBytes
    if (dropped > 0) {
      record.droppedOutputBytes += dropped
      record.outputTruncated = true
      if (retained.chunks.length === 0) {
        record.outputSequence += 1
      }
    }
    record.updatedAt = this.now().toISOString()
    // Counters are saved with the next status transition. Streaming text
    // should contend only with other output, never with a reservation.
    this.records.set(operationId, { ...record })
    this.notify(operationId)
  }

  private async snapshot(
    record: ExecuteCodeOperationRecord,
    options: {
      waitExpired: boolean
      afterSequence?: number
      maxBytes?: number
    }
  ): Promise<ExecuteCodeOperation> {
    const output = await this.outputPage(
      record,
      clampInteger(options.afterSequence, 0, 0, Number.MAX_SAFE_INTEGER),
      clampInteger(
        options.maxBytes,
        DEFAULT_EXECUTE_CODE_POLL_BYTES,
        MIN_EXECUTE_CODE_POLL_BYTES,
        this.maxOutputBytes
      )
    )
    return {
      operationId: record.id,
      persistence:
        this.memoryOnly.has(record.id) || record.outputPersistenceFailed
          ? 'memory'
          : 'indexeddb',
      status: record.status,
      createdAt: record.createdAt,
      ...(record.startedAt ? { startedAt: record.startedAt } : {}),
      ...(record.completedAt ? { completedAt: record.completedAt } : {}),
      expiresAt: record.expiresAt,
      waitExpired: options.waitExpired,
      ...(typeof record.exitCode === 'number'
        ? { exitCode: record.exitCode }
        : {}),
      ...(record.error ? { error: record.error } : {}),
      output,
      ...(!isExecuteCodeOperationTerminal(record.status)
        ? { pollAfterMs: DEFAULT_POLL_AFTER_MS }
        : {}),
    }
  }

  private async outputPage(
    record: ExecuteCodeOperationRecord,
    afterSequence: number,
    maxBytes: number
  ): Promise<ExecuteCodeOutputPage> {
    const events = this.outputEvents.get(record.id)
    let available: ExecuteCodeOutputEvent[]
    if (events) {
      // Truncation can leave gaps in sequence numbers. Seek to the requested
      // page without walking every preceding event on each poll.
      let lo = 0
      let hi = events.length
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (events[mid].sequence <= afterSequence) lo = mid + 1
        else hi = mid
      }
      available = events.slice(lo, lo + OUTPUT_PAGE_EVENTS + 1)
    } else if (
      record.outputSequence <= afterSequence &&
      record.status !== 'interrupted'
    ) {
      available = []
    } else {
      this.assertOwner()
      try {
        available = await this.storageCall('read-output', () =>
          this.storage.getOutputEvents(record.id, afterSequence)
        )
      } catch {
        this.assertOwner()
        // The reservation and result are still known. Keep this cursor
        // retryable without resubmitting the operation or skipping output.
        return {
          events: [],
          nextSequence: afterSequence,
          latestSequence: Math.max(record.outputSequence, afterSequence),
          hasMore: false,
          unavailable: true,
          truncated: true,
          droppedBytes: record.droppedOutputBytes,
        }
      }
      this.assertOwner()
    }
    const selected: ExecuteCodeOutputEvent[] = []
    let selectedBytes = 0
    for (const event of available) {
      if (selected.length === OUTPUT_PAGE_EVENTS) break
      const eventBytes = new TextEncoder().encode(event.text).length
      if (selected.length > 0 && selectedBytes + eventBytes > maxBytes) {
        break
      }
      selected.push(event)
      selectedBytes += eventBytes
    }
    // An interrupted command may have persisted output since its last
    // lifecycle update. Never rewind a poll cursor to those stale counters.
    const lastKnown =
      record.status === 'interrupted'
        ? Math.max(afterSequence, record.outputSequence)
        : record.outputSequence
    const nextSequence = selected.at(-1)?.sequence ?? lastKnown
    return {
      events: selected,
      nextSequence,
      latestSequence: Math.max(
        nextSequence,
        record.outputSequence,
        available.at(-1)?.sequence ?? 0
      ),
      hasMore: selected.length < available.length,
      truncated:
        record.outputTruncated || (!events && !!record.outputPersistenceFailed),
      droppedBytes: record.droppedOutputBytes,
    }
  }

  private storageCall<T>(
    stage: string,
    task: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    return boundedStorage(`execute-code.${stage}`, task)
  }

  private setIssue(issue: OperationHistoryIssue | null): void {
    if (
      this.issue?.stage === issue?.stage &&
      this.issue?.errorName === issue?.errorName
    )
      return
    if (!issue) {
      appLogger.info('ExecuteCode operation history recovered', {
        attrs: {
          scope: 'webmcp.execute_code.operation',
          stage: this.issue?.stage,
        },
      })
    }
    this.issue = issue
    this.historyListeners.forEach((listener) => listener())
  }

  private reportFailure(
    stage: OperationHistoryIssue['stage'],
    error: unknown
  ): void {
    if (this.issue?.stage === 'reserve' && stage !== 'reserve') return
    this.setIssue({
      stage,
      errorName:
        error instanceof DOMException || error instanceof Error
          ? error.name
          : 'Error',
    })
  }

  private unavailable(stage: OperationHistoryIssue['stage']): Error {
    return new Error(
      `IDEMPOTENCY_UNAVAILABLE: Saved operations cannot be checked or reserved (${stage}). Execution was not started. A previous attempt may have run. Retry only with the same key.`
    )
  }

  private assertOwner(): void {
    if (!this.ownsSession())
      throw new DOMException('Lost session ownership.', 'InvalidStateError')
  }

  /** Share an in-flight claim, but do not cache failures or temporary IDs. */
  private async claimSession(): Promise<string> {
    if (!this.sessionId) {
      this.claim ??= this.storageCall('session-claim', () =>
        this.getSessionId()
      ).finally(() => {
        this.claim = undefined
      })
      const id = await this.claim
      if (!id)
        throw new DOMException('Missing session identity.', 'InvalidStateError')
      this.assertOwner()
      this.sessionId = id
    }
    this.assertOwner()
    return this.sessionId
  }

  /** Derive status for just this operation. An old or uncertain reservation
   * never becomes an unused key, even when its result expires. Do not rewrite
   * another execution's status just because this registry lacks its handle. */
  private project(
    record: ExecuteCodeOperationRecord
  ): ExecuteCodeOperationRecord {
    if (this.live.has(record.id)) return record
    const now = this.now().toISOString()
    if (!isExecuteCodeOperationTerminal(record.status)) {
      return {
        ...record,
        status: 'interrupted',
        error: {
          code: 'PAGE_RELOADED',
          message: 'The original ExecuteCode control handle is unavailable.',
          downstreamMayContinue: true,
        },
      }
    }
    return record.expiresAt <= now ? { ...record, status: 'expired' } : record
  }

  private reuse(
    record: ExecuteCodeOperationRecord,
    codeHash: string
  ): Promise<ExecuteCodeOperation> {
    if (record.codeHash !== codeHash) {
      throw new Error(
        'IDEMPOTENCY_CONFLICT: This key was already used for different ExecuteCode input.'
      )
    }
    return this.snapshot(this.project(record), { waitExpired: false })
  }

  private async requireOperation(
    operationId: string
  ): Promise<ExecuteCodeOperationRecord> {
    if (!operationId) throw new Error('operationId is required.')
    const local = this.records.get(operationId)
    if (local) return this.project(local)
    const sessionId = await this.claimSession()
    const record = await this.storageCall('get-operation', () =>
      this.storage.getOperation(operationId)
    )
    this.assertOwner()
    if (!record || record.sessionId !== sessionId) {
      throw new Error(`ExecuteCode operation not found: ${operationId}`)
    }
    return this.project(record)
  }

  private async updateRecord(
    operationId: string,
    patch: Partial<ExecuteCodeOperationRecord>
  ): Promise<ExecuteCodeOperationRecord> {
    const existing = this.records.get(operationId)
    if (!existing) {
      throw new Error(`ExecuteCode operation not found: ${operationId}`)
    }
    const next: ExecuteCodeOperationRecord = {
      ...existing,
      ...patch,
      updatedAt: this.now().toISOString(),
    }
    this.records.set(operationId, next)
    const live = this.live.get(operationId)
    if (live && !this.memoryOnly.has(operationId)) {
      // Once execution stops, bound the total time draining pending output.
      // Otherwise each batch could consume the entire deadline independently.
      if (next.status !== 'running') {
        live.outputDeadline ??= performance.now() + STORAGE_WAIT_MS
      }
      live.persistChain = live.persistChain.then(async () => {
        if (this.memoryOnly.has(operationId)) return
        try {
          this.assertOwner()
          await this.storageCall('put-operation', (signal) =>
            this.storage.putOperation({ ...next }, signal)
          )
        } catch {
          this.memoryOnly.add(operationId)
        }
      })
      await live.persistChain
    }
    this.notify(operationId)
    return next
  }

  /** Coalesce a burst into bounded transactions. A lost output batch affects
   * only this operation, and never authorizes replay of its reservation. */
  private queueOutput(
    live: LiveOperation,
    event: ExecuteCodeOutputEvent
  ): void {
    if (!live.pendingOutput) {
      const batch: ExecuteCodeOutputEvent[] = []
      live.pendingOutput = batch
      live.persistChain = live.persistChain.then(async () => {
        if (live.pendingOutput === batch) live.pendingOutput = undefined
        const record = this.records.get(event.operationId)!
        if (this.memoryOnly.has(record.id) || record.outputPersistenceFailed)
          return
        try {
          this.assertOwner()
          const remaining =
            live.outputDeadline === undefined
              ? STORAGE_WAIT_MS
              : live.outputDeadline - performance.now()
          if (remaining <= 0)
            throw new DOMException('Output drain timed out.', 'TimeoutError')
          await boundedStorage(
            'execute-code.persist-output',
            (signal) => this.storage.appendOutputEvents(batch, signal),
            undefined,
            remaining
          )
        } catch {
          this.records.get(event.operationId)!.outputPersistenceFailed = true
        }
      })
    }
    live.pendingOutput.push(event)
    if (live.pendingOutput.length >= OUTPUT_PAGE_EVENTS)
      live.pendingOutput = undefined
  }

  private notify(operationId: string): void {
    const live = this.live.get(operationId)
    if (!live) {
      return
    }
    live.version += 1
    for (const waiter of live.waiters) {
      waiter()
    }
    live.waiters.clear()
  }

  private async waitForChange(
    operationId: string,
    waitMs: number
  ): Promise<void> {
    const live = this.live.get(operationId)
    if (!live) {
      return
    }
    const version = live.version
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        live.waiters.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, waitMs)
      live.waiters.add(finish)
      if (live.version !== version) {
        finish()
      }
    })
  }
}

export function createCodeOperationRegistry(
  options: RegistryOptions
): CodeOperationRegistry {
  return new CodeOperationRegistry(options)
}
