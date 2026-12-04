// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { KeyVault, resolveKeyReference } from './store'
import { sessionKeyTools } from './webMcp'

afterEach(() => vi.unstubAllGlobals())

it('imports through the local sealer and WebMCP only, with single-use and tab binding', async () => {
  const origin = 'https://runme.example'
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { location: { origin } })
  )
  const vault = new KeyVault()
  const host = () => {
    const tools = sessionKeyTools(vault, new AbortController().signal)
    return async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools.find((tool) => tool.name === name)!.execute(args))
  }
  const call = host(),
    peer = host()
  const name = 'review'
  const dir = await mkdtemp(join(tmpdir(), 'runme-webmcp-'))
  const file = join(dir, 'dummy')
  try {
    await writeFile(file, 'dummy-value\n')
    const issue = async () => {
      const challenge = await call('beginSessionKeyImport', { name })
      expect(challenge.publicKey).not.toHaveProperty('d')
      const result = execFileSync(
        process.execPath,
        ['scripts/seal-session-key.mjs', origin, name, file],
        { input: JSON.stringify(challenge), encoding: 'utf8' }
      )
      expect(result).not.toContain('dummy-value')
      return JSON.parse(result)
    }
    const sealed = await issue()
    await expect(peer('finishSessionKeyImport', sealed)).rejects.toThrow()
    expect(await call('finishSessionKeyImport', sealed)).toEqual({
      name,
      present: true,
    })
    await expect(call('finishSessionKeyImport', sealed)).rejects.toThrow()
    expect(resolveKeyReference(vault.getKey(name))).toBe('dummy-value')
    const revoked = await issue()
    await call('clearSessionKey', { name })
    await expect(call('finishSessionKeyImport', revoked)).rejects.toThrow()
    expect(await call('getSessionKeyStatus', { name })).toEqual({
      name,
      present: false,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
