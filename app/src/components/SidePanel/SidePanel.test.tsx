// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceAccountCredentialStatus } from '../../auth/googleServiceAccountImpersonation'

const { showToastMock } = vi.hoisted(() => ({
  showToastMock: vi.fn(),
}))

afterEach(() => {
  delete window.runmeVersions
  delete window.runmeRelease
})

type PanelKey =
  | 'agent-feed'
  | 'explorer'
  | 'documentation'
  | 'authentication'
  | 'grader'
  | 'open-documents'
  | 'outline'
  | null

let authData: {} | null = null
let isDriveSyncing = false
let activePanelState: PanelKey = 'explorer'
let commentsPanelOpen = false
let currentDocUri: string | null = null
let openDocumentsState: {
  uri: string
  title: string
  state?: string
  readOnly?: boolean
}[] = []
let runnersState: { name: string; endpoint: string; reconnect: boolean }[] = []
let notebookSnapshotState: {
  loaded: boolean
  notebook: {
    cells: {
      metadata: Record<string, string>
      kind: number
      languageId: string
      refId: string
      value: string
    }[]
  }
} | null = null
const ensureAccessTokenMock = vi.fn(async () => 'token')
const startGoogleDriveOAuthMock = vi.fn(async () => ({
  status: 'started',
  authFlow: 'popup',
  mode: 'popup',
}))
const logoutGoogleDriveMock = vi.fn(async () => {})
const setDriveAccountMock = vi.fn()
const getServiceAccountCredentialsMock = vi.fn(
  async (): Promise<ServiceAccountCredentialStatus> => ({
    status: 'authorized',
    humanPrincipal: 'human@example.com',
    serviceAccount: 'runme@example.iam.gserviceaccount.com',
    authorizationLeaseExpiresAt: '2026-08-22T00:00:00.000Z',
    drive: { scopes: [], expiresAt: '2026-08-21T02:00:00.000Z' },
    app: { audience: 'runme', expiresAt: '2026-08-21T02:00:00.000Z' },
  })
)
const loginWithRedirectMock = vi.fn(async () => {})
const logoutMock = vi.fn()
const togglePanelMock = vi.fn()
const setPanelMock=vi.fn()
vi.mock('../../lib/agentFeed/controls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/agentFeed/controls')>()),
  openFeedSettings: vi.fn(),
}))
import { openFeedSettings } from '../../lib/agentFeed/controls'
const toggleCommentsPanelMock = vi.fn()
const setCurrentDocMock = vi.fn()
const showDocumentMock = vi.fn()
const closeWorkspaceDocumentMock = vi.fn()

vi.mock('../../browserAdapter.client', () => ({
  useBrowserAuthData: () => authData,
  getBrowserAdapter: () => ({
    loginWithRedirect: loginWithRedirectMock,
    logout: logoutMock,
  }),
}))

vi.mock('../../contexts/SidePanelContext', () => ({
  useSidePanel: () => ({
    activePanel: activePanelState,
    togglePanel: togglePanelMock,
    setPanel:setPanelMock,
  }),
}))

vi.mock('../../contexts/CommentsPanelContext', () => ({
  useCommentsPanel: () => ({
    commentsPanelOpen,
    toggleCommentsPanel: toggleCommentsPanelMock,
  }),
}))

vi.mock('../../contexts/WorkspaceDocumentContext', () => ({
  useWorkspaceDocumentContext: () => ({
    useWorkspaceDocuments: () => openDocumentsState,
    showDocument: showDocumentMock,
    closeWorkspaceDocument: closeWorkspaceDocumentMock,
  }),
}))

vi.mock('../../contexts/CurrentDocContext', () => ({
  useCurrentDoc: () => ({
    getCurrentDoc: () => currentDocUri,
    setCurrentDoc: setCurrentDocMock,
  }),
}))

vi.mock('../../contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({
    driveAccount: null,
    ensureAccessToken: ensureAccessTokenMock,
    getServiceAccountCredentials: getServiceAccountCredentialsMock,
    logoutGoogleDrive: logoutGoogleDriveMock,
    setDriveAccount: setDriveAccountMock,
    startGoogleDriveOAuth: startGoogleDriveOAuthMock,
    isDriveSyncing,
  }),
}))

