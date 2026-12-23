// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  cachedPost,
  decodePost,
  ensureFeedSubscription,
  historyKey,
  publishAgentRequest,
  pullBatch,
  recordPosts,
  replyTarget,
  validateConfig,
} from './pubsub'

const config = {
  topic: 'projects/demo-project/topics/events',
  subscription: 'projects/demo-project/subscriptions/feed-reader',
}
const grant = {
  email: 'reader@example.org',
  accessToken: 'fixture',
  expiresAt: Date.now() + 600000,
}
const signal = new AbortController().signal
const wire = {
  messageId: '111',
  publishTime: '2026-01-01T10:10:10Z',
  attributes: { agent: 'worker-1' },
  data: btoa('hello'),
}
const http = vi.fn()
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status })
beforeEach(() => {
  http.mockReset()
  vi.stubGlobal('fetch', http)
  sessionStorage.clear()
})
afterEach(() => vi.unstubAllGlobals())

describe('Pub/Sub timeline', () => {
  it('publishes an untagged post without implicitly mentioning an agent', async () => {
    http.mockResolvedValueOnce(json({ messageIds: ['broker-123'] }))
    const id = await publishAgentRequest(
      config,
      grant,
      'New incident update',
      signal
    )
    const [message] = JSON.parse(http.mock.calls[0][1].body).messages
    expect(message.attributes).toEqual({
      protocol: 'aisre-agent-v1',
      author: grant.email,
      request_id: id,
    })
    expect(JSON.parse(atob(message.data))).toEqual({
      text: 'New incident update',
      request_id: id,
    })
    expect(decodePost({ ...wire, ...message }).author).toBe(grant.email)
  })
  it('publishes one exact key per address and no inferred team or reply route', async () => {
    for (const handles of [
      ['reports.aisre'],
      ['aisre'],
      ['reports.aisre', 'aisre', 'all', 'reader.example.org'],
    ]) {
      const text = handles.map((h) => '@' + h).join(' ') + ' check this'
      http.mockResolvedValueOnce(json({ messageIds: ['receipt'] }))
      const id = await publishAgentRequest(config, grant, text, signal)
      const [message] = JSON.parse(http.mock.calls.at(-1)![1].body).messages
      expect(JSON.parse(atob(message.data))).toEqual({ request_id: id, text })
      expect(message.attributes).toEqual({
        protocol: 'aisre-agent-v1',
        author: grant.email,
        request_id: id,
        ...Object.fromEntries(handles.map((h) => ['mention/' + h, 'true'])),
      })
    }
  })
  it.each([
    '**@reports.aisre** check that',
    '*@reports.aisre*',
    '_@reports.aisre_',
    '***@reports.aisre***',
    'Please ask @reports.aisre…',
    'Please **ask _@reports.aisre_**…',
  ])(
    'routes emphasized prose without changing the published text: %s',
    async (text) => {
      http.mockResolvedValueOnce(json({ messageIds: ['receipt'] }))
      await publishAgentRequest(config, grant, text, signal)
      const [message] = JSON.parse(http.mock.calls[0][1].body).messages
      expect(message.attributes['mention/reports.aisre']).toBe('true')
      expect(decodePost({ ...wire, ...message }).text).toBe(text)
    }
  )
  it('keeps legacy senders and agent answers distinct from human bylines', () => {
    const attributes = { sender: 'olympus-aisre-ui' }
    expect(decodePost({ ...wire, attributes }).author).toBe(attributes.sender)
    const data = btoa(JSON.stringify({ agent: 'aisre/demo', request_id: 'r1' }))
    expect(decodePost({ ...wire, data, attributes })).toMatchObject({
      author: 'aisre/demo',
      requestId: 'r1',
    })
  })
  it('confines names to fixed Google resource paths', () => {
    expect(validateConfig(config)).toEqual(config)
    for (const topic of [
      'https://example.org',
      'projects/q/topics/../subscriptions/abc',
      'projects/q/topics/x?steal',
      'projects/q/subscriptions/my-topic',
    ])
      expect(() => validateConfig({ ...config, topic })).toThrow()
  })
  it('refuses a different topic or non-pull subscription before consuming anything', async () => {
    for (const metadata of [
      { topic: 'projects/demo/topics/other' },
      {
        topic: config.topic,
        pushConfig: { pushEndpoint: 'https://example.org/push' },
      },
      { topic: config.topic, detached: true },
    ]) {
      http.mockResolvedValueOnce(json(metadata))
      await expect(
        ensureFeedSubscription(config, grant, signal)
      ).rejects.toThrow()
    }
    expect(
      http.mock.calls.every(
        ([url, opt]) =>
          url === 'https://pubsub.googleapis.com/v1/' + config.subscription &&
          opt.method === 'GET'
      )
    ).toBe(true)
  })
  const automatic = { topic: config.topic, subscription: '' }
  const personal = {
    topic: config.topic,
    subscription: 'projects/demo-project/subscriptions/runme-reader',
  }
  const path = 'https://pubsub.googleapis.com/v1/' + personal.subscription

  it.each(['', personal.subscription])(
    'creates only the missing personal reader (%s)',
    async (subscription) => {
      http
        .mockResolvedValueOnce(json({}, 404))
        .mockResolvedValueOnce(json(personal))
      await expect(
        ensureFeedSubscription({ ...automatic, subscription }, grant, signal)
      ).resolves.toEqual(personal)
      expect(http.mock.calls.map(([url, opts]) => [url, opts.method])).toEqual([
        [path, 'GET'],
        [path, 'PUT'],
      ])
      expect(JSON.parse(http.mock.calls[1][1].body)).toEqual({
        topic: config.topic,
        expirationPolicy: { ttl: '86400s' },
        messageRetentionDuration: '86400s',
      })
    }
  )
  it('reuses a personal reader without mutating its configuration', async () => {
    http.mockResolvedValueOnce(json(personal))
    await expect(
      ensureFeedSubscription(automatic, grant, signal)
    ).resolves.toEqual(personal)
    expect(http.mock.calls.map(([url, opts]) => [url, opts.method])).toEqual([
      [path, 'GET'],
    ])
  })
  it.each([config.topic, 'projects/demo-project/topics/other'])(
    'verifies the winner of concurrent creation: %s',
    async (topic) => {
      http
        .mockResolvedValueOnce(json({}, 404))
        .mockResolvedValueOnce(json({}, 409))
        .mockResolvedValueOnce(json({ topic }))
      const result = ensureFeedSubscription(automatic, grant, signal)
      if (topic === config.topic)
        await expect(result).resolves.toEqual(personal)
      else await expect(result).rejects.toThrow('not attached')
      expect(http.mock.calls.map(([url, opts]) => [url, opts.method])).toEqual([
        [path, 'GET'],
        [path, 'PUT'],
        [path, 'GET'],
      ])
    }
  )
  it.each([403, 401, 500])(
    'does not attempt creation after GET %i',
    async (status) => {
      http.mockResolvedValueOnce(json({}, status))
      await expect(
        ensureFeedSubscription(automatic, grant, signal)
      ).rejects.toThrow(String(status))
      expect(http).toHaveBeenCalledTimes(1)
    }
  )
  it('does not create a missing override or expose another user’s feed automatically', async () => {
    http.mockResolvedValueOnce(json({}, 404))
    await expect(
      ensureFeedSubscription(
        personal,
        { ...grant, email: 'other@example.org' },
        signal
      )
    ).rejects.toThrow('404')
    expect(http).toHaveBeenCalledTimes(1)
  })
  it('reports the IAM permissions needed to create a personal subscription', async () => {
    http
      .mockResolvedValueOnce(json({}, 404))
      .mockResolvedValueOnce(json({}, 403))
    await expect(
      ensureFeedSubscription(automatic, grant, signal)
    ).rejects.toThrow('pubsub.topics.attachSubscription')
    expect(http).toHaveBeenCalledTimes(2)
  })
  it('records before acknowledging, deduplicates deliveries, separates readers', async () => {
    const key = historyKey(config, grant.email)
    for (let i = 0; i < 2; i++) {
      http.mockResolvedValueOnce(
        json({ receivedMessages: [{ ackId: 'ack' + i, message: wire }] })
      )
      http.mockImplementationOnce(async (url, options) => {
        expect(url).toBe(
          'https://pubsub.googleapis.com/v1/' +
            config.subscription +
            ':acknowledge'
        )
        expect(JSON.parse(options.body)).toEqual({ ackIds: ['ack' + i] })
        expect(JSON.parse(sessionStorage.getItem(key)!)).toHaveLength(1)
        return json({})
      })
      await pullBatch(config, grant, signal, (b) => {
        recordPosts(sessionStorage, key, b)
      })
    }
    expect(recordPosts(sessionStorage, key, [])[0]).toMatchObject({
      author: 'worker-1',
      text: 'hello',
    })
    expect(
      recordPosts(sessionStorage, historyKey(config, 'other'), [])
    ).toEqual([])
  })
  it('never acknowledges failed storage or records/acks a cancelled pull', async () => {
    const batch = () =>
      json({ receivedMessages: [{ ackId: 'a', message: wire }] })
    http.mockResolvedValueOnce(batch())
    await expect(
      pullBatch(config, grant, signal, async () => {
        throw Error('quota')
      })
    ).rejects.toThrow('quota')
    const abort = new AbortController(),
      record = vi.fn()
    http.mockImplementationOnce(async () => {
      abort.abort()
      return batch()
    })
    await expect(
      pullBatch(config, grant, abort.signal, record)
    ).rejects.toThrow()
    expect(record).not.toHaveBeenCalled()
    expect(http).toHaveBeenCalledTimes(2)
  })
  it('sorts and caps history, keeping the server version of repeated IDs', () => {
    const posts = Array.from({ length: 120 }, (_, i) => ({
      ...decodePost(wire),
      id: String(i),
      time: new Date(i * 1000).toISOString(),
    }))
    const key = historyKey(config, 'me')
    const result = recordPosts(sessionStorage, key, posts.reverse())
    expect(result).toHaveLength(100)
    expect(result[0].id).toBe('119')
    expect(
      recordPosts(sessionStorage, key, [{ ...result[0], text: 'echo' }])[0].text
    ).toBe('echo')
  })
  it('replies to the explicit author using the original request ID', async () => {
    const parent = decodePost({
      ...wire,
      attributes: {
        protocol: 'aisre-agent-v1',
        author: 'alex@example.org',
        request_id: 'one',
        'mention/all': 'true',
      },
      data: btoa(JSON.stringify({ request_id: 'one', text: '@all help' })),
    })
    const reply = replyTarget(parent)
    expect(reply).toEqual({ handle: 'alex.example.org', requestId: 'one' })
    expect(replyTarget({ ...parent, requestId: 'two' })).toBeUndefined()
    await expect(
      publishAgentRequest(config, grant, '@all hello', signal, reply)
    ).rejects.toThrow('Include @alex.example.org')
    expect(http).not.toHaveBeenCalled()
    http.mockResolvedValueOnce(json({ messageIds: ['222'] }))
    const text = '@alex.example.org Check ✅'
    await publishAgentRequest(config, grant, text, signal, reply)
    const [msg] = JSON.parse(http.mock.calls[0][1].body).messages
    expect(msg.attributes).toEqual({
      author: grant.email,
      protocol: 'aisre-agent-v1',
      request_id: 'one',
      'mention/alex.example.org': 'true',
    })
    expect(decodePost({ ...wire, ...msg })).toMatchObject({
      text,
      requestId: 'one',
    })
  })
  it('does not invent success or retry a failed publish', async () => {
    http.mockResolvedValueOnce(json({}, 403)).mockResolvedValueOnce(json({}))
    await expect(
      publishAgentRequest(config, grant, 'Hello', signal)
    ).rejects.toThrow('403')
    await expect(
      publishAgentRequest(config, grant, 'Hello', signal)
    ).rejects.toThrow('not confirmed')
    await expect(
      publishAgentRequest(config, grant, '  ', signal)
    ).rejects.toThrow()
    expect(http).toHaveBeenCalledTimes(2)
  })
})

