import YAML from 'yaml'

import type { GoogleServiceAccountCredentials } from '../auth/googleServiceAccount'
import type {
  OidcAuthFlow,
  OidcAuthUxMode,
  OidcConfig,
} from '../auth/oidcConfig'
import { OIDC_STORAGE_KEY, oidcConfigManager } from '../auth/oidcConfig'
import { configureGoogleWorkloadIdentity } from '../auth/workloadIdentity'
import { agentEndpointManager } from './agentEndpointManager'
import { applyFeedDefaults } from './agentFeed/defaults'
import type { FeedConfig } from './agentFeed/pubsub'
import { getOidcCallbackUrl } from './appBase'
import { loadDeploymentNotebookTrust } from './deploymentNotebookTrust'
import {
  type ExternalServices,
  configureExternalServices,
} from './externalServices'
import type {
  GoogleDriveAuthFlow,
  GoogleDriveAuthUxMode,
  GoogleOAuthClientConfig,
} from './googleClientManager'
import {
  GOOGLE_CLIENT_STORAGE_KEY,
  googleClientManager,
} from './googleClientManager'
import {
  getGoogleDriveBaseUrl,
  setGoogleDriveBaseUrl,
} from './googleDriveRuntime'
import { appLogger } from './logging/runtime'

type StoredRunner = {
  name: string
  endpoint: string
  reconnect: boolean
}

export const SETTINGS_STORAGE_KEY = 'cloudAssistantSettings'
const RUNNERS_STORAGE_KEY = 'runme/runners'
const LEGACY_RUNNERS_STORAGE_KEY = 'aisre/runners'
const DEFAULT_RUNNER_NAME_STORAGE_KEY = 'runme/defaultRunner'
const LEGACY_DEFAULT_RUNNER_NAME_STORAGE_KEY = 'aisre/defaultRunner'
const DEFAULT_RUNNER_NAME = 'default'
export const APP_CONFIG_PATH_DEFAULT = '/configs/app-configs.yaml'
export const APP_CONFIG_PREFER_LOCAL_STORAGE_KEY =
  'runme/app-config/prefer-local'

export type AppConfigApplyOptions = {
  preserveLocalConfiguration?: boolean
}

export interface OidcGenericRuntimeConfig {
  authFlow?: OidcAuthFlow
  authUxMode?: OidcAuthUxMode
  clientId: string
  clientSecret: string
  discoveryUrl: string
  issuer: string
  redirectUrl: string
  scopes: string[]
}

export interface OidcGoogleRuntimeConfig {
  clientId: string
  clientSecret: string
}

export interface OidcRuntimeConfig {
  clientExchange: boolean
  generic: OidcGenericRuntimeConfig
  google: OidcGoogleRuntimeConfig
}

export interface GoogleDriveRuntimeConfig {
  clientId: string
  clientSecret: string
  baseUrl: string
  authFlow: GoogleDriveAuthFlow | 'workload_identity'
  workloadIdentity?: import('../auth/workloadIdentity').WorkloadIdentityDriveConfig
  authUxMode: GoogleDriveAuthUxMode
  serviceAccount?: GoogleServiceAccountCredentials
}

export interface AgentRuntimeConfig {
  endpoint: string
  defaultRunnerEndpoint: string
}

export interface RuntimeAppConfig {
  feeds?: FeedConfig
  externalServices: ExternalServices
  agent: AgentRuntimeConfig
  oidc: OidcRuntimeConfig
  googleDrive: GoogleDriveRuntimeConfig
}

export type AppliedAppConfig = {
  url: string
  oidc?: OidcConfig
  googleOAuth?: GoogleOAuthClientConfig
  agentEndpoint?: string
  defaultRunnerEndpoint?: string
  feeds?: FeedConfig
  warnings: string[]
}

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown): string {
  if (typeof value !== 'string') {
    return ''
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : ''
}

function asBoolean(value: unknown): boolean {
  return typeof value === 'boolean' ? value : false
}

function asGoogleDriveAuthFlow(
  value: unknown
): GoogleDriveAuthFlow | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.trim().toLowerCase()
  if (
    normalized === 'implicit' ||
    normalized === 'pkce' ||
    normalized === 'service_account'
  ) {
    return normalized
  }
  if (normalized === 'service-account' || normalized === 'serviceaccount') {
    return 'service_account'
  }
  return undefined
}

