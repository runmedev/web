// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'

import { cacheContext, rememberSource, restoreSource } from './cachedSource'

afterEach(() => sessionStorage.clear())
it('restores only the same tab, account context and source; disconnect forgets the bookmark', () => {
  const config = {
    topic: 'topic',
    subscription: '',
    subscriptionProject: 'dev',
  }
  const context = cacheContext(config, 'drive@example.org')
  const source = { context, scope: 'a'.repeat(64), email: 'feed@example.org' }
  rememberSource(source)
  expect(restoreSource(context)).toEqual(source)
  for (const other of [
    cacheContext(config, null),
    cacheContext(config, 'other@example.org'),
    cacheContext({ ...config, topic: 'other' }, 'drive@example.org'),
    cacheContext(
      { ...config, subscriptionProject: 'other' },
      'drive@example.org'
    ),
    cacheContext({ ...config, subscription: 'other' }, 'drive@example.org'),
  ])
    expect(restoreSource(other)).toBeNull()
  rememberSource(null)
  expect(restoreSource(context)).toBeNull()
})
