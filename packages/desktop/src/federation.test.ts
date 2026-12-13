import { WorkloadIdentityCredential } from '@azure/identity'
import { IdentityPoolClient, gaxios } from 'google-auth-library'
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { GoogleCredentials, googlePolicyFromEnv } from './googleCredentials.js'

const env = {
  AZURE_TENANT_ID: '11111111-1111-1111-1111-111111111111',
  AZURE_CLIENT_ID: '22222222-2222-2222-2222-222222222222',
  AZURE_FEDERATED_TOKEN_FILE:
    '/var/run/secrets/azure/tokens/azure-identity-token',
  RUNME_GOOGLE_SERVICE_ACCOUNT: 'agent@example.iam.gserviceaccount.com',
  RUNME_GOOGLE_SCOPES: 'https://www.googleapis.com/auth/drive.readonly',
  RUNME_GOOGLE_WORKLOAD_AUDIENCE:
    '//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/pool/providers/provider',
}
const input = {
  expectedServiceAccountEmail: env.RUNME_GOOGLE_SERVICE_ACCOUNT,
  scopes: [env.RUNME_GOOGLE_SCOPES],
  externalAccount: true as const,
}

test('the Google SDK exchanges a workload JWT before requesting a scoped service account token', async (t) => {
  const now = Date.now()
  t.mock.method(
    WorkloadIdentityCredential.prototype,
    'getToken',
    async (scope: string | string[]) => {
      assert.equal(scope, 'https://management.azure.com/.default')
      return {
        token: 'fixture-workload-jwt',
        expiresOnTimestamp: now + 3600000,
      }
    }
  )
  const requests: gaxios.GaxiosOptions[] = []
  t.mock.method(
    gaxios.Gaxios.prototype,
    'request',
    async (opts: gaxios.GaxiosOptions) => {
      requests.push(opts)
      if (opts.url === 'https://sts.googleapis.com/v1/token')
        return {
          data: {
            access_token: 'fixture-federated',
            expires_in: 1800,
            token_type: 'Bearer',
          },
        }
      if (
        opts.url ===
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${env.RUNME_GOOGLE_SERVICE_ACCOUNT}:generateAccessToken`
      )
        return {
          data: {
            accessToken: 'fixture-drive',
            expireTime: new Date(now + 900000).toISOString(),
          },
        }
      throw new Error('unexpected endpoint')
    }
  )
  const provider = new GoogleCredentials(
    googlePolicyFromEnv(env),
    undefined,
    () => now
  )
  const token = await provider.mint(input)
  assert.equal(requests.length, 2)
  const params = new URLSearchParams(String(requests[0].data))
  assert.equal(params.get('subject_token'), 'fixture-workload-jwt')
  assert.equal(params.get('audience'), env.RUNME_GOOGLE_WORKLOAD_AUDIENCE)
  assert.equal(
    new Headers(requests[1].headers as HeadersInit).get('authorization'),
    'Bearer fixture-federated'
  )
  assert.deepEqual(requests[1].data, { scope: input.scopes, lifetime: '900s' })
  assert.equal(token.accessToken, 'fixture-drive')
})

test('requires a complete Azure identity and pinned Google settings', () => {
  for (const entry of Object.keys(env)) {
    assert.throws(() => googlePolicyFromEnv({ ...env, [entry]: undefined }))
  }
  for (const invalid of [
    { AZURE_FEDERATED_TOKEN_FILE: 'relative' },
    { AZURE_TENANT_ID: 'common' },
    { AZURE_CLIENT_ID: '' },
    { AZURE_KUBERNETES_TOKEN_PROXY: 'https://example.invalid' },
    { RUNME_GOOGLE_WORKLOAD_AUDIENCE: 'https://example.invalid' },
  ])
    assert.throws(() => googlePolicyFromEnv({ ...env, ...invalid }))
  assert.equal(
    googlePolicyFromEnv({ AZURE_FEDERATED_TOKEN_FILE: '/token' }),
    undefined
  )
  assert.deepEqual(
    googlePolicyFromEnv({
      ...env,
      GOOGLE_APPLICATION_CREDENTIALS: '/ignored.json',
    })?.federation,
    {
      tenantId: env.AZURE_TENANT_ID,
      clientId: env.AZURE_CLIENT_ID,
      tokenFilePath: env.AZURE_FEDERATED_TOKEN_FILE,
      audience: env.RUNME_GOOGLE_WORKLOAD_AUDIENCE,
    }
  )
})

test('federation pins the identity and scopes, coalesces requests and never falls back to metadata', async (t) => {
  const now = Date.now()
  const exchange = t.mock.method(
    IdentityPoolClient.prototype,
    'getAccessToken',
    async function (this: IdentityPoolClient) {
      assert.equal(
        this.getServiceAccountEmail(),
        input.expectedServiceAccountEmail
      )
      assert.deepEqual(this.scopes, input.scopes)
      this.credentials = { expiry_date: now + 900000 }
      return { token: 'test-only' }
    }
  )
  const network = t.mock.fn(async () => {
    throw new Error('no metadata')
  })
  const provider = new GoogleCredentials(
    googlePolicyFromEnv(env),
    network,
    () => now
  )
  for (const args of [
    { ...input, externalAccount: undefined },
    {
      ...input,
      expectedServiceAccountEmail: 'other@example.iam.gserviceaccount.com',
    },
    { ...input, scopes: ['https://www.googleapis.com/auth/cloud-platform'] },
    { ...input, command: '/tmp/other' },
  ]) {
    await assert.rejects(provider.mint(args), /not allowed/)
  }
  assert.equal(exchange.mock.callCount(), 0)
  const [one, two] = await Promise.all([
    provider.mint(input),
    provider.mint(input),
  ])
  assert.deepEqual(one, two)
  assert.equal(one.accessToken, 'test-only')
  assert.equal(one.expiresAt, new Date(now + 900000).toISOString())
  assert.equal(exchange.mock.callCount(), 1)
  await provider.mint({ ...input, forceRefresh: true })
  assert.equal(exchange.mock.callCount(), 2)
  assert.equal(network.mock.callCount(), 0)
})

test('invalid expiry and credential errors are redacted', async (t) => {
  const now = Date.now()
  const exchange = t.mock.method(
    IdentityPoolClient.prototype,
    'getAccessToken',
    async function (this: IdentityPoolClient) {
      this.credentials = { expiry_date: now + 3600000 }
      return { token: 'test-only' }
    }
  )
  const provider = new GoogleCredentials(
    googlePolicyFromEnv(env),
    undefined,
    () => now
  )
  await assert.rejects(provider.mint(input), {
    message: 'Drive workload token exchange failed',
  })
  exchange.mock.mockImplementation(async () => {
    throw new Error('secret from SDK')
  })
  await assert.rejects(provider.mint(input), {
    message: 'Drive workload token exchange failed',
  })
})
