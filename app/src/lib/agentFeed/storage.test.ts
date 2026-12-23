// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

import { migrateHistory } from './conversationStore'
import {
  isCustomFeed,
  listFeeds,
  personalFeeds,
  postSender,
  requireFeed,
  saveFeed,
  saveSenderFeed,
} from './savedFeeds'
import { compileSelector } from './selectors'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

function denied(): never {
  throw new DOMException('Browser storage blocked', 'SecurityError')
}

it('keeps personal views scoped to the reader and never infers an author from a shared handle', () => {
  const author = 'a.b@example.org'
  const views = personalFeeds(author)
  const mine = requireFeed('my-posts', views)
  expect(isCustomFeed(mine)).toBe(false)
  expect(requireFeed('mentions', views).selector).toEqual(
    'mention/a.b.example.org=true'
  )
  expect(personalFeeds('a@b.example.org')[0]).toEqual(views[0])
  expect(compileSelector(mine.selector)({ author })).toBe(true)
  expect(compileSelector(mine.selector)({ author: 'a@b.example.org' })).toBe(
    false
  )
  expect(personalFeeds('a+b@example.org').map((f) => f.id)).toEqual([
    'my-posts',
  ])
  expect(personalFeeds()).toEqual([])
  expect(() => requireFeed('my-posts')).toThrow()
  expect(() => saveFeed('mentions', 'env=prod')).toThrow('already')
  expect(localStorage.length).toBe(0)
  const sender = 'olympus-aisre-ui'
  expect(postSender({ sender })).toEqual({ key: 'sender', value: sender })
  expect(saveSenderFeed(postSender({ sender, author })!).selector).toEqual(
    mine.selector
  )
  const agent = postSender({ sender, author: 'reports.aisre' })!
  expect(agent).toEqual({ key: 'author', value: 'reports.aisre' })
  expect(saveSenderFeed(agent).selector).toBe('author=reports.aisre')
})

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

it('requires alert metadata and leaves custom legacy selectors intact', () => {
  const match = compileSelector(requireFeed('alerts').selector)
  expect(match({ author: 'alerts.aisre' })).toBe(false)
  expect(match({ 'alert.state': 'open' })).toBe(true)
  const saved = saveFeed('History', 'event.type/alert=true,direction=reply')
  expect(requireFeed(saved.id)).toEqual(saved)
})
