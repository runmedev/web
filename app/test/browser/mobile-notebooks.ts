/** Exercise docs-dev/cujs/mobile-notebooks.md in an isolated touch browser. */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { type PreviewServer, preview as startPreview } from 'vite'

import { notebookDestination } from './mounted-folder-fixture.js'

type MobileTool = {
  execute(args: { code: string; timeoutMs: number }): Promise<string>
}
declare global {
  interface Window {
    __mobileTools: Map<string, MobileTool>
  }
}

const output = 'test/browser/test-output/mobile'
await mkdir(output, { recursive: true })
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
})
const page = await browser.newPage({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
})
page.setDefaultTimeout(30000)
// Use a disposable browser profile. No credentials or remote storage required.
await page.addInitScript(() => {
  if (window.top !== window) return
  if (!localStorage.getItem('runme.sidePanel.active')) {
    localStorage.setItem('runme.sidePanel.active', 'explorer')
    localStorage.setItem('runme.commentsPanel.open', 'true')
  }
  const tools = new Map<string, MobileTool>()
  Object.defineProperty(document, 'modelContext', {
    configurable: true,
    value: {
      registerTool(tool: MobileTool & { name: string }) {
        tools.set(tool.name, tool)
      },
    },
  })
  Object.defineProperty(window, '__mobileTools', { value: tools })
})
/** Capture the actual visible viewport so clipped controls show up in artifacts. */
async function snapshot(name: string) {
  await page.screenshot({
    path: output + '/' + name + '.png',
    animations: 'disabled',
  })
}
const drawer = page.locator('#sidepanel-column')
const workspace = page.locator('#content-area:not([inert])')
const explorer = page.getByRole('button', { name: 'Files', exact: true })
const outline = page.getByRole('button', { name: 'Outline', exact: true })
const more = page.getByRole('button', { name: 'More', exact: true })
const edit = page
  .getByRole('button', { name: 'Edit Markdown', exact: true })
  .first()
const preview = page.getByRole('button', { name: 'Preview', exact: true })

/** Check that navigation never resizes or obscures the destination after a tap. */
async function checkWorkspace() {
  await workspace.waitFor()
  assert.equal(await drawer.getAttribute('inert'), '')
  assert.equal(await page.locator('#editor-comments-gutter:visible').count(), 0)
  assert.equal(
    (await workspace.boundingBox())?.width,
    page.viewportSize()?.width
  )
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    page.viewportSize()?.width
  )
}

