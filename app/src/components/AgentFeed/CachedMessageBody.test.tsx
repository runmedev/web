// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { CachedMessageBody } from './CachedMessageBody'

afterEach(cleanup)
it('renders cached raster bytes and Markdown links but never executes markup or requests remote images', () => {
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  const view = render(
    <CachedMessageBody
      text={
        '**Chart**: ![CPU](' +
        png +
        ') [Runbook](https://example.org/runbook) https://example.org/help\n\n![remote](https://example.org/x) <img src=x> ![svg](data:image/svg+xml;base64,PHN2Zy8+) ![wrong](data:image/png;base64,PHN2Zy8+) [bad](javascript:alert%281%29)'
      }
    />
  )
  expect(screen.getAllByRole('img')).toHaveLength(1)
  expect(screen.getByAltText('CPU').getAttribute('src')).toBe(png)
  expect(screen.getAllByRole('link')).toHaveLength(2)
  expect(
    screen.getByRole('link', { name: 'Runbook' }).getAttribute('href')
  ).toBe('https://example.org/runbook')
  expect(view.container.querySelector('strong')?.textContent).toBe('Chart')
})
