// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

import { migrateHistory } from './conversationStore'
import { listFeeds, saveFeed } from './savedFeeds'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

function denied(): never {
  throw new DOMException('Browser storage blocked', 'SecurityError')
}

it('keeps the built-in feeds available when browser storage access is denied', () => {
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(denied)
  expect(listFeeds().map((f) => f.id)).toContain('aisre')
  expect(() => saveFeed('Custom', 'env=prod')).toThrow(
    'Browser storage blocked'
  )
})

it('ignores a malformed record without hiding valid saved feeds', () => {
  const saved = saveFeed('Custom', 'env=prod')
  localStorage.setItem('runme.agentFeed.view.v1:' + crypto.randomUUID(), '{')
  expect(listFeeds()).toContainEqual(saved)
})

it('does not require the legacy session cache to connect', async () => {
  vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(denied)
  await expect(
    migrateHistory(
      { topic: 'events', subscription: 'reader' },
      'user@example.org',
      'scope'
    )
  ).resolves.toBeUndefined()
})
