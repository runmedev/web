// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { GOOGLE_DOC_MIME_TYPE } from '../../lib/driveCollections'
import { driveLinkCoordinator } from '../../lib/driveLinkCoordinator'
import { useDriveCollection } from '../../lib/useDriveCollection'
import { DriveNotebookStore, driveFileUrl } from '../../storage/drive'
import { DriveCollectionsPanel } from './DriveCollections'

const mocks = vi.hoisted(() => ({
  currentDoc: null as string | null,
  ensureAccessToken: vi.fn(),
  store: { getMetadata: vi.fn() },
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
vi.mock('../../contexts/CurrentDocContext', () => ({
  useCurrentDoc: () => ({ getCurrentDoc: () => mocks.currentDoc }),
}))
vi.mock('../../contexts/NotebookStoreContext', () => ({
  useNotebookStore: () => ({ store: mocks.store }),
}))

const collectionUrl = '/?collectionFolder=reports&collection=health'

/** Observe the report chosen by the same hook that drives the main page. */
function TestPage() {
  const collection = useDriveCollection()
  const navigate = useNavigate()
  const location = useLocation()
  return (
    <>
      <button onClick={() => navigate(-1)}>Back</button>
      <output aria-label="Location">{location.search}</output>
      <output aria-label="Preview">{collection.nativeReport?.name}</output>
      {collection.autoOpenKey && (
        <DriveCollectionsPanel collection={collection} />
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
  mocks.currentDoc = null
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

it('opens latest from a selector, navigates to an older notebook through shared-link review and restores latest on Back', async () => {
  openPage(collectionUrl)
  const older = await screen.findByRole('button', {
    name: /Older health report/,
  })
  expect(screen.getByLabelText('Preview').textContent).toBe(
    'Latest health report'
  )
  fireEvent.click(older)
  await waitFor(() =>
    expect(driveLinkCoordinator.enqueue).toHaveBeenCalledWith(
      driveFileUrl('older'),
      'url'
    )
  )
  expect(screen.getByLabelText('Location').textContent).toContain(
    'edition=older'
  )
  expect(screen.getByLabelText('Preview').textContent).toBe('')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  })
  await waitFor(() =>
    expect(screen.getByLabelText('Preview').textContent).toBe(
      'Latest health report'
    )
  )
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

it('infers history for an existing tagged notebook and keeps that notebook selected', async () => {
  mocks.currentDoc = 'local://file/older'
  mocks.store.getMetadata.mockResolvedValue({
    remoteUri: driveFileUrl('older'),
  })
  openPage('/')
  const older = await screen.findByRole('button', {
    name: /Older health report/,
  })
  expect(older.getAttribute('aria-current')).toBe('true')
  expect(screen.getByLabelText('Preview').textContent).toBe('')
  expect(driveLinkCoordinator.enqueue).not.toHaveBeenCalled()
})