function asGoogleDriveAuthUxMode(
  value: unknown
): GoogleDriveAuthUxMode | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.trim().toLowerCase()
  if (normalized === 'popup' || normalized === 'redirect') {
    return normalized
  }
  if (
    normalized === 'new_tab' ||
    normalized === 'new-tab' ||
    normalized === 'tab'
  ) {
    return 'new_tab'
  }
  return undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const values = value
    .map((item) => asNonEmptyString(item))
    .filter((item): item is string => Boolean(item))
  return values
}

function parseGoogleDriveServiceAccount(
  value: unknown
): GoogleServiceAccountCredentials | undefined {
  const record = asRecord(value)
  if (!record) {
    return undefined
  }
  const clientEmail = pickString(record, ['clientEmail', 'client_email'])
  const privateKey = pickString(record, ['privateKey', 'private_key'])
  if (!clientEmail && !privateKey) {
    return undefined
  }
  return {
    clientEmail,
    privateKey,
    privateKeyId:
      pickString(record, ['privateKeyId', 'private_key_id']) || undefined,
    tokenUri: pickString(record, ['tokenUri', 'token_uri']) || undefined,
    subject: pickString(record, ['subject']) || undefined,
    scopes: asStringArray(record.scopes),
  }
}

function readSettingsFromStorage(storage: Storage): Record<string, unknown> {
  const settingsRaw = storage.getItem(SETTINGS_STORAGE_KEY)
  if (!settingsRaw) {
    return {}
  }
  try {
    return JSON.parse(settingsRaw) as Record<string, unknown>
  } catch (error) {
    appLogger.warn('Failed to parse cloudAssistantSettings; resetting.', {
      attrs: {
        scope: 'config.app',
        code: 'APP_CONFIG_SETTINGS_PARSE_FAILED',
        error: String(error),
      },
    })
    return {}
  }
}

function writeSettingsToStorage(
  storage: Storage,
  settings: Record<string, unknown>
): void {
  storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings))
}

export function resolveDefaultRunnerEndpointFallback(): string {
  if (typeof window === 'undefined') {
    return ''
  }
  const protocol = window.location.protocol === 'http:' ? 'ws:' : 'wss:'
  return `${protocol}//${window.location.host}/ws`
}

function readStoredRunnerEndpoint(storage: Storage): string | undefined {
  const raw =
    storage.getItem(RUNNERS_STORAGE_KEY) ??
    storage.getItem(LEGACY_RUNNERS_STORAGE_KEY)
  if (!raw) {
    return undefined
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      return undefined
    }

    const defaultRunnerName = normalizeString(
      storage.getItem(DEFAULT_RUNNER_NAME_STORAGE_KEY) ??
        storage.getItem(LEGACY_DEFAULT_RUNNER_NAME_STORAGE_KEY)
    )

    const normalized = parsed
      .map((item) => {
        const runner = asRecord(item)
        if (!runner) {
          return null
        }
        const name = normalizeString(runner.name)
        const endpoint = normalizeString(runner.endpoint)
        if (!name || !endpoint) {
          return null
        }
        return { name, endpoint }
      })
      .filter((item): item is { name: string; endpoint: string } =>
        Boolean(item)
      )

    if (normalized.length === 0) {
      return undefined
    }

    if (defaultRunnerName) {
      const defaultRunner = normalized.find(
        (runner) => runner.name === defaultRunnerName
      )
      if (defaultRunner) {
        return defaultRunner.endpoint
      }
    }

    return normalized[0].endpoint
  } catch (error) {
    appLogger.warn('Failed to parse runners storage', {
      attrs: {
        scope: 'config.app',
        code: 'APP_CONFIG_RUNNERS_PARSE_FAILED',
        error: String(error),
      },
    })
    return undefined
  }
}

