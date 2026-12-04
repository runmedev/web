import { expect, it } from 'vitest'

import { parseOperationLog, serializeOperationLog } from '../operationLog/codec'
import { normalizeAttribution, projectRecord } from '../operationLog/records'
import type { CommentRecord } from '../operationLog/records'
import { exampleHeader, exampleJournal } from './fixtures.test-helper'
import { extractExamples } from './model'
import { prepareRecordExample } from './recordInput'

it('extracts both signed cell verdicts at the reviewed pair and rejects supplied identity claims', () => {
  const j = exampleJournal()
  j.cell('a', 'base A', true)
  j.cell('b', 'base B', true, 200)
  const start = j.name('base')
  j.cell('a', 'new A')
  j.cell('b', 'new B')
  const end = j.name('proposed')
  const author = {
    kind: 'human',
    source: 'google-drive',
    authenticatedPrincipal: 'fixture',
    displayName: 'Fixture',
  } as const
  let last: CommentRecord
  for (const [cell, outcome] of [
    ['a', 'good_enough'],
    ['b', 'needs_more_work'],
  ] as const) {
    const comment = j.comment(cell, end)
    last = {
      ...comment,
      author,
      comparison: { start, end, cell_ids: [cell] },
      assessment: { kind: 'scope', outcome, reviewMode: 'blind' },
    }
    j.operations.pop()
    j.operations.push(projectRecord(last))
  }
  const read = () =>
    parseOperationLog(serializeOperationLog(exampleHeader, j.operations))
      .operations
  const { examples, issues } = extractExamples(read(), 'fixture', {
    sources: ['blind-cell-verdict'],
  })
  expect(issues).toEqual([])
  expect(examples).toHaveLength(2)
  for (const example of examples) {
    const cell = example.provenance.cellIds[0]
    expect(example.accepted).toBe(cell === 'a')
    expect(example.provenance).toMatchObject({
      start,
      end,
      reviewer: author,
      labelSource: 'blind-cell-verdict',
    })
    const input = prepareRecordExample(example)
    expect(input.initial.map((c) => c.cell.value)).toEqual(['base A', 'base B'])
    expect(input.operations).toHaveLength(1)
    expect(input.operations[0].payload).toMatchObject({
      cell: { value: 'new ' + cell.toUpperCase() },
    })
  }
  // The AppKernel strips supplied authentication before persisting assessments.
  j.operations[j.operations.length - 1] = projectRecord({
    ...last!,
    author: normalizeAttribution(author),
  })
  expect(read).toThrow(/authenticated human/)
})

it('preserves an unrated observation and only labels its later signed verdict', async () => {
  const { buildComparisons } = await import('../operationLog/comparisons')
  const j = exampleJournal()
  j.cell('a', 'Old', true)
  const start = j.name('base')
  j.cell('a', 'New')
  const end = j.name('proposal')
  const author = { kind: 'human', displayName: 'Tester', source: 'google-drive', authenticatedPrincipal: 'test' } as const
  const fields = { author, comparison: { start, end, cell_ids: ['a'] },
    blind_review: { version: 1, scope: 'cell', contextOpened: true } } as const
  const observation = { ...j.comment('a', end), ...fields, comparison: {start,end,cell_ids:['a']},
    anchors: [{kind:'notebook',version:end}], blind_observation: { outcome:'need_more_context' } } satisfies CommentRecord
  j.operations.pop()
  j.operations.push(projectRecord(observation))
  const read = () => parseOperationLog(serializeOperationLog(exampleHeader,j.operations)).operations
  expect(extractExamples(read(),'fixture',{sources:['comment','blind-cell-verdict']}).examples).toHaveLength(0)
  const vote = { ...j.comment('a',end), ...fields, comparison: observation.comparison,
    assessment:{kind:'scope',reviewMode:'blind',outcome:'good_enough'} } satisfies CommentRecord
  j.operations.pop()
  j.operations.push(projectRecord(vote))
  const events = buildComparisons(read()).flatMap(c => c.blindReviews ?? [])
  expect(events).toMatchObject([{recordId:observation.op_id,outcome:'need_more_context',supersededBy:vote.op_id},
    {recordId:vote.op_id,outcome:'good_enough',provenance:fields.blind_review}])
  const result = extractExamples(read(),'fixture',{sources:['comment','blind-cell-verdict']})
  expect(result.examples.map(e => [e.accepted,e.provenance.recordIds])).toEqual([[true,[vote.op_id]]])
})
