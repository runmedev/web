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
  const first = (await cell(answer))!
  const id = first.forecastId
  const repeat = (await cell({
    ...answer,
    requestId: 'other',
    accepted: false,
  }))!
  expect(repeat.forecastId).toBe(id)
  expect(repeat.responseSha256).not.toBe(first.responseSha256)
  const whole = (await observeForecast(store, uri, { start, end })(answer))!
    .forecastId
  expect(whole).not.toBe(id)
  const concurrent = decision()
  concurrent.deps = [prior.op_id]
  concurrent.lamport = prior.lamport + 1
  await recordForecastDisplay(store, uri, id, repeat.responseSha256)
  const afterRepeat = decision()
  const documentAssessment = decision()
  Object.assign(documentAssessment.payload as object, {
    assessment: { kind: 'scope', outcome: 'good_enough' },
  })
  await recordForecastDisplay(store, uri, id, first.responseSha256)
  await recordForecastDisplay(store, uri, id, first.responseSha256)
  const owner = decision()
  const agent = decision(end, 'a', { ...author, kind: 'agent' })
  const wrong = decision(alias)
  const other = decision(end, 'b')
  const request = (version = end, cellId = 'a', user = author) => {
    const op = decision(version,cellId,user)
    const payload = op.payload as Record<string, unknown>
    delete payload.assessment
    Object.assign(payload, {
      comparison:{start,end:version,cell_ids:[cellId]},
      anchors:[{kind:'cell',surface:'source',version,cell_id:cellId}],
      cell_revision_request:{version:1,cell_id:cellId,change:'modified',prediction_displayed:true},
    })
    return op
  }
  const requested = request()
  const concurrentRequest = request()
  concurrentRequest.deps = [prior.op_id]
  concurrentRequest.lamport = prior.lamport + 1
  const wrongCell = request(end,'b')
  const wrongVersion = request(alias)
  const otherSigner = request(end,'a',{...author,authenticatedPrincipal:'other'})
  const unsigned = request(end,'a',{...author,authenticatedPrincipal:''})
  const textOnly = request()
  delete (textOnly.payload as Record<string, unknown>).cell_revision_request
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
  expect(review(afterRepeat)?.exposure).toBe('related-displayed')
  expect(review(owner)).toMatchObject({
    order: 'later',
    match: 'exact',
    owner: true,
    exposure: 'displayed',
  })
  expect(review(agent)).toMatchObject({ reviewer: 'agent', owner: null })
  expect(review(wrong)?.match).toBe('wrong-versions')
  expect(review(other)?.match).toBe('wrong-scope')
  const group = rows.find((r) => r.recordId === whole)!
  expect(review(requested)).toMatchObject({outcome:'request_changes',match:'exact',owner:true,order:'later',mode:'ordinary',exposure:'displayed'})
  expect(review(concurrentRequest)?.order).toBe('concurrent')
  expect(review(wrongCell)?.match).toBe('wrong-scope')
  expect(review(wrongVersion)?.match).toBe('wrong-versions')
  expect(review(otherSigner)?.owner).toBe(false)
  expect(review(unsigned)).toBeUndefined()
  expect(review(textOnly)).toBeUndefined()
  expect(group.reviews.find(r=>r.recordId===requested.op_id)?.match).toBe('wrong-scope')
  expect(group.status).toBe('pending')
  expect(group.displayRecorded).toBe(false)
  expect(group.relatedDisplayRecorded).toBe(true)
  expect(
    group.reviews.find((r) => r.recordId === documentAssessment.op_id)
  ).toMatchObject({ match: 'wrong-scope', exposure: 'related-displayed' })
  expect(JSON.stringify(rows)).not.toMatch(/private|provider body/)
})
