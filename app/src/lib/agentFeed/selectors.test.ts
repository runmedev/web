import { expect, it } from 'vitest'

import { authorHandle, humanHandle } from './identity'
import { decodePost, mentionAttributes } from './pubsub'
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
it('keeps legacy history without projecting body fields into labels', () => {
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
    matchingPosts('direction=reply', [post, { ...post, id: 'two' }]).map(
      (p) => p.id
    )
  ).toEqual(['one', 'two'])
})
it('keeps progress, corrections and other authors while folding repeated final answers', () => {
  const post = (
    messageId: string,
    author: string,
    status: string,
    text: string
  ) =>
    decodePost({
      messageId,
      publishTime: '2026-01-01T01:00:00Z',
      data: btoa(JSON.stringify({ request_id: 'same', text, status })),
      attributes: {
        author,
        request_id: 'same',
        protocol: 'aisre-agent-v1',
        'mention/reader.example.org': 'true',
      },
    })
  const results = matchingPosts('mention/reader.example.org=true', [
    post('correction', 'reports.aisre', 'completed', 'Revised'),
    post('retry', 'reports.aisre', 'completed', 'Done'),
    post('other', 'alerts.aisre', 'completed', 'Done'),
    post('first', 'reports.aisre', 'completed', 'Done'),
    post('progress', 'reports.aisre', 'started', 'Started'),
    post('question', 'reports.aisre', '', 'Question'),
  ])
  expect(results.map((p) => p.id)).toEqual([
    'correction',
    'retry',
    'other',
    'progress',
    'question',
  ])
})
it('routes only explicit mentions, never an email or an inferred destination', () => {
  expect(
    mentionAttributes(
      'Ask me@host.test: @reports.aisre, @alert-handler and @all.'
    )
  ).toEqual({
    'mention/reports.aisre': 'true',
    'mention/alert-handler': 'true',
    'mention/all': 'true',
  })
  expect(mentionAttributes('just text')).toEqual({})
  expect(() => mentionAttributes('@bad/path/again')).toThrow()
})
it('keeps direct, team and global recipients independent', () => {
  const direct = mentionAttributes('(@Reports.AISRE), @reports.aisre.')
  expect(direct).toEqual({ 'mention/reports.aisre': 'true' })
  expect(compileSelector('mention/reports.aisre=true')(direct)).toBe(true)
  expect(compileSelector('mention/aisre=true')(direct)).toBe(false)
  expect(mentionAttributes('@aisre')).toEqual({ 'mention/aisre': 'true' })
  expect(mentionAttributes('@reports.aisre @aisre @all')).toEqual({
    ...direct,
    'mention/aisre': 'true',
    'mention/all': 'true',
  })
  expect(authorHandle('reports.aisre')).toBe('reports.aisre')
  expect(authorHandle('reader@example.org')).toBe('reader.example.org')
  expect(authorHandle('all')).toBeUndefined()
  expect(authorHandle('aisre')).toBeUndefined()
  for (const invalid of [
    '@aisre/reports',
    '@.aisre',
    '@reports..aisre',
    '@reports.-aisre',
    '@bad-.aisre',
  ]) {
    expect(() => mentionAttributes(invalid)).toThrow()
  }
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
    'alex@example.org (@Alex.Example.org), @alex.example.org. @alex @demo.aisre @all'
  )
  expect(attrs).toEqual({
    'mention/alex.example.org': 'true',
    'mention/alex': 'true',
    'mention/demo.aisre': 'true',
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

it('ignores quoted text, code, links, URLs and email addresses', () => {
  const text = [
    'Contact alex@example.org or https://example.org/(@hidden)',
    'https://example.org/**@hidden** and **alex@example.org**',
    'alex**@example.org** **\\@hidden** and `**@hidden**`',
    '[**@hidden**](https://example.org/@hidden)',
    '“Try **@hidden** and @hidden”',
    '"please @all" and ‘try @hidden’ and `ask @hidden`',
    '[@hidden](https://example.org) and \\@hidden',
    '',
    '> old message @hidden',
    '',
    '~~~',
    '@hidden',
    '~~~',
    '',
    '    @hidden',
    '',
    '@reports.aisre,@aisre',
  ].join('\n')
  expect(mentionAttributes(text)).toEqual({
    'mention/reports.aisre': 'true',
    'mention/aisre': 'true',
  })
})

it('selects before grouping and preserves ambiguous or incomplete answers', () => {
  const answer = (
    id: string,
    text = 'Done',
    overrides: Record<string, string> = {}
  ) =>
    decodePost({
      messageId: id,
      publishTime: '2026-01-01T00:00:00Z',
      data: btoa(
        JSON.stringify({ request_id: 'one', text, status: 'completed' })
      ),
      attributes: {
        protocol: 'aisre-agent-v1',
        request_id: 'one',
        author: 'reports.aisre',
        'mention/all': 'true',
        ...overrides,
      },
    })
  const long = 'x'.repeat(4000)
  const posts = [
    answer('outside', 'Done', { hidden: 'true' }),
    answer('inside'),
    answer('retry'),
    answer('different audience', 'Done', { 'mention/aisre': 'true' }),
    answer('unaddressed', 'Done', { 'mention/all': 'false' }),
    answer('mismatch', 'Done', { request_id: 'two' }),
    answer('long1', long + 'a'),
    answer('long2', long + 'b'),
  ]
  expect(matchingPosts('!hidden', posts).map((p) => p.id)).toEqual([
    'inside',
    'different audience',
    'unaddressed',
    'mismatch',
    'long1',
    'long2',
  ])
})
