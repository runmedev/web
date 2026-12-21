// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { OperationHistoryWarning } from './OperationHistoryWarning'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('checks history without claiming that writes recovered or bypassing reload safeguards', async () => {
  const issue = { stage: 'reserve' as const, errorName: 'TimeoutError' }
  const reloadTab = vi
    .fn()
    .mockRejectedValue(new Error('Wait for running commands'))
  vi.stubGlobal('runmeVersions', { reloadTab })
  const registry = {
    subscribeHistory: () => () => {},
    getHistoryIssue: () => issue,
    checkHistory: vi.fn().mockResolvedValue(true),
  }
  render(<OperationHistoryWarning registry={registry} />)
  fireEvent.click(screen.getByText('Check again'))
  await screen.findByText(/still unverified/)
  expect(registry.checkHistory).toHaveBeenCalledTimes(1)
  expect(reloadTab).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Refresh Runme'))
  await screen.findByText('Wait for running commands')
  expect(reloadTab).toHaveBeenCalledTimes(1)
  expect(registry.checkHistory).toHaveBeenCalledTimes(1)
})

it('does not offer an unsafe refresh without the launcher', async () => {
  const issue = { stage: 'history' as const, errorName: 'InvalidStateError' }
  const registry = {
    subscribeHistory: () => () => {},
    getHistoryIssue: () => issue,
    checkHistory: vi.fn().mockResolvedValue(false),
  }
  render(<OperationHistoryWarning registry={registry} />)
  expect(screen.queryByText('Refresh Runme')).toBeNull()
  fireEvent.click(screen.getByText('Check again'))
  await screen.findByText(/still cannot read/)
})