function hasConfiguredRunners(storage: Storage): boolean {
  if (readStoredRunnerEndpoint(storage)) {
    return true
  }
  const settings = readSettingsFromStorage(storage)
  const settingsWebApp = asRecord(settings.webApp)
  return Boolean(normalizeString(settingsWebApp?.runner))
}

function seedDefaultRunner(storage: Storage, endpoint: string): void {
  const runner: StoredRunner = {
    name: DEFAULT_RUNNER_NAME,
    endpoint,
    reconnect: true,
  }

  storage.setItem(RUNNERS_STORAGE_KEY, JSON.stringify([runner]))
  storage.removeItem(LEGACY_RUNNERS_STORAGE_KEY)
  storage.setItem(DEFAULT_RUNNER_NAME_STORAGE_KEY, runner.name)
  storage.removeItem(LEGACY_DEFAULT_RUNNER_NAME_STORAGE_KEY)
}

export function getConfiguredAgentEndpoint(): string {
  return agentEndpointManager.get()
}

export function getConfiguredDefaultRunnerEndpoint(): string {
  if (typeof window === 'undefined' || !window.localStorage) {
    return resolveDefaultRunnerEndpointFallback()
  }

  const storage = window.localStorage
  const storedRunnerEndpoint = readStoredRunnerEndpoint(storage)
  if (storedRunnerEndpoint) {
    return storedRunnerEndpoint
  }

  const settings = readSettingsFromStorage(storage)
  const settingsWebApp = asRecord(settings.webApp)
  return (
    normalizeString(settingsWebApp?.runner) ??
    resolveDefaultRunnerEndpointFallback()
  )
}

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = asNonEmptyString(source[key])
    if (value) {
      return value
    }
  }
  return ''
}

function createDefaultOidcGenericRuntimeConfig(): OidcGenericRuntimeConfig {
  return {
    clientId: '',
    clientSecret: '',
    discoveryUrl: '',
    issuer: '',
    redirectUrl: '',
    scopes: [],
  }
}

function createDefaultOidcGoogleRuntimeConfig(): OidcGoogleRuntimeConfig {
  return {
    clientId: '',
    clientSecret: '',
  }
}

function createDefaultRuntimeAppConfig(): RuntimeAppConfig {
  return {
    externalServices: {
      analytics: false,
      remoteContent: false,
    },
    agent: {
      endpoint: '',
      defaultRunnerEndpoint: '',
    },
    oidc: {
      clientExchange: false,
      generic: createDefaultOidcGenericRuntimeConfig(),
      google: createDefaultOidcGoogleRuntimeConfig(),
    },
    googleDrive: {
      clientId: '',
      clientSecret: '',
      baseUrl: '',
      authFlow: 'implicit',
      authUxMode: 'new_tab',
      serviceAccount: undefined,
    },
  }
}

/**
 * RuntimeAppConfigSchema normalizes untyped input (for example parsed YAML)
 * into the supported RuntimeAppConfig shape.
 */