// Run the production bundle in CI. Also allow a developer's running app.
let server: PreviewServer | undefined
try {
  let url = process.env.CUJ_FRONTEND_URL
  if (!url) {
    server = await startPreview({ preview: { host: '127.0.0.1', port: 0 } })
    url = server.resolvedUrls?.local[0]
    assert.ok(url, 'Vite did not start a local preview')
  }
  await page.goto(url)
  await page.waitForFunction(
    () => window.__mobileTools.has('ExecuteCode'),
    undefined,
    { timeout: 60000 }
  )
  const destination = await notebookDestination(page)
  const result = await page.evaluate(
    async (code) =>
      JSON.parse(
        await window.__mobileTools
          .get('ExecuteCode')!
          .execute({ code, timeoutMs: 15000 })
      ),
    `
    const doc = await notebooks.createLocal('Field notes.runme', ${JSON.stringify(destination)});
    const target = {uri: doc.handle.uri};
    await notebooks.appendCell({target,kind:'markup',value:'# Field notes\\n\\nA checklist for the next release. See the [guide](https://runme.dev/) for details.'});
    await notebooks.appendCell({target,kind:'markup',value:'## Before you start\\n\\n- Review the changes\\n- Run the checks\\n- Share the results'});
    await notebooks.appendCell({target,kind:'code',languageId:'bash',value:'echo "Ready"'});
    await notebooks.appendCell({target,kind:'markup',value:'## Next steps\\n\\nRecord what changed.'});
    await notebooks.appendCell({target,kind:'code',languageId:'html',value:'<p>Finished</p>'});
    await notebooks.appendCell({target,kind:'markup',value:'## Details\\n\\n' + 'A line in a long cell.\\n\\n'.repeat(40) + '### Sign off\\n\\nReady to publish.'});
    await notebooks.show(doc.handle.uri);
  `
  )
  assert.equal(result.status, 'succeeded', JSON.stringify(result))
  await page.getByRole('heading', { name: 'Field notes' }).waitFor()
  await page.locator('.monaco-editor').first().waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => true))
  await checkWorkspace()
  await page.getByRole('button', { name: /^Notebook is synced/ }).waitFor()
  await snapshot('notebook')
  await more.tap()
  await page.locator('#secondary-tools:popover-open').waitFor()
  await snapshot('more')
  await page.getByRole('button', { name: 'Open notebook', exact: true }).tap()
  await page
    .getByRole('combobox', { name: 'Notebook name or link' })
    .fill('Field notes')
  await page.getByRole('option', { name: /Field notes.runme/ }).tap()
  await page
    .getByRole('dialog', { name: 'Open notebook' })
    .waitFor({ state: 'hidden' })
  await checkWorkspace()
  await more.tap()
  await page.getByLabel('Toggle Comments panel').tap()
  await page.getByRole('button', { name: 'Hide', exact: true }).waitFor()
  await explorer.tap()
  await page.getByRole('button', { name: /Back to workspace/ }).tap()
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === 'Files'
  )
  await checkWorkspace()
  assert.equal(
    await page.evaluate(() => localStorage.getItem('runme.commentsPanel.open')),
    'true'
  )
  await explorer.tap()
  assert.ok((await drawer.boundingBox())!.width <= 346)
  await drawer
    .getByRole('button', { name: 'Test notebooks', exact: true })
    .tap()
  const file = page
    .locator('#workspace-explorer-tree-row')
    .getByTitle('Field notes.runme')
  await file.waitFor()
  await snapshot('files')
  // Reopening the selected file must also dismiss the drawer.
  await file.tap()
  await checkWorkspace()
  // Switch away and back as well as exercising the same-document path.
  await page.getByRole('button', { name: 'Open documents', exact: true }).tap()
  await page
    .locator('#open-documents-list')
    .getByText('Welcome to Runme', { exact: true })
    .tap()
  await checkWorkspace()
  await page
    .locator('.workspace-tab[data-selected]')
    .getByText('Welcome to Runme', { exact: true })
    .first()
    .waitFor()
  await explorer.tap()
  await file.tap()
  await checkWorkspace()
  await page.getByRole('heading', { name: 'Field notes' }).waitFor()
  await outline.tap()
  await snapshot('outline')
  await drawer.getByRole('button', { name: 'Main', exact: true }).tap()
  await checkWorkspace()
  await outline.tap()
  await drawer.getByRole('button', { name: 'Sign off', exact: true }).tap()
  await checkWorkspace()
  await page.waitForFunction(() => {
    const rect = document
      .querySelector('h3[data-runme-heading-line]')
      ?.getBoundingClientRect()
    return rect && rect.top > 96 && rect.bottom <= innerHeight
  })
  // A keyboard or rotation can shrink the screen while the last cell owns
  // focus. Check coordinates before a tap can scroll the target into view.
  await page.getByRole('button', { name: 'Edit Markdown' }).last().tap()
  await page.locator('[data-testid="markdown-editor"] textarea:focus').waitFor()
  await page.setViewportSize({ width: 390, height: 430 })
  await page.waitForFunction(() => {
    const source = document.querySelector('[data-testid="markdown-editor"]')
    const button = source
      ?.querySelector('.touch-preview')
      ?.getBoundingClientRect()
    const editor = source
      ?.querySelector('.monaco-editor')
      ?.getBoundingClientRect()
    return (
      button &&
      button.top >= 90 &&
      button.height >= 44 &&
      editor &&
      editor.height >= 100 &&
      editor.bottom <= innerHeight &&
      source?.contains(document.activeElement)
    )
  })
  await snapshot('short-viewport')
  await preview.tap()
  await page.getByRole('heading', { name: 'Sign off' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await outline.tap()
  await page.getByRole('button', { name: 'Next steps', exact: true }).tap()
  await checkWorkspace()
  await page.waitForFunction(
    () =>
      document.activeElement?.matches('[data-testid="markdown-rendered"]') &&
      document.activeElement.textContent?.includes('Next steps')
  )
  await page.waitForFunction(() => {
    const rect = document.activeElement!.getBoundingClientRect()
    return rect.top >= 96 && rect.bottom <= innerHeight
  })
  await page.getByRole('button', { name: 'Open documents', exact: true }).tap()
  await page
    .locator('#open-documents-list')
    .getByText('Field notes.runme', { exact: true })
    .tap()
  await checkWorkspace()
  await edit.tap()
  await page.locator('[data-testid="markdown-editor"] textarea:focus').waitFor()
  await page.waitForFunction(() => {
    const rect = document
      .querySelector('[data-testid="markdown-editor"] .monaco-editor')
      ?.getBoundingClientRect()
    return rect && rect.height > 0 && rect.height < 300
  })
  await snapshot('edit')
  assert.ok((await page.getByTestId('markdown-editor').boundingBox())!.y >= 90)
  // insertText sends an input event without any physical keyboard shortcuts.
  await page.keyboard.insertText('# Updated notes\n\n')
  // The editor and its draft survive rotating the phone mid-edit.
  await page.setViewportSize({ width: 844, height: 390 })
  await preview.waitFor()
  await checkWorkspace()
  await page.setViewportSize({ width: 390, height: 844 })
  await preview.tap()
  await page.getByRole('heading', { name: 'Updated notes' }).waitFor()
  await snapshot('updated')
  const cells = page.locator('[data-cell-ref-id]')
  const count = await cells.count()
  await page
    .getByRole('button', { name: 'Cell actions', exact: true })
    .first()
    .tap()
  await page.getByRole('menuitem', { name: 'Insert cell above' }).waitFor()
  await snapshot('actions')
  await page.getByRole('menuitem', { name: 'Insert cell below' }).tap()
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-cell-ref-id]').length === n + 1,
    count
  )
  await cells.nth(1).getByRole('button', { name: 'Cell actions' }).tap()
  await page.getByRole('menuitem', { name: 'Delete cell' }).tap()
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-cell-ref-id]').length === n,
    count
  )
  await page.getByTestId('html-edit-button').tap()
  await page.locator('[data-testid="html-editor"] textarea:focus').waitFor()
  await preview.tap()
  await page.getByTestId('html-preview-frame').waitFor()
  await page.setViewportSize({ width: 320, height: 580 })
  await checkWorkspace()
  await page.getByLabel('Run code').scrollIntoViewIfNeeded()
  assert.ok((await page.getByLabel('Run code').boundingBox())!.x < 280)
  await snapshot('small')
  await outline.tap()
  await page
    .getByLabel('Dismiss navigation')
    .tap({ position: { x: 300, y: 240 } })
  await checkWorkspace()
  await page.setViewportSize({ width: 844, height: 390 })
  await more.waitFor()
  await checkWorkspace()
  await snapshot('landscape')
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('#main-page[data-compact="false"]').waitFor()
  await page.waitForFunction(
    () => document.getElementById('sidepanel-column')?.offsetWidth === 360
  )
  assert.equal(await edit.count(), 0)
  await page.getByRole('button', { name: 'Hide', exact: true }).tap()
  await page.getByLabel('Toggle Outline panel').click()
  await page.locator('[data-heading-level]').first().click()
  assert.equal(await drawer.getAttribute('inert'), null)
  await page.getByTestId('markdown-rendered').first().focus()
  await page.keyboard.press('Escape')
  await page.locator('[data-testid="markdown-editor"] textarea:focus').waitFor()
  // A desktop sidebar must never become a modal, even for one render. Its
  // Back button would steal the caret before the drawer is dismissed.
  await page.setViewportSize({ width: 390, height: 844 })
  await more.waitFor()
  await checkWorkspace()
  assert.equal(
    await page
      .locator('[data-testid="markdown-editor"] textarea:focus')
      .count(),
    1,
    'Switching to compact mode must keep the current editor focused'
  )
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByLabel('Toggle Outline panel').waitFor()
  await page.waitForFunction(
    () => document.getElementById('sidepanel-column')?.offsetWidth === 360
  )
  await page.keyboard.press('Escape')
  await page.getByRole('heading', { name: 'Updated notes' }).waitFor()
  await snapshot('desktop')
  await page.setViewportSize({ width: 390, height: 844 })
  await more.waitFor()
  await checkWorkspace()
  assert.equal(
    await page.evaluate(() => localStorage.getItem('runme.sidePanel.active')),
    'outline'
  )
  // Sync straight from Preview, before the normal delayed save can run.
  await edit.tap()
  await page.locator('[data-testid="markdown-editor"] textarea:focus').waitFor()
  await page.keyboard.insertText('## Last edit before sync\n\n')
  await preview.tap()
  await page.getByRole('heading', { name: 'Last edit before sync' }).waitFor()
  await page.getByRole('button', { name: /Click to sync now/ }).tap()
  await page.getByRole('button', { name: /^Notebook is synced/ }).waitFor()
  await explorer.tap()
  await page.reload()
  await page.getByRole('heading', { name: 'Updated notes' }).waitFor()
  await page.getByRole('heading', { name: 'Last edit before sync' }).waitFor()
  await checkWorkspace()
  assert.equal(await cells.count(), count)
  await snapshot('restored')
  // A wide example or table must not widen the surrounding phone instructions.
  await page.setViewportSize({ width: 320, height: 580 })
  for (const title of ['Editing And Running Cells', 'Keyboard Shortcuts']) {
    await more.tap()
    await page.getByLabel('Toggle Documentation panel').tap()
    await drawer.getByRole('treeitem', { name: title, exact: true }).tap()
    await checkWorkspace()
    const guide = page.getByRole('article').filter({
      has: page.getByRole('heading', { name: title, exact: true }),
    })
    await guide
      .getByText(/On a phone, tap|Use a phone without a keyboard/)
      .first()
      .waitFor()
    await snapshot(
      title === 'Keyboard Shortcuts' ? 'shortcuts' : 'editing-guide'
    )
    assert.ok(
      await guide.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return (
          rect.left >= 0 &&
          rect.right <= innerWidth &&
          el.scrollWidth <= el.clientWidth
        )
      }),
      `${title} must fit the screen`
    )
  }
  console.log(
    'PASS: mobile navigation, editing, rotation and desktop shortcuts'
  )
} catch (error) {
  await snapshot('failure')
  console.log((await page.locator('body').innerText()).slice(0, 500))
  throw error
} finally {
  await browser.close()
  await server?.close()
}
