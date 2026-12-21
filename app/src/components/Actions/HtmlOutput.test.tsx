import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { HtmlOutput } from './HtmlOutput'

describe('isolated HTML output', () => {
  it('opens web links only for an activated, matching output frame', () => {
    render(<HtmlOutput html="<p>Report</p>" title="links" />)
    const frame = screen.getByTitle('links') as HTMLIFrameElement
    const nonce = frame.srcdoc.match(/nonce:"([^"]+)"/)![1]
    const linkToken = frame.srcdoc.match(/data-link-token="([^"]+)"/)![1]
    const openExternalLink = vi.fn()
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const activation = { isActive: false }
    vi.stubGlobal(
      'navigator',
      Object.create(navigator, {
        userActivation: { value: activation },
      })
    )
    const href = 'https://example.org/report'
    const send = (
      url: string,
      source = frame.contentWindow,
      token = linkToken
    ) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source,
          data: { type: 'runme-output-link', token, href: url },
        })
      )
    try {
      send(href)
      activation.isActive = true
      send(href, window)
      // A notebook click activates the host, and the presentation nonce is public.
      send(href, frame.contentWindow, nonce)
      send('javascript:void(0)')
      send('invalid URL')
      expect(open).not.toHaveBeenCalled()
      send(href)
      expect(open).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledWith(href, '_blank', 'noopener,noreferrer')
      vi.stubGlobal('runmeDesktop', { openExternalLink })
      send('file:///tmp/report')
      send(href)
      expect(openExternalLink.mock.calls).toEqual([[href]])
      expect(open).toHaveBeenCalledTimes(1)
    } finally {
      open.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('forwards double-click gestures only from its own frame and nonce', () => {
    const edit = vi.fn()
    render(
      <HtmlOutput html="<p>Report</p>" title="reference" onDoubleClick={edit} />
    )
    const frame = screen.getByTitle('reference') as HTMLIFrameElement
    const nonce = frame.srcdoc.match(/nonce:"([^"]+)"/)![1]
    const send = (source: Window | null, token: string) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source,
            data: { type: 'runme-output-dblclick', nonce: token },
          })
        )
      })
    send(window, nonce)
    send(frame.contentWindow, 'wrong')
    expect(edit).not.toHaveBeenCalled()
    send(frame.contentWindow, nonce)
    expect(edit).toHaveBeenCalledOnce()
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  })
  it('accepts only matching frame messages, bounds height and preserves isolation', () => {
    render(
      <HtmlOutput
        html="<table><tr><td>Report</td></tr></table>"
        title="table"
      />
    )
    const frame = screen.getByTitle('table') as HTMLIFrameElement
    const nonce = frame.srcdoc.match(/nonce:"([^"]+)"/)![1]
    const send = (source: Window | null, height: number, token = nonce) =>
      act(() =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source,
            data: { type: 'runme-output-height', nonce: token, height },
          })
        )
      )
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    send(window, 40)
    expect(frame.style.height).toBe('120px')
    send(frame.contentWindow, 40, 'wrong')
    expect(frame.style.height).toBe('120px')
    send(frame.contentWindow, 40)
    expect(frame.style.height).toBe('40px')
    send(frame.contentWindow, Infinity)
    expect(frame.style.height).toBe('40px')
    send(frame.contentWindow, 100000)
    expect(frame.style.height).toBe('2000px')
    expect(screen.getByRole('button', { name: 'Expand output' })).toBeDefined()
  })
})
