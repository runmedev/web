// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { GOOGLE_DOC_MIME_TYPE } from '../../lib/driveCollections'
import { driveLinkCoordinator } from '../../lib/driveLinkCoordinator'
import { useDriveCollection } from '../../lib/useDriveCollection'
import { DriveNotebookStore, driveFileUrl } from '../../storage/drive'
import { DriveReportLinkStatus } from './DriveCollections'

const mocks = vi.hoisted(() => ({
  ensureAccessToken: vi.fn(),
}))
vi.mock('../../contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({
    ensureAccessToken: mocks.ensureAccessToken,
    driveCredentialStatus: {
      connected: true,
      effectivePrincipal: 'reader@example.com',
      authFlow: 'pkce',
    },
  }),
}))
const collectionUrl = '/?collectionFolder=reports&collection=health'

/** Observe the report chosen by the same hook that drives the main page. */
function TestPage() {
  const collection = useDriveCollection()
  return (
    <>
      <output aria-label="Preview">{collection.nativeReport?.name}</output>
      {collection.showCollectionScreen && (
        <DriveReportLinkStatus collection={collection} />
      )}
    </>
  )
}

function openPage(url: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <TestPage />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.spyOn(DriveNotebookStore.prototype, 'getFileFields').mockImplementation(
    async (uri) =>
      uri.includes('/folders/')
        ? { mimeType: 'application/vnd.google-apps.folder' }
        : {
            id: 'older',
            properties: { collection: 'health' },
            parents: ['reports'],
          }
  )
  vi.spyOn(DriveNotebookStore.prototype, 'search').mockResolvedValue({
    files: [
      {
        id: 'latest',
        name: 'Latest health report',
        uri: driveFileUrl('latest'),
        mimeType: GOOGLE_DOC_MIME_TYPE,
        createdTime: '2026-12-03T10:00:00Z',
      },
      {
        id: 'older',
        name: 'Older health report.runme',
        uri: driveFileUrl('older'),
        mimeType: 'application/octet-stream',
        createdTime: '2026-12-02T10:00:00Z',
      },
    ],
  })
  vi.spyOn(driveLinkCoordinator, 'enqueue').mockResolvedValue()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('opens latest from a selector', async () => {
  openPage(collectionUrl)
  await waitFor(() =>
    expect(screen.getByLabelText('Preview').textContent).toBe(
      'Latest health report'
    )
  )
})

it('opens an older pinned notebook through shared-link review', async () => {
  openPage(collectionUrl + '&edition=older')
  await waitFor(() =>
    expect(driveLinkCoordinator.enqueue).toHaveBeenCalledWith(
      driveFileUrl('older'),
      'url'
    )
  )
  expect(screen.getByLabelText('Preview').textContent).toBe('')
})

it('shows an unavailable pinned edition until the reader requests latest', async () => {
  openPage(collectionUrl + '&edition=deleted')
  await screen.findByText(/This edition is unavailable/)
  expect(screen.getByLabelText('Preview').textContent).toBe('')
  fireEvent.click(screen.getByRole('button', { name: 'Open latest' }))
  await waitFor(() =>
    expect(screen.getByLabelText('Preview').textContent).toBe(
      'Latest health report'
    )
  )
})

it('does not read Drive metadata in an ordinary workspace', () => {
  openPage('/')
  expect(DriveNotebookStore.prototype.getFileFields).not.toHaveBeenCalled()
  expect(DriveNotebookStore.prototype.search).not.toHaveBeenCalled()
})
