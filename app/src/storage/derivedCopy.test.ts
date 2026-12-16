// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { UnconfirmedDerivedCopyError, ensureDerivedCopy } from './derivedCopy'
import { type DriveNotebookStore, driveFileUrl } from './drive'
import { type NotebookStoreItem, NotebookStoreItemType } from './notebook'

const source = driveFileUrl('source')
const parent = 'https://drive.google.com/drive/folders/parent'

/** Separate clients share remote claim state; these fixtures serialize property updates. */
function remote(reserved: boolean) {
  const state = {
    claim: undefined as string | undefined,
    sequence: 0,
    creates: 0,
  }
  const files = new Map<string, NotebookStoreItem>()
  const client = () => ({
    getDerivedCopyClaim: vi.fn(async () => state.claim),
    updateDerivedCopyClaimAfterCheck: vi.fn(
      async (
        _uri: string,
        expected: string | undefined,
        next: string | null
      ) => {
        if (state.claim !== expected) return false
        state.claim = next ?? undefined
        return true
      }
    ),
    waitForDerivedCopy: vi.fn(
      async (_sourceUri: string): Promise<NotebookStoreItem | null> => null
    ), // Deliberately stale index.
    getDerivedCopyTarget: vi.fn(async (uri: string) => files.get(uri) ?? null),
    checkMarkdownNameAvailable: vi.fn(),
    canUsePreGeneratedFileId: vi.fn(async () => reserved),
    generateFileId: vi.fn(async () => `reserved-${++state.sequence}`),
    createContent: vi.fn(
      async (
        _parent: string,
        name: string,
        _content: string,
        _mime: string,
        options: { fileId?: string }
      ) => {
        const uri = driveFileUrl(
          options.fileId ?? `created-${++state.sequence}`
        )
        if (!files.has(uri)) {
          state.creates += 1
          files.set(uri, {
            uri,
            name,
            type: NotebookStoreItemType.File,
            children: [],
            parents: [parent],
          })
        }
        return files.get(uri)!
      }
    ),
  })
  return { state, files, client }
}

