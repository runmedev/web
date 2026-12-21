import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'

import { describe, expect, it } from 'vitest'

import {
  buildGoogleColabNotebookUrl,
  buildNotebookCellFragment,
  buildNotebookCellMarkdownLink,
  buildNotebookCellShareUrl,
  buildNotebookMarkdownLink,
  buildNotebookShareBaseUrl,
  buildNotebookShareUrl,
  getNotebookShareTarget,
  normalizeNotebookReferenceUri,
  parseNotebookCellFragment,
  parseNotebookShareLink,
  parsePastedNotebookReference,
} from './shareLinks'

describe('buildGoogleColabNotebookUrl', () => {
  it('builds a Colab URL from a Google Drive file ID', () => {
    expect(buildGoogleColabNotebookUrl('shared-file-123')).toBe(
      'https://colab.research.google.com/drive/shared-file-123'
    )
  })

  it('encodes the file ID and rejects empty input', () => {
    expect(buildGoogleColabNotebookUrl('file id')).toBe(
      'https://colab.research.google.com/drive/file%20id'
    )
    expect(() => buildGoogleColabNotebookUrl('   ')).toThrow(
      'A Google Drive file ID is required to build a Colab link'
    )
  })
})

describe('buildNotebookShareUrl', () => {
  it('builds a share URL from the current app location', () => {
    window.history.replaceState(
      null,
      '',
      '/workspace?foo=bar#ignore-this-fragment'
    )

    expect(
      buildNotebookShareUrl(
        'https://drive.google.com/file/d/shared-file-123/view'
      )
    ).toBe(
      'http://localhost:3000/workspace?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2Fshared-file-123%2Fview'
    )
  })

  it('throws when the remote URI is empty', () => {
    expect(() => buildNotebookShareUrl('   ')).toThrow(
      'A notebook URI is required to build a share link'
    )
  })
})

describe('notebook cell links', () => {
  it('builds a share URL with an encoded cell ref ID fragment', () => {
    window.history.replaceState(null, '', '/workspace?foo=bar#old-cell')

    expect(
      buildNotebookCellShareUrl(
        'https://drive.google.com/file/d/shared-file-123/view',
        'cell/with spaces'
      )
    ).toBe(
      'http://localhost:3000/workspace?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2Fshared-file-123%2Fview#cell=cell%2Fwith%20spaces'
    )
  })

  it('builds a canonical namespaced fragment', () => {
    expect(buildNotebookCellFragment('cell/with spaces')).toBe(
      '#cell=cell%2Fwith%20spaces'
    )
  })

  it('rejects an empty cell ref ID', () => {
    expect(() =>
      buildNotebookCellShareUrl('local://file/notebook', '  ')
    ).toThrow('A cell reference ID is required to build a cell link')
  })

  it('builds markdown using the notebook and inferred cell titles', () => {
    window.history.replaceState(null, '', '/workspace')

    expect(
      buildNotebookCellMarkdownLink(
        'Demo notebook.json',
        '\n## Install dependencies\npnpm install',
        'local://file/notebook',
        'cell/with spaces'
      )
    ).toBe(
      '[Demo notebook#Install dependencies](http://localhost:3000/workspace?doc=local%3A%2F%2Ffile%2Fnotebook#cell=cell%2Fwith%20spaces)'
    )
  })

  it('escapes markdown characters in cell link text', () => {
    window.history.replaceState(null, '', '/')

    const markdownLink = buildNotebookCellMarkdownLink(
      String.raw`Notebook [draft].json`,
      String.raw`// Review [inputs]`,
      'local://file/notebook',
      'review'
    )

    expect(markdownLink).toBe(
      String.raw`[Notebook \[draft\]#Review \[inputs\]](http://localhost:3000/?doc=local%3A%2F%2Ffile%2Fnotebook#cell=review)`
    )
    expect(
      renderToStaticMarkup(createElement(ReactMarkdown, null, markdownLink))
    ).toContain(
      '<a href="http://localhost:3000/?doc=local%3A%2F%2Ffile%2Fnotebook#cell=review">Notebook [draft]#Review [inputs]</a>'
    )
  })

  it('decodes cell fragments and tolerates malformed encoding', () => {
    expect(parseNotebookCellFragment('#cell=cell%2Fwith%20spaces')).toBe(
      'cell/with spaces'
    )
    expect(parseNotebookCellFragment('#cell=bad%2')).toBe('bad%2')
    expect(parseNotebookCellFragment('#cell=')).toBeNull()
    expect(parseNotebookCellFragment('')).toBeNull()
  })

  it('ignores bare and other named fragments', () => {
    expect(parseNotebookCellFragment('#legacy%2Fcell')).toBeNull()
    expect(parseNotebookCellFragment('#access_token=secret')).toBeNull()
    expect(parseNotebookCellFragment('#section=overview')).toBeNull()
  })
})

