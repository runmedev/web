// @vitest-environment jsdom
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import AgentFeedTab from './AgentFeedTab'
import {
  SidePanelProvider,
  useSidePanel,
} from '../../contexts/SidePanelContext'
import { googleClientManager } from '../../lib/googleClientManager'
import { PUBSUB_SCOPE } from '../../lib/agentFeed/authorization'
vi.mock('../../contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({ driveAccount: 'hint@example.org' }),
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete window.google
  sessionStorage.clear()
  localStorage.clear()
})

// Simulate the two rail navigation actions against the same mounted reader.
function ViewControls() {
  const { setAgentFeedView } = useSidePanel()
  return (
    <button onClick={() => setAgentFeedView('settings')}>Rail Settings</button>
  )
}

it.each([true, false])(
  'explicitly connects, reads and replies (automatic personal subscription: %s)',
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
    render(
      <SidePanelProvider>
        <ViewControls />
        <AgentFeedTab selected />
      </SidePanelProvider>
    )
    expect(
      screen.getByRole('heading', { name: 'No feed connected' })
    ).toBeTruthy()
    expect(screen.queryByLabelText('Topic')).toBeNull()
    fireEvent.click(screen.getByText('Rail Settings'))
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
    await screen.findByText('robot A')
    expect(screen.getByText('robot B')).toBeTruthy()
    expect(screen.queryByLabelText('Topic')).toBeNull()
    fireEvent.click(screen.getByText('Rail Settings'))
    expect(screen.queryByText('robot B')).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Disconnect to change settings' })
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to feed' }))
    expect(screen.getByText('robot B')).toBeTruthy()
    expect(init).toHaveBeenCalledTimes(1)
    expect(init.mock.calls[0][0]).toMatchObject({
      client_id: 'shared-client',
      login_hint: 'hint@example.org',
      include_granted_scopes: false,
    })
    expect(init.mock.calls[0][0].scope).not.toMatch(
      /cloud-platform|auth\/drive/
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply' })[0])
    fireEvent.change(screen.getByLabelText('Reply to robot B'), {
      target: { value: 'acknowledged' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Publish reply' }))
    await screen.findByText('Published reply · confirmed')
    expect(screen.getByText('acknowledged')).toBeTruthy()
    expect(published).toMatchObject({ attributes: { reply_to: 'm1' } })
    expect(requests.filter((u) => u.endsWith(':publish'))).toHaveLength(1)
    expect(
      JSON.stringify({ ...sessionStorage, ...localStorage })
    ).not.toContain('only-feed')
  }
)
