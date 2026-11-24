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
