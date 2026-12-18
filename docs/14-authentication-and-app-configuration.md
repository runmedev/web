---
name: authentication-and-app-configuration
title: Authentication And App Configuration
order: 13
description: >-
  Use this guide to distinguish and configure Runme's authentication and
  application settings. It covers OIDC sign-in, Google OAuth, Drive service
  accounts, backend agent endpoints, and app configuration URLs, with the
  corresponding App Console helpers. Use the Google Drive integration guide
  for Drive storage behavior after credentials are configured.
---

# Authentication And App Configuration

## Distinct configuration domains

Users may need to configure more than one of these:

- OIDC sign-in for the web app,
- Google OAuth for Drive access,
- backend agent endpoint,
- app-config YAML.

## OIDC helpers

```js
oidc.get()
oidc.setGoogleDefaults()
oidc.setClientToDrive()
oidc.setClientId('...')
oidc.setClientSecret('...')
oidc.setDiscoveryURL('...')
oidc.getStatus()
```

## Application login UI

The **Runme OAuth client** section has independent controls for:

- **OAuth flow:** Automatic, Authorization code with PKCE, or Implicit.
- **Browser interaction:** Same-page redirect, Popup, or New tab.

These OAuth controls apply to direct-principal login; service-account
impersonation uses its separately configured human authorization flow.

Save authentication settings, then sign in again to use the new choices. They
persist across refresh independently of the Google Drive controls. Automatic
preserves the existing behavior: secret-free Google uses implicit; other clients
use PKCE. Explicit PKCE does not fall back to implicit if the provider rejects it.
Implicit requires the provider's `id_token token` response and RS256 ID tokens;
Runme validates the signature, issuer, audience, state, nonce, expiry, and access
token hash. It cannot obtain refresh tokens.

For OpenAI, select **Authorization code with PKCE** and request
`openid email offline_access`. The provider must grant refresh access. Saving
scopes does not upgrade existing credentials; sign in again. Popup and New tab
keep the original notebook tab in place. Allow browser popups when prompted;
if the provider or browser severs the connection between windows, use Same-page
redirect. The callback URI must have the same origin for Popup/New tab.

The deployment YAML equivalents are `oidc.generic.authFlow` (`auto`, `pkce`,
`implicit`) and `oidc.generic.authUxMode` (`redirect`, `popup`, `new_tab`).

**Right-click the Login/Logout account icon** to open the Runme authentication
tab, or focus it and press Shift+F10. This does not sign you in or out. The tab
shows status, local expiry times, email, subject, issuer, audience, refresh-token
presence, and scopes. It distinguishes the current session's recorded flow from
the settings for the next sign-in; older sessions show “Not recorded.” It updates
as tokens change and time passes. Raw credentials and arbitrary token claims
are not displayed. Decoding claims for diagnostics does not revalidate the token
or prove the runner will accept it.

Returning users of the shared development client are signed out once while
Runme removes its previously stored client secret and credentials. Sign in
again to use the browser flow. Custom OIDC providers and other client IDs keep
their saved configuration.

Google Drive authentication is configured separately. Never put client secrets
or private keys in an app-config YAML served as a public asset. Deleting a secret
from the current file does not revoke copies in Git history.

