// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useCompactViewport } from './compactLayout'

/** Keep the layout viewport fixed while simulating an on-screen keyboard. */
function Workspace({ compact }: { compact: boolean }) {
  return <div id="workspace" ref={useCompactViewport(compact)} />
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('fits the visual viewport without overriding pinch zoom or desktop sizing', () => {
  const viewport = Object.assign(new EventTarget(), {
    scale: 1,
    height: window.innerHeight,
  })
  vi.stubGlobal('visualViewport', viewport)
  const resize = (height: number, scale = 1) => {
    Object.assign(viewport, { height, scale })
    viewport.dispatchEvent(new Event('resize'))
  }
  const { container, rerender } = render(<Workspace compact />)
  const root = container.querySelector<HTMLElement>('#workspace')!
  expect(root.style.height).toBe('')
  resize(410)
  expect(root.style.height).toBe('410px')
  resize(205, 2)
  expect(root.style.height).toBe('410px')
  resize(window.innerHeight)
  expect(root.style.height).toBe('')
  resize(430)
  expect(root.style.height).toBe('430px')
  rerender(<Workspace compact={false} />)
  expect(root.style.height).toBe('')
  resize(320)
  expect(root.style.height).toBe('')
})
