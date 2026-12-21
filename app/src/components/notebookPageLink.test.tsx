// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useNotebookShareTarget } from './notebookPageLink'

const { getMetadata } = vi.hoisted(() => ({ getMetadata: vi.fn() }))
vi.mock('../contexts/NotebookStoreContext', () => {
  const store = { getMetadata }
  return { useNotebookStore: () => ({ store }) }
})

it('only exposes the resolved share target for the notebook being rendered', async () => {
  const renders: Array<string | null> = []
  function Probe({ uri }: { uri: string }) {
    const target = useNotebookShareTarget(uri)
    renders.push(target)
    return <output>{target}</output>
  }
  let finishFirst!: (metadata: { remoteUri: string }) => void
  getMetadata
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve
      })
    )
    .mockResolvedValueOnce({
      remoteUri: 'https://drive.google.com/file/d/second/view',
    })
  const first = 'local://file/first'
  const { rerender } = render(<Probe uri={first} />)
  expect(renders[0]).toBeNull()
  rerender(<Probe uri="local://file/second" />)
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toContain('/second/view')
  )
  finishFirst({ remoteUri: 'https://drive.google.com/file/d/first/view' })
  await Promise.resolve()
  expect(renders.filter(Boolean)).toEqual([
    'https://drive.google.com/file/d/second/view',
  ])
})
