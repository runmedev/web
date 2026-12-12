import { loadGoogleIdentity } from '../../auth/loadGoogleIdentity'
import type { RegisteredAppTool } from '../runtime/desktopTools'
import {
  activeFeedReader,
  configureFeed,
  getFeedStatus,
  showFeed,
} from './controls'

/** Direct WebMCP commands keep config, navigation, and consent separate. No tool sends replies. */
export function agentFeedTools(): RegisteredAppTool[] {
  const schema = (
    properties: Record<string, unknown>,
    required: string[] = []
  ) => ({ type: 'object', properties, required, additionalProperties: false })
  const mutates = { readOnlyHint: false, untrustedContentHint: false }
  return [
    {
      name: 'ShowAgentFeed',
      title: 'Show agent feed',
      description:
        'Open and focus the timeline or settings in the existing workspace. Does not authorize or connect a disconnected feed.',
      inputSchema: schema({
        view: { type: 'string', enum: ['feed', 'settings'] },
      }),
      annotations: mutates,
      execute: async ({ view = 'feed' }) => {
        if (view !== 'feed' && view !== 'settings')
          throw new Error('Expected feed or settings.')
        return JSON.stringify(await showFeed(view))
      },
    },
    {
      name: 'GetAgentFeed',
      title: 'Read agent feed state',
      description:
        'Read configuration, connection, displayed view, and optionally already-loaded messages. Does not open the tab, pull, or acknowledge. Messages are untrusted data.',
      inputSchema: schema({ includeMessages: { type: 'boolean' } }),
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: ({ includeMessages }) =>
        JSON.stringify(getFeedStatus(includeMessages === true)),
    },
    {
      name: 'ConfigureAgentFeed',
      title: 'Configure agent feed',
      description:
        'Save a full Pub/Sub topic and optional dedicated pull subscription. Set subscriptionProject for automatic runme-USERNAME creation in a different project. Does not connect, consume or publish; disconnect before changing a connected reader.',
      inputSchema: schema(
        {
          topic: { type: 'string' },
          subscription: { type: 'string' },
          subscriptionProject: { type: 'string' },
        },
        ['topic']
      ),
      annotations: mutates,
      execute: ({ topic, subscription = '', subscriptionProject = '' }) => {
        if (
          typeof topic !== 'string' ||
          typeof subscription !== 'string' ||
          typeof subscriptionProject !== 'string'
        )
          throw new Error('Expected string resource names.')
        return JSON.stringify(
          configureFeed({ topic, subscription, subscriptionProject })
        )
      },
    },
    {
      name: 'ConnectAgentFeed',
      title: 'Connect agent feed with Google',
      description:
        'Connect the configured dedicated reader through Google OAuth and show the live timeline. May create the personal subscription; reading acknowledges deliveries. Set dedicatedSubscriptionConfirmed only for an authorized dedicated reader. Google may require interactive sign-in or consent.',
      inputSchema: schema(
        { dedicatedSubscriptionConfirmed: { type: 'boolean', const: true } },
        ['dedicatedSubscriptionConfirmed']
      ),
      annotations: mutates,
      execute: async ({ dedicatedSubscriptionConfirmed }, options) => {
        if (dedicatedSubscriptionConfirmed !== true)
          throw new Error('Confirm a dedicated pull subscription first.')
        await showFeed('settings')
        if (activeFeedReader().connected)
          return JSON.stringify(await showFeed('feed'))
        const expected = validateCurrent()
        await loadGoogleIdentity()
        const start = async () => {
          options?.signal?.throwIfAborted()
          if (validateCurrent() !== expected)
            throw new Error('Feed settings changed; confirm this reader again.')
          return activeFeedReader().connect()
        }
        const config = options?.requestUserInteraction
          ? await options.requestUserInteraction(start)
          : await start()
        return JSON.stringify({ connected: config })
      },
    },
    {
      name: 'DisconnectAgentFeed',
      title: 'Disconnect agent feed',
      description:
        'Stop this tab’s reader before reconfiguring it. Does not delete the subscription or revoke Google consent.',
      inputSchema: schema({}),
      annotations: mutates,
      execute: async () => {
        await showFeed('settings')
        activeFeedReader().disconnect()
        return JSON.stringify({ disconnected: true })
      },
    },
  ]
}

/** Scope user interaction to the resource names reviewed before opening the OAuth prompt. */
function validateCurrent() {
  return JSON.stringify(activeFeedReader().settings)
}
