import { expect, it } from 'vitest'

import { exampleJournal } from './fixtures.test-helper'
import { originalEdit } from './originalEdit'
import { prepareRecordExample } from './recordInput'

const source = { driveFileId: 'source' }
it('replays exactly the producer dependencies, including earlier suggestion members', () => {
  const j = exampleJournal()
  j.cell('a', 'before', true)
  j.cell('b', 'context', true, 200)
  const sibling = j.operations.at(-1)!
  sibling.suggestion_id = 'batch'
  j.cell('a', 'proposed')
  const edit = j.operations.at(-1)!
  edit.suggestion_id = 'batch'
  j.cell('a', 'future')
  const concurrent = {
    ...j.operations.at(-1)!,
    actor_id: 'peer',
    actor_seq: 1,
    op_id: 'peer:1',
    deps: [j.operations[0].op_id],
    lamport: 2,
  }
  const result = originalEdit([concurrent, ...j.operations].reverse(), source, {
    operationId: edit.op_id,
    cellId: 'a',
  })
  expect(result.status).toBe('prepared')
  if (result.status !== 'prepared') throw Error(result.reason)
  expect(result.provenance).toMatchObject({
    scope: 'single-operation',
    operationId: edit.op_id,
    cellId: 'a',
    suggestionId: 'batch',
    beforeHeads: [sibling.op_id],
  })
  const content = prepareRecordExample(result)
  expect(content.initial.map((c) => c.cell.value)).toEqual([
    'before',
    'context',
  ])
  expect(content.operations).toEqual([
    {
      kind: 'cell.update',
      payload: {
        cell_id: 'cell-1',
        cell: {
          kind: 'code',
          language_id: 'bash',
          metadata: {},
          value: 'proposed',
        },
      },
    },
  ])
  expect(JSON.stringify(content)).not.toContain('hidden-author')
})
it('preserves a real root create and rejects incorrect bindings and unsupported boundaries', () => {
  const j = exampleJournal()
  j.cell('a', 'first', true)
  const op = j.operations[0]
  const prepare = (operationId = op.op_id, cellId = 'a') =>
    originalEdit(j.operations, source, { operationId, cellId })
  expect(prepare()).toMatchObject({
    status: 'prepared',
    base: [],
    diff: [{ kind: 'cell.create' }],
  })
  expect(prepare('unknown')).toMatchObject({ status: 'unsupported' })
  expect(prepare(op.op_id, 'b')).toMatchObject({ status: 'unsupported' })
  j.append('cell.delete', { cell_id: 'a' })
  expect(prepare(j.operations.at(-1)!.op_id)).toMatchObject({
    status: 'unsupported',
  })
  j.cell('a', 'hidden')
  expect(prepare(j.operations.at(-1)!.op_id)).toMatchObject({
    status: 'unsupported',
  })
  op.transaction_id = 'atomic'
  expect(prepare()).toMatchObject({ status: 'unsupported' })
  expect(prepare(j.operations.at(-1)!.op_id)).toMatchObject({
    status: 'unsupported',
  })
})
