import { describe, expect, it } from 'vitest'

import {
  type Conversation,
  OLYMPUS_TOPIC,
  UNATTRIBUTED,
  address,
  clientFor,
  projectEvent,
  resolveAddress,
  threadUri,
} from './conversations'

const route = {
  protocol: 'codex-rpc-v1',
  sender_type: 'app-server',
  sender_id: 'aisre-orca-codex',
  recipient_type: 'client',
  recipient_id: 'aisre-orca-client',
}
const frame = {
  method: 'item/completed',
  params: {
    threadId: 'thread-1',
    item: {
      type: 'agentMessage',
      id: 'a',
      text: '@other/else is content, not routing.',
    },
  },
}
describe('Olympus conversation projection', () => {
  it('learns only from the envelope; health checks and deltas are not chat', () => {
    expect(projectEvent(route, frame)).toMatchObject({
      executor: route.sender_id,
      thread: 'thread-1',
      kind: 'chat',
      item: 'a',
    })
    expect(projectEvent({}, frame)).toBeUndefined()
    expect(projectEvent({}, frame, true)?.executor).toBe(UNATTRIBUTED)
    expect(
      projectEvent(
        {
          ...route,
          recipient_type: 'app-server',
          recipient_id: 'orca',
          sender_type: 'adapter-readiness',
        },
        {}
      )
    ).toMatchObject({ executor: 'orca', kind: 'presence', thread: '' })
    expect(
      projectEvent(route, {
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread-1', delta: 'fragment' },
      })?.kind
    ).toBe('system')
  })
  it('preserves native response correlation and does not authorize an observed client route', () => {
    expect(
      projectEvent(route, {
        id: 'start-1',
        result: { thread: { id: 't1', name: 'Dad joke' } },
      })
    ).toMatchObject({
      rpc: 'start-1',
      peer: route.recipient_id,
      thread: 't1',
      name: 'dad-joke',
      response: 'started',
    })
    expect(clientFor(OLYMPUS_TOPIC, 'other')).toBeUndefined()
    expect(clientFor('other-topic', route.sender_id)).toBeUndefined()
  })
  it('uses stable thread IDs for ambiguous names; renaming changes only the address', () => {
    const row = (thread: string): Conversation => ({
      uri: threadUri('source', route.sender_id, thread),
      scope: 'source',
      executor: route.sender_id,
      thread,
      alias: 'same',
      named: true,
      unread: 0,
      updated: '',
    })
    const a = row('a'),
      b = row('b'),
      rows = [a, b]
    expect(address(a, rows)).toBe('@orca/a')
    expect(() => resolveAddress('@orca/same', rows)).toThrow()
    expect(resolveAddress('@orca/b', rows).uri).toBe(b.uri)
    expect(
      resolveAddress('@orca/dad-joke', [{ ...a, localAlias: 'dad-joke' }, b])
        .uri
    ).toBe(a.uri)
  })
})
