import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const origin = process.env.FEED_TEST_URL || 'http://127.0.0.1:4318/'
const topic =
  'projects/olympus-executor-prod-449501/topics/olympus-executor-events'
const attrs = {
  protocol: 'aisre-agent-v1',
  'event.type/alert': 'true',
  environment: 'production',
  'alert.state': 'open',
}
let seq = 0
/** Network recordings and publish receipts are in-memory test fixtures only. */
function event(body: unknown, attributes: Record<string, string> = attrs) {
  const id = String(++seq)
  return {
    ackId: 'ack-' + id,
    message: {
      messageId: id,
      publishTime: new Date(
        Date.UTC(2026, 0, 1) + Math.floor(seq / 2) * 1000 + (seq % 2)
      )
        .toISOString()
        .replace('.000Z', 'Z'),
      attributes,
      data: Buffer.from(JSON.stringify(body)).toString('base64'),
    },
  }
}
const pixel =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const first = event({ text: 'Database pressure' })
const deliveries = [
  first,
  first,
  event({ text: 'Other environment' }, { ...attrs, environment: 'staging' }),
  event({ text: 'Body-only lookalike', ...attrs }, {}),
  event(
    {
      text: 'Can you review @fixture.example.org?',
      request_id: 'question',
    },
    {
      protocol: 'aisre-agent-v1',
      author: 'alex@example.org',
      request_id: 'question',
      'mention/fixture.example.org': 'true',
    }
  ),
]
let subscriptions = 0,
  email = 'fixture@example.org'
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
      if (path === '/oauth2/v2/userinfo') return { email, verified_email: true }
      if (
        path ===
        '/v1/projects/fixture-dev/subscriptions/runme-' + email.split('@')[0]
      ) {
        subscriptions++
        return { topic }
      }
      if (path.endsWith(':acknowledge')) return {}
      if (path.endsWith(':pull'))
        return { receivedMessages: deliveries.splice(0, 20) }
      assert.equal(path, '/v1/' + topic + ':publish')
      assert.equal(body.messages.length, 1)
      const m = body.messages[0]
      const data = JSON.parse(Buffer.from(m.data, 'base64').toString('utf8'))
      const tagged = published.length === 0,
        reply = published.length === 2
      assert.deepEqual(m.attributes, {
        author: email,
        request_id: data.request_id,
        protocol: 'aisre-agent-v1',
        ...(tagged
          ? {
              'mention/reports.aisre': 'true',
              'mention/aisre': 'true',
              'mention/alex.example.org': 'true',
            }
          : reply
            ? { 'mention/reports.aisre': 'true' }
            : {}),
      })
      assert.deepEqual(Object.keys(data).sort(), ['request_id', 'text'])
      assert.match(data.request_id, /^[a-f0-9-]{36}$/)
      assert.equal(
        data.text,
        tagged
          ? '@reports.aisre @aisre status?\nLine two @alex.example.org'
          : reply
            ? '**@reports.aisre** Thanks'
            : 'General update'
      )
      published.push(data)
      deliveries.push(event(data, m.attributes))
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
  page.setDefaultTimeout(20000)
  page.on('pageerror', (e) => console.error('Page error:', e.message))
  await page.goto(origin, { timeout: 90000 })
  const ready = () =>
    page.waitForFunction(
      () => (window as any).fixtureTools?.has('OpenAgentFeed'),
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
  if (process.env.EXPECT_OLYMPUS_DEFAULTS) {
    const initial = await call('GetAgentFeed')
    assert.deepEqual(initial.config, {
      topic,
      subscription: 'projects/olympus-dev-449501/subscriptions/runme-${USER}',
    })
    assert.equal(initial.connected, null)
    assert.equal(subscriptions, 0)
  }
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
  const create = sidebar.getByRole('button', { name: 'Add feed' })
  await create.click()
  await sidebar.getByLabel('Feed name').fill('Production alerts')
  await sidebar.getByLabel('Attribute selector').fill('alert.state in (')
  await sidebar.getByRole('button', { name: 'Save feed' }).click()
  await sidebar.getByRole('alert').waitFor()
  const selector =
    'event.type/alert=true,environment=production,alert.state in (open,updated)'
  await sidebar.getByLabel('Attribute selector').fill(selector)
  await sidebar.getByRole('button', { name: 'Save feed' }).click()
  const feed = page.getByRole('region', { name: 'Selector feed' }),
    title = feed.getByRole('heading', { name: 'Production alerts' })
  await title.waitFor()
  await feed.getByText('Connect your reader in', { exact: false }).waitFor()
  assert.equal(subscriptions, 0)
  const saved = (await call('ListAgentFeeds')).find(
    (f: any) => f.name === 'Production alerts'
  )
  assert.equal(saved.selector, selector)
  await sidebar
    .getByRole('button', { name: 'Edit Production alerts', exact: true })
    .click()
  await sidebar.getByLabel('Attribute selector').fill(selector + ',!silenced')
  await sidebar.getByRole('button', { name: 'Save feed' }).click()
  await feed.getByText(selector + ',!silenced', { exact: true }).waitFor()
  assert.equal(
    (await call('ListAgentFeeds')).find((f: any) => f.id === saved.id).selector,
    selector + ',!silenced'
  )

  await call('ConnectAgentFeed')
  await call('OpenAgentFeed', { id: saved.id })
  await feed.getByText('Database pressure').waitFor()
  assert.equal(await feed.locator('article').count(), 1)
  assert.equal((await call('ReadAgentFeed', { id: saved.id })).length, 1)
  const personal = await call('ListAgentFeeds')
  assert.ok(personal.some((f: any) => f.id === 'my-posts'))
  assert.ok(!JSON.stringify(personal).includes(email))
  await call('OpenAgentFeed', { id: 'mentions' })
  await feed
    .locator(':scope > header')
    .getByText('mention/fixture.example.org=true', { exact: true })
    .waitFor()
  const person = feed.getByRole('button', {
    name: '@alex.example.org',
    exact: true,
  })
  await person.waitFor()
  assert.equal((await call('ReadAgentFeed', { id: 'mentions' })).length, 1)
  await person.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add To Feeds' }).click()
  await feed.getByText('author="alex@example.org"', { exact: true }).waitFor()
  await person.waitFor()
  const other = await call('CreateAgentFeed', {
    name: 'All environments',
    selector: 'event.type/alert,quiet!=true',
  })
  await call('OpenAgentFeed', { id: other.id })
  await feed.getByText('Other environment').waitFor()
  assert.deepEqual(
    (await call('ReadAgentFeed', { id: other.id })).map((p: any) => p.text),
    ['Other environment', 'Database pressure']
  )
  assert.equal(await feed.getByText('Body-only lookalike').count(), 0)
  assert.equal(subscriptions, 1)
  await sidebar.getByRole('button', { name: 'Pause', exact: true }).click()
  await sidebar.getByRole('button', { name: /^Production alerts/ }).click()
  await title.waitFor()
  await call('PrepareAgentMessage', {
    id: saved.id,
    text: '@reports.aisre @aisre status?',
  })
  assert.equal(published.length, 0)
  const message = feed.getByLabel('Message', { exact: true })
  assert.equal(await feed.getByLabel('Request type').count(), 0)
  await message.press('End')
  await message.press('Shift+Enter')
  await feed.getByText(/Posting as fixture@example.org/).waitFor()
  await message.pressSequentially('Line two @al')
  await feed
    .getByRole('button', { name: /@alex.example.org alex@example.org/ })
    .waitFor()
  await message.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.ok((await message.inputValue()).endsWith('Line two @alex.example.org'))
  await feed
    .getByText('To: @reports.aisre, @aisre, @alex.example.org')
    .waitFor()
  assert.equal(published.length, 0)
  await message.press('Enter')
  assert.equal(published.length, 0)
  await sidebar.getByRole('button', { name: 'Resume', exact: true }).click()
  await message.press('Enter')
  await feed.getByText(/Published request/).waitFor()
  assert.equal(published.length, 1)
  assert.equal(await message.inputValue(), '')
  await feed.getByRole('form', { name: 'Compose message' }).waitFor()

  await message.fill('General update')
  await feed.getByRole('button', { name: 'Send message' }).click()
  await feed.getByText(/Published request/).waitFor()
  assert.equal(published.length, 2)
  assert.notEqual(published[0].request_id, published[1].request_id)
  assert.equal(await message.inputValue(), '')
  await sidebar.getByRole('button', { name: /^My Posts/ }).click()
  await feed.getByText('General update', { exact: true }).waitFor()
  assert.equal(
    await feed
      .getByRole('button', { name: '@fixture.example.org', exact: true })
      .count(),
    2
  )
  assert.deepEqual(
    (await call('ReadAgentFeed', { id: 'my-posts' })).map((p: any) => p.author),
    [email, email]
  )
  const output =
    process.env.FEED_TEST_OUTPUT || 'test/browser/test-output/agent-feeds'
  await mkdir(output, { recursive: true })
  await page.screenshot({ path: output + '/authors.png' })
  await call('OpenAgentFeed', { id: saved.id })
  await title.waitFor()

  deliveries.push(
    ...Array.from({ length: 16 }, (_, i) =>
      event({ text: 'Follow event ' + i })
    )
  )
  await feed.getByText('Follow event 15', { exact: true }).waitFor()
  const pane = feed.locator('#selector-feed-timeline')
  await pane.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  assert.ok(await pane.evaluate((el) => el.scrollTop > 0))
  deliveries.push(event({ text: 'Newest match' }))
  await feed.getByText('Newest match').waitFor()
  assert.equal(await pane.evaluate((el) => el.scrollTop), 0)
  await page.screenshot({ path: output + '/feeds.png' })
  deliveries.push(
    event(
      {
        request_id: published[0].request_id,
        status: 'completed',
        text:
          '**Incident**: [Runbook](https://example.org/runbook) ![On-call chart](' +
          pixel +
          ')',
      },
      {
        ...attrs,
        author: 'reports.aisre',
        request_id: published[0].request_id,
        'mention/aisre': 'true',
      }
    )
  )
  await feed.getByRole('img', { name: 'On-call chart' }).waitFor()
  const card = feed
    .locator('article')
    .filter({ has: page.getByRole('link', { name: 'Runbook' }) })
  await card
    .getByRole('button', { name: '@reports.aisre', exact: true })
    .waitFor()
  await message.fill('@rep')
  await feed
    .getByRole('list', { name: 'Authors to mention' })
    .getByRole('button', { name: '@reports.aisre', exact: true })
    .click()
  assert.equal(await message.inputValue(), '@reports.aisre')
  await feed.getByText('To: @reports.aisre', { exact: true }).waitFor()
  assert.equal(published.length, 2)
  await message.fill('')
  assert.equal(await card.locator('details').getAttribute('open'), null)
  assert.ok(
    await card.evaluate(
      (el) =>
        !!(
          el
            .querySelector('a')!
            .compareDocumentPosition(el.querySelector('time')!) &
          Node.DOCUMENT_POSITION_FOLLOWING
        )
    )
  )
  await card.getByText('completed', { exact: true }).waitFor()
  await card.getByRole('button', { name: 'Reply to @reports.aisre' }).click()
  assert.equal(await message.inputValue(), '@reports.aisre ')
  await message.fill('@aisre Thanks')
  const sendReply = feed.getByRole('button', { name: 'Send message' })
  assert.ok(await sendReply.isDisabled())
  await message.fill('**@reports.aisre** Thanks')
  await sendReply.click()
  await feed.getByText(/Published request/).waitFor()
  assert.equal(published[2].request_id, published[0].request_id)
  await card
    .getByRole('button', { name: '@reports.aisre', exact: true })
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add To Feeds' }).click()
  await feed.getByRole('heading', { name: 'From reports.aisre' }).waitFor()
  await feed.getByRole('link', { name: 'Runbook' }).waitFor()
  assert.equal(await feed.locator('article').count(), 1)
  await feed
    .getByRole('button', { name: '@reports.aisre', exact: true })
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add To Feeds' }).click()
  assert.equal(
    (await call('ListAgentFeeds')).filter(
      (f: any) => f.name === 'From reports.aisre'
    ).length,
    1
  )
  await call('OpenAgentFeed', { id: saved.id })
  await call('OpenAgentFeed', { id: 'my-posts' })
  await feed
    .locator('article')
    .filter({ hasText: '@reports.aisre Thanks' })
    .waitFor()
  await call('OpenAgentFeed', { id: saved.id })
  const beforeReload = subscriptions
  await page.reload()
  await ready()
  await call('OpenAgentFeed', { id: saved.id })
  await title.waitFor()
  assert.equal(
    await page
      .getByRole('tab', { name: 'Production alerts', exact: true })
      .count(),
    1
  )
  await feed.getByText('Database pressure').waitFor()
  await feed.getByRole('img', { name: 'On-call chart' }).waitFor()
  await feed.getByText(/Showing cached messages/).waitFor()
  assert.equal((await call('ReadAgentFeed', { id: 'my-posts' })).length, 3)
  assert.equal(await feed.getByText(/Posting as/).count(), 0)
  assert.equal(subscriptions, beforeReload)
  await feed.getByRole('form', { name: 'Compose message' }).waitFor()
  assert.ok(
    await feed.getByRole('button', { name: 'Send message' }).isDisabled()
  )
  assert.ok(
    (await call('ReadAgentFeed', { id: saved.id })).some(
      (m: any) => m.text === 'Newest match'
    )
  )
  const badge = (name: RegExp) =>
    page.locator('.workspace-tab[data-selected]').getByRole('button', { name })
  await badge(/Google signed out/).waitFor()
  if (process.env.EXPECTED_RELEASE)
    assert.equal(
      await page.evaluate(
        () => (window as any).runmeRelease.active.manifest.releaseId
      ),
      process.env.EXPECTED_RELEASE
    )
  await page.clock.install()
  await badge(/Google signed out/).click()
  await badge(/Feed is active/).waitFor()
  await sidebar.getByRole('button', { name: 'Pause', exact: true }).click()
  await badge(/not listening/).waitFor()
  await message.fill('Draft in fixture-dev')
  await page.clock.fastForward(3600000)
  await badge(/authorization expired/).waitFor()
  await feed.getByText('Database pressure').waitFor()
  assert.equal(subscriptions, beforeReload + 1)
  await badge(/authorization expired/).click()
  await badge(/Feed is active/).waitFor()
  assert.equal(subscriptions, beforeReload + 2)
  await call('OpenAgentFeed', { id: saved.id })
  await feed.getByText('Newest match').waitFor()
  assert.equal(await message.inputValue(), 'Draft in fixture-dev')
  await page.clock.fastForward(3600000)
  await badge(/authorization expired/).waitFor()
  await call('ConfigureAgentFeed', { topic, subscriptionProject: 'other-dev' })
  await call('OpenAgentFeed', { id: saved.id })
  await feed.getByText('Connect your reader in', { exact: false }).waitFor()
  assert.equal(await message.inputValue(), '')
  await call('ConfigureAgentFeed', {
    topic,
    subscriptionProject: 'fixture-dev',
  })
  email = 'different@example.org'
  await call('ConnectAgentFeed')
  await call('OpenAgentFeed', { id: saved.id })
  await feed.getByText(/No matching messages/).waitFor()
  assert.equal((await call('ReadAgentFeed', { id: saved.id })).length, 0)
  await call('OpenAgentFeed', { id: 'my-posts' })
  await feed
    .getByText('author="different@example.org"', { exact: true })
    .waitFor()
  await feed.getByText(/Posting as different@example.org/).waitFor()
  assert.equal((await call('ReadAgentFeed', { id: 'my-posts' })).length, 0)
  await call('OpenAgentFeed', { id: 'mentions' })
  await feed
    .getByText('mention/different.example.org=true', { exact: true })
    .waitFor()
  await message.fill('@al')
  assert.equal(
    await feed.getByRole('list', { name: 'Authors to mention' }).count(),
    0
  )
  assert.equal(published.length, 3)
  console.log(
    'PASS: saved selector feeds, actual envelope labels, overlap, newest-first, named compose, isolated history and restored tabs. No real Pub/Sub traffic.'
  )
} finally {
  await browser.close()
}
