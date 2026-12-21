// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CodeModeExecutor } from './codeModeExecutor'
import {
  type CodeOperationRegistry,
  createCodeOperationRegistry,
} from './codeOperationRegistry'
import {
  type CodeOperationStorageLike,
  OUTPUT_PAGE_EVENTS,
} from './codeOperationStorage'
import type {
  ExecuteCodeOperationRecord,
  ExecuteCodeOutputEvent,
} from './codeOperationTypes'

class MemoryCodeOperationStorage implements CodeOperationStorageLike {
  readonly operations = new Map<string, ExecuteCodeOperationRecord>()
  readonly outputEvents = new Map<string, ExecuteCodeOutputEvent[]>()

  async checkHistory(): Promise<void> {}

  async getOperation(
    operationId: string
  ): Promise<ExecuteCodeOperationRecord | null> {
    return this.operations.get(operationId) ?? null
  }

  async reserve(
    record: ExecuteCodeOperationRecord
  ): Promise<ExecuteCodeOperationRecord | null> {
    if (record.idempotencyKey) {
      for (const operation of this.operations.values()) {
        if (
          operation.sessionId === record.sessionId &&
          operation.idempotencyKey === record.idempotencyKey
        )
          return structuredClone(operation)
      }
    }
    this.operations.set(record.id, structuredClone(record))
    return null
  }

  async putOperation(record: ExecuteCodeOperationRecord): Promise<void> {
    this.operations.set(record.id, structuredClone(record))
  }

  async appendOutputEvents(batch: ExecuteCodeOutputEvent[]): Promise<void> {
    const { operationId } = batch[0]
    const events = this.outputEvents.get(operationId) ?? []
    events.push(...structuredClone(batch))
    this.outputEvents.set(operationId, events)
  }

  async getOutputEvents(
    operationId: string,
    afterSequence: number
  ): Promise<ExecuteCodeOutputEvent[]> {
    const events = this.outputEvents.get(operationId) ?? []
    return structuredClone(
      events
        .filter((e) => e.sequence > afterSequence)
        .slice(0, OUTPUT_PAGE_EVENTS + 1)
    )
  }
}

function createRegistry(
  executor: CodeModeExecutor,
  options: {
    storage?: MemoryCodeOperationStorage
    maxOutputBytes?: number
  } = {}
): {
  registry: CodeOperationRegistry
  storage: MemoryCodeOperationStorage
} {
  const storage = options.storage ?? new MemoryCodeOperationStorage()
  return {
    registry: createCodeOperationRegistry({
      executor,
      storage,
      getSessionId: async () => 'test-session',
      ownsSession: () => true,
      createId: () => 'exec-test',
      maxOutputBytes: options.maxOutputBytes,
    }),
    storage,
  }
}

