import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import localAppConfigYaml from '../../assets/configs/app-configs.yaml?raw'

async function loadModules() {
  vi.resetModules()
  const appConfig = await import('./appConfig')
  const oidcConfig = await import('../auth/oidcConfig')
  return {
    ...appConfig,
    ...oidcConfig,
  }
}

describe('deployment config URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
    window.localStorage.clear()
  })

  it.each([
    { release: '', base: '/', path: '/' },
    {
      release: '',
      base: '/runme-dev-assets/',
      path: '/runme-dev-assets/index.html',
    },
    {
      release: 'test-release',
      base: '/version/test-release/',
      path: '/?session=calm-pebble',
    },
    {
      release: 'test-release',
      base: '/version/test-release/',
      path: '/version/test-release/index.html',
    },
  ])(
    'preloads origin config for $path with base $base',
    async ({ release, base, path }) => {
      window.localStorage.clear()
      window.history.replaceState(null, '', path)
      vi.stubEnv('VITE_RUNME_RELEASE_ID', release)
      vi.stubEnv('BASE_URL', base)
      const fetchConfig = vi.fn(
        async () =>
          new Response('googleDrive:\n  clientID: deployment-client\n')
      )
      vi.stubGlobal('fetch', fetchConfig)
      const { maybeSetAppConfig } = await loadModules()

      const applied = await maybeSetAppConfig()

      const expectedUrl = `${window.location.origin}/configs/app-configs.yaml`
      expect(fetchConfig).toHaveBeenCalledWith(expectedUrl, {
        cache: 'no-store',
        signal: expect.any(AbortSignal),
      })
      expect(applied?.url).toBe(expectedUrl)
      expect(applied?.googleOAuth?.clientId).toBe('deployment-client')
    }
  )
})

