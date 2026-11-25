import { expect, it } from 'vitest'

import {
  listForecasts,
  observeForecast,
  recordForecastDisplay,
} from './graderForecasts'
import { parseOperationLog, serializeOperationLog } from './operationLog/codec'
import { mergeOperationSets } from './operationLog/order'
import type { RunmeOperation } from './operationLog/types'
import {
  exampleHeader,
  exampleJournal,
} from './trainingExamples/fixtures.test-helper'

it('keeps the first receipt and classifies bound assessments by versions, membership, identity and causality', async () => {
  const j = exampleJournal()
  j.cell('a', 'before', true)
  j.cell('b', 'unchanged', true, 200)
  const start = j.name('Before')
  j.cell('a', 'after')
  j.operations.at(-1)!.suggestion_id = 'pair'
  j.cell('b', 'also changed')
  j.operations.at(-1)!.suggestion_id = 'pair'
  const end = j.name('After')
  const alias = j.name('Wrong end')
  const store = {
    loadContent: async () => serializeOperationLog(exampleHeader, j.operations),
    commitEditorOperations: async (
      _uri: string,
      _id: string,
      ops: RunmeOperation[]
    ) => {
      const merged = mergeOperationSets(j.operations, ops)
      j.operations.splice(0, j.operations.length, ...merged)
    },
  }
  const uri = 'local://file/fixture'
  const author = {
    kind: 'human',
    displayName: 'Fiction',
    source: 'google-drive',
    authenticatedPrincipal: 'fixture-owner',
  }
  const decision = (version = end, cell = 'a', user = author) => {
    j.decide(start, version, cell, 'accept')
    const op = j.operations.at(-1)!
    Object.assign(op.payload as object, { author: user })
    return op
  }
  const prior = decision()
  const answer = {
    input: 'private draft',
    body: 'provider body',
    instructions: 'private rubric',
    requestedModel: 'test',
    choiceOrder: 'accept-first' as const,
    model: 'fixture',
    accepted: true,
    requestId: 'private-id',
  }
  const cell = observeForecast(store, uri, { start, end }, 'a')
  const id = await cell(answer)
  expect(id).toBeTruthy()
  expect(await cell({ ...answer, requestId: 'other', accepted: false })).toBe(
    id
  )
  const whole = await observeForecast(store, uri, { start, end })(answer)
  expect(whole).not.toBe(id)
  const concurrent = decision()
  concurrent.deps = [prior.op_id]
  concurrent.lamport = prior.lamport + 1
  await recordForecastDisplay(store, uri, id!)
  await recordForecastDisplay(store, uri, id!)
  const owner = decision()
  const agent = decision(end, 'a', { ...author, kind: 'agent' })
  const wrong = decision(alias)
  const other = decision(end, 'b')
  const rows = listForecasts(
    parseOperationLog(await store.loadContent()),
    'fixture-owner'
  )
  expect(rows).toHaveLength(2)
  const row = rows.find((r) => r.recordId === id)!
  expect(row.accepted).toBe(true)
  expect(row.status).toBe('reviewed-by-owner')
  const review = (op: RunmeOperation) =>
    row.reviews.find((r) => r.recordId === op.op_id)
  expect(review(prior)?.order).toBe('prior')
  expect(review(concurrent)?.order).toBe('concurrent')
  expect(review(owner)).toMatchObject({
    order: 'later',
    match: 'exact',
    owner: true,
    exposure: 'displayed',
  })
  expect(review(agent)).toMatchObject({ reviewer: 'agent', owner: null })
  expect(review(wrong)?.match).toBe('wrong-versions')
  expect(review(other)?.match).toBe('wrong-scope')
  expect(rows.find((r) => r.recordId === whole)?.status).toBe('pending')
  expect(JSON.stringify(rows)).not.toMatch(/private|provider body/)
})
