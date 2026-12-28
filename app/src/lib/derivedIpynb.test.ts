// @vitest-environment node
import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'

import { parser_pb } from '../runme/client'
import { encodeDerivedIpynb } from './derivedIpynb'
import {
  AUTO_IPYNB_KEY,
  DERIVED_NOTEBOOK_KEY,
  parseDerivedSource,
} from './derivedNotebook'
import { decodeIpynb } from './ipynb'

describe('derived Colab copy', () => {
  it('follows Outline order without moving the source cells', () => {
    const notebook = create(parser_pb.NotebookSchema, {
      metadata: {
        'runme.dev/pages/defaultPageId': 'notes',
        'runme.dev/pages/notes/name': 'Notes',
        'runme.dev/pages/notes/position': '[[0,"a",1]]',
        'runme.dev/pages/summary/name': 'Summary',
        'runme.dev/pages/summary/position': '[[-1,"a",2]]',
      },
      cells: ['n1', 's1', 'n2', 's2'].map((value) =>
        create(parser_pb.CellSchema, {
          refId: value,
          value,
          kind: parser_pb.CellKind.MARKUP,
          languageId: 'markdown',
          metadata: value.startsWith('s')
            ? { 'runme.dev/pageId': 'summary' }
            : {},
        })
      ),
    })
    const exported = JSON.parse(
      encodeDerivedIpynb(notebook, {
        version: 1,
        uri: 'https://drive.google.com/file/d/source/view',
        notebookId: 'source-id',
        generatedAt: '2026-09-05T00:00:00Z',
      })
    )
    expect(
      exported.cells.slice(1).map((c: { source: string }) => c.source)
    ).toEqual(['s1', 's2', 'n1', 'n2'])
    expect(notebook.cells.map((c) => c.refId)).toEqual(['n1', 's1', 'n2', 's2'])
  })

  it('preserves notebook cells and outputs, adds portable provenance and a notice', () => {
    const notebook = create(parser_pb.NotebookSchema, {
      metadata: { [AUTO_IPYNB_KEY]: 'true' },
      cells: [
        create(parser_pb.CellSchema, {
          refId: 'python-cell',
          kind: parser_pb.CellKind.CODE,
          languageId: 'python',
          value: 'print(42)',
          outputs: [
            create(parser_pb.CellOutputSchema, {
              items: [
                create(parser_pb.CellOutputItemSchema, {
                  mime: 'text/plain',
                  data: new TextEncoder().encode('42'),
                }),
              ],
            }),
          ],
        }),
      ],
    })
    const source = {
      version: 1 as const,
      uri: 'https://drive.google.com/file/d/source/view',
      notebookId: 'source-id',
      generatedAt: '2026-09-05T00:00:00Z',
    }
    const text = encodeDerivedIpynb(notebook, source)
    const exported = JSON.parse(text)
    expect(exported.metadata.runme.derivedFrom).toEqual(source)
    expect(exported.cells[0].source).toContain('will be overwritten')
    expect(exported.cells[1].source).toBe('print(42)')
    expect(exported.cells[1].outputs).toHaveLength(1)
    const decoded = decodeIpynb(text).notebook
    expect(parseDerivedSource(decoded.metadata[DERIVED_NOTEBOOK_KEY])).toEqual(
      source
    )
    expect(decoded.metadata[AUTO_IPYNB_KEY]).toBeUndefined()
    expect(notebook.metadata[AUTO_IPYNB_KEY]).toBe('true')
    expect(notebook.cells).toHaveLength(1)
  })
  it('rejects unsafe source links', () => {
    expect(
      parseDerivedSource({
        version: 1,
        uri: 'javascript:alert(1)',
        notebookId: 'a',
        generatedAt: '',
      })
    ).toBeNull()
  })
})
