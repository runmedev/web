// @vitest-environment jsdom
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from '@testing-library/react'
import { useState, useEffect } from 'react'
import { settingsUri } from '../../lib/agentFeed/conversations'
import { WORKSPACE_DOCUMENT_FOCUS_EVENT } from '../../lib/workspaceDocuments/workspaceDocumentController'
import { AgentFeedTab } from './feedOutlet'
import { afterEach, expect, it, vi } from 'vitest'
import { tourUiController } from '../../lib/tourUiController'
import { AgentFeedHost } from './AgentFeedTab'
import { SidePanelProvider } from '../../contexts/SidePanelContext'
import { googleClientManager } from '../../lib/googleClientManager'
import { PUBSUB_SCOPE } from '../../lib/agentFeed/authorization'
vi.mock('../../contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({ driveAccount: 'hint@example.org' }),
}))
// Unit tests isolate OAuth and transport. The browser CUJ exercises the real Dexie store.
vi.mock('../../lib/agentFeed/conversationStore', () => ({
  ingest: vi.fn(),
  listDirectory: async () => [],
  markRead: vi.fn(),
  readEntries: async () => [],
  diagnosticsUri: (s: string) => s + '/unassigned',
  sourceScope: async () => 'test-scope',
  migrateHistory: vi.fn(),
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete window.google
  sessionStorage.clear()
  localStorage.clear()
})

// The real workspace registers only the selected document outlet.
function WorkspaceSlot() {
  const [uri, setUri] = useState('')
  useEffect(() => {
    const focus = (e: Event) => setUri((e as CustomEvent).detail.uri)
    window.addEventListener(WORKSPACE_DOCUMENT_FOCUS_EVENT, focus)
    return () =>
      window.removeEventListener(WORKSPACE_DOCUMENT_FOCUS_EVENT, focus)
  }, [])
  return <AgentFeedTab uri={uri} selected={uri === settingsUri} />
}

it.each([true, false])(
  'explicitly connects and reads only its dedicated subscription (automatic personal subscription: %s)',
  async (automatic) => {
    const topic = 'projects/test/topics/events',
      sub =
        'projects/test/subscriptions/' +
        (automatic ? 'runme-actual' : 'my-reader')
    let published: { attributes: { reply_to: string } } | null = null
    const init = vi.fn((opts) => ({
      callback: opts.callback,
      requestAccessToken: () =>
        opts.callback({
          access_token: 'only-feed',
          expires_in: 3600,
          scope: PUBSUB_SCOPE,
        }),
    }))
    window.google = { accounts: { oauth2: { initTokenClient: init } } }
    vi.spyOn(googleClientManager, 'getOAuthClient').mockReturnValue({
      clientId: 'shared-client',
      authFlow: 'implicit',
      authUxMode: 'popup',
    })
    const requests: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, opts: RequestInit) => {
        requests.push(url)
        let res: unknown = {}
        if (url.endsWith('/userinfo'))
          res = { email: 'actual@example.org', verified_email: true }
        else if (url.endsWith(sub)) {
          if (automatic && opts.method === 'GET')
            return new Response('{}', { status: 404 })
          expect(opts.method).toBe(automatic ? 'PUT' : 'GET')
          res = { topic }
        } else if (url.endsWith(':pull'))
          res = {
            receivedMessages: ['robot A', 'robot B'].map((agent, i) => ({
              ackId: 'a' + i,
              message: {
                messageId: 'm' + i,
                publishTime: new Date(i * 1000).toISOString(),
                attributes: { agent },
                data: btoa('Update ' + i),
              },
            })),
          }
        else if (url.endsWith(':publish')) {
          published = JSON.parse(opts.body as string).messages[0]
          res = { messageIds: ['confirmed'] }
        }
        return new Response(JSON.stringify(res))
      })
    )
    tourUiController.setActivePanel('agent-feed')
    render(
      <SidePanelProvider>
        <WorkspaceSlot />
        <AgentFeedHost />
      </SidePanelProvider>
    )
    expect(
      screen.getByRole('heading', { name: 'No feed connected' })
    ).toBeTruthy()
    expect(screen.queryByLabelText('Topic')).toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: 'Open agent feed settings' })
    )
    expect(
      screen.getByRole('heading', { name: 'Settings & Configuration' })
    ).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Topic'), {
      target: { value: topic },
    })
    if (!automatic)
      fireEvent.change(screen.getByLabelText('Pull subscription'), {
        target: { value: sub },
      })
    fireEvent.click(screen.getByRole('checkbox'))
    const connect = screen.getByRole('button', { name: 'Connect with Google' })
    await waitFor(() =>
      expect((connect as HTMLButtonElement).disabled).toBe(false)
    )
    expect(requests).toEqual([])
    fireEvent.click(connect)
    await screen.findByRole('heading', { name: 'Agents' })
    await waitFor(() =>
      expect(requests.some((u) => u.endsWith(':acknowledge'))).toBe(true)
    )
    expect(screen.queryByText('Update 0')).toBeNull()
    expect(screen.getByRole('button', { name: 'Compose' })).toBeTruthy()
    fireEvent.click(
      screen.getByRole('button', { name: 'Open agent feed settings' })
    )
    expect(screen.getByLabelText('Filter conversations')).toBeTruthy()
    expect(screen.getByText(/Connected · actual@example.org/)).toBeTruthy()
    expect(init).toHaveBeenCalledTimes(1)
    expect(init.mock.calls[0][0]).toMatchObject({
      client_id: 'shared-client',
      login_hint: 'hint@example.org',
      include_granted_scopes: false,
    })
    expect(init.mock.calls[0][0].scope).not.toMatch(
      /cloud-platform|auth\/drive/
    )
    expect(published).toBeNull()
    expect(
      JSON.stringify({ ...sessionStorage, ...localStorage })
    ).not.toContain('only-feed')
  }
)

