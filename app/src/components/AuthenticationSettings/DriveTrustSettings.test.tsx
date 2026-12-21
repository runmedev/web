// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DriveTrustSettings } from './DriveTrustSettings'
import {
  loadTrustedSharedDriveIds,
  loadProfileNotebookPolicy,
} from '../../lib/sharedNotebookTrust'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})
it('adds, validates, reloads and removes profile grants without changing managed policy', () => {
  vi.stubGlobal('runmeDesktop', {
    getNotebookTrustPolicy: () => ({
      sharedDriveIds: ['managed'],
      myDriveNotebooks: [],
    }),
  })
  const edit = (value: string) => {
    fireEvent.change(screen.getByLabelText('Trusted Shared Drive IDs'), {
      target: { value },
    })
    fireEvent.click(screen.getByText('Save trust rules'))
  }
  const view = render(<DriveTrustSettings />)
  edit('first, second\nfirst')
  expect(loadTrustedSharedDriveIds()).toEqual(['first', 'second', 'managed'])
  edit('first,*')
  expect(screen.getByRole('alert').textContent).toMatch(
    /exact Shared Drive IDs/
  )
  expect(loadTrustedSharedDriveIds()).toEqual(['first', 'second', 'managed'])
  view.unmount()
  render(<DriveTrustSettings />)
  expect(
    (screen.getByLabelText('Trusted Shared Drive IDs') as HTMLTextAreaElement)
      .value
  ).toBe('first\nsecond')
  edit('')
  expect(loadTrustedSharedDriveIds()).toEqual(['managed'])
})

it('validates an entire profile edit before saving any rule and normalizes domains', () => {
  render(<DriveTrustSettings />)
  const edit = (key: string, value: string) =>
    fireEvent.change(screen.getByLabelText(key), { target: { value } })
  edit('Trusted folder IDs (including descendants)', 'parent')
  edit('Trusted owner emails', 'Author@Example.org')
  edit('Trusted owner domains (exact match)', '*.example.org')
  fireEvent.click(screen.getByText('Save trust rules'))
  expect(screen.getByRole('alert').textContent).toMatch(/exact owner domain/)
  expect(loadProfileNotebookPolicy().folderIds).toEqual([])
  edit('Trusted owner domains (exact match)', 'Example.org')
  fireEvent.click(screen.getByText('Save trust rules'))
  expect(loadProfileNotebookPolicy()).toMatchObject({
    ownerDomains: ['example.org'],
    ownerEmails: ['author@example.org'],
    folderIds: ['parent'],
  })
})

it('shows deployment rules separately and opts out without saving profile edits', async () => {
  const { loadDeploymentNotebookTrust } = await import(
    '../../lib/deploymentNotebookTrust'
  )
  const { managedNotebookTrust, saveProfileNotebookPolicy } = await import(
    '../../lib/sharedNotebookTrust'
  )
  const { driveLinkCoordinator } = await import(
    '../../lib/driveLinkCoordinator'
  )
  const recheck = vi
    .spyOn(driveLinkCoordinator, 'recheckTrust')
    .mockResolvedValue()
  vi.stubGlobal('runmeDesktop', {
    getNotebookTrustPolicy: () => ({ folderIds: ['sidecar'] }),
  })
  saveProfileNotebookPolicy({
    ...loadProfileNotebookPolicy(),
    folderIds: ['personal'],
  })
  loadDeploymentNotebookTrust({
    folderIds: ['reports'],
    ownerDomains: ['example.org'],
  })
  try {
    const view = render(<DriveTrustSettings />)
    const checkbox = () =>
      screen.getByRole('checkbox', {
        name: 'Use deployment trust defaults',
      }) as HTMLInputElement
    expect(checkbox().checked).toBe(true)
    expect(screen.getByText('Folder IDs: reports')).toBeTruthy()
    expect(screen.getByText('Owner domains: example.org')).toBeTruthy()
    expect(screen.getByText('Sidecar (read-only): sidecar')).toBeTruthy()
    fireEvent.change(
      screen.getByLabelText('Trusted folder IDs (including descendants)'),
      { target: { value: 'draft' } }
    )
    fireEvent.click(checkbox())
    expect(recheck).toHaveBeenCalledOnce()
    expect(loadProfileNotebookPolicy().folderIds).toEqual(['personal'])
    expect(managedNotebookTrust()).toMatchObject({
      folderIds: ['sidecar'],
      ownerDomains: [],
    })
    view.unmount()
    render(<DriveTrustSettings />)
    expect(checkbox().checked).toBe(false)
    fireEvent.click(checkbox())
    expect(managedNotebookTrust()).toMatchObject({
      folderIds: ['sidecar', 'reports'],
      ownerDomains: ['example.org'],
    })
  } finally {
    recheck.mockRestore()
    loadDeploymentNotebookTrust(undefined)
  }
})
