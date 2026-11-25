import { create } from '@bufbuild/protobuf'
import { describe, expect, it, vi } from 'vitest'

import { parser_pb } from '../../runme/client'
import type LocalNotebooks from '../../storage/local'
import {
  recordBlindCellVerdict,
  requestComparisonCellChanges,
  assessComparison,
  commentOnComparison,
  decideComparisonCell,
} from './comparisonFeedback'
import { exampleJournal } from '../trainingExamples/fixtures.test-helper'
import { previewComparison, type ComparisonSelection } from './comparisons'
import type { VersionRef } from './records'
import { computeReviewDiff } from './reviewScope'

function fixture() {
  const before = create(parser_pb.NotebookSchema)
  const after = create(parser_pb.NotebookSchema, {
    cells: [
      create(parser_pb.CellSchema, {
        refId: 'c',
        kind: parser_pb.CellKind.MARKUP,
        value: 'Hello world',
      }),
    ],
  })
  const methods = {
    previewNotebookComparison: vi.fn(async () => ({
      diff: computeReviewDiff(before, after),
      before,
      after,
      start: { version: { kind: 'revision', revision_id: 'start' } },
      end: { version: { kind: 'revision', revision_id: 'end' } },
      cellIds: ['c'],
    })),
    checkpointNotebookRevision: vi.fn(async () => ({ id: 'stable' })),
    addAnchoredComment: vi.fn(async (_uri, input) => ({
      id: 'thread',
      ...input,
    })),
    decideNotebookComparisonCell: vi.fn(async () => undefined),
    loadContent: vi.fn(async (): Promise<string> => {
      throw new Error('Reload failed')
    }),
  }
  return { methods, store: methods as unknown as LocalNotebooks }
}
const selection = {
  startRevisionId: 'empty',
  endRevisionId: 'v1',
  cellIds: ['c'],
}
describe('direct comparison feedback', () => {
  it.each(['picker', 'version'] as const)('freezes just the target cell for both review modes with the %s selector', async shape => {
    const journal = exampleJournal()
    journal.cell('a','base',true)
    journal.cell('b','other',true,200)
    const start = journal.name('Before') as Extract<VersionRef,{kind:'revision'}>
    journal.cell('a','change')
    journal.cell('b','second change')
    const end = journal.name('After') as typeof start
    const selection = shape === 'version' ? {start,end,cell_ids:['a','b']} :
      {startRevisionId:start.revision_id,endRevisionId:end.revision_id,cellIds:['a','b']}
    const {methods} = fixture()
    const store = {...methods,previewNotebookComparison: async (_uri:string, input:ComparisonSelection) =>
      previewComparison(journal.operations,input)} as unknown as LocalNotebooks
    const author = {kind:'human' as const,displayName:'Reviewer',source:'google-drive' as const,authenticatedPrincipal:'owner'}
    const input = {...selection,cellId:'b',author}
    await requestComparisonCellChanges(store,'fixture',{...input,content:'',displayed:false})
    await recordBlindCellVerdict(store,'fixture',{...input,outcome:'needs_more_work',contextOpened:false})
    for (const [,record] of methods.addAnchoredComment.mock.calls) {
      expect(record.comparison).toEqual({start,end,cell_ids:['b']})
      expect(record.anchors).toEqual([{kind:'cell',surface:'source',cell_id:'b',version:end}])
    }
    expect(methods.addAnchoredComment).toHaveBeenCalledTimes(2)
  })
  it('requests a revision as a signed source comment without a cell decision or content write', async () => {
    const {store, methods} = fixture()
    const input = {...selection, cellId:'c', content:'Please clarify', displayed:true}
    await expect(requestComparisonCellChanges(store,'fixture',input)).rejects.toThrow('Sign in')
    expect(methods.addAnchoredComment).not.toHaveBeenCalled()
    const author = {kind:'human' as const, displayName:'Reviewer', source:'google-drive' as const,
      authenticatedPrincipal:'fixture-owner'}
    const result = await requestComparisonCellChanges(store,'fixture',{...input,author})
    expect(result).toMatchObject({content:'Request changes\n\nPlease clarify',author,comparison:{cell_ids:['c']},
      cell_revision_request:{version:1,change:'inserted',cell_id:'c',prediction_displayed:true},
      anchors:[{kind:'cell',surface:'source',version:{kind:'revision',revision_id:'end'}}]})
    expect(methods.decideNotebookComparisonCell).not.toHaveBeenCalled()
    expect(methods.loadContent).not.toHaveBeenCalled()
  })
  it('refuses undo during execution without cancelling other cells', async () => {
    const { store, methods } = fixture()
    const notebook = {
      hasActiveExecutions: () => true,
      cancelActiveExecutions: vi.fn(),
    }
    await expect(
      decideComparisonCell(
        store,
        'local://file/test',
        { ...selection, cellId: 'c', decision: 'undo' },
        notebook
      )
    ).rejects.toThrow('running cells')
    expect(notebook.cancelActiveExecutions).not.toHaveBeenCalled()
    expect(methods.checkpointNotebookRevision).not.toHaveBeenCalled()
  })
  it('keeps the neighboring editor locked after a committed undo cannot reload', async () => {
    const { store, methods } = fixture()
    const notebook = {
      setReviewPending: vi.fn(),
      setReviewReloadRequired: vi.fn(),
      setNotebookStore: vi.fn(),
      loadNotebook: vi.fn(),
      flushPendingPersist: vi.fn(async () => undefined),
    }
    await expect(
      decideComparisonCell(
        store,
        'local://file/test',
        { ...selection, cellId: 'c', decision: 'undo' },
        notebook
      )
    ).rejects.toThrow('Reload failed')
    expect(methods.decideNotebookComparisonCell).toHaveBeenCalled()
    expect(notebook.setReviewPending.mock.calls).toEqual([[true]])
    expect(notebook.setReviewReloadRequired).toHaveBeenCalledWith(true)
  })
  it('unlocks the editor when a guarded undo is rejected before commit', async () => {
    const { store, methods } = fixture()
    methods.decideNotebookComparisonCell.mockRejectedValueOnce(
      new Error('Cell changed since revision')
    )
    const notebook = {
      setReviewPending: vi.fn(),
      setReviewReloadRequired: vi.fn(),
      setNotebookStore: vi.fn(),
      loadNotebook: vi.fn(),
      flushPendingPersist: vi.fn(async () => undefined),
    }
    await expect(
      decideComparisonCell(
        store,
        'local://file/test',
        { ...selection, cellId: 'c', decision: 'undo' },
        notebook
      )
    ).rejects.toThrow('Cell changed since')
    expect(notebook.setReviewPending.mock.calls).toEqual([[true], [false]])
    expect(notebook.setReviewReloadRequired).not.toHaveBeenCalled()
    expect(methods.loadContent).not.toHaveBeenCalled()
  })
  it('creates a frozen scoped comment without a setup step and derives its quote', async () => {
    const { store, methods } = fixture()
    const comment = await commentOnComparison(store, 'local://file/test', {
      ...selection,
      content: 'Explain',
      cellId: 'c',
      side: 'head',
      sourceRange: { start: 6, end: 11, unit: 'utf-16' },
    })
    expect(comment).toMatchObject({
      anchors: [
        {
          kind: 'cell',
          cell_id: 'c',
          version: { kind: 'revision', revision_id: 'end' },
          selection_surface: 'source',
          range: { start_index: 6, end_index: 11, unit: 'unicode-code-point' },
        },
      ],
      comparison: { cell_ids: ['c'] },
    })
    expect(methods.checkpointNotebookRevision).not.toHaveBeenCalled()
  })
  it('rejects invalid comments or targets before creating a record', async () => {
    const { store, methods } = fixture()
    for (const patch of [
      { content: ' ' },
      { cellId: 'missing' },
      { side: 'head' as const },
      {
        cellId: 'c',
        sourceRange: { start: 6, end: 100, unit: 'utf-16' as const },
      },
    ]) {
      await expect(
        commentOnComparison(store, 'local://file/test', {
          ...selection,
          content: 'test',
          ...patch,
        })
      ).rejects.toThrow()
    }
    expect(methods.checkpointNotebookRevision).not.toHaveBeenCalled()
    expect(methods.addAnchoredComment).not.toHaveBeenCalled()
  })
  it('records only an assessment using the same canonical selection', async () => {
    const { store, methods } = fixture()
    await assessComparison(store, 'local://file/test', {
      ...selection,
      outcome: 'good_enough',
    })
    expect(methods.addAnchoredComment).toHaveBeenCalledWith(
      'local://file/test',
      expect.objectContaining({
        assessment: { kind: 'scope', outcome: 'good_enough' },
        comparison: {
          start: { kind: 'revision', revision_id: 'start' },
          end: { kind: 'revision', revision_id: 'end' },
          cell_ids: ['c'],
        },
      })
    )
  })
})
