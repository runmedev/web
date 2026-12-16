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