export class RuntimeAppConfigSchema {
  static fromUnknown(value: unknown): RuntimeAppConfig {
    const parsed = createDefaultRuntimeAppConfig()
    const root = asRecord(value)
    if (!root) {
      return parsed
    }

    const external = asRecord(root.externalServices)
    parsed.externalServices = {
      analytics: external?.analytics === true,
      remoteContent: external?.remoteContent === true,
    }
    if (root.feeds !== undefined) {
      const feeds = asRecord(root.feeds)
      if (
        !feeds ||
        typeof feeds.topic !== 'string' ||
        (feeds.subscription !== undefined &&
          typeof feeds.subscription !== 'string') ||
        (feeds.subscriptionProject !== undefined &&
          typeof feeds.subscriptionProject !== 'string')
      )
        throw new Error(
          'Expected feeds.topic and optional feeds.subscription and feeds.subscriptionProject resource names.'
        )
      parsed.feeds = {
        topic: feeds.topic,
        subscription: pickString(feeds, ['subscription']),
        ...(feeds.subscriptionProject
          ? { subscriptionProject: pickString(feeds, ['subscriptionProject']) }
          : {}),
      }
    }
    const agent = asRecord(root.agent)
    const oidc = asRecord(root.oidc)
    const oidcGeneric = asRecord(oidc?.generic)
    const oidcGoogle = asRecord(oidc?.google)
    const drive = asRecord(root.googleDrive)

    parsed.agent = {
      endpoint:
        pickString(agent ?? {}, ['endpoint', 'agentEndpoint']) ||
        asNonEmptyString(root.agentEndpoint),
      defaultRunnerEndpoint:
        pickString(agent ?? {}, ['defaultRunnerEndpoint', 'runnerEndpoint']) ||
        asNonEmptyString(root.defaultRunnerEndpoint),
    }

    if (oidc) {
      parsed.oidc.clientExchange = asBoolean(oidc.clientExchange)
    }
    if (oidcGeneric) {
      parsed.oidc.generic = {
        clientId: pickString(oidcGeneric, ['clientId', 'clientID']),
        clientSecret: pickString(oidcGeneric, [
          'clientSecret',
          'client_secret',
        ]),
        discoveryUrl: pickString(oidcGeneric, ['discoveryUrl', 'discoveryURL']),
        issuer: pickString(oidcGeneric, ['issuer']),
        redirectUrl: pickString(oidcGeneric, ['redirectUrl', 'redirectURL']),
        scopes: asStringArray(oidcGeneric.scopes),
        authFlow: parseOidcChoice(oidcGeneric.authFlow, [
          'auto',
          'pkce',
          'implicit',
        ]),
        authUxMode: parseOidcChoice(oidcGeneric.authUxMode, [
          'redirect',
          'popup',
          'new_tab',
        ]),
      }
    }
    if (oidcGoogle) {
      parsed.oidc.google = {
        clientId: pickString(oidcGoogle, ['clientId', 'clientID']),
        clientSecret: pickString(oidcGoogle, ['clientSecret', 'client_secret']),
      }
    }

    if (drive) {
      const hasClientMaterial =
        Object.prototype.hasOwnProperty.call(drive, 'clientMaterial') ||
        Object.prototype.hasOwnProperty.call(drive, 'client_material')
      const clientMaterial = asStringArray(
        drive.clientMaterial ?? drive.client_material
      ).join('')
      const authFlow =
        drive.authFlow === 'workload_identity'
          ? 'workload_identity'
          : (asGoogleDriveAuthFlow(
              drive.authFlow ?? drive.auth_flow ?? drive.oauthFlow ?? drive.flow
            ) ?? 'implicit')
      const authUxMode =
        asGoogleDriveAuthUxMode(
          drive.authUxMode ??
            drive.auth_ux_mode ??
            drive.oauthUxMode ??
            drive.uxMode
        ) ?? 'new_tab'
      const serviceAccount = parseGoogleDriveServiceAccount(
        drive.serviceAccount ?? drive.service_account
      )
      if (authFlow === 'workload_identity' && 'tokenMode' in drive)
        throw new Error(
          'Remove tokenMode; GKE metadata authentication is direct-only'
        )
      parsed.googleDrive = {
        clientId: pickString(drive, ['clientId', 'clientID']),
        clientSecret: hasClientMaterial
          ? clientMaterial
          : pickString(drive, ['clientSecret', 'client_secret']),
        baseUrl: asNonEmptyString(drive.baseUrl),
        authFlow,
        authUxMode,
        serviceAccount,
        ...(authFlow === 'workload_identity'
          ? {
              workloadIdentity: {
                authFlow: 'workload_identity' as const,
                runnerName: pickString(drive, ['runnerName']),
                ...(drive.provider !== undefined
                  ? {
                      provider: drive.provider as
                        | 'runner'
                        | 'gke_metadata'
                        | 'desktop_external_account',
                    }
                  : {}),
                expectedServiceAccountEmail: pickString(drive, [
                  'expectedServiceAccountEmail',
                ]),
                scopes: asStringArray(drive.scopes),
                ...(drive.lifetimeSeconds !== undefined
                  ? { lifetimeSeconds: drive.lifetimeSeconds as number }
                  : {}),
              },
            }
          : {}),
      }
    }

    return parsed
  }
}

