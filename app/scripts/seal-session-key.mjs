// Run locally. stdin is a public challenge obtained from the verified WebMCP
// origin. Only the sealed finishSessionKeyImport arguments go to stdout.
import { CompactEncrypt, importJWK } from 'jose'
import { open } from 'node:fs/promises'

async function main() {
  const [origin, name, path] = process.argv.slice(2)
  const challenge = JSON.parse(await new Response(process.stdin).text())
  if (
    !path ||
    !name ||
    challenge.name !== name ||
    challenge.origin !== origin ||
    new URL(origin).protocol !== 'https:' ||
    !(challenge.expires > Date.now()) ||
    typeof challenge.id !== 'string' ||
    challenge.publicKey?.kty !== 'EC' ||
    challenge.publicKey?.crv !== 'P-256' ||
    challenge.publicKey.d
  )
    throw new Error()
  const publicKey = await importJWK(challenge.publicKey, 'ECDH-ES')
  const file = await open(path, 'r')
  let bytes
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > 4096) throw new Error()
    bytes = await file.readFile()
    if (
      bytes.length > 4096 ||
      !/^[A-Za-z0-9_.-]+(?:\r?\n)?$/.test(bytes.toString('utf8'))
    )
      throw new Error()
    const envelope = await new CompactEncrypt(bytes)
      .setProtectedHeader({ alg: 'ECDH-ES', enc: 'A256GCM', kid: challenge.id })
      .encrypt(publicKey)
    process.stdout.write(JSON.stringify({ name, id: challenge.id, envelope }))
  } finally {
    bytes?.fill(0)
    await file.close()
  }
}

main().catch(() => {
  process.stderr.write(
    'Sealing failed. Check the public challenge, verified origin, key name and single-key file.\n'
  )
  process.exitCode = 1
})
