import { expect, it, vi } from 'vitest'
import { findDriveAncestors } from './driveFolderAncestry'

it('only requests ancestry when needed and stops at the first matching ancestor', async () => {
  const get = vi.fn(async (id: string) => (id === 'child' ? ['wanted'] : []))
  expect(await findDriveAncestors(['child'], [], get)).toEqual(['child'])
  expect(await findDriveAncestors(['child'], ['child'], get)).toEqual(['child'])
  expect(get).not.toHaveBeenCalled()
  expect(await findDriveAncestors(['child'], ['wanted'], get)).toEqual([
    'child',
    'wanted',
  ])
  expect(get.mock.calls).toEqual([['child']])
})
it('terminates cycles, inaccessible paths and overly deep trees without inferring a match', async () => {
  expect(
    await findDriveAncestors(['a', 'hidden'], ['unverified'], async (id) => {
      if (id === 'hidden') throw new Error('403')
      return ['a']
    })
  ).toEqual(['a', 'hidden'])
  const get = vi.fn(async (id: string) => [String(Number(id) + 1)])
  expect(await findDriveAncestors(['0'], ['70'], get)).not.toContain('70')
  expect(get).toHaveBeenCalledTimes(64)
})