/** Deployment settings belong to the origin, outside immutable release assets. */
export function getDefaultAppConfigUrl(): string {
  if (typeof window === 'undefined') {
    return APP_CONFIG_PATH_DEFAULT
  }
  return new URL(APP_CONFIG_PATH_DEFAULT, window.location.origin).toString()
}

export function applyAppConfig(
  rawConfig: unknown,
  url: string,
  options?: AppConfigApplyOptions
): AppliedAppConfig {
  if (!isRecord(rawConfig)) {
    throw new Error('App config is empty or invalid')
  }
  const preserveLocalConfiguration = Boolean(
    options?.preserveLocalConfiguration
  )
  const localStorageRef =
    typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : null
  const hasLocalOidcConfig = Boolean(localStorageRef?.getItem(OIDC_STORAGE_KEY))
  const hasLocalDriveConfig = Boolean(
    localStorageRef?.getItem(GOOGLE_CLIENT_STORAGE_KEY)
  )
  const hasLocalDriveRuntimeBaseUrl = Boolean(getGoogleDriveBaseUrl())

  const parsed = RuntimeAppConfigSchema.fromUnknown(rawConfig)
  applyFeedDefaults(parsed.feeds)
  configureExternalServices(parsed.externalServices)
  const hasOidcBlock = isRecord(rawConfig.oidc)
  const rawOidc = asRecord(rawConfig.oidc)
  const hasOidcGoogleBlock = isRecord(rawOidc?.google)
  const hasGoogleDriveBlock = isRecord(rawConfig.googleDrive)
  const warnings: string[] = []
  let oidc: OidcConfig | undefined
  let googleOAuth: GoogleOAuthClientConfig | undefined
  let agentEndpoint: string | undefined
  let defaultRunnerEndpoint: string | undefined

  const oidcConfig: Partial<OidcConfig> = {}
  const genericOidcConfig = parsed.oidc.generic
  const googleOidcConfig = parsed.oidc.google
  const googleOidcClientId = normalizeString(googleOidcConfig.clientId)
  const googleOidcClientSecret = normalizeString(googleOidcConfig.clientSecret)
  const oidcScope =
    genericOidcConfig.scopes.length > 0
      ? genericOidcConfig.scopes.join(' ')
      : undefined
  const discoveryUrl = normalizeString(genericOidcConfig.discoveryUrl)
  const clientId =
    googleOidcClientId ?? normalizeString(genericOidcConfig.clientId)
  const clientSecret =
    googleOidcClientSecret ?? normalizeString(genericOidcConfig.clientSecret)
  const redirectUri = normalizeString(genericOidcConfig.redirectUrl)
  const skipOidcFromConfig = preserveLocalConfiguration && hasLocalOidcConfig
  if (skipOidcFromConfig) {
    try {
      oidc = oidcConfigManager.getConfig()
    } catch {
      oidc = undefined
    }
  } else {
    if (hasOidcGoogleBlock) {
      oidcConfigManager.setGoogleDefaults()
    }
    if (discoveryUrl) {
      oidcConfig.discoveryUrl = discoveryUrl
    }
    if (clientId) {
      oidcConfig.clientId = clientId
    }
    if (clientSecret) {
      oidcConfig.clientSecret = clientSecret
    }
    if (redirectUri) {
      oidcConfig.redirectUri = redirectUri
    }
    if (hasOidcBlock) {
      oidcConfig.authFlow = genericOidcConfig.authFlow ?? 'auto'
      oidcConfig.authUxMode = genericOidcConfig.authUxMode ?? 'redirect'
    }
    if (oidcScope) {
      oidcConfig.scope = oidcScope
    }
    if (Object.keys(oidcConfig).length > 0) {
      if (!oidcConfig.redirectUri && typeof window !== 'undefined') {
        oidcConfig.redirectUri = getOidcCallbackUrl()
      }
      try {
        oidc = oidcConfigManager.setConfig(oidcConfig)
      } catch (error) {
        warnings.push(`OIDC config not applied: ${String(error)}`)
      }
    } else if (hasOidcGoogleBlock) {
      warnings.push('OIDC Google config missing clientID/clientId')
    } else if (hasOidcBlock) {
      warnings.push(
        'OIDC config present but no applicable generic values found'
      )
    }
  }

  const googleClientId = normalizeString(parsed.googleDrive.clientId)
  const googleClientSecret = normalizeString(parsed.googleDrive.clientSecret)
  const googleAuthFlow = parsed.googleDrive.authFlow
  const googleAuthUxMode = parsed.googleDrive.authUxMode
  const googleServiceAccount = parsed.googleDrive.serviceAccount
  const skipGoogleDriveFromConfig =
    preserveLocalConfiguration && hasLocalDriveConfig
  if (googleAuthFlow === 'workload_identity') {
    if (!parsed.googleDrive.workloadIdentity)
      throw new Error('Missing workload identity configuration')
    configureGoogleWorkloadIdentity(parsed.googleDrive.workloadIdentity)
  } else if (skipGoogleDriveFromConfig) {
    googleOAuth = googleClientManager.getOAuthClient()
  } else {
    if (googleClientId || googleAuthFlow === 'service_account') {
      try {
        googleOAuth = googleClientManager.setOAuthClient({
          clientId: googleClientId ?? '',
          clientSecret: googleClientSecret,
          authFlow: googleAuthFlow,
          authUxMode: googleAuthUxMode,
          serviceAccount: googleServiceAccount,
        })
      } catch (error) {
        warnings.push(`Google OAuth config not applied: ${String(error)}`)
      }
      if (
        googleAuthFlow === 'service_account' &&
        (!googleServiceAccount?.clientEmail || !googleServiceAccount.privateKey)
      ) {
        warnings.push(
          'Google Drive service account config missing client_email/private_key'
        )
      }
    } else if (hasGoogleDriveBlock) {
      warnings.push('Google Drive config missing clientID/clientId')
    }
  }
  if (
    parsed.googleDrive.baseUrl &&
    !(preserveLocalConfiguration && hasLocalDriveRuntimeBaseUrl)
  ) {
    setGoogleDriveBaseUrl(parsed.googleDrive.baseUrl)
  }

  if (localStorageRef) {
    const settings = readSettingsFromStorage(localStorageRef)
    const settingsWebApp = asRecord(settings.webApp)
    const configAgentEndpoint = normalizeString(parsed.agent.endpoint)
    const hadAgentOverride = agentEndpointManager.hasOverride()
    agentEndpointManager.setDefaultEndpoint(configAgentEndpoint)
    if (!configAgentEndpoint && !hadAgentOverride) {
      warnings.push(
        'App config missing agent.endpoint; defaulting to window.location.origin'
      )
    }
    agentEndpoint = agentEndpointManager.get()

    const configRunnerEndpoint = normalizeString(
      parsed.agent.defaultRunnerEndpoint
    )
    const hasStoredRunnerEndpoint = hasConfiguredRunners(localStorageRef)

    if (!hasStoredRunnerEndpoint && configRunnerEndpoint) {
      defaultRunnerEndpoint = configRunnerEndpoint
      seedDefaultRunner(localStorageRef, configRunnerEndpoint)

      const webApp = {
        ...(settingsWebApp ?? {}),
        runner: configRunnerEndpoint,
      }
      settings.webApp = webApp
      writeSettingsToStorage(localStorageRef, settings)
    } else if (hasStoredRunnerEndpoint) {
      defaultRunnerEndpoint = readStoredRunnerEndpoint(localStorageRef)
    }
  }

  return {
    url,
    ...(parsed.feeds ? { feeds: parsed.feeds } : {}),
    oidc,
    googleOAuth,
    agentEndpoint,
    defaultRunnerEndpoint,
    warnings,
  }
}

