// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'

import { releaseTools } from './releaseTools'

it('verifies selection and stages without activating; activation is conditional on the exact candidate', async () => {
  const api = {
    get: async () => ({
      selection: { kind: 'channel', name: 'latest' },
      active: { manifest: { releaseId: 'old' } },
      candidate: { releaseId: 'new' },
    }),
    check: vi.fn(),
    activate: vi.fn(),
    reloadTab: vi.fn(),
  }
  const [status, follow, activate] = releaseTools(
    api as unknown as NonNullable<Window['runmeVersions']>
  )
  expect(JSON.parse(await follow.execute({}))).toMatchObject({
    candidate: 'new',
    installed: 'old',
  })
  expect(api.check).toHaveBeenCalledWith({ kind: 'channel', name: 'latest' })
  expect(api.activate).not.toHaveBeenCalled()
  await expect(activate.execute({ releaseId: 'other' })).rejects.toThrow(
    'No matching'
  )
  await activate.execute({ releaseId: 'new' })
  expect(api.activate.mock.calls).toEqual([['new']])
  expect(status.annotations?.readOnlyHint).toBe(true)
})