it.each([true, false])(
  'recreates a verified personal reader in the requested cross-project subscription project (explicit: %s)',
  async (explicit) => {
    const sub = 'projects/reader-project/subscriptions/runme-reader'
    http
      .mockResolvedValueOnce(json({}, 404))
      .mockResolvedValueOnce(json({ topic: config.topic }))
    const settings = {
      topic: config.topic,
      subscriptionProject: 'reader-project',
      subscription: explicit ? sub : '',
    }
    expect(await ensureFeedSubscription(settings, grant, signal)).toEqual({
      topic: config.topic,
      subscription: sub,
    })
    expect(http.mock.calls.map(([url, opts]) => [url, opts.method])).toEqual(
      ['GET', 'PUT'].map((m) => ['https://pubsub.googleapis.com/v1/' + sub, m])
    )
    expect(() =>
      validateConfig({
        ...settings,
        subscription: sub,
        subscriptionProject: 'wrong-project',
      })
    ).toThrow('specified subscription project')
  }
)

it('uses the reader project for all Pub/Sub requests, including cross-project replies', async () => {
  const reader = {
    ...config,
    subscription: 'projects/personal-project/subscriptions/runme-reader',
  }
  http
    .mockResolvedValueOnce(json({}, 404))
    .mockResolvedValueOnce(json({ topic: config.topic }))
  await ensureFeedSubscription(reader, grant, signal)
  http
    .mockResolvedValueOnce(
      json({ receivedMessages: [{ ackId: 'one', message: wire }] })
    )
    .mockResolvedValueOnce(json({}))
  await pullBatch(reader, grant, signal, () => {})
  http.mockResolvedValueOnce(json({ messageIds: ['test'] }))
  await publishAgentRequest(reader, grant, 'test', signal)
  expect(
    http.mock.calls.map(([, o]) => o.headers['X-Goog-User-Project'])
  ).toEqual(Array(5).fill('personal-project'))
})

