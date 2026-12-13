import { PluggableAuthClient, gaxios } from 'google-auth-library'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { GoogleCredentials, googlePolicyFromEnv } from './googleCredentials.js'

const dir = mkdtempSync(join(tmpdir(), 'runme-federation-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const env = {
  GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'workload.json'),
  RUNME_GOOGLE_SERVICE_ACCOUNT: 'agent@example.iam.gserviceaccount.com',
  RUNME_GOOGLE_SCOPES: 'https://www.googleapis.com/auth/drive',
  GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1',
  RUNME_GOOGLE_WORKLOAD_AUDIENCE:
    '//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/pool/providers/provider',
  RUNME_GOOGLE_SUBJECT_TOKEN_EXECUTABLE: '/usr/local/bin/subject-token',
}
const external = {
  type: 'external_account',
  audience: env.RUNME_GOOGLE_WORKLOAD_AUDIENCE,
  token_url: 'https://sts.googleapis.com/v1/token',
  subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${env.RUNME_GOOGLE_SERVICE_ACCOUNT}:generateAccessToken`,
  credential_source: {
    executable: {
      command: env.RUNME_GOOGLE_SUBJECT_TOKEN_EXECUTABLE,
      timeout_millis: 5000,
    },
  },
}
writeFileSync(env.GOOGLE_APPLICATION_CREDENTIALS, JSON.stringify(external))

const input = {
  expectedServiceAccountEmail: env.RUNME_GOOGLE_SERVICE_ACCOUNT,
  scopes: [env.RUNME_GOOGLE_SCOPES],
  externalAccount: true as const,
}

test('rejects user keys, alternate endpoints, identities and executables before calling Google', () => {
  const other = join(dir, 'other.json')
  for (const patch of [
    { type: 'authorized_user' },
    { type: 'service_account' },
    { audience: 'wrong' },
    { token_url: 'https://example.invalid/token' },
    { subject_token_type: 'access_token' },
    { service_account_impersonation_url: 'https://example.invalid' },
    { credential_source: { executable: { command: '/tmp/untrusted' } } },
    {
      credential_source: {
        executable: {
          ...external.credential_source.executable,
          output_file: '/tmp/cached',
        },
      },
    },
  ]) {
    writeFileSync(other, JSON.stringify({ ...external, ...patch }))
    assert.throws(
      () =>
        googlePolicyFromEnv({ ...env, GOOGLE_APPLICATION_CREDENTIALS: other }),
      /Invalid external account/
    )
  }
})

test('the Google SDK exchanges a workload JWT before requesting a scoped service account token', async (t) => {
  const now = Date.now()
  t.mock.method(
    PluggableAuthClient.prototype,
    'retrieveSubjectToken',
    async () => 'fixture-workload-jwt'
  )
  const requests: gaxios.GaxiosOptions[] = []
  t.mock.method(
    gaxios.Gaxios.prototype,
    'request',
    async (opts: gaxios.GaxiosOptions) => {
      requests.push(opts)
      if (opts.url === external.token_url)
        return {
          data: {
            access_token: 'fixture-federated',
            expires_in: 1800,
            token_type: 'Bearer',
          },
        }
      if (opts.url === external.service_account_impersonation_url)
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

test('federation requires explicit deployment settings and a single executable', () => {
  for (const entry of Object.keys(env)) {
    assert.throws(() => googlePolicyFromEnv({ ...env, [entry]: undefined }))
  }
  for (const command of [
    'relative',
    '../bin/helper',
    '/tmp/../token',
    '/bin/helper --flag',
    '/bin/helper;bad',
  ]) {
    assert.throws(() =>
      googlePolicyFromEnv({
        ...env,
        RUNME_GOOGLE_SUBJECT_TOKEN_EXECUTABLE: command,
      })
    )
  }
  assert.throws(() =>
    googlePolicyFromEnv({
      ...env,
      RUNME_GOOGLE_WORKLOAD_AUDIENCE: 'https://example.invalid',
    })
  )
  assert.equal(
    googlePolicyFromEnv({ GOOGLE_APPLICATION_CREDENTIALS: '/tmp/user.json' }),
    undefined
  )
})

test('federation pins the identity and scopes, coalesces requests and never falls back to metadata', async (t) => {
  const now = Date.now()
  const exchange = t.mock.method(
    PluggableAuthClient.prototype,
    'getAccessToken',
    async function (this: PluggableAuthClient) {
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
    PluggableAuthClient.prototype,
    'getAccessToken',
    async function (this: PluggableAuthClient) {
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
    throw new Error('secret from helper')
  })
  await assert.rejects(provider.mint(input), {
    message: 'Drive workload token exchange failed',
  })
})
