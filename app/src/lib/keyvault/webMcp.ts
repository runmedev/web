import { compactDecrypt, exportJWK, generateKeyPair } from 'jose'

import type { RegisteredAppTool } from '../runtime/desktopTools'
import type { KeyVault } from './store'

const alg = 'ECDH-ES'
const enc = 'A256GCM'
const nameSchema = { type: 'string', minLength: 1, maxLength: 128 }

/** One outstanding import per WebMCP host. The private key is non-exportable.
 * New challenges, clear, navigation and host replacement revoke pending work.
 */
export function sessionKeyTools(
  vault: KeyVault,
  signal: AbortSignal
): RegisteredAppTool[] {
  let generation = 0
  let pending:
    | { name: string; id: string; expires: number; key: CryptoKey }
    | undefined
  function invalidate() {
    generation++
    pending = undefined
  }
  signal.addEventListener('abort', invalidate, { once: true })
  window.addEventListener('pagehide', invalidate, { signal })
  function keyName(input: Record<string, unknown>) {
    const name = input.name
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name !== name.trim() ||
      name.length > 128 ||
      /[\r\n]/.test(name)
    )
      throw new Error('Invalid key name.')
    return name
  }
  const status = (name: string) => ({
    name,
    present: vault.getSnapshot().sessionNames?.includes(name) ?? false,
  })
  const named = {
    type: 'object',
    properties: { name: nameSchema },
    required: ['name'],
    additionalProperties: false,
  }
  return [
    {
      name: 'beginSessionKeyImport',
      title: 'Begin tab-only key import',
      description:
        'Issue a single-use, two-minute public encryption challenge for a named key in this tab. Verify the tool origin before sealing a local key.',
      inputSchema: named,
      execute: async (input) => {
        const name = keyName(input)
        invalidate()
        const current = generation
        const { privateKey, publicKey } = await generateKeyPair(alg, {
          crv: 'P-256',
          extractable: false,
        })
        const jwk = await exportJWK(publicKey)
        if (current !== generation || signal.aborted)
          throw new Error('Import superseded.')
        const id = crypto.randomUUID(),
          expires = Date.now() + 120000
        pending = { name, id, key: privateKey, expires }
        return JSON.stringify({
          name,
          id,
          expires,
          origin: window.location.origin,
          publicKey: jwk,
        })
      },
    },
    {
      name: 'finishSessionKeyImport',
      title: 'Import sealed tab-only key',
      description:
        'Redeem a challenge with its compact JWE. Only supply ciphertext. Returns the name and presence.',
      inputSchema: {
        ...named,
        properties: {
          name: nameSchema,
          id: { type: 'string', maxLength: 64 },
          envelope: { type: 'string', maxLength: 8192 },
        },
        required: ['name', 'id', 'envelope'],
      },
      execute: async (input) => {
        const name = keyName(input),
          challenge = pending
        if (
          !challenge ||
          challenge.id !== input.id ||
          name !== challenge.name ||
          Date.now() >= challenge.expires
        )
          throw new Error('Invalid or expired session key challenge.')
        pending = undefined
        const current = generation
        try {
          if (
            typeof input.envelope !== 'string' ||
            input.envelope.length > 8192
          )
            throw new Error()
          const { plaintext, protectedHeader } = await compactDecrypt(
            input.envelope,
            challenge.key,
            {
              keyManagementAlgorithms: [alg],
              contentEncryptionAlgorithms: [enc],
            }
          )
          try {
            if (
              protectedHeader.kid !== challenge.id ||
              current !== generation ||
              signal.aborted ||
              Date.now() >= challenge.expires
            )
              throw new Error()
            await vault.importSessionKey(
              name,
              new Blob([new Uint8Array(plaintext)])
            )
          } finally {
            plaintext.fill(0)
          }
          return JSON.stringify(status(name))
        } catch {
          throw new Error('Session key import failed.')
        }
      },
    },
    {
      name: 'getSessionKeyStatus',
      title: 'Get tab-only key status',
      description:
        'Return only the supplied name and whether a session key is loaded.',
      annotations: { readOnlyHint: true },
      inputSchema: named,
      execute: (input) => JSON.stringify(status(keyName(input))),
    },
    {
      name: 'clearSessionKey',
      title: 'Clear tab-only key',
      description:
        'Clear this named session value and invalidate any outstanding import.',
      inputSchema: named,
      execute: (input) => {
        const name = keyName(input)
        invalidate()
        vault.clearSessionKey(name)
        return JSON.stringify(status(name))
      },
    },
  ]
}
