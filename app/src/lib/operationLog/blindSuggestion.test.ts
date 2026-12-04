import { expect, it } from 'vitest'

import {
  exampleHeader,
  exampleJournal,
} from '../trainingExamples/fixtures.test-helper'
import { parseOperationLog, serializeOperationLog } from './codec'
import { buildComparisons } from './comparisons'
import { type CommentRecord, projectRecord } from './records'

it('round-trips a whole suggestion and rejects substituted groups, operations, scopes and boundaries', () => {
  const j = exampleJournal()
  j.cell('a', 'old A', true)
  j.cell('b', 'old B', true, 200)
  const start = j.name('base')
  const update = (id: string, group: string) => {
    j.cell(id, 'new ' + id)
    const op = j.operations.at(-1)!
    op.suggestion_id = group
    return op.op_id
  }
  const a = update('a', 'proposal')
  const partial = j.name('incomplete')
  const b = update('b', 'proposal')
  const end = j.name('proposal')
  update('a', 'another')
  const unrelated = j.name('later')
  const template = j.comment('a', end)
  j.operations.pop()
  const assessment = {
    kind: 'scope',
    outcome: 'needs_more_work',
    reviewMode: 'blind-suggestion',
    suggestion_id: 'proposal',
    operation_ids: [a, b],
  } as const
  const record: CommentRecord = {
    ...template,
    assessment: { ...assessment, operation_ids: [a, b] },
    author: {
      kind: 'human',
      source: 'google-drive',
      authenticatedPrincipal: 'fixture',
      displayName: 'Fixture',
    },
    comparison: { start, end, cell_ids: ['a', 'b'] },
  }
  const read = (patch: Partial<CommentRecord>) =>
    parseOperationLog(
      serializeOperationLog(exampleHeader, [
        ...j.operations,
        projectRecord({ ...record, ...patch }),
      ])
    ).operations
  expect(
    buildComparisons(read({})).flatMap((c) => c.blindSuggestionVerdicts ?? [])
  ).toMatchObject([
    {
      suggestionId: 'proposal',
      operationIds: [a, b],
      outcome: 'needs_more_work',
      comparison: record.comparison,
      author: record.author,
    },
  ])
  for (const patch of [
    { comparison: { start, end, cell_ids: ['a'] } },
    { comparison: { start, end, cell_ids: ['a', 'c'] } },
    { comparison: { start, end: partial, cell_ids: ['a', 'b'] } },
    { comparison: { start: partial, end, cell_ids: ['a', 'b'] } },
    { comparison: { start, end: unrelated, cell_ids: ['a', 'b'] } },
    { assessment: { ...assessment, operation_ids: [a] } },
    {
      assessment: {
        ...assessment,
        suggestion_id: 'another',
        operation_ids: [a, b],
      },
    },
    { author: { kind: 'agent' as const, displayName: 'Agent' } },
  ])
    expect(() => read(patch)).toThrow()
})
