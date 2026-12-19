import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

type RegisteredTool = {
  name: string
  execute: (input: Record<string, unknown>) => Promise<string>
}

type TestWindow = typeof window & {
  __executeTools: Map<string, RegisteredTool>
  __originalOpen: IDBFactory['open']
  runmeRelease: { prepare: () => Promise<unknown> }
}

/** Exercise the public ExecuteCode handler with unavailable optional databases.
 * The Go publisher serves real app/worker assets; only IDB opens are faulted. */
async function main() {
  const base = process.env.RUNME_TEST_URL ?? 'http://127.0.0.1:5198'
  const output = 'test/browser/test-output/controlled-releases'
  await mkdir(output, { recursive: true })
  await fetch(base + '/test/promote?release=b', { method: 'POST' })
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
  })
  try {
    const context = await browser.newContext()
    await context.addInitScript(() => {
      const tools = new Map()
      ;(window as TestWindow).__executeTools = tools
      Object.defineProperty(document, 'modelContext', {
        configurable: true,
        value: {
          registerTool(tool: RegisteredTool) {
            tools.set(tool.name, tool)
          },
        },
      })
    })
    const page = await context.newPage()
    await page.goto(base + '/?session=execute-storage-cuj')
    await page.waitForFunction(
      () => (window as TestWindow).__executeTools.has('ExecuteCode'),
      undefined,
      { timeout: 60000 }
    )
    const healthy = await page.evaluate(async () => {
      const tool = (window as TestWindow).__executeTools.get('ExecuteCode')!
      const request = {
        code: "console.log('normal-storage');",
        idempotencyKey: 'healthy-check',
        timeoutMs: 2000,
      }
      const first = JSON.parse(await tool.execute(request))
      const retry = JSON.parse(await tool.execute(request))
      return { first, retry }
    })
    assert.equal(healthy.first.status, 'succeeded')
    assert.equal(healthy.first.persistence, 'indexeddb')
    assert.equal(healthy.retry.operationId, healthy.first.operationId)
    // Recording may finish after the tool returns; reload must drain it and
    // preserve history instead of treating healthy storage as unavailable.
    await page.evaluate(() => (window as TestWindow).runmeRelease.prepare())
    // Seed history in this disposable profile, then close the seed connection.
    await page.evaluate(async () => {
      const request = indexedDB.open('runme-app-console', 10)
      request.onupgradeneeded = () => {
        const db = request.result
        const sessions = db.createObjectStore('sessions', { keyPath: 'id' })
        sessions.createIndex('updatedAt', 'updatedAt')
        sessions.createIndex('createdAt', 'createdAt')
        const cells = db.createObjectStore('cells', { keyPath: 'id' })
        cells.createIndex('sessionId', 'sessionId')
        cells.createIndex('[sessionId+index]', ['sessionId', 'index'])
        cells.createIndex('updatedAt', 'updatedAt')
      }
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        const tx = db.transaction(['sessions', 'cells'], 'readwrite')
        const sessionId = `tab:${new URL(location.href).searchParams.get('session')}`
        tx.objectStore('sessions').put({
          id: sessionId,
          createdAt: '2026-10-31T00:00:00Z',
          updatedAt: '2026-10-31T00:00:00Z',
        })
        // Replace the disposable fixture's console with more than one page.
        // The oldest row must stay untouched when a background command runs.
        const cells = tx.objectStore('cells')
        cells.clear()
        for (let index = 1; index <= 60; index++) {
          cells.put({
            id: 'older-' + index,
            sessionId,
            index,
            status: 'success',
            source: 'history ' + index,
            outputs: [],
            updatedAt: '2026-10-31T00:00:00Z',
          })
        }
        cells.put({
          id: 'preserved-draft',
          sessionId,
          index: 61,
          status: 'draft',
          source: 'saved draft must survive',
          outputs: [],
          updatedAt: '2026-10-31T00:00:00Z',
        })
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject(tx.error)
        })
      } finally {
        db.close()
      }
    })
    // With a fresh registry, verify durable deduplication and output replay.
    // A new background command may update the draft's position, but must
    // leave all 60 older cells intact.
    await page.reload()
    await page.waitForFunction(
      () => (window as TestWindow).__executeTools.has('ExecuteCode'),
      undefined,
      { timeout: 60000 }
    )
    const replay = await page.evaluate(async () => {
      const tool = (window as TestWindow).__executeTools.get('ExecuteCode')!
      const previous = JSON.parse(
        await tool.execute({
          code: "console.log('normal-storage');",
          idempotencyKey: 'healthy-check',
        })
      )
      const hidden = JSON.parse(
        await tool.execute({
          code: "console.log('hidden-output');",
          idempotencyKey: 'hidden',
        })
      )
      return { previous, hidden }
    })
    assert.equal(replay.previous.operationId, healthy.first.operationId)
    assert.deepEqual(replay.previous.output.events, healthy.first.output.events)
    assert.equal(replay.hidden.status, 'succeeded')
    await page.getByLabel('Open App Console', { exact: true }).click()
    const earlier = page.getByRole('button', { name: 'Load earlier commands' })
    await earlier.waitFor()
    await page.locator('[data-console-cell-id="older-13"]').waitFor()
    assert.equal(await page.getByTestId('app-console-cell').count(), 50)
    const oldest = page.locator('[data-console-cell-id="older-1"]')
    assert.equal(await oldest.count(), 0)
    await earlier.click()
    await oldest.waitFor()
    assert.equal(await page.getByTestId('app-console-cell').count(), 62)
    await page.evaluate(() => (window as TestWindow).runmeRelease.prepare())
    await page.addInitScript(() => {
      const open = indexedDB.open.bind(indexedDB)
      ;(window as TestWindow).__originalOpen = open
      indexedDB.open = ((name: string, version?: number) => {
        if (['runme-app-console', 'runme-code-operations'].includes(name))
          return {} as IDBOpenDBRequest
        return open(name, version)
      }) as typeof indexedDB.open
    })
    await page.reload()
    await page.waitForFunction(
      () => (window as TestWindow).__executeTools.has('ExecuteCode'),
      undefined,
      { timeout: 60000 }
    )
    const started = Date.now()
    const result = await page.evaluate(async () =>
      JSON.parse(
        await (window as TestWindow).__executeTools
          .get('ExecuteCode')!
          .execute({
            code: "console.log('health-check');",
            timeoutMs: 1000,
            timeoutBehavior: 'cancel',
            maxRuntimeMs: 2000,
          })
      )
    )
    assert(
      Date.now() - started < 10000,
      'Execution must return before the browser transport deadline'
    )
    assert(result.operationId)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.persistence, 'memory')
    assert(
      result.output.events.some((event: { text: string }) =>
        event.text.includes('health-check')
      )
    )
    const retry = {
      code: "console.log('recovered-storage');",
      idempotencyKey: 'recover-in-place',
    }
    // Reject the request while the original open never completes. A fresh
    // handle must work on this same page once new opens are allowed.
    const blocked = await page.evaluate(async (input) => {
      try {
        await (window as TestWindow).__executeTools
          .get('ExecuteCode')!
          .execute(input)
        return 'unexpected success'
      } catch (error) {
        return String(error)
      }
    }, retry)
    assert.match(blocked, /IDEMPOTENCY_UNAVAILABLE/)
    const warning = page.locator('#runme-operation-history-warning')
    await warning.waitFor()
    await page.evaluate(() => {
      indexedDB.open = (window as TestWindow).__originalOpen
    })
    await warning.getByRole('button', { name: 'Check again' }).click()
    await warning.getByText(/still unverified/).waitFor()
    const recovered = await page.evaluate(async (input) => {
      const tool = (window as TestWindow).__executeTools.get('ExecuteCode')!
      return Promise.all([tool.execute(input), tool.execute(input)]).then(
        (results) => results.map((value) => JSON.parse(value))
      )
    }, retry)
    assert.equal(recovered[0].operationId, recovered[1].operationId)
    assert(
      recovered.some(
        (r) => r.status === 'succeeded' && r.persistence === 'indexeddb'
      )
    )
    await warning.waitFor({ state: 'hidden' })
    // Read the underlying database through the original API, proving the memory
    // fallback did not overwrite the unread draft or delete its session.
    const saved = await page.evaluate(async () => {
      const request = (window as TestWindow).__originalOpen(
        'runme-app-console'
      ) as IDBOpenDBRequest
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        const cells = db.transaction('cells', 'readonly').objectStore('cells')
        const first = cells.get('older-1')
        const read = cells.get('preserved-draft')
        return await new Promise<{
          draft: { source: string }
          oldest: { updatedAt: string }
        }>((resolve, reject) => {
          read.onsuccess = () =>
            resolve({ draft: read.result, oldest: first.result })
          read.onerror = () => reject(read.error)
        })
      } finally {
        db.close()
      }
    })
    assert.equal(saved.draft.source, 'saved draft must survive')
    assert.equal(saved.oldest.updatedAt, '2026-10-31T00:00:00Z')
    if (!(await page.getByTestId('app-console-cells').isVisible())) {
      await page.getByLabel('Open App Console', { exact: true }).click()
    }
    await page.getByText(/Console history is unavailable/).waitFor()
    await page.getByText('health-check', { exact: false }).first().waitFor()
    assert.equal(
      await page.getByText('Loading console history…', { exact: true }).count(),
      0
    )
    await page.screenshot({
      path: output + '/execute-code-storage-unavailable.png',
    })
    await writeFile(
      output + '/execute-code-storage-result.json',
      JSON.stringify({
        result,
        preservedDraft: true,
        recoveredOperation: recovered[0].operationId,
        hiddenCommand: replay.hidden.operationId,
        elapsedMs: Date.now() - started,
      })
    )
    console.log(
      'PASS: ExecuteCode returns health-check output with blocked console/operation databases; saved draft survives'
    )
  } finally {
    await browser.close()
  }
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
