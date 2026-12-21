import type { RegisteredAppTool } from '../lib/runtime/desktopTools'
import type {} from './runtime'

/** Project the launcher state, not its internal worker/control records, across WebMCP. */
async function status(api: NonNullable<Window['runmeVersions']>) {
  const state = await api.get()
  return {
    selection: state.selection,
    installed: state.active?.manifest.releaseId ?? null,
    running: window.runmeRelease?.active.manifest.releaseId ?? null,
    candidate: state.candidate?.releaseId ?? null,
    transition: state.transition?.phase ?? null,
  }
}

/** These tools live in the independently updated launcher, even if the installed app predates them. */
export function releaseTools(
  api: NonNullable<Window['runmeVersions']>
): RegisteredAppTool[] {
  const empty = { type: 'object', properties: {}, additionalProperties: false }
  return [
    {
      name: 'GetReleaseStatus',
      title: 'Get release status',
      description:
        'Read the channel, verified candidate, installed release and release running in this tab. Does not download or reload.',
      inputSchema: empty,
      annotations: { readOnlyHint: true, untrustedContentHint: false },
      execute: async () => JSON.stringify(await status(api)),
    },
    {
      name: 'FollowLatestRelease',
      title: 'Follow latest release',
      description:
        'Select latest for this browser profile and stage its verified build. Does not activate, reload, publish or promote a channel.',
      inputSchema: empty,
      annotations: { readOnlyHint: false, untrustedContentHint: false },
      execute: async () => {
        await api.check({ kind: 'channel', name: 'latest' })
        const result = await status(api)
        if (
          result.selection.kind !== 'channel' ||
          result.selection.name !== 'latest' ||
          !result.candidate
        )
          throw new Error(
            'Selection changed during download; inspect GetReleaseStatus.'
          )
        return JSON.stringify(result)
      },
    },
    {
      name: 'ActivateRelease',
      title: 'Activate staged release',
      description:
        'Activate the exact verified candidate returned by FollowLatestRelease and update this tab using the launcher’s normal save/reload safeguards. After navigation, rediscover tools and verify running with GetReleaseStatus.',
      inputSchema: {
        ...empty,
        properties: { releaseId: { type: 'string' } },
        required: ['releaseId'],
      },
      annotations: { readOnlyHint: false, untrustedContentHint: false },
      execute: async ({ releaseId }) => {
        const before = await status(api)
        if (
          typeof releaseId !== 'string' ||
          !releaseId ||
          before.candidate !== releaseId ||
          before.transition
        )
          throw new Error(
            'No matching ready candidate. Inspect GetReleaseStatus.'
          )
        if (before.installed !== releaseId) {
          if (!api.activate)
            throw new Error('This launcher cannot activate by ID.')
          await api.activate(releaseId)
        } else if (before.running !== releaseId) {
          if (!api.reloadTab)
            throw new Error('This launcher cannot reload this tab.')
          await api.reloadTab()
        }
        return JSON.stringify(await status(api))
      },
    },
  ]
}