it('configures and opens both views via WebMCP without connecting; Connect uses the same reader and requires confirmation', async () => {
  const { agentFeedTools } = await import('../../lib/agentFeed/tools')
  const tools = Object.fromEntries(agentFeedTools().map((t) => [t.name, t]))
  const config = {
    topic: 'projects/prod/topics/events',
    subscription: '',
    subscriptionProject: 'dev-project',
  }
  const http = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith('/userinfo')
            ? { email: 'me@example.org', verified_email: true }
            : url.endsWith('/subscriptions/runme-me')
              ? { topic: config.topic }
              : {}
        )
      )
  )
  vi.stubGlobal('fetch', http)
  window.google = {
    accounts: {
      oauth2: {
        initTokenClient: vi.fn((opts) => ({
          callback: opts.callback,
          requestAccessToken: () =>
            opts.callback({
              access_token: 'fixture',
              expires_in: 3600,
              scope: PUBSUB_SCOPE,
            }),
        })),
      },
    },
  }
  vi.spyOn(googleClientManager, 'getOAuthClient').mockReturnValue({
    clientId: 'test',
    authFlow: 'implicit',
    authUxMode: 'popup',
  })
  await tools.ConfigureAgentFeed.execute(config)
  render(
    <SidePanelProvider>
      <WorkspaceSlot />
      <AgentFeedHost />
    </SidePanelProvider>
  )
  await tools.ShowAgentFeed.execute({ view: 'settings' })
  expect(
    (screen.getByLabelText('Subscription project') as HTMLInputElement).value
  ).toBe('dev-project')
  await tools.ShowAgentFeed.execute({ view: 'feed' })
  expect(screen.getByText('No feed connected')).toBeTruthy()
  await expect(
    tools.ConnectAgentFeed.execute({ dedicatedSubscriptionConfirmed: false })
  ).rejects.toThrow('Confirm')
  expect(http).not.toHaveBeenCalled()
  const requestUserInteraction = vi.fn((fn) => fn())
  await tools.ConnectAgentFeed.execute(
    { dedicatedSubscriptionConfirmed: true },
    { requestUserInteraction }
  )
  expect(requestUserInteraction).toHaveBeenCalledOnce()
  await screen.findByText(/Listening/)
  const status = JSON.parse(
    await tools.GetAgentFeed.execute({ includeMessages: true })
  )
  expect(status).toMatchObject({
    view: 'settings',
    directoryVisible: true,
    settingsVisible: true,
    connected: { subscription: 'projects/dev-project/subscriptions/runme-me' },
    messages: [],
  })
  expect(JSON.stringify(status)).not.toContain('fixture')
  expect(() => tools.ConfigureAgentFeed.execute(config)).toThrow('Disconnect')
  await tools.DisconnectAgentFeed.execute({})
  await screen.findByText('Connect a feed')
})