describe('CodeOperationRegistry', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns a Runme-assigned operation id for fast successful work', async () => {
    const executor: CodeModeExecutor = {
      execute: vi.fn(async ({ hooks }) => {
        hooks?.onStdout?.('done\n')
        return { output: 'done\n', exitCode: 0 }
      }),
    }
    const { registry, storage } = createRegistry(executor)

    const result = await registry.start({ code: "console.log('done')" })

    expect(result).toMatchObject({
      operationId: 'exec-test',
      status: 'succeeded',
      waitExpired: false,
      exitCode: 0,
    })
    expect(result.output.events).toEqual([
      expect.objectContaining({
        sequence: 1,
        stream: 'stdout',
        text: 'done\n',
      }),
    ])
    expect(storage.operations.get('exec-test')?.status).toBe('succeeded')

    const { registry: reloadedRegistry } = createRegistry(executor, { storage })
    const reloaded = await reloadedRegistry.get({
      operationId: 'exec-test',
    })
    expect(reloaded.status).toBe('succeeded')
    expect(reloaded.output.events[0]?.text).toBe('done\n')
  })

  it('returns running after the wait budget and lets callers poll to completion', async () => {
    vi.useFakeTimers()
    let finish!: (value: { output: string; exitCode: number }) => void
    const executor: CodeModeExecutor = {
      execute: vi.fn(
        ({ hooks }) =>
          new Promise<{ output: string; exitCode: number }>((resolve) => {
            finish = resolve
            hooks?.onStdout?.('started\n')
          })
      ),
    }
    const { registry } = createRegistry(executor)

    const startPromise = registry.start({
      code: 'await slowWork()',
      timeoutMs: 1_000,
    })
    await vi.waitFor(() => {
      expect(executor.execute).toHaveBeenCalledTimes(1)
    })
    await vi.advanceTimersByTimeAsync(1_000)
    const started = await startPromise

    expect(started).toMatchObject({
      operationId: 'exec-test',
      status: 'running',
      waitExpired: true,
      pollAfterMs: 1_000,
    })
    expect(started.output.events[0]?.text).toBe('started\n')

    const drained = vi.fn()
    const shutdown = registry.waitForIdle().then(drained)
    await vi.advanceTimersByTimeAsync(0)
    expect(drained).not.toHaveBeenCalled()
    finish({ output: 'started\n', exitCode: 0 })
    await vi.advanceTimersByTimeAsync(0)
    await shutdown
    expect(drained).toHaveBeenCalledTimes(1)
    const completed = await registry.get({
      operationId: 'exec-test',
      afterSequence: started.output.nextSequence,
    })
    expect(completed.status).toBe('succeeded')
    expect(completed.output.events).toEqual([])
  })

  it('cancels on wait expiry when timeoutBehavior is cancel', async () => {
    vi.useFakeTimers()
    const executor: CodeModeExecutor = {
      execute: vi.fn(
        ({ signal }) =>
          new Promise<{ output: string; exitCode: number }>((resolve) => {
            signal?.addEventListener(
              'abort',
              () => resolve({ output: '', exitCode: 1 }),
              { once: true }
            )
          })
      ),
    }
    const { registry } = createRegistry(executor)

    const startPromise = registry.start({
      code: 'await slowWork()',
      timeoutMs: 1_000,
      timeoutBehavior: 'cancel',
    })
    await vi.waitFor(() => {
      expect(executor.execute).toHaveBeenCalledTimes(1)
    })
    await vi.advanceTimersByTimeAsync(1_000)
    const result = await startPromise

    expect(result).toMatchObject({
      operationId: 'exec-test',
      status: 'cancelled',
      error: {
        code: 'EXECUTION_CANCELLED',
        downstreamMayContinue: true,
      },
    })
  })

  it('deduplicates retries by idempotency key and rejects conflicting input', async () => {
    let finish!: (value: { output: string; exitCode: number }) => void
    const executor: CodeModeExecutor = {
      execute: vi.fn(
        () =>
          new Promise<{ output: string; exitCode: number }>((resolve) => {
            finish = resolve
          })
      ),
    }
    const { registry } = createRegistry(executor)
    const onAccepted = vi.fn()

    const firstPromise = registry.start({
      code: 'await deploy()',
      idempotencyKey: 'deploy-42',
      onAccepted,
    })
    await vi.waitFor(() => {
      expect(executor.execute).toHaveBeenCalledTimes(1)
    })
    const retry = await registry.start({
      code: 'await deploy()',
      idempotencyKey: 'deploy-42',
      onAccepted,
    })

    expect(retry).toMatchObject({
      operationId: 'exec-test',
      status: 'running',
    })
    expect(executor.execute).toHaveBeenCalledTimes(1)
    expect(onAccepted).toHaveBeenCalledTimes(1)
    finish({ output: '', exitCode: 0 })
    const first = await firstPromise
    expect(first.operationId).toBe(retry.operationId)
    await expect(
      registry.start({
        code: 'await deployAgain()',
        idempotencyKey: 'deploy-42',
      })
    ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
  })

  it('bounds retained output and reports dropped bytes', async () => {
    const executor: CodeModeExecutor = {
      execute: vi.fn(async ({ hooks }) => {
        hooks?.onStdout?.('abcd🙂')
        return { output: 'abcd🙂', exitCode: 0 }
      }),
    }
    const { registry } = createRegistry(executor, { maxOutputBytes: 5 })

    const result = await registry.start({ code: "console.log('abcd🙂')" })

    expect(result.output.events.map((event) => event.text).join('')).toBe(
      'abcd'
    )
    expect(result.output).toMatchObject({
      truncated: true,
      droppedBytes: 4,
    })
  })

  it('paginates output within the advertised minimum page size', async () => {
    const executor: CodeModeExecutor = {
      execute: vi.fn(async ({ hooks }) => {
        hooks?.onStdout?.('x'.repeat(20 * 1024))
        return { output: '', exitCode: 0 }
      }),
    }
    const { registry } = createRegistry(executor, {
      maxOutputBytes: 64 * 1024,
    })

    const started = await registry.start({ code: "console.log('x')" })
    const firstPage = await registry.get({
      operationId: started.operationId,
      maxBytes: 16 * 1024,
    })

    expect(
      firstPage.output.events.reduce(
        (bytes, event) => bytes + new TextEncoder().encode(event.text).length,
        0
      )
    ).toBeLessThanOrEqual(16 * 1024)
    expect(firstPage.output.hasMore).toBe(true)
  })

  it('reports the hard runtime limit separately from the initial wait budget', async () => {
    const executor: CodeModeExecutor = {
      execute: vi.fn(async () => {
        throw new Error('ExecuteCode timed out after 1000ms')
      }),
    }
    const { registry } = createRegistry(executor)

    const result = await registry.start({
      code: 'await neverFinishes()',
      maxRuntimeMs: 1_000,
    })

    expect(result).toMatchObject({
      status: 'failed',
      error: {
        code: 'MAX_RUNTIME_EXCEEDED',
        downstreamMayContinue: true,
      },
    })
  })
})