describe('appConfig OIDC Google shorthand', () => {
  afterEach(() => vi.unstubAllGlobals())
  beforeEach(() => {
    window.localStorage.clear()
    window.history.replaceState(null, '', '/index.html')
  })

  it('applies the desktop GKE provider without requiring a runner', async () => {
    const { applyAppConfig } = await loadModules()
    const identity = await import('../auth/workloadIdentity')
    const config = {
      authFlow: 'workload_identity',
      provider: 'gke_metadata',
      expectedServiceAccountEmail: 'runme@project.iam.gserviceaccount.com',
      scopes: ['https://www.googleapis.com/auth/drive'],
    }
    applyAppConfig(
      { googleDrive: config },
      'http://localhost/configs/app-configs.yaml'
    )
    expect(identity.getWorkloadIdentityConfig()).toMatchObject(config)
    expect(() =>
      applyAppConfig(
        { googleDrive: { ...config, provider: 'typo' } },
        'http://localhost/configs/app-configs.yaml'
      )
    ).toThrow()
    identity.resetWorkloadIdentityForTests()
  })

  it('uses direct metadata and rejects explicit lifetimes instead of defaulting them', async () => {
    const { applyAppConfig } = await loadModules()
    const identity = await import('../auth/workloadIdentity')
    const config = {
      authFlow: 'workload_identity',
      provider: 'gke_metadata',
      expectedServiceAccountEmail: 'runme@project.iam.gserviceaccount.com',
      scopes: ['https://www.googleapis.com/auth/drive'],
    }
    try {
      applyAppConfig({ googleDrive: config }, 'inline://direct-mode')
      expect(identity.getWorkloadIdentityConfig()).toEqual(config)
      for (const lifetimeSeconds of [900, '900', null]) {
        expect(() =>
          applyAppConfig(
            { googleDrive: { ...config, lifetimeSeconds } },
            'inline://direct-mode'
          )
        ).toThrow('lifetimeSeconds')
      }
      expect(() =>
        applyAppConfig(
          { googleDrive: { ...config, tokenMode: 'iam_exchange' } },
          'inline://direct-mode'
        )
      ).toThrow('Remove tokenMode')
    } finally {
      identity.resetWorkloadIdentityForTests()
    }
  })

  it('applies Google defaults when oidc.google is configured', async () => {
    const { applyAppConfig } = await loadModules()

    const result = applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        oidc: {
          google: {
            clientID: 'client-id.apps.googleusercontent.com',
          },
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(result.warnings).toEqual([])
    expect(result.oidc).toMatchObject({
      discoveryUrl:
        'https://accounts.google.com/.well-known/openid-configuration',
      clientId: 'client-id.apps.googleusercontent.com',
      scope: 'openid https://www.googleapis.com/auth/userinfo.email',
      extraAuthParams: {
        access_type: 'offline',
        prompt: 'consent',
      },
    })
    expect(result.oidc?.redirectUri).toMatch(
      /^http:\/\/localhost(:\d+)?\/oidc\/callback$/
    )
  })

  it('allows setGoogleDefaults before the client ID is set', async () => {
    const { oidcConfigManager } = await loadModules()

    expect(() => oidcConfigManager.setGoogleDefaults()).not.toThrow()

    const config = oidcConfigManager.setClientId(
      'client-id.apps.googleusercontent.com'
    )

    expect(config.discoveryUrl).toBe(
      'https://accounts.google.com/.well-known/openid-configuration'
    )
    expect(config.scope).toBe(
      'openid https://www.googleapis.com/auth/userinfo.email'
    )
    expect(config.clientId).toBe('client-id.apps.googleusercontent.com')
    expect(config.extraAuthParams).toEqual({
      access_type: 'offline',
      prompt: 'consent',
    })
  })

  it('preserves the runtime Google Drive base URL when config omits it', async () => {
    const { applyAppConfig } = await loadModules()
    const { setGoogleDriveBaseUrl, getGoogleDriveBaseUrl } = await import(
      './googleDriveRuntime'
    )

    setGoogleDriveBaseUrl('http://127.0.0.1:9090')

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'client-id.apps.googleusercontent.com',
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(getGoogleDriveBaseUrl()).toBe('http://127.0.0.1:9090')
  })

  it('configures local development with secret-free implicit Drive auth', async () => {
    const { setAppConfigFromYaml } = await loadModules()
    const { getGoogleDriveBaseUrl } = await import('./googleDriveRuntime')

    const result = setAppConfigFromYaml(
      localAppConfigYaml,
      'http://localhost/configs/app-configs.yaml'
    )

    expect(result.warnings).toEqual([])
    expect(result.oidc?.clientId).toBeTruthy()
    // Keep an accidentally reintroduced credential out of test failure output.
    expect(Boolean(result.oidc?.clientSecret)).toBe(false)
    expect(result.googleOAuth?.clientId).toBeTruthy()
    expect(Boolean(result.googleOAuth?.clientSecret)).toBe(false)
    expect(result.googleOAuth?.authFlow).toBe('implicit')
    expect(getGoogleDriveBaseUrl()).toBe('https://www.googleapis.com')
  })

  it('applies the configured Google Drive base URL', async () => {
    const { applyAppConfig } = await loadModules()
    const { getGoogleDriveBaseUrl } = await import('./googleDriveRuntime')

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'client-id.apps.googleusercontent.com',
          baseUrl: 'https://www.googleapis.com',
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(getGoogleDriveBaseUrl()).toBe('https://www.googleapis.com')
  })

  it('applies Google Drive PKCE auth flow when configured', async () => {
    const { applyAppConfig } = await loadModules()
    const { googleClientManager } = await import('./googleClientManager')

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'client-id.apps.googleusercontent.com',
          authFlow: 'pkce',
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(googleClientManager.getOAuthClient()).toMatchObject({
      clientId: 'client-id.apps.googleusercontent.com',
      authFlow: 'pkce',
      authUxMode: 'new_tab',
    })
    expect(googleClientManager.getDrivePickerConfig().clientId).toBe(
      'client-id.apps.googleusercontent.com'
    )
  })

  it('applies Google Drive implicit redirect auth mode when configured', async () => {
    const { applyAppConfig } = await loadModules()
    const { googleClientManager } = await import('./googleClientManager')

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'client-id.apps.googleusercontent.com',
          authFlow: 'implicit',
          authUxMode: 'redirect',
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(googleClientManager.getOAuthClient()).toMatchObject({
      clientId: 'client-id.apps.googleusercontent.com',
      authFlow: 'implicit',
      authUxMode: 'redirect',
    })
  })

  it.each([true, false])(
    'migrates the old development OIDC secret with local precedence %s',
    async (preserveLocalConfiguration) => {
      window.localStorage.setItem(
        'oidcConfig',
        JSON.stringify({
          clientId:
            '554943104515-bdt3on71kvc489nvi3l37gialolcnk0a.apps.googleusercontent.com',
          discoveryUrl:
            'https://accounts.google.com/.well-known/openid-configuration',
          clientSecret: 'previously-shipped-secret-fixture',
          scope: 'openid email',
          redirectUri: `${window.location.origin}/callback`,
        })
      )
      window.localStorage.setItem(
        'oidc-auth',
        JSON.stringify({
          access_token: 'old-access-token',
          refresh_token: 'old-refresh-token',
        })
      )
      const { setAppConfigFromYaml, getOidcConfig } = await loadModules()
      setAppConfigFromYaml(
        localAppConfigYaml,
        'http://localhost/configs/app-configs.yaml',
        {
          preserveLocalConfiguration,
        }
      )
      const { usesImplicitLogin } = await import('../auth/implicitLogin')
      expect(usesImplicitLogin(getOidcConfig())).toBe(true)
      expect(Boolean(getOidcConfig().clientSecret)).toBe(false)
      expect(
        Boolean(
          JSON.parse(window.localStorage.getItem('oidcConfig')!).clientSecret
        )
      ).toBe(false)
      expect(window.localStorage.getItem('oidc-auth')).toBeNull()
    }
  )

  it.each([
    [
      'custom-client',
      'https://accounts.google.com/.well-known/openid-configuration',
    ],
    [
      '554943104515-bdt3on71kvc489nvi3l37gialolcnk0a.apps.googleusercontent.com',
      'https://issuer.example/discovery',
    ],
  ])(
    'preserves privately configured credentials for %s at %s',
    async (clientId, discoveryUrl) => {
      window.localStorage.setItem(
        'oidcConfig',
        JSON.stringify({
          clientId,
          discoveryUrl,
          clientSecret: 'custom-secret-fixture',
          scope: 'openid email',
        })
      )
      const { getOidcConfig } = await loadModules()
      expect(getOidcConfig().clientSecret).toBe('custom-secret-fixture')
    }
  )

  it('defaults Google Drive auth UX mode to new_tab when not configured', async () => {
    const { applyAppConfig } = await loadModules()
    const { googleClientManager } = await import('./googleClientManager')

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'client-id.apps.googleusercontent.com',
          authFlow: 'implicit',
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(googleClientManager.getOAuthClient()).toMatchObject({
      clientId: 'client-id.apps.googleusercontent.com',
      authFlow: 'implicit',
      authUxMode: 'new_tab',
    })
  })

  it('preserves local Google Drive config when local precedence is requested', async () => {
    const { applyAppConfig } = await loadModules()
    const { googleClientManager } = await import('./googleClientManager')

    googleClientManager.setOAuthClient({
      clientId: 'local-client.apps.googleusercontent.com',
      authFlow: 'pkce',
      authUxMode: 'redirect',
    })

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'config-client.apps.googleusercontent.com',
          authFlow: 'implicit',
        },
      },
      'http://localhost/configs/app-configs.yaml',
      {
        preserveLocalConfiguration: true,
      }
    )

    expect(googleClientManager.getOAuthClient()).toMatchObject({
      clientId: 'local-client.apps.googleusercontent.com',
      authFlow: 'pkce',
      authUxMode: 'redirect',
    })
  })

  it('uses joined googleDrive clientMaterial as clientSecret when provided', async () => {
    const { applyAppConfig } = await loadModules()
    const { googleClientManager } = await import('./googleClientManager')

    applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          clientID: 'client-id.apps.googleusercontent.com',
          clientSecret: 'ignored-client-secret',
          clientMaterial: ['test-', 'client-', 'secret'],
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(googleClientManager.getOAuthClient()).toMatchObject({
      clientId: 'client-id.apps.googleusercontent.com',
      clientSecret: 'test-client-secret',
    })
  })

  it('applies Google Drive service account auth without an OAuth client ID', async () => {
    const { applyAppConfig } = await loadModules()
    const { googleClientManager } = await import('./googleClientManager')

    const result = applyAppConfig(
      {
        agent: {
          endpoint: 'http://localhost:9977',
        },
        googleDrive: {
          authFlow: 'service_account',
          serviceAccount: {
            client_email: 'runme-drive-test@example.iam.gserviceaccount.com',
            private_key:
              '-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n',
            private_key_id: 'key-id',
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
          },
        },
      },
      'http://localhost/configs/app-configs.yaml'
    )

    expect(result.warnings).toEqual([])
    expect(googleClientManager.getOAuthClient()).toMatchObject({
      clientId: '',
      authFlow: 'service_account',
      authUxMode: 'new_tab',
      serviceAccount: {
        clientEmail: 'runme-drive-test@example.iam.gserviceaccount.com',
        privateKey:
          '-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n',
        privateKeyId: 'key-id',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      },
    })
  })

  it('restores locally saved OAuth settings before deployment preload after a reload', async () => {
    const original = await loadModules()
    original.setAppConfigFromYaml(localAppConfigYaml)
    original.setLocalConfigPreferredOnLoad(false)
    original.oidcConfigManager.setConfig({ scope: 'openid email profile' })
    const { googleClientManager } = await import('./googleClientManager')
    googleClientManager.setOAuthClient({
      clientId: 'saved.apps.googleusercontent.com',
      authFlow: 'pkce',
      authUxMode: 'popup',
    })
    original.setLocalConfigPreferredOnLoad(true)

    // Recreate the singleton managers as a real page load does, then run the
    // actual async startup loader against the deployment's default YAML.
    const reloaded = await loadModules()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(localAppConfigYaml))
    )
    const applied = await reloaded.maybeSetAppConfig()
    expect(applied?.oidc?.scope).toBe('openid email profile')
    expect(applied?.googleOAuth).toMatchObject({
      clientId: 'saved.apps.googleusercontent.com',
      authFlow: 'pkce',
      authUxMode: 'popup',
    })
    expect(JSON.parse(window.localStorage.getItem('oidcConfig')!).scope).toBe(
      'openid email profile'
    )

    // Explicit imports and opting back into deployment defaults remain supported.
    reloaded.setAppConfigFromYaml(localAppConfigYaml)
    expect(reloaded.oidcConfigManager.getScope()).not.toBe(
      'openid email profile'
    )
    reloaded.oidcConfigManager.setScope('openid email profile')
    reloaded.enableAppConfigOverridesOnLoad()
    await reloaded.maybeSetAppConfig()
    expect(reloaded.oidcConfigManager.getScope()).not.toBe(
      'openid email profile'
    )
  })

  it('toggles app-config local precedence on load', async () => {
    const {
      disableAppConfigOverridesOnLoad,
      enableAppConfigOverridesOnLoad,
      isLocalConfigPreferredOnLoad,
      setLocalConfigPreferredOnLoad,
    } = await loadModules()

    expect(isLocalConfigPreferredOnLoad()).toBe(true)

    expect(setLocalConfigPreferredOnLoad(false)).toBe(false)
    expect(isLocalConfigPreferredOnLoad()).toBe(false)

    expect(disableAppConfigOverridesOnLoad()).toBe(true)
    expect(isLocalConfigPreferredOnLoad()).toBe(true)

    expect(enableAppConfigOverridesOnLoad()).toBe(false)
    expect(isLocalConfigPreferredOnLoad()).toBe(false)
  })

  it('applies inline YAML via setAppConfigFromYaml', async () => {
    const { setAppConfigFromYaml } = await loadModules()

    const result = setAppConfigFromYaml(
      ['agent:', '  endpoint: http://localhost:9977'].join('\n'),
      'inline://test-config.yaml'
    )

    expect(result.url).toBe('inline://test-config.yaml')
    expect(result.agentEndpoint).toBe('http://localhost:9977')
    expect(result.warnings).toEqual([])
  })
})