describe('parseNotebookShareLink', () => {
  it('round-trips a page ID in plain, Markdown and encoded links', () => {
    const uri = 'https://drive.google.com/file/d/report/view?resourcekey=a&x=b'
    const pageId = 'review + notes'
    const url = buildNotebookShareUrl(uri, pageId)
    expect(parseNotebookShareLink(url)).toEqual({
      notebookUri: uri,
      pageId,
      cellRefId: null,
    })
    for (const link of [url, `[Review](${url})`, encodeURIComponent(url)]) {
      expect(parsePastedNotebookReference(link)).toEqual({
        notebookUri: uri,
        pageId,
      })
    }
  })

  it('extracts the notebook and cell targets from a Runme share link', () => {
    expect(
      parseNotebookShareLink(
        'https://runme.example/workspace?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2Ffile123%2Fview#cell=markup%2Fintro',
        'https://runme.example/?session=calm-harbor'
      )
    ).toEqual({
      notebookUri: 'https://drive.google.com/file/d/file123/view',
      cellRefId: 'markup/intro',
    })
  })

  it('resolves relative links against the current Runme app URL', () => {
    expect(
      parseNotebookShareLink(
        '?doc=local%3A%2F%2Ffile%2Fnotes',
        'https://runme.example/workspace?session=calm-harbor'
      )
    ).toEqual({
      notebookUri: 'local://file/notes',
      cellRefId: null,
    })
  })

  it('accepts links between known Runme app origins', () => {
    const driveUri = 'https://drive.google.com/file/d/file123/view'
    const gatewayUrl = `https://runme.gateway.unified-0.internal.api.openai.org/?doc=${encodeURIComponent(
      driveUri
    )}`
    const localhostUrl = `http://localhost:5173/?doc=${encodeURIComponent(driveUri)}`

    expect(
      parseNotebookShareLink(
        gatewayUrl,
        'http://localhost:5173/?session=red-valley'
      )
    ).toEqual({
      notebookUri: driveUri,
      cellRefId: null,
    })
    expect(
      parseNotebookShareLink(
        localhostUrl,
        'https://runme.gateway.unified-0.internal.api.openai.org/?session=blue-meadow'
      )
    ).toEqual({
      notebookUri: driveUri,
      cellRefId: null,
    })
  })

  it('ignores ordinary web links and unsupported protocols', () => {
    expect(parseNotebookShareLink('https://example.com/docs')).toBeNull()
    expect(
      parseNotebookShareLink(
        'https://other.example/?doc=local%3A%2F%2Ffile%2Fnotes',
        'https://runme.example/'
      )
    ).toBeNull()
    expect(
      parseNotebookShareLink(
        'mailto:someone@example.com?doc=local%3A%2F%2Ffile%2Fnotes'
      )
    ).toBeNull()
    expect(parseNotebookShareLink('not a valid link')).toBeNull()
  })
})

describe('buildNotebookShareBaseUrl', () => {
  it('returns the app path without query params or fragments', () => {
    window.history.replaceState(null, '', '/workspace?foo=bar#frag')

    expect(buildNotebookShareBaseUrl()).toBe('http://localhost:3000/workspace')
  })
})

describe('getNotebookShareTarget', () => {
  it('prefers the remote URI when one is available', () => {
    expect(
      getNotebookShareTarget(
        'local://file/local-id',
        'https://drive.google.com/file/d/file123/view'
      )
    ).toBe('https://drive.google.com/file/d/file123/view')
  })

  it('falls back to the local URI for local-only notebooks', () => {
    expect(getNotebookShareTarget('local://file/local-id')).toBe(
      'local://file/local-id'
    )
  })
})

describe('buildNotebookMarkdownLink', () => {
  it('builds markdown with the notebook title and app share URL', () => {
    window.history.replaceState(null, '', '/')

    expect(
      buildNotebookMarkdownLink(
        '202602a_tb_aws_codex_136.json',
        'https://drive.google.com/file/d/1cDDvmvjrBKQDkZi6nojVC_CSAfTSj7EV/view'
      )
    ).toBe(
      '[202602a_tb_aws_codex_136](http://localhost:3000/?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2F1cDDvmvjrBKQDkZi6nojVC_CSAfTSj7EV%2Fview)'
    )
  })

  it('escapes markdown link text', () => {
    window.history.replaceState(null, '', '/')

    expect(
      buildNotebookMarkdownLink(
        String.raw`notebook \[draft].json`,
        'https://drive.google.com/file/d/file123/view'
      )
    ).toBe(
      String.raw`[notebook \\\[draft\]](http://localhost:3000/?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2Ffile123%2Fview)`
    )
  })
})

describe('normalizeNotebookReferenceUri', () => {
  const drive = 'https://drive.google.com/file/d/example/view?resourcekey=a%2Fb'
  const foreign = 'https://another.example/app?doc=' + encodeURIComponent(drive)
  it.each([
    drive,
    encodeURIComponent(drive),
    foreign,
    '[Notebook](' + foreign + ')',
    '**[Notebook]\\(' + foreign.replace('https:', 'https\\:') + ')**',
    '**' + encodeURIComponent(drive) + '**',
  ])('normalizes pasted reference %s', (text) => {
    expect(normalizeNotebookReferenceUri(text)).toBe(drive)
  })

  it('returns local URIs unchanged', () => {
    expect(
      normalizeNotebookReferenceUri(
        ' local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018 '
      )
    ).toBe('local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018')
  })

  it('extracts the doc query param from a Runme share URL', () => {
    expect(
      normalizeNotebookReferenceUri(
        'https://runme.gateway.unified-0.internal.api.openai.org/?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2F149JKKTgljRiwszwb06Ms74GOYhCOPMNg%2Fview'
      )
    ).toBe(
      'https://drive.google.com/file/d/149JKKTgljRiwszwb06Ms74GOYhCOPMNg/view'
    )
  })

  it('extracts the href from Markdown links before resolving', () => {
    expect(
      normalizeNotebookReferenceUri(
        '[https://drive.google.com/file/d/149JKKTgljRiwszwb06Ms74GOYhCOPMNg/view](https://drive.google.com/file/d/149JKKTgljRiwszwb06Ms74GOYhCOPMNg/view)'
      )
    ).toBe(
      'https://drive.google.com/file/d/149JKKTgljRiwszwb06Ms74GOYhCOPMNg/view'
    )
  })
})