describe('source-coordinated derived copies', () => {
  it.each(['f', 'r', 'p'])(
    're-elects an inherited %s claim for a copied source',
    async (kind) => {
      const server = remote(true)
      const client = server.client()
      const original = await ensureDerivedCopy(
        client as unknown as DriveNotebookStore,
        source,
        parent,
        'original.ipynb',
        async () => '{}'
      )
      server.state.claim = kind + server.state.claim!.slice(1)
      client.getDerivedCopyTarget.mockClear()
      const copied = await ensureDerivedCopy(
        client as unknown as DriveNotebookStore,
        driveFileUrl('copied-source'),
        parent,
        'copy.ipynb',
        async () => '{}'
      )
      expect(copied?.uri).not.toBe(original?.uri)
      expect(server.files.get(original!.uri)?.name).toBe('original.ipynb')
      expect(client.getDerivedCopyTarget).not.toHaveBeenCalledWith(
        original!.uri,
        expect.anything(),
        'ipynb'
      )
      expect(server.state.creates).toBe(2)
    }
  )

  it('recovers an unconfirmed copy in its old folder after the source moves', async () => {
    const server = remote(false)
    const client = server.client()
    const create = client.createContent.getMockImplementation()!
    client.createContent.mockImplementationOnce(async (...args) => {
      await create(...args)
      throw new Error('response lost')
    })
    await expect(
      ensureDerivedCopy(
        client as unknown as DriveNotebookStore,
        source,
        parent,
        'source.ipynb',
        async () => '{}'
      )
    ).rejects.toBeInstanceOf(UnconfirmedDerivedCopyError)
    const original = [...server.files.values()][0]
    client.waitForDerivedCopy.mockResolvedValue(original)
    const recovered = await ensureDerivedCopy(
      client as unknown as DriveNotebookStore,
      source,
      'https://drive.google.com/drive/folders/new-parent',
      'source.ipynb',
      async () => '{}'
    )
    expect(recovered?.uri).toBe(original.uri)
    expect(client.waitForDerivedCopy).toHaveBeenLastCalledWith(source, 'ipynb')
    expect(server.state.creates).toBe(1)
  })

  it.each([true, false])(
    'elects one identity across concurrent profiles (reserved=%s)',
    async (reserved) => {
      const server = remote(reserved)
      const a = server.client()
      const b = server.client()
      const run = (client: typeof a) =>
        ensureDerivedCopy(
          client as unknown as DriveNotebookStore,
          source,
          parent,
          'source.ipynb',
          async () => '{}'
        )
      const results = await Promise.allSettled([run(a), run(b)])
      expect(results.some((result) => result.status === 'fulfilled')).toBe(true)
      expect(server.state.creates).toBe(1)
      const first = await run(a)
      const second = await run(b)
      expect(first?.uri).toBe(second?.uri)
      expect(server.state.creates).toBe(1)
    }
  )

  it('allows explicit recovery when an unconfirmed Shared Drive POST never arrived', async () => {
    const server = remote(false)
    const client = server.client()
    client.createContent.mockRejectedValueOnce(
      new Error('connection lost before POST')
    )
    const run = () =>
      ensureDerivedCopy(
        client as unknown as DriveNotebookStore,
        source,
        parent,
        'source.ipynb',
        async () => '{}'
      )
    await expect(run()).rejects.toBeInstanceOf(UnconfirmedDerivedCopyError)
    const pending = server.state.claim
    await expect(run()).rejects.toBeInstanceOf(UnconfirmedDerivedCopyError)
    expect(client.createContent).toHaveBeenCalledTimes(1)
    expect(
      await client.updateDerivedCopyClaimAfterCheck(source, pending, null)
    ).toBe(true)
    expect((await run())?.uri).toBeDefined()
    expect(server.state.creates).toBe(1)
  })

  it('does not clear a confirmed file using a stale recovery claim', async () => {
    const server = remote(false)
    const client = server.client()
    server.state.claim = 'f:already-confirmed'
    expect(
      await client.updateDerivedCopyClaimAfterCheck(source, 'p:old', null)
    ).toBe(false)
    expect(server.state.claim).toBe('f:already-confirmed')
  })
})

describe('Markdown index coordination', () => {
  function sync(
    client: ReturnType<ReturnType<typeof remote>['client']>,
    uri = source
  ) {
    return ensureDerivedCopy(
      client as unknown as DriveNotebookStore,
      uri,
      parent,
      'report.index.md',
      async () => '# Report',
      'markdown'
    )
  }

  it.each([true, false])(
    'recovers a lost response across profiles (reserved=%s)',
    async (reserved) => {
      const server = remote(reserved)
      const first = server.client()
      const retry = server.client()
      const create = first.createContent.getMockImplementation()!
      first.createContent.mockImplementationOnce(async (...args) => {
        await create(...args)
        throw new Error('response lost')
      })
      await expect(sync(first)).rejects.toThrow()
      const target = [...server.files.values()][0]
      if (!reserved) {
        await expect(sync(retry)).rejects.toBeInstanceOf(
          UnconfirmedDerivedCopyError
        )
        retry.waitForDerivedCopy.mockResolvedValue(target)
      }
      expect(await sync(retry)).toEqual(target)
      expect(retry.createContent).not.toHaveBeenCalled()
      expect(server.state.creates).toBe(1)
    }
  )

  it('never adopts a copied source claim or replaces an inaccessible index', async () => {
    const server = remote(true)
    const original = await sync(server.client())
    const other = driveFileUrl('other')
    const copied = await sync(server.client(), other)
    expect(copied?.uri).not.toBe(original?.uri)
    server.files.delete(copied!.uri)
    await expect(sync(server.client(), other)).rejects.toThrow('unavailable')
    expect(server.state.creates).toBe(2)
  })

  it('does not reserve or create when an unlinked sibling blocks publication', async () => {
    const server = remote(true)
    const client = server.client()
    client.checkMarkdownNameAvailable.mockRejectedValue(new Error('unlinked'))
    await expect(sync(client)).rejects.toThrow('unlinked')
    expect(server.state.claim).toBeUndefined()
    expect(server.state.creates).toBe(0)
  })
})
