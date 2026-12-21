import { expect, it } from 'vitest'

import { decodePost, mentionAttributes } from './pubsub'
import { humanHandle } from './identity'
import { compileSelector, matchingPosts } from './selectors'

it('ANDs requirements on literal, case-sensitive wire keys', () => {
  const m = compileSelector(
    'event.type/alert=true, environment == production, alert.state in (open, updated), !quiet'
  )
  const attrs = {
    'event.type/alert': 'true',
    environment: 'production',
    'alert.state': 'updated',
  }
  expect(m(attrs)).toBe(true)
  for (const change of [
    { 'alert.state': 'closed' },
    { quiet: '' },
    { environment: 'Production' },
  ])
    expect(m({ ...attrs, ...change } as Record<string, string>)).toBe(false)
  expect(m({})).toBe(false)
  expect(compileSelector('team!=sre,mode notin (demo),!env')({})).toBe(true)
  expect(compileSelector('empty,empty=')({ empty: '' })).toBe(true)
  expect(compileSelector('constructor')({})).toBe(false)
})
it.each([
  '',
  'x | y',
  'key in (oops',
  'x in ((y))',
  'foo/bar/baz',
  'UPPER.example/key',
  'a===b',
  'env in (a b)',
  'a=one,',
  'a exists',
  '!a=b',
  'name=' + 'x'.repeat(64),
])('rejects invalid selector %s', (s) =>
  expect(() => compileSelector(s)).toThrow()
)
it('does not project body fields into labels and deduplicates named replies after matching', () => {
  const wire = {
    messageId: 'one',
    publishTime: '2026-01-01T01:00:00Z',
    data: btoa(
      JSON.stringify({
        agent: 'aisre/eng',
        request_id: 'a',
        text: 'test',
        environment: 'prod',
      })
    ),
    attributes: { direction: 'reply', protocol: 'aisre-agent-v1' },
  }
  const post = decodePost(wire)
  expect(matchingPosts('environment=prod', [post])).toEqual([])
  expect(
    matchingPosts('direction=reply', [
      post,
      { ...post, id: 'two' },
      { ...post, replyAgent: 'another', id: 'three' },
    ]).map((p) => p.id)
  ).toEqual(['one', 'three'])
})
it('routes only explicit mentions, never an email or an inferred destination', () => {
  expect(
    mentionAttributes(
      'Ask me@host.test: @aisre/devinfra, @alert-handler and @all.'
    )
  ).toEqual({
    'mention.aisre/devinfra': 'true',
    'mention/alert-handler': 'true',
    'mention/all': 'true',
  })
  expect(mentionAttributes('just text')).toEqual({})
  expect(() => mentionAttributes('@bad/path/again')).toThrow()
})

it('matches quoted sender identities literally, including selector punctuation', () => {
  for (const sender of [
    'aisre/devinfra',
    'me@example.com',
    'A,env=prod',
    'Team (A)',
    'a"b',
  ]) {
    const match = compileSelector(
      'sender=' + JSON.stringify(sender) + ',env=prod'
    )
    expect(match({ sender, env: 'prod' })).toBe(true)
    expect(match({ sender: 'other', env: 'prod' })).toBe(false)
  }
})

it('normalizes explicit people alongside agents without inferring people from short names or emails', () => {
  const attrs = mentionAttributes(
    'alex@example.org (@Alex.Example.org), @alex.example.org. @alex @aisre/demo @all'
  )
  expect(attrs).toEqual({
    'mention/alex.example.org': 'true',
    'mention/alex': 'true',
    'mention.aisre/demo': 'true',
    'mention/all': 'true',
  })
  expect(compileSelector('mention/alex.example.org=true')(attrs)).toBe(true)
  for (const malformed of [
    '@a..example.org',
    '@a.b/c',
    '@a@b.org',
    '@a+b.example.org',
    '@' + 'a'.repeat(52) + '.example.org',
  ])
    expect(() => mentionAttributes(malformed)).toThrow()
  expect(humanHandle('A.B@EXAMPLE.ORG')).toBe('a.b.example.org')
  expect(humanHandle('a+b@example.org')).toBeUndefined()
  expect(humanHandle('a'.repeat(52) + '@example.org')).toBeUndefined()
  expect(humanHandle('a'.repeat(51) + '@example.org')).toHaveLength(63)
})
