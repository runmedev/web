// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import type { SharedNotebookPreflight } from '../storage/drive'
import {
  evaluateSharedNotebookTrust,
  loadSharedNotebookTrustRecords,
  rememberSharedNotebookTrust,
  sharedNotebookSubjectFingerprint,
} from './sharedNotebookTrust'

function preflight(
  overrides: Partial<SharedNotebookPreflight> = {}
): SharedNotebookPreflight {
  return {
    fileId: 'file-1',
    uri: 'https://drive.google.com/file/d/file-1/view',
    name: 'design.ipynb',
    mimeType: 'application/x-ipynb+json',
    parents: [],
    owners: [
      {
        emailAddress: 'owner@acme.example',
        permissionId: 'owner-permission',
      },
    ],
    canDownload: true,
    ...overrides,
  }
}

describe('evaluateSharedNotebookTrust', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('trusts a Workspace-owned file in the same domain', () => {
    expect(
      evaluateSharedNotebookTrust({
        preflight: preflight(),
        effectivePrincipal: 'viewer@acme.example',
        records: [],
        trustedDriveIds: [],
      })
    ).toMatchObject({
      trusted: true,
      basis: 'same_domain',
      principalDomain: 'acme.example',
      ownerDomains: ['acme.example'],
    })
  })

  it('does not treat consumer Gmail addresses as an organization', () => {
    expect(
      evaluateSharedNotebookTrust({
        preflight: preflight({
          owners: [{ emailAddress: 'owner@gmail.com' }],
        }),
        effectivePrincipal: 'viewer@gmail.com',
        records: [],
        trustedDriveIds: [],
      }).trusted
    ).toBe(false)
  })

  it('does not treat third-party consumer email domains as organizations', () => {
    expect(
      evaluateSharedNotebookTrust({
        preflight: preflight({
          owners: [{ emailAddress: 'owner@outlook.com' }],
        }),
        effectivePrincipal: 'viewer@outlook.com',
        records: [],
        trustedDriveIds: [],
      }).trusted
    ).toBe(false)
  })

  it('requires review for an external owner', () => {
    expect(
      evaluateSharedNotebookTrust({
        preflight: preflight({
          owners: [{ emailAddress: 'owner@partner.example' }],
        }),
        effectivePrincipal: 'viewer@acme.example',
        records: [],
        trustedDriveIds: [],
      })
    ).toMatchObject({ trusted: false })
  })

  it('trusts an explicitly allowlisted Shared Drive', () => {
    expect(
      evaluateSharedNotebookTrust({
        preflight: preflight({ driveId: 'drive-1', owners: [] }),
        effectivePrincipal: 'viewer@acme.example',
        records: [],
        trustedDriveIds: ['drive-1'],
      })
    ).toMatchObject({ trusted: true, basis: 'trusted_drive' })
  })

  it('persists explicit document trust and invalidates it on ownership change', () => {
    const original = preflight()
    rememberSharedNotebookTrust(
      original,
      'viewer@acme.example',
      'explicit_document'
    )

    expect(loadSharedNotebookTrustRecords()).toHaveLength(1)
    expect(
      evaluateSharedNotebookTrust({
        preflight: original,
        effectivePrincipal: 'viewer@acme.example',
        trustedDriveIds: [],
      })
    ).toMatchObject({ trusted: true, basis: 'explicit_document' })

    const changedOwner = preflight({
      owners: [
        {
          emailAddress: 'replacement@partner.example',
          permissionId: 'replacement-permission',
        },
      ],
    })
    expect(sharedNotebookSubjectFingerprint(changedOwner)).not.toBe(
      sharedNotebookSubjectFingerprint(original)
    )
    expect(
      evaluateSharedNotebookTrust({
        preflight: changedOwner,
        effectivePrincipal: 'viewer@acme.example',
        trustedDriveIds: [],
      }).trusted
    ).toBe(false)
  })
})

it('does not turn an operator grant into permanent document trust', () => {
  const doc = preflight({ owners: [], driveId: 'drive-A' })
  const principal = 'agent@project.iam.gserviceaccount.com'
  const legacy = rememberSharedNotebookTrust(doc, principal, 'trusted_drive')
  expect(loadSharedNotebookTrustRecords()).not.toContainEqual(legacy)
  expect(
    evaluateSharedNotebookTrust({
      preflight: doc,
      effectivePrincipal: principal,
      records: [legacy],
      trustedDriveIds: [],
    }).trusted
  ).toBe(false)
})
it('requires exact file and owner metadata for a My Drive pin, not a sharing user, folder or domain', () => {
  const managedPolicy = {
    sharedDriveIds: [],
    myDriveNotebooks: [{ fileId: 'file-1', ownerEmail: 'owner@acme.example' }],
  }
  const decide = (
    doc: SharedNotebookPreflight,
    principal: string | null = 'agent@p.iam.gserviceaccount.com'
  ) =>
    evaluateSharedNotebookTrust({
      preflight: doc,
      effectivePrincipal: principal,
      records: [],
      managedPolicy,
    })
  expect(decide(preflight()).basis).toBe('pinned_my_drive_document')
  for (const doc of [
    preflight({ fileId: 'file-2' }),
    preflight({ driveId: 'other-drive' }),
    preflight({
      owners: [],
      sharingUser: { emailAddress: 'owner@acme.example' },
    }),
    preflight({ owners: [{ emailAddress: 'other@acme.example' }] }),
  ])
    expect(decide(doc).trusted).toBe(false)
  expect(decide(preflight(), null).trusted).toBe(false)
})

it('trusts exact verified owners, domains and folder ancestors, without persisting revocable grants', () => {
  const rules = {
    sharedDriveIds: [],
    folderIds: ['folder1'],
    ownerEmails: ['person@other.example'],
    ownerDomains: ['allowed.example'],
    myDriveNotebooks: [],
  }
  const decide = (
    opts: Partial<SharedNotebookPreflight>,
    managedPolicy = rules
  ) =>
    evaluateSharedNotebookTrust({
      preflight: preflight(opts),
      effectivePrincipal: 'agent@p.iam.gserviceaccount.com',
      managedPolicy,
      records: [],
    })
  for (const [emailAddress, basis] of [
    ['person@other.example', 'trusted_owner'],
    ['ANOTHER@ALLOWED.EXAMPLE', 'trusted_owner_domain'],
  ]) {
    expect(decide({ owners: [{ emailAddress }] }).basis).toBe(basis)
  }
  for (const emailAddress of [
    'u@notallowed.example',
    'u@sub.allowed.example',
    'u@allowed.example.evil',
    'else@other.example',
  ])
    expect(decide({ owners: [{ emailAddress }] }).trusted).toBe(false)
  expect(
    decide({ owners: [], sharingUser: { emailAddress: 'u@allowed.example' } })
      .trusted
  ).toBe(false)
  expect(
    decide({
      driveId: 'other-drive',
      owners: [{ emailAddress: 'u@allowed.example' }],
    }).trusted
  ).toBe(false)
  expect(
    decide({ owners: [], ancestorFolderIds: ['child', 'folder1'] }).basis
  ).toBe('trusted_folder')
  expect(decide({ owners: [], driveId: 'folder1' }).basis).toBe(
    'trusted_folder'
  )
  const doc = preflight({ ancestorFolderIds: ['folder1'], owners: [] })
  const record = rememberSharedNotebookTrust(
    doc,
    'viewer@unrelated.example',
    'trusted_folder'
  )
  expect(
    evaluateSharedNotebookTrust({
      preflight: doc,
      effectivePrincipal: 'viewer@unrelated.example',
      records: [record],
    }).trusted
  ).toBe(false)
})
