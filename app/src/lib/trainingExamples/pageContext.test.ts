import { expect, it } from 'vitest'

import { exampleJournal } from './fixtures.test-helper'
import { extractExamples } from './model'
import { originalEdit } from './originalEdit'
import { prepareRecordExample } from './recordInput'

it('preserves normalized membership at the exact write including unnamed destinations', () => {
  const j = exampleJournal()
  j.append('page.set', {
    key: 'runme.dev/pages/private-alpha/name',
    value: 'Observations',
  })
  j.cell('private-note', 'Count moons', true)
  j.cell('private-query', 'List moons', true, 200)
  const start = j.name('before')
  j.append('cell.set_page', {
    cell_id: 'private-query',
    page_id: 'private-beta',
  })
  const op = j.operations.at(-1)!
  const end = j.name('proposal')
  j.decide(start, end, 'private-query', 'accept')
  j.append('page.set', {
    key: 'runme.dev/pages/private-beta/name',
    value: 'LATER FEEDBACK',
  })
  const binding = { cellId: 'private-query', operationId: op.op_id }
  expect(
    originalEdit(j.operations, { driveFileId: 'fixture' }, binding).status
  ).toBe('unsupported')
  const result = originalEdit(
    j.operations,
    { driveFileId: 'fixture' },
    { ...binding, includePageContext: true }
  )
  expect(result.status).toBe('prepared')
  if (result.status !== 'prepared') throw Error(result.reason)
  expect(result.pageContext).toEqual({
    before: [
      { page: 'page-1', name: 'Observations', cells: ['cell-1', 'cell-2'] },
    ],
    after: [
      { page: 'page-1', name: 'Observations', cells: ['cell-1'] },
      { page: 'page-2', cells: ['cell-2'] },
    ],
  })
  expect(result.diff).toHaveLength(0)
  const index = extractExamples(j.operations, 'fixture', {
    sources: ['cell-decision'],
    includePageContext: true,
  })
  expect(index.examples.map((e) => e.pageContext)).toEqual([result.pageContext])
})

it('reads page operations in self-contained records and leaves unpaged content byte-identical', () => {
  const j = exampleJournal()
  j.cell('notes', 'Old', true)
  const base = j.operations.slice()
  j.cell('notes', 'New')
  const diff = j.operations.slice(1)
  const legacy = JSON.stringify(prepareRecordExample({ base, diff }))
  expect(JSON.stringify(prepareRecordExample({ base, diff }, true))).toBe(
    legacy
  )
  j.append('cell.set_page', { cell_id: 'notes', page_id: 'opaque-id' })
  expect(
    JSON.stringify(prepareRecordExample({ base, diff: j.operations.slice(1) }))
  ).toBe(legacy)
  const input = prepareRecordExample(
    { base, diff: j.operations.slice(1) },
    true
  )
  expect(input.pageContext?.before[0].page).not.toEqual(
    input.pageContext?.after[0].page
  )
  expect(JSON.stringify(input)).not.toMatch(/opaque-id|hidden-author/)
})
