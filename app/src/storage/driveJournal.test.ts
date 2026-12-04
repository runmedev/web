// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'

import { DriveNotebookStore } from './drive'

const text = '\uFEFF{"record_type":"runme.notebook","fixture":"🌲"}\r\n'
const bytes = Buffer.from(text)
const file = {
  id: 'fixture',
  name: 'original.runme',
  version: '4',
  headRevisionId: 'head',
}
const revision = {
  id: 'old',
  size: String(bytes.length),
  md5Checksum: createHash('md5').update(bytes).digest('hex'),
}
const store = new DriveNotebookStore(async () => 'fixture-token')
afterEach(() => vi.restoreAllMocks())

function fixture(responses: Array<unknown | Response>) {
  const calls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const u = new URL(String(input))
    expect(init?.method).toBe('GET')
    expect(u.searchParams.get('supportsAllDrives')).toBe('true')
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer fixture-token',
    })
    calls.push(
      u.pathname.slice('/drive/v3/files/'.length) +
        (u.searchParams.has('alt') ? ' media' : '')
    )
    if (!responses.length) throw Error('Unexpected extra request')
    const next = responses.shift()
    return next instanceof Response ? next : Response.json(next)
  })
  return calls
}

it.each([true, false])(
  'reads exact shared Drive journal bytes, pinned=%s',
  async (pinned) => {
    const calls = fixture(
      pinned
        ? [file, revision, new Response(bytes)]
        : [file, new Response(bytes), file]
    )
    const r = await store.readJournal({
      fileId: 'fixture',
      ...(pinned ? { revisionId: 'old' } : {}),
    })
    expect(r).toEqual({
      fileId: 'fixture',
      revisionId: pinned ? 'old' : 'head',
      text,
      byteCount: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    expect(calls).toEqual(
      pinned
        ? ['fixture', 'fixture/revisions/old', 'fixture/revisions/old media']
        : ['fixture', 'fixture media', 'fixture']
    )
  }
)

it('rejects a changed head across the media read', async () => {
  fixture([file, new Response(bytes), { ...file, version: '5' }])
  await expect(store.readJournal({ fileId: 'fixture' })).rejects.toThrow(
    'head changed'
  )
})
it('rejects a revision or file metadata mismatch', async () => {
  fixture([file, { ...revision, id: 'other' }, { ...file, id: 'other' }])
  await expect(
    store.readJournal({ fileId: 'fixture', revisionId: 'old' })
  ).rejects.toThrow('does not match')
  await expect(store.readJournal({ fileId: 'fixture' })).rejects.toThrow(
    'requested .runme'
  )
})
it('checks streamed bytes independently of metadata and verifies checksums', async () => {
  fixture([
    file,
    new Response(bytes),
    file,
    { ...revision, md5Checksum: 'wrong' },
    new Response(bytes),
    file,
    new Response(new Uint8Array([0xff])),
  ])
  await expect(
    store.readJournal({ fileId: 'fixture', maxBytes: 2 })
  ).rejects.toThrow('maxBytes')
  await expect(
    store.readJournal({ fileId: 'fixture', revisionId: 'old' })
  ).rejects.toThrow('bytes do not match')
  await expect(store.readJournal({ fileId: 'fixture' })).rejects.toThrow()
})
it('rejects paths and invalid limits before any Drive request', async () => {
  const calls = fixture([])
  await expect(store.readJournal({ fileId: '../fixture' })).rejects.toThrow(
    'exact Drive ID'
  )
  await expect(
    store.readJournal({ fileId: 'fixture', maxBytes: Infinity })
  ).rejects.toThrow('maxBytes')
  expect(calls).toEqual([])
})

it.each([true, false])(
  'requires opt-in above 16 MiB and accepts exactly 32 MiB, pinned=%s',
  async (pinned) => {
    const maxBytes = 32 * 1024 * 1024
    const body = Buffer.alloc(maxBytes, 'x')
    const target = {
      fileId: 'fixture',
      ...(pinned ? { revisionId: 'old' } : {}),
    }
    const metadata = (size: number) =>
      pinned
        ? [file, { id: 'old', size: String(size) }]
        : [{ ...file, size: String(size) }]
    const calls = fixture([
      ...metadata(16 * 1024 * 1024 + 1),
      ...metadata(maxBytes),
      new Response(body),
      ...(pinned ? [] : [file]),
    ])
    await expect(
      store.readJournal({ ...target, maxBytes: maxBytes + 1 })
    ).rejects.toThrow('maxBytes')
    expect(calls).toHaveLength(0)
    await expect(store.readJournal(target)).rejects.toThrow('maxBytes')
    expect(calls.some((path) => path.endsWith(' media'))).toBe(false)
    const result = await store.readJournal({ ...target, maxBytes })
    expect(result.byteCount).toBe(maxBytes)
    expect(result.sha256).toBe(createHash('sha256').update(body).digest('hex'))
  }
)