it.each([
  'SERVICE_DISABLED',
  'USER_PROJECT_DENIED',
  'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
])(
  'distinguishes %s from resource IAM denial without exposing raw Google errors',
  async (reason) => {
    http.mockResolvedValueOnce(
      json(
        {
          error: {
            message: 'should-not-appear',
            details: [
              { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason },
            ],
          },
        },
        403
      )
    )
    const error = await ensureFeedSubscription(config, grant, signal).catch(
      (e) => e
    )
    expect(error.message).toContain(reason)
    expect(error.message).toContain('GET ' + config.subscription)
    expect(error.message).toContain('quota project demo-project')
    expect(error.message).not.toContain('should-not-appear')
    expect(error.message).not.toContain(grant.accessToken)
  }
)

it('projects only the payload, including older attribute-only cache entries', () => {
  const post = (body: unknown) =>
    decodePost({ ...wire, data: btoa(JSON.stringify(body)) })
  const attributes = {
    protocol: 'aisre-agent-v1',
    agent: 'aisre/devinfra',
    heartbeat: 'id',
    direction: 'request',
  }
  const heartbeat = decodePost({ ...wire, data: undefined, attributes })
  expect(heartbeat.text).toBe('')
  expect(heartbeat.author).toBe('aisre/devinfra')
  expect(
    cachedPost({
      ...heartbeat,
      payloadVersion: undefined,
      text: JSON.stringify(attributes),
    }).text
  ).toBe('')
  expect(
    post({
      payload: { markdown: '**Read** [report](https://example.org)' },
      direction: 'reply',
    }).text
  ).toBe('**Read** [report](https://example.org)')
  expect(post({ agent: 'aisre', text: 'Hello' }).text).toBe('Hello')
  expect(post('Plain message').text).toBe('Plain message')
})

it('expands only a personal subscription template, in its configured project, after Google identifies the reader', async () => {
  const topic =
    'projects/olympus-executor-prod-449501/topics/olympus-executor-events'
  const subscription = 'projects/olympus-dev-449501/subscriptions/runme-${USER}'
  for (const username of ['alice', 'bob']) {
    http.mockResolvedValueOnce(json({ topic }))
    const resolved = await ensureFeedSubscription(
      { topic, subscription },
      { ...grant, email: username + '@openai.com' },
      signal
    )
    expect(resolved.subscription).toBe(
      'projects/olympus-dev-449501/subscriptions/runme-' + username
    )
    expect(http.mock.lastCall?.[0]).toBe(
      'https://pubsub.googleapis.com/v1/' + resolved.subscription
    )
  }
  expect(() =>
    validateConfig({
      topic,
      subscription: subscription.replace('runme-', 'shared-'),
    })
  ).toThrow()
})