export async function setAppConfig(
  url?: string,
  options?: AppConfigApplyOptions
): Promise<AppliedAppConfig> {
  const resolvedUrl = normalizeString(url) ?? getDefaultAppConfigUrl()
  const response = await fetchAppConfig(resolvedUrl)
  return setAppConfigFromYaml(await response.text(), resolvedUrl, options)
}

/** Fetch the raw response so startup can verify the actual config source. */
async function fetchAppConfig(resolvedUrl: string) {
  const response = await fetch(resolvedUrl, {
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) {
    throw new Error(
      `Failed to fetch app config (${response.status} ${response.statusText})`
    )
  }
  return response
}

export function setAppConfigFromYaml(
  yamlText: string,
  source = 'inline://app-config.yaml',
  options?: AppConfigApplyOptions
): AppliedAppConfig {
  return applyAppConfig(parseAppConfig(yamlText), source, options)
}

/** Parse both startup and manually supplied YAML with identical validation. */
function parseAppConfig(yamlText: string): unknown {
  const normalizedYaml = typeof yamlText === 'string' ? yamlText : ''
  if (!normalizedYaml.trim()) {
    throw new Error('App config YAML is empty')
  }
  return YAML.parse(normalizedYaml)
}

export function isLocalConfigPreferredOnLoad(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) {
    return import.meta.env.DEV
  }
  const storedPreference = normalizeString(
    window.localStorage.getItem(APP_CONFIG_PREFER_LOCAL_STORAGE_KEY)
  )
  if (storedPreference === 'true') {
    return true
  }
  if (storedPreference === 'false') {
    return false
  }
  return import.meta.env.DEV
}

