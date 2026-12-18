import { googleClientManager } from '../googleClientManager'

export const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub'
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email'

export interface FeedGrant {
  accessToken: string
  expiresAt: number
  email: string
}

/** Called from a user gesture after GIS loads. Never store this grant in Drive or browser storage. */
export async function authorizeFeed(
  loginHint: string | null
): Promise<FeedGrant> {
  const { clientId } = googleClientManager.getOAuthClient()
  if (!clientId)
    throw new Error(
      'Configure a Google OAuth client in Authentication settings first.'
    )
  const oauth = window.google?.accounts?.oauth2
  if (!oauth) throw new Error('Google sign-in is not ready.')
  const grant = await new Promise<{ accessToken: string; expiresAt: number }>(
    (resolve, reject) => {
      const client = oauth.initTokenClient({
        client_id: clientId,
        scope: PUBSUB_SCOPE + ' ' + EMAIL_SCOPE,
        include_granted_scopes: false,
        ...(loginHint ? { login_hint: loginHint } : {}),
        error_callback: () =>
          reject(
            new Error(
              'Google sign-in was closed or blocked. Allow the Google sign-in window and try again.'
            )
          ),
        callback: (r) => {
          if (
            r.error ||
            !r.access_token ||
            !r.scope?.split(/\s+/).includes(PUBSUB_SCOPE)
          ) {
            reject(
              new Error(
                'Google did not grant Pub/Sub access. Connect again to authorize the feed.'
              )
            )
          } else {
            resolve({
              accessToken: r.access_token,
              expiresAt: Date.now() + Number(r.expires_in ?? 3600) * 1000,
            })
          }
        },
      })
      client.requestAccessToken({ prompt: '' })
    }
  )
  // A Drive login hint is not an identity assertion. Attribute replies to the account Google returned.
  const response = await fetch(
    'https://www.googleapis.com/oauth2/v2/userinfo',
    {
      headers: { Authorization: 'Bearer ' + grant.accessToken },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    }
  )
  if (!response.ok)
    throw new Error('Could not identify the signed-in Google account.')
  const { email, verified_email } = await response.json()
  if (typeof email !== 'string' || !email || verified_email !== true)
    throw new Error('Google did not return a verified email address.')
  return { ...grant, email }
}
