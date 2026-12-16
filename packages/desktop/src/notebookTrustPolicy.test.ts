import assert from 'node:assert/strict'
import test from 'node:test'
import { notebookTrustPolicyFromArgs as parse } from './notebookTrustPolicy.js'
import { formatDriveLinkLog } from './driveLinkLog.js'

test('operator trust is opt-in, repeatable and independent of other launcher arguments', () => {
  assert.deepEqual(parse([]), {
    sharedDriveIds: [],
    myDriveNotebooks: [],
    folderIds: [],
    ownerEmails: [],
    ownerDomains: [],
  })
  assert.deepEqual(
    parse([
      '--hidden',
      '--trusted-folder=parent',
      '--trusted-owner',
      'DEV@example.org',
      '--trusted-owner-domain=EXAMPLE.org',
      '--trusted-shared-drive=drive-1,drive_2',
      '--trusted-shared-drive',
      'drive-1',
      '--trusted-my-drive-notebook=file-1:Owner@example.org',
    ]),
    {
      sharedDriveIds: ['drive-1', 'drive_2'],
      folderIds: ['parent'],
      ownerEmails: ['dev@example.org'],
      ownerDomains: ['example.org'],
      myDriveNotebooks: [{ fileId: 'file-1', ownerEmail: 'owner@example.org' }],
    }
  )
})
test('invalid trust configuration fails startup, without echoing the value', () => {
  for (const args of [
    ['--trusted-folder=root'],
    ['--trusted-owner=*@example.org'],
    ['--trusted-owner-domain=*.example.org'],
    ['--trusted-owner-domain=@example.org'],
    ['--trusted-owner-domain=example.org/'],
    ['--trusted-shared-drive'],
    ['--trusted-shared-drive=good,*'],
    ['--trusted-shared-drive=https://example.org/secret'],
    ['--trusted-shared-drive=good,'],
    ['--trusted-my-drive-notebook=*:*@example.org'],
    ['--trusted-my-drive-notebook=file-1'],
  ])
    assert.throws(
      () => parse(args),
      (e) => e instanceof Error && !e.message.includes('secret')
    )
})
test('sidecar logs only bounded structured diagnostic fields', () => {
  const input = {
    scope: 'forged',
    intentId: 'id-1',
    fileId: 'file-1',
    code: 'DRIVE_LINK_NOT_FOUND_OR_DENIED',
    stage: 'metadata',
    httpStatus: 404,
    driveId: 'Bearer secret',
    owner: 'secret',
    error: 'secret',
    resourcekey: 'secret',
  }
  assert.deepEqual(JSON.parse(formatDriveLinkLog(input)!), {
    scope: 'storage.drive.share',
    intentId: 'id-1',
    fileId: 'file-1',
    code: input.code,
    stage: 'metadata',
    httpStatus: 404,
  })
  assert.equal(
    formatDriveLinkLog({ ...input, intentId: 'inject\nline' }),
    undefined
  )
})
