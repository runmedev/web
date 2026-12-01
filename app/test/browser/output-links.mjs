import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('only an uncanceled link gesture is forwarded from sandboxed output', async () => {
  const script = await readFile(
    new URL('../../src/components/Actions/outputLinks.js', import.meta.url),
    'utf8'
  )
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  })
  try {
    const page = await browser.newPage()
    await page.route('https://runme.test/report', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<button>Notebook</button><iframe sandbox="allow-scripts"></iframe>',
      })
    )
    await page.goto('https://runme.test/report')
    await page.evaluate((script) => {
      window.messages = []
      addEventListener('message', (event) => window.messages.push(event.data))
      document.querySelector('iframe').srcdoc =
        `<script data-link-token="private">${script}</script>
        <a href="/widget" onclick="event.preventDefault()">Expand</a>
        <a href="/result" target="_self"><span>Report</span></a>`
    }, script)
    const frame = page.frameLocator('iframe')
    const report = frame.getByText('Report')
    await report.waitFor()
    assert.equal(await frame.locator('[data-link-token]').count(), 0)
    await page.getByText('Notebook').click()
    await report.evaluate((span) => span.closest('a').click())
    await frame.getByText('Expand').click()
    await report.click()
    await frame.getByRole('link', { name: 'Report' }).press('Enter')
    await report.click({ button: 'middle' })
    await page.waitForFunction(() => window.messages.length >= 3)
    assert.deepEqual(
      await page.evaluate(() => window.messages),
      Array(3).fill({
        type: 'runme-output-link',
        token: 'private',
        href: 'https://runme.test/result',
      })
    )
    assert.equal(await report.isVisible(), true)
  } finally {
    await browser.close()
  }
})
