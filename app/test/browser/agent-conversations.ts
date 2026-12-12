import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const origin = process.env.FEED_TEST_URL || 'http://127.0.0.1:4318/'
const topic =
  'projects/olympus-executor-prod-449501/topics/olympus-executor-events'
const pod = 'aisre-orca-codex',
  client = 'aisre-orca-client'
const route = {
  protocol: 'codex-rpc-v1',
  sender_type: 'app-server',
  sender_id: pod,
  recipient_type: 'client',
  recipient_id: client,
}
let seq = 0
/** Network recordings and publish receipts are in-memory test fixtures only. */
function event(body: unknown, attributes = route) {
  const id = String(++seq)
  return {
    ackId: 'ack-' + id,
    message: {
      messageId: id,
      publishTime: new Date().toISOString(),
      attributes,
      data: Buffer.from(JSON.stringify(body)).toString('base64'),
    },
  }
}
const item = (threadId: string, text: string) =>
  event({
    method: 'item/completed',
    params: {
      threadId,
      item: { id: 'item-' + threadId, type: 'agentMessage', text },
    },
  })
const joke = item('thread-j', 'Why did the fixture cross the road?')
const deliveries = [
  event({
    method: 'thread/name/updated',
    params: { threadId: 'thread-j', threadName: 'Dad joke' },
  }),
  joke,
  joke,
  event({
    method: 'thread/name/updated',
    params: { threadId: 'thread-o', threadName: 'Operations' },
  }),
  item('thread-o', 'Other thread only.'),
  event({ method: 'thread/status/changed', params: { threadId: 'thread-j' } }),
]
const published: Record<string, any>[] = []
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  headless: true,
  ...(process.env.HTTPS_PROXY && !origin.includes('127.0.0.1')
    ? {
        proxy: {
          server: process.env.HTTPS_PROXY,
          bypass: 'localhost,127.0.0.1',
        },
      }
    : {}),
})
try {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 760 },
  })
  // A fresh profile has no Google credentials. Intercept fetch inside the test page
  // as well as denying external Google requests at the context network boundary.
  await context.route(/https:\/\/(pubsub|www)\.googleapis\.com\//, (r) =>
    r.abort()
  )
  await context.exposeBinding(
    'fixturePubSub',
    async (_, url: string, body: any) => {
      const path = new URL(url).pathname
      if (path === '/oauth2/v2/userinfo')
        return { email: 'fixture@example.org', verified_email: true }
      if (path === '/v1/projects/fixture-dev/subscriptions/runme-fixture')
        return { topic }
      if (path.endsWith(':acknowledge')) return {}
      if (path.endsWith(':pull'))
        return { receivedMessages: deliveries.splice(0, 20) }
      assert.equal(path, '/v1/' + topic + ':publish')
      assert.equal(body.messages.length, 1)
      const m = body.messages[0]
      assert.equal(m.orderingKey, client + '/' + pod)
      assert.deepEqual(m.attributes, {
        protocol: 'codex-rpc-v1',
        recipient_type: 'app-server',
        recipient_id: pod,
        sender_type: 'client',
        sender_id: client,
        message_id: m.attributes.message_id,
      })
      const f = JSON.parse(Buffer.from(m.data, 'base64').toString('utf8'))
      assert.deepEqual(Object.keys(f).sort(), ['id', 'method', 'params'])
      published.push(f)
      if (f.method === 'thread/start') {
        assert.deepEqual(f.params, {})
        deliveries.push(
          event({
            id: f.id,
            result: { thread: { id: 'thread-new', name: 'New thread' } },
          })
        )
      } else {
        assert.equal(f.method, 'turn/start')
        if (f.params.input[0].text === 'Reject this fixture')
          deliveries.push(
            event({ id: f.id, error: { message: 'Fixture rejection' } })
          )
        else
          deliveries.push(
            event({ id: f.id, result: { turn: { id: 'turn-ok' } } }),
            event({
              method: 'item/completed',
              params: {
                threadId: f.params.threadId,
                item: {
                  id: f.id,
                  type: 'userMessage',
                  content: f.params.input,
                },
              },
            })
          )
      }
      return { messageIds: ['published-' + published.length] }
    }
  )
  await context.addInitScript(() => {
    const w = window as any
    w.fixtureTools = new Map()
    Object.defineProperty(document, 'modelContext', {
      configurable: true,
      value: { registerTool: (t: any) => w.fixtureTools.set(t.name, t) },
    })
    localStorage.setItem(
      'googleClientConfig',
      JSON.stringify({ oauthClientId: 'fixture' })
    )
    w.google = {
      accounts: {
        oauth2: {
          initTokenClient: (o: any) => ({
            requestAccessToken: () =>
              o.callback({
                access_token: 'not-a-real-token',
                scope: 'https://www.googleapis.com/auth/pubsub',
                expires_in: 3600,
              }),
          }),
        },
      },
    }
    const real = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        location.href
      )
      if (
        ['pubsub.googleapis.com', 'www.googleapis.com'].includes(url.hostname)
      )
        return w
          .fixturePubSub(
            url.href,
            init?.body ? JSON.parse(String(init.body)) : null
          )
          .then((data: any) => Response.json(data))
      return real(input, init)
    }
  })
  const page = await context.newPage()
  await page.goto(origin, { timeout: 90000 })
  const ready = () =>
    page.waitForFunction(
      () => (window as any).fixtureTools?.has('PrepareAgentMessage'),
      undefined,
      { timeout: 120000 }
    )
  await ready()
  const call = (name: string, input: Record<string, unknown> = {}) =>
    page.evaluate(
      async ({ name, input }) =>
        JSON.parse(await (window as any).fixtureTools.get(name).execute(input)),
      { name, input }
    )
  await call('ConfigureAgentFeed', {
    topic,
    subscriptionProject: 'fixture-dev',
  })
  const selectedTab = () =>
    page.getByRole('tab', { selected: true }).innerText()
  const initialTab = await selectedTab()
  const rail = page.getByRole('button', {
    name: 'Open agent feed',
    exact: true,
  })
  await rail.click()
  const sidebar = page.locator('#sidepanel-column #agents-panel')
  await sidebar.getByText('No feed connected').waitFor()
  assert.equal(await selectedTab(), initialTab)
  await rail.click()
  await sidebar.waitFor({ state: 'hidden' })
  await rail.click()
  const gear = sidebar.getByRole('button', { name: 'Open agent feed settings' })
  await gear.click()
  const settingsTab = page.getByRole('tab', {
    name: 'Settings & Configuration',
    exact: true,
  })
  const settingsPage = page.locator('#notebook-pane #agent-settings-page')
  await settingsPage.getByLabel('Topic', { exact: true }).waitFor()
  assert.equal(await settingsTab.getAttribute('aria-selected'), 'true')
  await call('ShowAgentFeed', { view: 'settings' })
  assert.equal(await settingsTab.count(), 1)
  assert.equal(await sidebar.getByLabel('Topic', { exact: true }).count(), 0)
  await page.evaluate(
    (key) =>
      sessionStorage.setItem(
        key,
        JSON.stringify([
          {
            id: 'archived-item',
            time: '2026-12-10T00:00:00Z',
            text: JSON.stringify({
              method: 'thread/status/changed',
              params: { threadId: 'old-thread' },
            }),
          },
        ])
      ),
    'runme.agentFeed.history.v1:' +
      JSON.stringify([
        'fixture@example.org',
        topic,
        'projects/fixture-dev/subscriptions/runme-fixture',
      ])
  )
  assert.equal(await settingsPage.getByRole('checkbox').count(), 0)
  await settingsPage
    .getByRole('button', { name: 'Connect with Google' })
    .click()
  await sidebar.getByLabel('Filter conversations').waitFor()
  assert.equal(await settingsTab.getAttribute('aria-selected'), 'true')
  page.on('pageerror', (e) => console.error('Page error', e.message))
  const feed = page.locator('#notebook-pane #agent-conversation')
  await sidebar.getByRole('button', { name: /@orca\/dad-joke/ }).waitFor()
  const archived = sidebar.getByRole('button', {
    name: '@Unknown executor/old-thread',
    exact: true,
  })
  await archived.click()
  await feed.getByText(/history has no executor ID/).waitFor()
  assert.equal(
    await feed.getByRole('button', { name: 'Send message' }).count(),
    0
  )
  await sidebar.getByRole('button', { name: 'Compose', exact: true }).click()
  assert.equal(
    await sidebar.getByLabel('To', { exact: true }).inputValue(),
    '@orca'
  )
  await sidebar.getByRole('button', { name: 'Minimize' }).click()
  await feed.getByRole('button', { name: 'New thread on @orca' }).click()
  assert.equal(
    await feed.getByLabel('To', { exact: true }).inputValue(),
    '@orca'
  )
  assert.equal(published.length, 0)
  await sidebar.getByLabel('Filter conversations').fill('joke')
  await gear.click()
  await settingsPage
    .getByRole('heading', { name: 'Settings & Configuration' })
    .waitFor()
  assert.equal(
    await sidebar.getByLabel('Filter conversations').inputValue(),
    'joke'
  )
  assert.equal(await settingsTab.count(), 1)
  const output = 'test/browser/test-output/agent-conversations'
  await mkdir(output, { recursive: true })
  await page.screenshot({ path: output + '/settings.png' })
  await page
    .getByRole('button', { name: 'Close Settings & Configuration' })
    .click()
  assert.equal(await settingsTab.count(), 0)
  assert.equal(
    await sidebar.getByRole('button', { name: /@orca\/operations/ }).count(),
    0
  )
  const group = sidebar.getByRole('button', { name: '@orca', exact: true })
  await group.click()
  assert.equal(await group.getAttribute('aria-expanded'), 'false')
  await sidebar
    .getByRole('button', { name: '@orca/dad-joke' })
    .waitFor({ state: 'hidden' })
  await group.click()
  await sidebar.getByRole('button', { name: /@orca\/dad-joke/ }).click()
  await feed.getByText('Why did the fixture cross the road?').waitFor()
  assert.equal(
    await sidebar
      .getByRole('button', { name: '@orca/dad-joke', exact: true })
      .getAttribute('aria-current'),
    'page'
  )
  assert.equal(
    await sidebar.getByLabel('Filter conversations').inputValue(),
    'joke'
  )
  const explorer = page.getByRole('button', { name: 'Toggle Explorer panel' })
  await explorer.click()
  await sidebar.waitFor({ state: 'hidden' })
  await feed.getByText('Why did the fixture cross the road?').waitFor()
  await call('ShowAgentFeed', { view: 'feed' })
  assert.equal(
    await sidebar.getByLabel('Filter conversations').inputValue(),
    'joke'
  )
  assert.equal(
    await page.getByRole('tab', { name: 'Agent feed', exact: true }).count(),
    0
  )

  assert.equal(await feed.getByText('Other thread only.').count(), 0)
  assert.equal(
    (await call('ReadAgentConversation', { address: '@orca/dad-joke' })).length,
    1
  )
  await feed.getByLabel('Show system events').check()
  await feed.getByText('thread/status/changed').waitFor()
  await feed.getByRole('button', { name: 'Compose', exact: true }).click()
  assert.equal(
    await feed.getByLabel('To', { exact: true }).inputValue(),
    '@orca/dad-joke'
  )
  await feed
    .getByRole('textbox', { name: 'Message', exact: true })
    .fill('Draft for jokes')
  await call('PrepareAgentMessage', {
    address: '@orca/operations',
    text: 'Fixture existing thread ✅',
  })
  await call('OpenAgentConversation', { address: '@orca/dad-joke' })
  assert.equal(
    await feed.getByRole('textbox', { name: /Message/ }).inputValue(),
    'Draft for jokes'
  )
  assert.equal(published.length, 0)
  await call('OpenAgentConversation', { address: '@orca/operations' })
  await feed.getByRole('button', { name: 'Send message' }).click()
  await feed.getByText('Message accepted by the executor.').waitFor()
  assert.deepEqual(published[0]?.params, {
    threadId: 'thread-o',
    input: [{ type: 'text', text: 'Fixture existing thread ✅' }],
  })
  await call('PrepareAgentMessage', {
    address: '@orca',
    text: 'New fixture conversation',
  })
  await sidebar.getByRole('button', { name: 'Send message' }).click()
  await feed.getByRole('heading', { name: '@orca/new-thread' }).waitFor()
  assert.deepEqual(
    published.map((x) => x.method),
    ['turn/start', 'thread/start', 'turn/start']
  )
  assert.equal(published[2]?.params.threadId, 'thread-new')
  await call('PrepareAgentMessage', {
    address: '@orca/new-thread',
    text: 'Reject this fixture',
  })
  await feed.getByRole('button', { name: 'Send message' }).click()
  await feed
    .getByRole('alert')
    .filter({ hasText: 'Fixture rejection' })
    .waitFor()
  assert.equal(
    await feed
      .getByRole('textbox', { name: 'Message', exact: true })
      .inputValue(),
    'Reject this fixture'
  )
  await gear.click()
  await settingsPage
    .getByRole('heading', { name: 'Settings & Configuration' })
    .waitFor()
  await page.reload()
  await ready()
  await settingsTab.waitFor()
  assert.equal(await settingsTab.count(), 1)
  if (process.env.EXPECTED_RELEASE)
    assert.equal(
      await page.evaluate(
        () => (window as any).runmeRelease.active.manifest.releaseId
      ),
      process.env.EXPECTED_RELEASE
    )
  await call('ConnectAgentFeed')
  await call('OpenAgentConversation', { address: '@orca/operations' })
  await feed.getByText('Other thread only.').waitFor()
  assert.equal(
    await page
      .getByRole('tab', { name: '@orca/operations', exact: true })
      .count(),
    1
  )
  await call('ShowAgentFeed', { view: 'feed' })
  await call('OpenAgentConversation', { address: '@orca/operations' })
  await feed.getByRole('button', { name: 'Name this thread' }).click()
  await feed.getByLabel('Local thread name').fill('incident-room')
  await feed.getByRole('button', { name: 'Save name' }).click()
  await feed.getByRole('heading', { name: '@orca/incident-room' }).waitFor()
  assert.equal(
    await page
      .getByRole('tab', { name: '@orca/incident-room', exact: true })
      .count(),
    1
  )
  await call('ShowAgentFeed', { view: 'feed' })
  await page.screenshot({ path: output + '/directory.png' })
  assert.equal(published.length, 4)
  console.log(
    'PASS: tree filtering, workspace tabs, chat/system separation, redelivery, independent drafts, RPC sends, failure retention, WebMCP and durable reload. No real Pub/Sub requests.'
  )
} finally {
  await browser.close()
}