it('applies deployment feed defaults without overwriting a personal override or starting a reader', async () => {
  const { applyAppConfig } = await import('./appConfig')
  const { readFeedSettings } = await import('./agentFeed/controls')
  const { CONFIG_KEY } = await import('./agentFeed/pubsub')
  const config = {
    topic:
      'projects/olympus-executor-prod-449501/topics/olympus-executor-events',
    subscription: 'projects/olympus-dev-449501/subscriptions/runme-${USER}',
  }
  localStorage.removeItem(CONFIG_KEY)
  try {
    expect(applyAppConfig({ feeds: config }, 'inline://feeds').feeds).toEqual(
      config
    )
    expect(readFeedSettings()).toEqual(config)
    expect(localStorage.getItem(CONFIG_KEY)).toBeNull()
    const other = { topic: 'projects/other/topics/other', subscription: '' }
    localStorage.setItem(CONFIG_KEY, JSON.stringify(other))
    applyAppConfig({ feeds: config }, 'inline://feeds')
    expect(readFeedSettings()).toEqual(other)
  } finally {
    localStorage.removeItem(CONFIG_KEY)
    applyAppConfig({}, 'inline://clear')
  }
})

describe('deployment notebook trust', () => {
  const url = window.location.origin + '/configs/app-configs.yaml'
  const rules =
    'notebookTrust: {ownerDomains: [Example.org, example.org], folderIds: [team]}'
  const serve = (body: string, source = url, redirected = false) => {
    vi.stubGlobal('fetch', async () =>
      Object.defineProperties(new Response(body), {
        url: { value: source },
        redirected: { value: redirected },
      })
    )
  }
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('only trusts the direct startup response, even when a caller supplies its URL', async () => {
    const config = await loadModules()
    const { managedNotebookTrust } = await import('./sharedNotebookTrust')
    serve(rules)
    config.setAppConfigFromYaml(rules, url)
    await config.setAppConfig(url)
    await config.setAppConfig('https://other.example/config')
    expect(managedNotebookTrust().folderIds).toEqual([])
    serve(rules, url, true)
    await config.maybeSetAppConfig()
    expect(managedNotebookTrust().ownerDomains).toEqual([])
    serve(rules, 'https://other.example/config')
    await config.maybeSetAppConfig()
    expect(managedNotebookTrust().folderIds).toEqual([])
    serve(rules)
    await config.maybeSetAppConfig()
    config.setAppConfigFromYaml('notebookTrust: {folderIds: [injected]}', url)
    expect(managedNotebookTrust()).toMatchObject({
      folderIds: ['team'],
      ownerDomains: ['example.org'],
    })
    serve('{}')
    await config.maybeSetAppConfig()
    expect(managedNotebookTrust()).toMatchObject({
      folderIds: [],
      ownerDomains: [],
    })
    serve(rules)
    await config.maybeSetAppConfig()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await config.maybeSetAppConfig()
    expect(managedNotebookTrust().folderIds).toEqual([])
  })

  it.each([
    'false',
    '[]',
    'null',
    '{ownerDomains: example.org}',
    '{ownerDomains: [example.org, null]}',
    '{folderIds: [team, 123]}',
    '{folderIds: [team], ownerDomains: ["*.example.org"]}',
    '{ownerDomains: [example.org], folderIds: [root]}',
    '{ownerDomains: [example.org], folderIds: ["https://drive.google.com/drive/folders/x"]}',
    '{folderIds: [team], ownerDomain: example.org}',
  ])(
    'rejects the whole block and preserves unrelated config for %s',
    async (value) => {
      const { maybeSetAppConfig } = await loadModules()
      const { managedNotebookTrust } = await import('./sharedNotebookTrust')
      serve('googleDrive: {clientID: client}\nnotebookTrust: ' + value)
      const applied = await maybeSetAppConfig()
      expect(applied?.googleOAuth?.clientId).toBe('client')
      expect(applied?.warnings.length).toBeGreaterThan(0)
      expect(managedNotebookTrust()).toMatchObject({
        folderIds: [],
        ownerDomains: [],
      })
    }
  )

  it('does not use deployment trust with a substituted Drive server', async () => {
    const config = await loadModules()
    const { managedNotebookTrust } = await import('./sharedNotebookTrust')
    serve(rules)
    await config.maybeSetAppConfig()
    expect(managedNotebookTrust().folderIds).toEqual(['team'])
    config.setAppConfigFromYaml(
      'googleDrive: {baseUrl: "https://other.example"}'
    )
    expect(managedNotebookTrust()).toMatchObject({
      folderIds: [],
      ownerDomains: [],
    })
  })
})