export function setLocalConfigPreferredOnLoad(preferLocal: boolean): boolean {
  if (typeof window === 'undefined' || !window.localStorage) {
    return preferLocal
  }
  window.localStorage.setItem(
    APP_CONFIG_PREFER_LOCAL_STORAGE_KEY,
    preferLocal ? 'true' : 'false'
  )
  return preferLocal
}

export function disableAppConfigOverridesOnLoad(): boolean {
  return setLocalConfigPreferredOnLoad(true)
}

export function enableAppConfigOverridesOnLoad(): boolean {
  return setLocalConfigPreferredOnLoad(false)
}

export async function maybeSetAppConfig(): Promise<AppliedAppConfig | null> {
  loadDeploymentNotebookTrust(undefined)
  if (typeof window === 'undefined' || !window.localStorage) {
    return null
  }
  const preserveLocalConfiguration = isLocalConfigPreferredOnLoad()
  appLogger.info('Attempting app config preload', {
    attrs: {
      scope: 'config.app',
      code: 'APP_CONFIG_PRELOAD_ATTEMPT',
      preserveLocalConfiguration,
    },
  })

  try {
    const url = getDefaultAppConfigUrl()
    const response = await fetchAppConfig(url)
    const config = parseAppConfig(await response.text())
    const applied = applyAppConfig(config, url, { preserveLocalConfiguration })
    // Only this startup fetch establishes provenance. The public config APIs
    // accept caller-supplied URLs and source labels, including this exact URL.
    if (!response.redirected && response.url === url && isRecord(config)) {
      try {
        loadDeploymentNotebookTrust(config.notebookTrust)
      } catch (error) {
        applied.warnings.push(String(error))
        appLogger.warn('Ignoring invalid notebook trust defaults', {
          attrs: { scope: 'config.app', error: String(error) },
        })
      }
    }
    appLogger.info('App config loaded.', {
      attrs: {
        scope: 'config.app',
        code: 'APP_CONFIG_LOADED',
        url: applied.url,
        warningCount: applied.warnings.length,
      },
    })
    return applied
  } catch (error) {
    appLogger.warn('Skipping app config preload', {
      attrs: {
        scope: 'config.app',
        code: 'APP_CONFIG_PRELOAD_FAILED',
        error: String(error),
      },
    })
    return null
  }
}

/** Reject typos rather than silently launching a different authentication flow. */
function parseOidcChoice<T extends string>(
  value: unknown,
  choices: T[]
): T | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !choices.includes(value as T))
    throw new Error('Unsupported Runme OAuth option')
  return value as T
}