vi.mock('../../contexts/NotebookContext', () => ({
  useNotebookContext: () => ({
    useNotebookSnapshot: () => notebookSnapshotState,
    useNotebookList: () => [],
    getNotebookData: () => null,
  }),
}))

vi.mock('../../contexts/NotebookStoreContext', () => ({
  useNotebookStore: () => ({
    store: null,
  }),
}))

vi.mock('../../contexts/RunnersContext', () => ({
  useRunners: () => ({
    defaultRunnerName: runnersState[0]?.name ?? null,
    listRunners: () => runnersState,
  }),
}))

vi.mock('../Workspace/WorkspaceExplorer', () => ({
  default: () => <div data-testid="workspace-explorer-mock" />,
}))

vi.mock('../Documentation/DocumentationExplorer', () => ({
  default: () => <div data-testid="documentation-explorer-mock" />,
}))

vi.mock('../AuthenticationSettings/AuthenticationSettingsPanel', () => ({
  default: () => <div data-testid="authentication-settings-panel-mock" />,
}))

vi.mock('../../lib/toast', () => ({
  showToast: showToastMock,
}))

import { SidePanelContent, SidePanelToolbar } from './SidePanel'

describe('SidePanelToolbar drive status button', () => {
  beforeEach(() => {
    authData = null
    isDriveSyncing = false
    activePanelState = 'explorer'
    commentsPanelOpen = false
    currentDocUri = null
    openDocumentsState = []
    runnersState = []
    notebookSnapshotState = null
    window.localStorage.clear()
    ensureAccessTokenMock.mockClear()
    getServiceAccountCredentialsMock.mockClear()
    startGoogleDriveOAuthMock.mockClear()
    logoutGoogleDriveMock.mockClear()
    setDriveAccountMock.mockClear()
    loginWithRedirectMock.mockClear()
    logoutMock.mockClear()
    togglePanelMock.mockClear()
    setPanelMock.mockClear()
    vi.mocked(openFeedSettings).mockClear()
    toggleCommentsPanelMock.mockClear()
    setCurrentDocMock.mockClear()
    showDocumentMock.mockClear()
    closeWorkspaceDocumentMock.mockClear()
    showToastMock.mockClear()
  })

  it('renders the Drive status button above Login and refreshes credentials', async () => {
    render(<SidePanelToolbar />)

    const driveStatusButton = screen.getByRole('button', {
      name: 'Google Drive status: Not syncing',
    })
    const loginButton = screen.getByRole('button', { name: 'Login' })

    expect(
      driveStatusButton.compareDocumentPosition(loginButton) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    await act(async () => {
      fireEvent.click(driveStatusButton)
      await Promise.resolve()
    })
    expect(startGoogleDriveOAuthMock).toHaveBeenCalledWith()
    expect(ensureAccessTokenMock).not.toHaveBeenCalled()
    expect(showDocumentMock).not.toHaveBeenCalled()
    expect(setCurrentDocMock).not.toHaveBeenCalled()
  })

  it('uses the configured impersonated service account from the Drive status button', async () => {
    window.localStorage.setItem(
      'runme/app-login-configuration',
      JSON.stringify({
        identitySharing: 'shared',
        mode: 'service_account',
        humanAccount: 'jeremy@lewi.us',
        serviceAccount: 'runme-drive@example.iam.gserviceaccount.com',
        driveMode: 'principal',
        driveHumanAccount: '',
        driveServiceAccount: '',
      })
    )
    render(<SidePanelToolbar />)

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Google Drive status: Not syncing',
        })
      )
      await Promise.resolve()
    })

    expect(getServiceAccountCredentialsMock).toHaveBeenCalledWith(
      'runme-drive@example.iam.gserviceaccount.com',
      {
        humanAccount: 'jeremy@lewi.us',
        prompt: '',
        targets: ['drive', 'app'],
        authorizationLeaseSeconds: 86_400,
      }
    )
    expect(startGoogleDriveOAuthMock).not.toHaveBeenCalled()
  })

  it('logs in directly as the principal by default', async () => {
    render(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Login' }))

    await waitFor(() => expect(loginWithRedirectMock).toHaveBeenCalledTimes(1))
    expect(getServiceAccountCredentialsMock).not.toHaveBeenCalled()
  })

  it('uses a remembered service-account mode on normal Login click', async () => {
    window.localStorage.setItem(
      'runme/app-login-configuration',
      JSON.stringify({
        mode: 'service_account',
        serviceAccount:
          'runme-web-test@aisre-gdrive-oai-test.iam.gserviceaccount.com',
      })
    )
    render(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Login' }))

    await waitFor(() =>
      expect(getServiceAccountCredentialsMock).toHaveBeenCalledTimes(1)
    )
    expect(loginWithRedirectMock).not.toHaveBeenCalled()
  })

  it('shows an actionable error when shared Login is only partially authorized', async () => {
    window.localStorage.setItem(
      'runme/app-login-configuration',
      JSON.stringify({
        identitySharing: 'shared',
        mode: 'service_account',
        humanAccount: 'jeremy@lewi.us',
        serviceAccount: 'runme@example.iam.gserviceaccount.com',
      })
    )
    getServiceAccountCredentialsMock.mockResolvedValueOnce({
      status: 'partial',
      humanPrincipal: 'jeremy@lewi.us',
      serviceAccount: 'runme@example.iam.gserviceaccount.com',
      authorizationLeaseExpiresAt: '2026-08-22T00:00:00.000Z',
      app: { audience: 'runme', expiresAt: '2026-08-21T02:00:00.000Z' },
      errors: [
        {
          target: 'drive',
          message: 'Enable the Google Drive API, then reconnect Drive.',
        },
      ],
    })
    render(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Login' }))

    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith({
        message:
          'drive: Enable the Google Drive API, then reconnect Drive.',
        tone: 'error',
      })
    )
    expect(loginWithRedirectMock).not.toHaveBeenCalled()
  })

  it('opens sync status from the Drive status context menu', () => {
    isDriveSyncing = true
    render(<SidePanelToolbar />)

    const driveStatusButton = screen.getByRole('button', {
      name: 'Google Drive status: Syncing',
    })
    expect(driveStatusButton.getAttribute('aria-haspopup')).toBe('menu')
    expect(driveStatusButton.getAttribute('aria-expanded')).toBe('false')

    fireEvent.contextMenu(driveStatusButton, { clientX: 20, clientY: 40 })

    expect(screen.getByRole('menu')).toBeTruthy()
    expect(driveStatusButton.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Status' }))
    expect(showDocumentMock).toHaveBeenCalledWith('status://drive-sync', {
      title: 'Google Drive Sync Status',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('status://drive-sync')
    expect(ensureAccessTokenMock).not.toHaveBeenCalled()
    expect(startGoogleDriveOAuthMock).not.toHaveBeenCalled()
  })

  it('logs out of Google Drive from the Drive status context menu', async () => {
    isDriveSyncing = true
    render(<SidePanelToolbar />)

    fireEvent.contextMenu(
      screen.getByRole('button', {
        name: 'Google Drive status: Syncing',
      }),
      { clientX: 20, clientY: 40 }
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Logout' }))
      await Promise.resolve()
    })

    expect(logoutGoogleDriveMock).toHaveBeenCalledTimes(1)
    expect(startGoogleDriveOAuthMock).not.toHaveBeenCalled()
  })

  it('opens sync status from the Drive status keyboard menu', () => {
    render(<SidePanelToolbar />)

    const driveStatusButton = screen.getByRole('button', {
      name: 'Google Drive status: Not syncing',
    })
    fireEvent.keyDown(driveStatusButton, { key: 'F10', shiftKey: true })

    const statusMenuItem = screen.getByRole('menuitem', { name: 'Status' })
    expect(statusMenuItem).toBe(document.activeElement)

    fireEvent.click(statusMenuItem)
    expect(showDocumentMock).toHaveBeenCalledWith('status://drive-sync', {
      title: 'Google Drive Sync Status',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('status://drive-sync')
    expect(ensureAccessTokenMock).not.toHaveBeenCalled()
    expect(startGoogleDriveOAuthMock).not.toHaveBeenCalled()
  })

  it('dismisses the Drive status context menu when clicking away', () => {
    render(<SidePanelToolbar />)

    fireEvent.contextMenu(
      screen.getByRole('button', { name: 'Google Drive status: Not syncing' }),
      { clientX: 20, clientY: 40 }
    )

    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('places the collapse button first and restores Explorer after expanding', () => {
    const { rerender } = render(<SidePanelToolbar />)
    const collapseButton = screen.getByRole('button', { name: 'Collapse side panel' })
    expect(screen.getAllByRole('button')[0]).toBe(collapseButton)
    expect(collapseButton.nextElementSibling).toBe(
      screen.getByRole('button', { name: 'Toggle Explorer panel' })
    )
    expect(collapseButton.getAttribute('aria-expanded')).toBe('true')
    expect(collapseButton.getAttribute('aria-controls')).toBe('sidepanel-column')

    fireEvent.click(collapseButton)
    expect(togglePanelMock).toHaveBeenLastCalledWith('explorer')
    activePanelState = null
    rerender(<SidePanelToolbar />)

    const expandButton = screen.getByRole('button', { name: 'Expand side panel' })
    expect(expandButton.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(expandButton)
    expect(togglePanelMock).toHaveBeenLastCalledWith('explorer')
    activePanelState = 'explorer'
    rerender(<SidePanelToolbar />)
    expect(screen.getByRole('button', { name: 'Collapse side panel' })).toBeTruthy()
  })

  it('restores the most recently selected panel when expanded', () => {
    const { rerender } = render(<SidePanelToolbar />)
    activePanelState = 'outline'
    rerender(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Collapse side panel' }))
    expect(togglePanelMock).toHaveBeenLastCalledWith('outline')
    activePanelState = null
    rerender(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Expand side panel' }))
    expect(togglePanelMock).toHaveBeenLastCalledWith('outline')
  })

  it('opens Explorer when the toolbar starts with the side panel closed', () => {
    activePanelState = null
    render(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Expand side panel' }))
    expect(togglePanelMock).toHaveBeenCalledWith('explorer')
  })

  it('exposes an Open Documents button in the toolbar', () => {
    render(<SidePanelToolbar />)

    fireEvent.click(
      screen.getByRole('button', { name: 'Toggle Open Documents panel' })
    )

    expect(togglePanelMock).toHaveBeenCalledWith('open-documents')
  })

  it('exposes an Outline button in the toolbar', () => {
    render(<SidePanelToolbar />)

    fireEvent.click(
      screen.getByRole('button', { name: 'Toggle Outline panel' })
    )

    expect(togglePanelMock).toHaveBeenCalledWith('outline')
  })

  it('opens Authentication Settings from its dedicated toolbar button', () => {
    render(<SidePanelToolbar />)

    const loginButton = screen.getByRole('button', { name: 'Login' })
    const authenticationSettingsButton = screen.getByRole('button', {
      name: 'Toggle Authentication Settings panel',
    })

    expect(loginButton.nextElementSibling).toBe(authenticationSettingsButton)

    fireEvent.click(authenticationSettingsButton)

    expect(togglePanelMock).toHaveBeenCalledWith('authentication')
  })

  it('opens Key Vault from its dedicated navigation button', () => {
    render(<SidePanelToolbar />)
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Key Vault panel' }))
    expect(togglePanelMock).toHaveBeenCalledWith('keyvault')
  })

  it('opens AI grader settings from the dedicated navigation button', () => {
    render(<SidePanelToolbar />)
    fireEvent.click(screen.getByRole('button', { name: 'Toggle AI grader settings panel' }))
    expect(togglePanelMock).toHaveBeenCalledWith('grader')
  })

  it('places the Documentation Explorer button directly above About', () => {
    render(<SidePanelToolbar />)

    const documentationButton = screen.getByRole('button', {
      name: 'Toggle Documentation panel',
    })
    const aboutButton = screen.getByRole('button', {
      name: 'Open Version Information',
    })

    expect(documentationButton.nextElementSibling).toBe(aboutButton)

    fireEvent.click(documentationButton)
    expect(togglePanelMock).toHaveBeenCalledWith('documentation')
  })

  it('exposes an App Console button in the toolbar', () => {
    render(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Open App Console' }))

    expect(showDocumentMock).toHaveBeenCalledWith('app://console', {
      title: 'App Console',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('app://console')
  })

  it('exposes a Comments button above App Console in the toolbar', () => {
    render(<SidePanelToolbar />)

    const commentsButton = screen.getByRole('button', {
      name: 'Toggle Comments panel',
    })
    const appConsoleButton = screen.getByRole('button', {
      name: 'Open App Console',
    })

    expect(
      commentsButton.compareDocumentPosition(appConsoleButton) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    fireEvent.click(commentsButton)
    expect(toggleCommentsPanelMock).toHaveBeenCalled()
  })

  it('opens the Version Information document from the toolbar', () => {
    render(<SidePanelToolbar />)

    fireEvent.click(
      screen.getByRole('button', { name: 'Open Version Information' })
    )

    expect(showDocumentMock).toHaveBeenCalledWith('app://version', {
      title: 'Version Information',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('app://version')
  })

  it('takes version UI ownership before storage is ready without reporting healthy startup', () => {
    const ready = vi.fn()
    const release = vi.fn()
    const registerVersionUi = vi.fn(() => release)
    window.runmeRelease = { ready } as unknown as NonNullable<typeof window.runmeRelease>
    window.runmeVersions = {
      attention: () => undefined,
      registerVersionUi,
    } as unknown as NonNullable<typeof window.runmeVersions>
    const { unmount } = render(<SidePanelToolbar />)

    expect(screen.getByRole('button', { name: 'Open Version Information' })).toBeTruthy()
    expect(registerVersionUi).toHaveBeenCalledWith({ attention: true })
    expect(ready).not.toHaveBeenCalled()
    expect(window.runmeRelease.prepare).toBeUndefined()
    expect(window.runmeRelease.prepareReload).toBeUndefined()
    unmount()
    expect(release).toHaveBeenCalledOnce()
  })

  it('marks version attention on the information icon and clears it without reading storage', async () => {
    let attention: import('../../releases/releaseAttention').ReleaseAttention | undefined = {
      kind: 'update', message: 'An update is ready to activate',
    }
    const get = vi.fn()
    window.runmeVersions = { get, attention: () => attention } as unknown as NonNullable<typeof window.runmeVersions>
    render(<SidePanelToolbar />)
    const button = screen.getByRole('button', { name: 'Open Version Information' })
    await waitFor(() => expect(button.getAttribute('aria-description')).toBe('An update is ready to activate'))
    expect(screen.getByTestId('version-attention-badge').getAttribute('data-kind')).toBe('update')
    fireEvent.click(button)
    expect(showDocumentMock).toHaveBeenCalledWith('app://version', { title: 'Version Information' })
    attention = {kind: 'reload', message: 'This tab is out of date'}
    fireEvent(window, new Event('runme-release-change'))
    await waitFor(() => expect(button.getAttribute('aria-description')).toBe('This tab is out of date'))
    attention = undefined
    fireEvent(window, new Event('runme-release-change'))
    await waitFor(() => expect(screen.queryByTestId('version-attention-badge')).toBeNull())
    expect(get).not.toHaveBeenCalled()
  })

  it('opens the agents panel without selecting a document', () => {
    render(<SidePanelToolbar />)
    fireEvent.click(screen.getByRole('button', { name: 'Open agent feed' }))
    expect(showDocumentMock).not.toHaveBeenCalled()
    expect(setPanelMock).toHaveBeenCalledWith('agent-feed')
    expect(setCurrentDocMock).not.toHaveBeenCalled()
  })

  it.each(['mouse', 'keyboard'])('opens feed settings from the %s context menu, left click returns to Feed', (input) => {
    render(<SidePanelToolbar />)
    const feed = screen.getByRole('button', {name: 'Open agent feed'})
    if (input === 'mouse') fireEvent.contextMenu(feed, {clientX: 14, clientY: 80})
    else fireEvent.keyDown(feed, {key: 'F10', shiftKey: true})
    expect(showDocumentMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', {name: 'Settings'}))
    expect(openFeedSettings).toHaveBeenCalledOnce()
    expect(setPanelMock).not.toHaveBeenCalled()
    expect(setCurrentDocMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('menuitem', {name: 'Settings'})).toBeNull()
    fireEvent.click(feed)
    expect(setPanelMock).toHaveBeenCalledWith('agent-feed')
  })

  it('opens the runner status document from the toolbar', () => {
    runnersState = [
      {
        name: 'default',
        endpoint: 'ws://localhost:8080/ws',
        reconnect: true,
      },
    ]
    render(<SidePanelToolbar />)

    fireEvent.click(
      screen.getByRole('button', { name: 'Runner status: Available' })
    )

    expect(showDocumentMock).toHaveBeenCalledWith('status://runners', {
      title: 'Notebook Runner Status',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('status://runners')
  })

  it('opens the App Console and Logs documents from the toolbar', () => {
    render(<SidePanelToolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Open App Console' }))
    expect(showDocumentMock).toHaveBeenCalledWith('app://console', {
      title: 'App Console',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('app://console')

    fireEvent.click(screen.getByRole('button', { name: 'Open Logs' }))
    expect(showDocumentMock).toHaveBeenCalledWith('app://logs', {
      title: 'Logs',
    })
    expect(setCurrentDocMock).toHaveBeenCalledWith('app://logs')
  })

  it('marks the runner status button unavailable when no runner endpoint exists', () => {
    runnersState = [{ name: 'default', endpoint: '', reconnect: true }]
    render(<SidePanelToolbar />)

    expect(
      screen.getByRole('button', { name: 'Runner status: Unavailable' })
    ).toBeTruthy()
  })
})

describe('SidePanelContent', () => {

  beforeEach(() => {
    activePanelState = 'explorer'
    currentDocUri = null
    openDocumentsState = []
    runnersState = []
    notebookSnapshotState = null
    setCurrentDocMock.mockClear()
    showDocumentMock.mockClear()
    closeWorkspaceDocumentMock.mockClear()
  })

  it('keeps the explorer subtree mounted when the side panel is collapsed', () => {
    activePanelState = 'explorer'
    const { rerender } = render(<SidePanelContent />)

    expect(screen.getByTestId('workspace-explorer-mock')).toBeTruthy()

    activePanelState = null
    rerender(<SidePanelContent />)

    expect(screen.getByTestId('workspace-explorer-mock')).toBeTruthy()
  })

  it('renders the Documentation Explorer panel', () => {
    activePanelState = 'documentation'

    render(<SidePanelContent />)

    expect(screen.getByTestId('documentation-explorer-mock')).toBeTruthy()
  })

  it('renders the Authentication Settings panel', () => {
    activePanelState = 'authentication'

    render(<SidePanelContent />)

    expect(
      screen.getByTestId('authentication-settings-panel-mock')
    ).toBeTruthy()
  })

  it('renders AI grader configuration in the left panel', () => {
    activePanelState = 'grader'
    render(<SidePanelContent />)
    expect(screen.getByRole('heading', { name: 'AI grader' })).toBeTruthy()
    expect(screen.getByLabelText('Model ID')).toBeTruthy()
  })

  it('renders the Open Documents panel and routes document actions through shared context state', () => {
    activePanelState = 'open-documents'
    currentDocUri = 'local://file/alpha.json'
    openDocumentsState = [
      { uri: 'local://file/alpha.json', title: 'alpha.json' },
      { uri: 'diff://notebook/beta', title: 'beta diff' },
      { uri: 'app://version', title: 'Version Information' },
      { uri: 'status://runners', title: 'Notebook Runner Status' },
      { uri: 'status://drive-sync', title: 'Google Drive Sync Status' },
      { uri: 'app://console', title: 'App Console' },
      { uri: 'app://logs', title: 'Logs' },
      {
        uri: 'https://github.com/runmedev/web/blob/abc123/docs/00-getting-started.md',
        title: 'Getting Started',
        readOnly: true,
      },
    ]
    closeWorkspaceDocumentMock.mockReturnValue('diff://notebook/beta')

    render(<SidePanelContent />)

    expect(screen.getByText('Open Documents')).toBeTruthy()

    fireEvent.click(screen.getByText('beta diff'))
    expect(setCurrentDocMock).toHaveBeenCalledWith('diff://notebook/beta')
    expect(screen.getByText('Version · app://version')).toBeTruthy()
    expect(screen.getByText('Runner Status · status://runners')).toBeTruthy()
    expect(screen.getByText('Drive Sync · status://drive-sync')).toBeTruthy()
    expect(screen.getByText('App Console · app://console')).toBeTruthy()
    expect(screen.getByText('Logs · app://logs')).toBeTruthy()
    expect(
      screen.getByText(
        'Documentation · https://github.com/runmedev/web/blob/abc123/docs/00-getting-started.md'
      )
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Close alpha.json' }))
    expect(closeWorkspaceDocumentMock).toHaveBeenCalledWith(
      'local://file/alpha.json'
    )
  })

  it('focuses outline cells and copies their deep links', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    activePanelState = 'outline'
    currentDocUri = 'local://file/outline.json'
    notebookSnapshotState = {
      loaded: true,
      notebook: {
        cells: [
          {
            metadata: {},
            kind: 1,
            languageId: 'markdown',
            refId: 'cell-one',
            value: '# Title\n\n### Details',
          },
          {
            metadata: {},
            kind: 2,
            languageId: 'markdown',
            refId: 'cell-two',
            value: '## Second cell',
          },
        ],
      },
    }
    const cellElement = document.createElement('div')
    cellElement.dataset.cellRefId = 'cell-one'
    cellElement.scrollIntoView = vi.fn()
    const notebookElement = document.createElement('div')
    notebookElement.dataset.documentId = currentDocUri
    notebookElement.appendChild(cellElement)
    const secondCellElement = document.createElement('div')
    secondCellElement.dataset.cellRefId = 'cell-two'
    secondCellElement.scrollIntoView = vi.fn()
    const secondCellFocusTarget = document.createElement('button')
    secondCellFocusTarget.dataset.cellFocusRole = 'rendered'
    secondCellElement.appendChild(secondCellFocusTarget)
    notebookElement.appendChild(secondCellElement)
    document.body.appendChild(notebookElement)

    render(<SidePanelContent />)

    expect(screen.getByRole('button', { name: 'Main' })).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Details' }).dataset.headingLevel
    ).toBe('3')
    fireEvent.click(screen.getByRole('button', { name: 'Second cell' }))
    await waitFor(() => expect(secondCellElement.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'center',
    }))
    expect(document.activeElement).toBe(secondCellFocusTarget)

    fireEvent.click(
      screen.getByRole('button', { name: 'Copy link to Second cell' })
    )
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        'http://localhost:3000/?doc=local%3A%2F%2Ffile%2Foutline.json#cell=cell-two'
      )
    })

    notebookElement.remove()
  })

  it('shows the implicit Main page for notebooks without headings', () => {
    activePanelState = 'outline'
    currentDocUri = 'local://file/outline.json'
    notebookSnapshotState = {
      loaded: true,
      notebook: {
        cells: [
          {
            metadata: {},
            kind: 1,
            languageId: 'markdown',
            refId: 'cell-one',
            value: 'No headings yet.',
          },
        ],
      },
    }

    render(<SidePanelContent />)

    expect(
      screen.getByRole('button', { name: 'Main' })
    ).toBeTruthy()
  })

  it('shows blocked notebook status from open entry metadata', () => {
    activePanelState = 'open-documents'
    currentDocUri = 'local://file/blocked'
    openDocumentsState = [
      {
        uri: 'local://file/blocked',
        title: 'blocked.json',
        state: 'blocked',
      },
    ]

    render(<SidePanelContent />)

    expect(screen.getByText('blocked.json')).toBeTruthy()
    expect(screen.getByTestId('open-notebook-status-blocked').textContent).toBe(
      'Blocked'
    )
  })

  it('shows read-only notebook status from open entry metadata', () => {
    currentDocUri = 'local://file/readonly'
    openDocumentsState = [
      {
        uri: 'local://file/readonly',
        title: 'readonly.json',
        state: 'loaded',
        readOnly: true,
      },
    ]

    render(<SidePanelContent />)

    expect(screen.getByText('readonly.json')).toBeTruthy()
    expect(
      screen.getByTestId('open-notebook-status-readonly').textContent
    ).toBe('Read-only')
  })
})

it.each([false, true])('right-click opens authentication information without changing login (signed in: %s)', signedIn => {
  authData = signedIn ? {} : null
  loginWithRedirectMock.mockClear()
  logoutMock.mockClear()
  render(<SidePanelToolbar />)
  fireEvent.contextMenu(screen.getByRole('button', { name: signedIn ? 'Logout' : 'Login' }))
  expect(showDocumentMock).toHaveBeenLastCalledWith('status://oidc', { title: 'Runme authentication' })
  expect(setCurrentDocMock).toHaveBeenLastCalledWith('status://oidc')
  expect(loginWithRedirectMock).not.toHaveBeenCalled()
  expect(logoutMock).not.toHaveBeenCalled()
})
