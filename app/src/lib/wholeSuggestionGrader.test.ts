import { expect, it } from 'vitest'

import { sha256Text } from './markdown/renderedMarkdownProjection'
import { exampleJournal } from './trainingExamples/fixtures.test-helper'
import { replayContent } from './trainingExamples/payloads'
import { prepareWholeSuggestion } from './wholeSuggestionGrader'

it('replays all 16 members at the frozen boundary and rejects partial or mixed comparisons', async () => {
  const j = exampleJournal()
  j.append('page.set', {
    key: 'runme.dev/pages/fictional/name',
    value: 'Observatory',
  })
  for (let i = 0; i < 15; i++)
    j.cell('private-' + i, 'Original ' + i, true, 100 + i * 100)
  const start = j.name('Before')
  const writes: string[] = []
  const mark = () => {
    const op = j.operations.at(-1)!
    op.suggestion_id = 'fixture-proposal'
    writes.push(op.op_id)
  }
  for (let i = 0; i < 13; i++) {
    j.cell('private-' + i, 'Revised ' + i)
    mark()
  }
  j.append('cell.move', { cell_id: 'private-13', position: [[50, 'test', 1]] })
  mark()
  j.append('cell.delete', { cell_id: 'private-14' })
  mark()
  j.cell('private-new', 'Inserted', true, 151)
  mark()
  const end = j.name('After')
  j.cell('private-0', 'Later unrelated edit')
  const later = j.name('Unrelated')
  const args = {
    target: { uri: 'local://file/fixture' },
    comparison: { start, end },
    includePageContext: true,
  }
  const prepared = await prepareWholeSuggestion(j.operations, args)
  const input = JSON.parse(prepared.input)
  expect(prepared.operationIds).toEqual(writes)
  expect(prepared.cellIds).toHaveLength(16)
  expect(prepared.contentSha256).toBe(await sha256Text(prepared.input))
  expect(prepared.input).not.toMatch(
    /private-|fixture-proposal|unrelated edit/i
  )
  expect(input.pageContext.after[0].name).toBe('Observatory')
  expect(
    replayContent(input.initial, input.operations).map((c) => c.cell.value)
  ).toEqual([
    'Original 13',
    'Revised 0',
    'Inserted',
    ...Array.from({ length: 12 }, (_, i) => 'Revised ' + (i + 1)),
  ])
  expect(
    JSON.parse(
      (
        await prepareWholeSuggestion(j.operations, {
          ...args,
          includePageContext: false,
        })
      ).input
    ).pageContext
  ).toBeUndefined()
  await expect(
    prepareWholeSuggestion(j.operations, {
      ...args,
      comparison: { start, end, cell_ids: ['private-1'] },
    })
  ).rejects.toThrow(/every cell/)
  await expect(
    prepareWholeSuggestion(j.operations, {
      ...args,
      comparison: { start, end: later },
    })
  ).rejects.toThrow(/entire suggestion/)
})