it.each(['reserve', 'putOperation', 'appendOutputEvents'] as const)(
  'returns output with an operation ID when %s stalls',
  async (method) => {
    vi.useFakeTimers()
    const storage = new MemoryCodeOperationStorage()
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    vi.spyOn(storage, method).mockImplementation(() => {
      markStarted()
      return new Promise<never>(() => {})
    })
    const executor: CodeModeExecutor = {
      execute: vi.fn(async ({ hooks }) => {
        hooks?.onStdout?.('health-check\n')
        return { output: 'health-check\n', exitCode: 0 }
      }),
    }
    const { registry } = createRegistry(executor, { storage })
    try {
      const pending = registry.start({
        code: "console.log('health-check')",
        timeoutMs: 1000,
        maxRuntimeMs: 2000,
      })
      await started
      await vi.advanceTimersByTimeAsync(5000)
      const initial = await pending
      const result = await registry.get({ operationId: initial.operationId })
      expect(result.status).toBe('succeeded')
      expect(result.persistence).toBe('memory')
      expect(registry.getHistoryIssue()).toBeNull()
      expect(result.output.events[0]?.text).toBe('health-check\n')
      expect(executor.execute).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  }
)

it('does not execute a keyed request if saved deduplication records are unavailable', async () => {
  const storage = new MemoryCodeOperationStorage()
  vi.spyOn(storage, 'reserve').mockRejectedValue(new Error('unavailable'))
  const executor = { execute: vi.fn() }
  const { registry } = createRegistry(executor, { storage })
  await expect(
    registry.start({
      code: 'createSomething()',
      idempotencyKey: 'existing-key',
    })
  ).rejects.toThrow('IDEMPOTENCY_UNAVAILABLE')
  expect(executor.execute).not.toHaveBeenCalled()
})

it('retries a failed reservation in the same page without using a phantom cache entry', async () => {
  const storage = new MemoryCodeOperationStorage()
  const reserve = vi
    .spyOn(storage, 'reserve')
    .mockRejectedValueOnce(new Error('unavailable'))
  const executor = { execute: vi.fn(async () => ({ output: '', exitCode: 0 })) }
  const { registry } = createRegistry(executor, { storage })
  const changed = vi.fn()
  const unsubscribe = registry.subscribeHistory(changed)
  const request = {
    code: 'createSomething()',
    idempotencyKey: 'new-key',
    onAccepted: vi.fn(),
  }
  await expect(registry.start(request)).rejects.toThrow(
    'IDEMPOTENCY_UNAVAILABLE'
  )
  expect(executor.execute).not.toHaveBeenCalled()
  expect(request.onAccepted).not.toHaveBeenCalled()
  expect(registry.getHistoryIssue()?.stage).toBe('reserve')
  expect(await registry.checkHistory()).toBe(true)
  expect(registry.getHistoryIssue()?.stage).toBe('reserve')
  expect(reserve).toHaveBeenCalledTimes(1)
  expect(executor.execute).not.toHaveBeenCalled()
  expect((await registry.start(request)).status).toBe('succeeded')
  expect(reserve).toHaveBeenCalledTimes(2)
  expect(request.onAccepted).toHaveBeenCalledTimes(1)
  expect(executor.execute).toHaveBeenCalledTimes(1)
  expect(registry.getHistoryIssue()).toBeNull()
  expect(changed).toHaveBeenCalledTimes(2)
  unsubscribe()
})

it('runs without durable storage when acquiring the session identity stalls', async () => {
  vi.useFakeTimers()
  const storage = new MemoryCodeOperationStorage()
  const reserve = vi.spyOn(storage, 'reserve')
  const executor = { execute: vi.fn(async () => ({ output: '', exitCode: 0 })) }
  const registry = createCodeOperationRegistry({
    executor,
    storage,
    getSessionId: () => new Promise(() => {}),
  })
  try {
    const pending = registry.start({ code: '1' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(await pending).toMatchObject({
      status: 'succeeded',
      persistence: 'memory',
    })
    expect(reserve).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('does not execute after cancellation while saving the running state', async () => {
  vi.useFakeTimers()
  const storage = new MemoryCodeOperationStorage()
  const original = storage.putOperation.bind(storage)
  let markRunning!: () => void
  const running = new Promise<void>((resolve) => {
    markRunning = resolve
  })
  vi.spyOn(storage, 'putOperation').mockImplementation((record) =>
    record.status === 'running'
      ? new Promise(() => {
          markRunning()
        })
      : original(record)
  )
  const executor = { execute: vi.fn() }
  const { registry } = createRegistry(executor, { storage })
  try {
    const pending = registry.start({
      code: 'createSomething()',
      timeoutMs: 1000,
      timeoutBehavior: 'cancel',
    })
    await running
    await vi.advanceTimersByTimeAsync(3000)
    expect((await pending).status).toBe('cancelled')
    expect(executor.execute).not.toHaveBeenCalled()
    await registry.waitForIdle()
  } finally {
    vi.useRealTimers()
  }
})

describe('operation history recovery', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function scenario() {
    const storage = new MemoryCodeOperationStorage()
    const execute = vi.fn(async () => ({ output: '', exitCode: 0 }))
    const getSessionId = vi.fn(async () => 'test-session')
    const ownsSession = vi.fn(() => true)
    const options = {
      storage,
      executor: { execute },
      getSessionId,
      ownsSession,
    }
    const registry = createCodeOperationRegistry(options)
    const request = {
      code: 'edit()',
      idempotencyKey: 'one',
      onAccepted: vi.fn(),
    }
    return {
      storage,
      execute,
      getSessionId,
      ownsSession,
      options,
      registry,
      request,
    }
  }

  it('accepts only one of ten simultaneous requests and rejects a conflicting retry', async () => {
    const { options, request, execute } = scenario()
    const registries = [
      createCodeOperationRegistry(options),
      createCodeOperationRegistry(options),
    ]
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => registries[i % 2].start(request))
    )
    expect(new Set(results.map((r) => r.operationId)).size).toBe(1)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(request.onAccepted).toHaveBeenCalledTimes(1)
    await expect(
      createCodeOperationRegistry(options).start({
        ...request,
        maxRuntimeMs: 2000,
      })
    ).rejects.toThrow('IDEMPOTENCY_CONFLICT')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('allows cancellation from the acceptance callback before execution starts', async () => {
    const { registry, request, execute } = scenario()
    let cancellation: ReturnType<typeof registry.cancel> | undefined
    const result = await registry.start({
      ...request,
      onAccepted: (operationId) => {
        cancellation = registry.cancel({ operationId })
      },
    })
    expect(result.status).toBe('cancelled')
    expect((await cancellation)?.status).toBe('cancelled')
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps temporary calls local and retries the session claim on demand', async () => {
    const { getSessionId, storage, request, registry, execute } = scenario()
    getSessionId.mockRejectedValueOnce(new Error('unavailable'))
    const temporary = await registry.start({ code: '1' })
    expect(temporary.persistence).toBe('memory')
    expect(storage.operations.size).toBe(0)
    expect(registry.getHistoryIssue()).toBeNull()
    expect(await registry.checkHistory()).toBe(true)
    expect(registry.getHistoryIssue()).toBeNull()
    expect(getSessionId).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(1)
    const result = await registry.start(request)
    expect(result.persistence).toBe('indexeddb')
    expect(storage.operations.size).toBe(1)
    expect(
      await registry.get({ operationId: temporary.operationId })
    ).toMatchObject({ persistence: 'memory' })
  })

  it('refuses access without session ownership, including a lost claim during a commit', async () => {
    const { registry, storage, request, ownsSession, execute } = scenario()
    const reserve = vi.spyOn(storage, 'reserve')
    ownsSession.mockReturnValue(false)
    await expect(registry.start(request)).rejects.toThrow(
      'IDEMPOTENCY_UNAVAILABLE'
    )
    expect(reserve).not.toHaveBeenCalled()
    ownsSession.mockReturnValue(true)
    reserve.mockImplementationOnce(async () => {
      ownsSession.mockReturnValue(false)
      return null
    })
    await expect(registry.start(request)).rejects.toThrow(
      'IDEMPOTENCY_UNAVAILABLE'
    )
    expect(request.onAccepted).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not start code after losing ownership during the running-state write', async () => {
    const { registry, storage, request, ownsSession, execute } = scenario()
    const put = storage.putOperation.bind(storage)
    vi.spyOn(storage, 'putOperation').mockImplementation(async (record) => {
      await put(record)
      if (record.status === 'running') ownsSession.mockReturnValue(false)
    })
    const result = await registry.start(request)
    expect(result.status).toBe('interrupted')
    expect(result.error?.code).toBe('IDEMPOTENCY_UNAVAILABLE')
    expect(execute).not.toHaveBeenCalled()
    expect(storage.operations.has(result.operationId)).toBe(true)
  })

  it('does not rewind a poll cursor when a crash leaves old output counters', async () => {
    const { registry, storage, request, options } = scenario()
    const { operationId } = await registry.start(request)
    storage.operations.set(operationId, {
      ...storage.operations.get(operationId)!,
      status: 'running',
      outputSequence: 0,
    })
    storage.outputEvents.set(operationId, [
      {
        operationId,
        stream: 'stdout',
        text: 'before reload',
        sequence: 1,
        createdAt: new Date().toISOString(),
      },
    ])
    const restored = createCodeOperationRegistry(options)
    expect(
      (await restored.get({ operationId })).output.events[0]?.sequence
    ).toBe(1)
    const poll = await restored.get({ operationId, afterSequence: 1 })
    expect(poll.output).toMatchObject({
      nextSequence: 1,
      latestSequence: 1,
      events: [],
    })
  })

  it.each([true, false])(
    'ignores late completion and consults history again (committed=%s)',
    async (committed) => {
      vi.useFakeTimers()
      const { registry, storage, request, execute } = scenario()
      let resolve!: () => void
      let saved!: ExecuteCodeOperationRecord
      const reserve = vi
        .spyOn(storage, 'reserve')
        .mockImplementationOnce((record) => {
          saved = structuredClone(record)
          return new Promise<null>((done) => {
            resolve = () => done(null)
          })
        })
      const attempted = expect(registry.start(request)).rejects.toThrow(
        'IDEMPOTENCY_UNAVAILABLE'
      )
      await vi.waitFor(() => expect(reserve).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(1501)
      await attempted
      if (committed) storage.operations.set(saved.id, saved)
      resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(execute).not.toHaveBeenCalled()
      expect(request.onAccepted).not.toHaveBeenCalled()
      const retry = await registry.start(request)
      expect(reserve).toHaveBeenCalledTimes(2)
      expect(retry.status).toBe(committed ? 'interrupted' : 'succeeded')
      expect(execute).toHaveBeenCalledTimes(committed ? 0 : 1)
      if (committed) expect(retry.operationId).toBe(saved.id)
    }
  )

  it('derives interrupted and expired records only when requested and never reuses an old key', async () => {
    const { registry, request, storage, options, execute } = scenario()
    const { operationId } = await registry.start(request)
    const saved = storage.operations.get(operationId)!
    const put = vi.spyOn(storage, 'putOperation')
    storage.operations.set(operationId, { ...saved, status: 'running' })
    const reloaded = createCodeOperationRegistry(options)
    expect(await reloaded.get({ operationId })).toMatchObject({
      status: 'interrupted',
      error: { downstreamMayContinue: true },
    })
    expect(await reloaded.start(request)).toMatchObject({
      operationId,
      status: 'interrupted',
    })
    storage.operations.set(operationId, {
      ...saved,
      expiresAt: '2000-01-01T00:00:00.000Z',
    })
    expect(await reloaded.get({ operationId })).toMatchObject({
      status: 'expired',
    })
    expect(await reloaded.start(request)).toMatchObject({
      operationId,
      status: 'expired',
    })
    expect(put).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('does not return an operation from a stale session', async () => {
    const { options, registry, storage, request, ownsSession } = scenario()
    const { operationId } = await registry.start(request)
    const restored = createCodeOperationRegistry(options)
    const get = storage.getOperation.bind(storage)
    vi.spyOn(storage, 'getOperation').mockImplementation(async (id) => {
      const record = await get(id)
      ownsSession.mockReturnValue(false)
      return record
    })
    await expect(restored.get({ operationId })).rejects.toThrow(
      'Lost session ownership'
    )
    await expect(restored.cancel({ operationId })).rejects.toThrow(
      'Lost session ownership'
    )
    await expect(registry.start(request)).rejects.toThrow(
      'IDEMPOTENCY_UNAVAILABLE'
    )
  })

  it('preserves the known result and cursor when a stored output page is temporarily unreadable', async () => {
    const { options, storage, request } = scenario()
    const execute = vi.fn<CodeModeExecutor['execute']>(async ({ hooks }) => {
      hooks?.onStdout?.('message')
      return { output: '', exitCode: 0 }
    })
    const { operationId } = await createCodeOperationRegistry({
      ...options,
      executor: { execute },
    }).start(request)
    vi.spyOn(storage, 'getOutputEvents').mockRejectedValueOnce(
      new Error('unavailable')
    )
    const restored = createCodeOperationRegistry({
      ...options,
      executor: { execute },
    })
    const retry = await restored.start(request)
    expect(retry).toMatchObject({
      operationId,
      status: 'succeeded',
      output: { nextSequence: 0, unavailable: true },
    })
    const poll = await restored.get({
      operationId,
      afterSequence: retry.output.nextSequence,
    })
    expect(poll.output.events[0].text).toBe('message')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('checks history without reserving or executing anything', async () => {
    const { registry, storage, execute } = scenario()
    vi.spyOn(storage, 'checkHistory').mockRejectedValueOnce(
      new DOMException('history changed', 'InvalidStateError')
    )
    const reserve = vi.spyOn(storage, 'reserve')
    expect(await registry.checkHistory()).toBe(false)
    expect(registry.getHistoryIssue()).toEqual({
      stage: 'history',
      errorName: 'InvalidStateError',
    })
    expect(await registry.checkHistory()).toBe(true)
    expect(registry.getHistoryIssue()).toBeNull()
    expect(reserve).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('bounds output batches and seeks directly into the stored page on reload', async () => {
    const { options, storage, request } = scenario()
    const append = vi.spyOn(storage, 'appendOutputEvents')
    const put = vi.spyOn(storage, 'putOperation')
    const read = vi.spyOn(storage, 'getOutputEvents')
    const registry = createCodeOperationRegistry({
      ...options,
      executor: {
        execute: async ({ hooks }) => {
          for (let i = 0; i < 1024; i++) hooks?.onStdout?.('x')
          return { output: '', exitCode: 0 }
        },
      },
    })
    const result = await registry.start(request)
    expect(append).toHaveBeenCalledTimes(1024 / OUTPUT_PAGE_EVENTS)
    expect(put).toHaveBeenCalledTimes(2)
    expect(result.output.events).toHaveLength(OUTPUT_PAGE_EVENTS)
    expect(result.output.hasMore).toBe(true)
    const query = { operationId: result.operationId, afterSequence: 1020 }
    const live = await registry.get(query)
    expect(read).not.toHaveBeenCalled()
    const stored = await createCodeOperationRegistry(options).get(query)
    expect(read).toHaveBeenCalledWith(result.operationId, 1020)
    expect(stored.output).toEqual(live.output)
    expect(stored.output.events.map((e) => e.sequence)).toEqual([
      1021, 1022, 1023, 1024,
    ])
    expect(stored.output.hasMore).toBe(false)
  })

  it('bounds the cumulative drain when each small output batch is individually slow', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
    })
    const { options, storage, request } = scenario()
    const append = vi
      .spyOn(storage, 'appendOutputEvents')
      .mockImplementation(
        () => new Promise<void>((done) => setTimeout(done, 1000))
      )
    const registry = createCodeOperationRegistry({
      ...options,
      executor: {
        execute: async ({ hooks }) => {
          for (let i = 0; i < 1024; i++) hooks?.onStdout?.('x')
          return { output: '', exitCode: 0 }
        },
      },
    })
    const pending = registry.start(request)
    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(1600)
    expect(append).toHaveBeenCalledTimes(2)
    expect(await pending).toMatchObject({
      status: 'succeeded',
      persistence: 'memory',
    })
  })

  it('isolates a failed output batch from other operations and keeps its durable key', async () => {
    const { options, storage, request } = scenario()
    const execute = vi.fn<CodeModeExecutor['execute']>(async ({ hooks }) => {
      hooks?.onStderr?.('warning')
      return { output: '', exitCode: 0 }
    })
    const registry = createCodeOperationRegistry({
      ...options,
      executor: { execute },
    })
    vi.spyOn(storage, 'appendOutputEvents').mockRejectedValueOnce(
      new Error('temporary')
    )
    const result = await registry.start(request)
    expect(result.persistence).toBe('memory')
    expect(result.output.events[0].text).toBe('warning')
    expect(
      (await registry.start({ ...request, idempotencyKey: 'two' })).persistence
    ).toBe('indexeddb')
    const restored = await createCodeOperationRegistry({
      ...options,
      executor: { execute },
    }).start(request)
    expect(restored.operationId).toBe(result.operationId)
    expect(restored.output.truncated).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