See [Google's OIDC flow documentation](https://developers.google.com/identity/openid-connect/openid-connect#authenticationuriparameters).

Open **Authentication Settings** from the key icon in the left navigation. The
panel groups the settings and actions for:

- Runme account identity,
- Google Drive account identity,
- Google Drive OAuth flow and browser interaction mode,
- Google Drive OAuth client, and
- Runme OIDC client, discovery URL, and scopes.

The Runme account section supports:

- **Direct principal** — run the normal OIDC flow and authenticate as the
  selected human principal.
- **Service account** — select a human principal interactively, then mint
  short-lived Drive and Runme credentials for the configured service-account
  email.

Left-clicking the account icon remains a sign-in/sign-out action and uses the identity
mode saved in Authentication Settings. Runme remembers the selected mode,
service-account email, and generated short-lived service-account credentials.
The human OAuth access token used to authorize impersonation remains in memory
and is never written to browser storage.

## Google Drive OAuth helpers

```js
credentials.google.setClientId('...')
credentials.google.setClientSecret('...')
credentials.google.setAuthFlow('implicit') // or "pkce"
credentials.google.setAuthUxMode('redirect') // or "popup"
await drive.authorize()
await drive.refreshAuth()
await app.startGoogleDriveOAuth()
await credentials.google.setServiceAccountFromFile()
await credentials.google.setServiceAccountFromFilePath(
  '/Users/jlewi/secrets/aisre-gdrive-oai-test-8ba1a40f228e.json'
)
await credentials.google.getServiceAccountCredentials(
  '<service-account>@<project>.iam.gserviceaccount.com',
  {
    authorizationLeaseSeconds: 24 * 60 * 60,
  }
)
```

`drive.authorize()` and `app.startGoogleDriveOAuth()` both start a new Google
Drive OAuth flow from App Console. Before starting the flow, they clear local
OAuth handoff state such as redirect/new-tab state, PKCE verifier state, return
URL, implicit prompt mode, and stored callback errors. This is the supported
recovery path when stale OAuth state prevents the Drive auth button from
launching a new flow.

`drive.refreshAuth()` is an alias for `drive.authorize()`.

## Google Drive service-account auth

For browser deployments, prefer keyless service-account impersonation:

```js
const status = await credentials.google.getServiceAccountCredentials(
  '<service-account>@<project>.iam.gserviceaccount.com',
  {
    // Defaults to the configured Runme OIDC client ID.
    appAudience: '<runme-oidc-audience>',
    // Product authorization window; maximum seven days.
    authorizationLeaseSeconds: 7 * 24 * 60 * 60,
    // Optional. Defaults to one hour. Values above one hour require the
    // credential lifetime extension organization policy.
    accessTokenLifetimeSeconds: 60 * 60,
    prompt: 'select_account',
  }
)
```

The interactive human must have `roles/iam.serviceAccountTokenCreator` on the
specific target service account. The flow requests a short-lived human Google
OAuth token, then uses the IAM Service Account Credentials API to mint:

- a Drive-scoped OAuth access token; and
- an audience-bound OIDC ID token for the Runme Agent.

Enable both APIs before connecting:

- **IAM Service Account Credentials API** in the OAuth client or quota project;
  and
- **Google Drive API** (`drive.googleapis.com`) in the target service account's
  Google Cloud project.

Sharing a Drive folder with the service account does not enable the Drive API.
IAM can still mint a correctly scoped access token while the Drive API is
disabled, but every Drive operation then fails with `403 SERVICE_DISABLED`.
Runme validates a newly minted Drive token before reporting Drive as syncing.
If validation detects this configuration, Authentication Settings and the
Drive status action show an error with a direct link to enable the API for the
affected project. After enabling it, allow a few minutes for propagation and
then use **Connect or refresh** to mint and validate a new credential.

#### Service-account storage and Shared drives

An impersonated service account is still the service-account principal; it is
not a Google Workspace user acting through domain-wide delegation. Service
accounts do not have Drive storage quota and cannot own files in a user's **My
Drive**. Sharing a My Drive folder with the service account can permit reading,
editing, or moving existing files, but it does not let the service account
create files that it would need to own. Google reports this as
`403 storageQuotaExceeded`, often with a message that service accounts do not
have storage quota.

To create notebooks with service-account credentials, select a folder in an
actual **Shared drive**, where the organization owns the files. A folder shared
from a user's My Drive is not a Shared drive. Add the service-account email as
a Shared drive member with **Contributor** access to create files. Use **Content
manager** or **Manager** when Runme also needs to move or delete items within
the Shared drive. Workspace policies must allow the service account to be
added, which can be governed as external membership.

Runme sends the Shared drive parameters required by the Drive API. When Google
returns the service-account `storageQuotaExceeded` response during creation,
Runme explains the ownership limitation and directs the user to choose a Shared
drive or authenticate as a human user. Normal user OAuth, or domain-wide
delegation that truly impersonates a Workspace user, can create files in that
user's My Drive because the human user owns the resulting files.

Both tokens represent the same service-account email. The short-lived
service-account credentials are persisted locally so they survive the OAuth
redirect and reloads; the human OAuth token is not persisted. Switching to the
service account clears persisted human Drive and OIDC credentials so expiry
cannot silently fall back to the human.

Runme requests a one-hour impersonated access token by default. Callers may
explicitly request up to 12 hours when the target service account is allowed by
the `constraints/iam.allowServiceAccountCredentialLifetimeExtension`
organization policy. Runme surfaces an actionable error when Google rejects an
extended lifetime.

`authorizationLeaseSeconds` records the intended reauthorization window but is
not a security boundary by itself. Enforce a one-to-seven-day privilege window
with an expiring IAM condition, Privileged Access Manager, or a trusted token
broker. The current browser implementation does not automatically refresh the
generated credentials after their Google expiration; rerun the helper to
reauthorize and mint fresh tokens.

### Legacy JSON-key flow

For automated tests, app config can select service-account Drive auth:

```yaml
googleDrive:
  authFlow: 'service_account'
  serviceAccount:
    client_email: '<service-account>@<project>.iam.gserviceaccount.com'
    private_key: |
      -----BEGIN PRIVATE KEY-----
      ...
      -----END PRIVATE KEY-----
```

This is intended for local/CI testing with a service account shared only into
test Drive folders. Do not expose production service-account keys to browser
deployments.

`setServiceAccountFromFile()` opens a browser file picker and reads a local
service-account JSON key file. Browser JavaScript cannot read arbitrary local
filesystem paths directly.

`setServiceAccountFromFilePath(path)` is available when the app is served by the
local Vite dev server. It asks the dev server to read an absolute `.json` path,
so it is intended for local automation only.

Both service-account helpers persist the loaded credentials in
`localStorage.googleClientConfig` so reloads keep using the same test service
account. Browser storage is not a production secret boundary: IndexedDB is a
better structured persistent store than localStorage, but page JavaScript can
still read data it is authorized to use. Use browser-persisted private keys only
for tightly scoped local/CI testing, and use a trusted token broker for
production.

## Workload identity in an agent browser

An agent browser can authenticate to a Runme runner as the stable application
identity `runme`. The browser signs short-lived ES256 JWTs with a provisioned
P-256 key. The runner pins the public key through `assistantServer.oidc.static`
and grants `runme` the required roles. No browser-session identity is needed.

Use an isolated browser profile for each workload. The shared storage owner
rejects mixing workload credentials with another identity's queued Drive writes.
Changing an existing profile from human Drive auth to workload auth requires a
fresh profile. The provisioned signing key and its runner configuration are saved
in this Runme site’s localStorage and restored automatically after reload or
browser restart. JWTs and Google access tokens remain in memory. The saved PEM
is readable by trusted code on this origin; it is not encrypted by Key Vault.

Provide a private JSON file matching this shape (the key is PEM **content**, not
a path). Keep it out of notebook cells, console history, and recordings:

```json
{
  "runnerName": "pod-runner",
  "runnerBaseUrl": "http://localhost:9988",
  "issuer": "urn:runme:browser",
  "audience": "urn:runme:runner",
  "subject": "runme",
  "keyId": "browser-auth-v1",
  "privateKeyPkcs8Pem": "<PKCS#8 PEM content>"
}
```

With the intended Runme tab selected, inspect the tool schema and import the
configuration. `agent-browser` reads the file outside the page:

```sh
agent-browser webmcp list configureRunnerAuth --json
agent-browser webmcp invoke configureRunnerAuth --params @runner-auth-input.json
agent-browser webmcp invoke getRunnerAuthStatus --params '{"runnerName":"pod-runner"}'
```

`configureRunnerAuth` also registers the runner's `/ws` endpoint. The same
origin-bound JWT provider serves runner, parser, Jupyter, and Google token-broker
requests. HTTP is supported for `localhost`, IPv4 loopback (`127.0.0.0/8`), and
IPv6 loopback (`[::1]`), using `ws://` for the runner connection. Other hosts
require HTTPS with browser-trusted certificates and use `wss://`. Supply an
origin without a path, query, or fragment. Status tools return no private keys
or raw tokens. Provision once per Runme origin and browser profile.
`clearRunnerAuth` removes the saved key and invalidates cached credentials in
open tabs; the origin binding remains to prevent fallback to human auth. It does
not revoke the runner’s public-key trust. If a storage write fails, the operation
reports failure; a failed clear revokes this tab’s cached credentials but may
leave the previously saved key on disk.
When changing a runner's origin, configure a new runner name. Existing names
retain their origin binding so the old address cannot fall back to human auth.

Select Drive workload auth through `configureGoogleWorkloadIdentity` with a JSON
file containing:

```json
{
  "authFlow": "workload_identity",
  "runnerName": "pod-runner",
  "expectedServiceAccountEmail": "runme@project.iam.gserviceaccount.com",
  "scopes": ["https://www.googleapis.com/auth/drive"],
  "lifetimeSeconds": 900
}
```

```sh
agent-browser webmcp invoke configureGoogleWorkloadIdentity --params @drive-auth-input.json
```

The equivalent trusted browser helpers are `credentials.runner.configure(...)`,
`credentials.runner.getStatus(...)`, `credentials.runner.clear(...)`, and
`credentials.google.configureWorkloadIdentity(...)`. They are not exposed to
untrusted AppKernel sandbox code. Prefer the dedicated tools for secret imports;
ordinary App Console input history can retain supplied source text.

The runner uses workload ADC to request a Google access token for its configured
service account. Requested scopes and lifetime must satisfy runner policy, and
the caller needs `role/tokenCreator`. The service account also needs Google IAM
token-mint permission and Drive sharing. A linked GKE service account may need
explicit self-impersonation permission for this extra IAM Credentials call.
Create new notebooks in a Shared drive, since a service account cannot own new
files in My Drive. A failed broker request never starts human OAuth.
The sync queue can renew an expired token after an idle period. Disconnecting
Drive pauses workload token acquisition until explicit reconnect or configuration.

`googleDrive` runtime YAML also accepts `authFlow: workload_identity`,
`provider`, `runnerName`, `expectedServiceAccountEmail`, `scopes`,
and `lifetimeSeconds` (runner provider only; see below).
Authentication Settings shows the signing identity, and Drive diagnostics show
the service-account identity, token expiry, and renewal mode.

## App config helpers

On startup, Runme fetches `/configs/app-configs.yaml` from the current origin,
including for versioned releases and apps hosted under a subpath. Serve deployment
settings at that root URL. They are independent of the selected release's bundled
config and immutable asset cache. Explicit `app.setConfig(url)` calls can still
load a different URL; saved local-setting precedence is unchanged.

```js
app.getDefaultConfigUrl()
app.setConfig(url)
app.setConfigFromYaml(yamlText)
app.setLocalConfigPreferredOnLoad(true)
app.enableConfigOverridesOnLoad()
```

## Key facts

- App config can inject defaults for agent endpoint, runner endpoint, OIDC, and
  Drive values.
- OIDC auth and Drive auth can share credentials, but they solve different problems.
- If the app loads but features are unavailable, configuration mismatch is a more
  likely cause than a rendering bug.

### Desktop direct metadata credentials

For `provider: gke_metadata`, Electron requests a scoped access token directly
from the GKE metadata server after verifying the default service account email.
Pin the identity and allowed scopes with `RUNME_GOOGLE_SERVICE_ACCOUNT` and
`RUNME_GOOGLE_SCOPES` in the desktop host. Omit `lifetimeSeconds`: it is rejected
for this provider, which uses metadata's returned `expires_in`. No IAM Credentials
exchange or self-impersonation permission is required. Remove any obsolete
`tokenMode` setting or `RUNME_GOOGLE_TOKEN_MODE` environment variable; both are
rejected. The separate `runner` provider retains its broker flow and configurable
lifetime. App config and `configureGoogleWorkloadIdentity` on both WebMCP and
desktop MCP share this contract; metadata auth requires the desktop host and
never falls back to OAuth or another identity. See
[Desktop workload identity](22-desktop-runtime.md#google-drive-using-the-pods-workload-identity)
for a complete configuration.

## Personal Pub/Sub feed defaults

To prefill **Agents → Settings & Configuration**, add a top-level `feeds` section to the gateway's `/configs/app-configs.yaml`:

```yaml
feeds:
  topic: projects/olympus-executor-prod-449501/topics/olympus-executor-events
  subscription: 'projects/olympus-dev-449501/subscriptions/runme-${USER}'
```

`${USER}` is the lowercased username of the Google account verified on **Connect**, not the machine login, a Drive hint, or a shared service account. The subscription may be in a different project from the topic. Runme checks the dedicated personal subscription and creates it only when missing and IAM allows it. Setting defaults never grants permissions, starts a pull, or asks for consent. Saved personal settings override deployment defaults; disconnect and select **Use deployment defaults** to reset. Where gateway config and frontend releases roll out separately, the public build settings `VITE_RUNME_FEED_TOPIC` and `VITE_RUNME_FEED_SUBSCRIPTION` provide the same fallback until a runtime `feeds` section is present.
