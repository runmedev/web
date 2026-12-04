import { expect, it } from 'vitest'

import { serializeOperationLog } from '../operationLog/codec'
import type { Attribution } from '../operationLog/records'
import { exampleHeader, exampleJournal } from './fixtures.test-helper'
import { generateExampleIndex } from './storage'

it('joins each original assessment and exact suggestion group without changing any examples', async () => {
  const j = exampleJournal()
  j.cell('moon', 'Before', true)
  const start = j.name('Base')
  j.cell('moon', 'After')
  const write = j.operations.at(-1)!
  write.suggestion_id = 'moon-edits'
  const end = j.name('Proposal')
  const kinds: Attribution[] = [
    {
      kind: 'human',
      displayName: 'Guest reviewer',
      source: 'google-drive',
      authenticatedPrincipal: 'guest-only',
    },
    { kind: 'agent', displayName: 'Fixture' },
    { kind: 'human', displayName: 'Guest reviewer' },
    { kind: 'service-account', displayName: 'Fixture' },
  ]
  for (const author of kinds) {
    j.decide(start, end, 'moon', 'accept')
    Object.assign(j.operations.at(-1)!.payload as object, { author })
  }
  j.append('suggestion.review', {
    suggestion_id: 'moon-edits',
    operation_ids: [write.op_id],
    decision: 'accept',
  })
  const journal = serializeOperationLog(exampleHeader, j.operations)
  const files = { read: async () => journal }
  const job = {
    localUri: 'local://fixture',
    sourcePath: 'fixture',
    name: 'fictional',
  }
  const original = await generateExampleIndex(files, job)
  const audit = await generateExampleIndex(files, job, {
    includeReviewEvidence: true,
  })
  expect(
    audit.examples.map(({ reviewEvidence, ...example }) => example)
  ).toEqual(original.examples)
  const example = audit.examples.find(
    (e) => e.provenance.labelSource === 'cell-decision'
  )!
  expect(
    example.reviewEvidence
      ?.filter((e) => e.scope === 'cell')
      .map((e) => e.recordId)
  ).toEqual(example.provenance.recordIds)
  expect(example.reviewEvidence?.map((e) => [e.scope, e.reviewer])).toEqual([
    ['cell', 'authenticated-human'],
    ['cell', 'agent'],
    ['cell', 'unknown'],
    ['cell', 'service-account'],
    ['suggestion', 'unknown'],
  ])
  expect(JSON.stringify(example)).not.toMatch(/guest-only|Guest reviewer/)
  expect(
    audit.examples.find((e) => e.provenance.labelSource === 'named-revision')
      ?.reviewEvidence
  ).toEqual([])
})
