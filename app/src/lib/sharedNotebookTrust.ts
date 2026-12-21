import {
  type NotebookSourceRules,
  normalizeSourceRules,
  parseSharedDriveIds,
} from '../../../packages/desktop/src/notebookTrustPolicy'
import type { DesktopBridge } from '../../../packages/desktop/src/protocol'
import type { SharedNotebookPreflight } from '../storage/drive'
import { effectiveDeploymentTrust } from './deploymentNotebookTrust'

const TRUST_STORAGE_KEY = 'runme/shared-notebook-trust/v1'
const TRUSTED_DRIVES_STORAGE_KEY = 'runme/shared-notebook-trusted-drives/v1'

const SOURCE_RULES_KEY = 'runme/shared-notebook-sources/v1'
const emptyRules = (): NotebookSourceRules => ({
  folderIds: [],
  ownerEmails: [],
  ownerDomains: [],
})
export type ProfileNotebookPolicy = NotebookSourceRules & {
  sharedDriveIds: string[]
}

const CONSUMER_EMAIL_DOMAINS = new Set([
  'aol.com',
  'gmail.com',
  'googlemail.com',
  'hotmail.com',
  'icloud.com',
  'live.com',
  'msn.com',
  'outlook.com',
  'proton.me',
  'protonmail.com',
  'yahoo.com',
])

export type SharedNotebookTrustBasis =
  | 'explicit_document'
  | 'owned_by_me'
  | 'same_domain'
  | 'trusted_drive'
  | 'pinned_my_drive_document'
  | 'trusted_folder'
  | 'trusted_owner'
  | 'trusted_owner_domain'

// Only these legacy or human decisions can outlive a policy change.
function canRemember(basis: SharedNotebookTrustBasis) {
  return (
    basis === 'explicit_document' ||
    basis === 'same_domain' ||
    basis === 'owned_by_me'
  )
}

export interface SharedNotebookTrustRecord {
  provider: 'google-drive'
  effectivePrincipal: string
  fileId: string
  basis: SharedNotebookTrustBasis
  subjectFingerprint: string
  trustedAt: string
}

export interface SharedNotebookTrustDecision {
  trusted: boolean
  basis?: SharedNotebookTrustBasis
  reason: string
  effectivePrincipal: string | null
  principalDomain: string | null
  ownerDomains: string[]
  subjectFingerprint: string
}

function getStorage(): Storage | null {
  if (typeof window === 'undefined') {
    return null
  }
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function normalizeGooglePrincipal(
  principal: string | null | undefined
): string | null {
  const normalized = principal?.trim().toLowerCase() ?? ''
  return normalized || null
}

export function emailDomain(email: string | null | undefined): string | null {
  const normalized = normalizeGooglePrincipal(email)
  if (!normalized) {
    return null
  }
  const separator = normalized.lastIndexOf('@')
  if (separator <= 0 || separator === normalized.length - 1) {
    return null
  }
  return normalized.slice(separator + 1)
}

export function isWorkspaceDomain(domain: string | null): domain is string {
  return Boolean(domain && !CONSUMER_EMAIL_DOMAINS.has(domain))
}

function uniqueOwnerDomains(preflight: SharedNotebookPreflight): string[] {
  return Array.from(
    new Set(
      preflight.owners
        .map((owner) => emailDomain(owner.emailAddress))
        .filter((domain): domain is string => Boolean(domain))
    )
  ).sort()
}

export function sharedNotebookSubjectFingerprint(
  preflight: SharedNotebookPreflight
): string {
  if (preflight.driveId) {
    return `drive:${preflight.driveId}`
  }
  const ownerIds = preflight.owners
    .map((owner) => owner.permissionId?.trim())
    .filter((permissionId): permissionId is string => Boolean(permissionId))
    .sort()
  if (ownerIds.length > 0) {
    return `owners:${ownerIds.join(',')}`
  }
  const ownerEmails = preflight.owners
    .map((owner) => normalizeGooglePrincipal(owner.emailAddress))
    .filter((email): email is string => Boolean(email))
    .sort()
  if (ownerEmails.length > 0) {
    return `owner-emails:${ownerEmails.join(',')}`
  }
  return `file:${preflight.fileId}`
}

export function loadSharedNotebookTrustRecords(): SharedNotebookTrustRecord[] {
  const storage = getStorage()
  if (!storage) {
    return []
  }
  try {
    const parsed = JSON.parse(storage.getItem(TRUST_STORAGE_KEY) ?? '[]')
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.filter(
      (record): record is SharedNotebookTrustRecord =>
        record?.provider === 'google-drive' &&
        typeof record.effectivePrincipal === 'string' &&
        typeof record.fileId === 'string' &&
        typeof record.basis === 'string' &&
        typeof record.subjectFingerprint === 'string' &&
        typeof record.trustedAt === 'string'
    )
  } catch {
    return []
  }
}

export function saveSharedNotebookTrustRecord(
  record: SharedNotebookTrustRecord
): void {
  const storage = getStorage()
  if (!storage) {
    return
  }
  const records = loadSharedNotebookTrustRecords().filter(
    (candidate) =>
      !(
        candidate.effectivePrincipal === record.effectivePrincipal &&
        candidate.fileId === record.fileId
      )
  )
  storage.setItem(TRUST_STORAGE_KEY, JSON.stringify([...records, record]))
}

export function rememberSharedNotebookTrust(
  preflight: SharedNotebookPreflight,
  effectivePrincipal: string,
  basis: SharedNotebookTrustBasis
): SharedNotebookTrustRecord {
  const normalizedPrincipal = normalizeGooglePrincipal(effectivePrincipal)
  if (!normalizedPrincipal) {
    throw new Error('A Google Drive principal is required to trust a notebook.')
  }
  const record: SharedNotebookTrustRecord = {
    provider: 'google-drive',
    effectivePrincipal: normalizedPrincipal,
    fileId: preflight.fileId,
    basis,
    subjectFingerprint: sharedNotebookSubjectFingerprint(preflight),
    trustedAt: new Date().toISOString(),
  }
  // Operator grants are evaluated against fresh metadata on every import.
  if (canRemember(basis)) saveSharedNotebookTrustRecord(record)
  return record
}

export function loadProfileNotebookPolicy(): ProfileNotebookPolicy {
  const empty = { ...emptyRules(), sharedDriveIds: [] }
  const storage = getStorage()
  if (!storage) return empty
  try {
    const saved = storage.getItem(SOURCE_RULES_KEY)
    if (saved !== null) {
      const policy = JSON.parse(saved)
      return {
        ...normalizeSourceRules(policy),
        sharedDriveIds: parseSharedDriveIds(policy.sharedDriveIds),
      }
    }
    return {
      ...empty,
      sharedDriveIds: parseSharedDriveIds(
        JSON.parse(storage.getItem(TRUSTED_DRIVES_STORAGE_KEY) ?? '[]')
      ),
    }
  } catch {
    return empty
  }
}

export function saveProfileNotebookPolicy(policy: ProfileNotebookPolicy) {
  const validated = {
    ...normalizeSourceRules(policy),
    sharedDriveIds: parseSharedDriveIds(policy.sharedDriveIds),
  }
  const storage = getStorage()
  if (!storage) throw new Error('Browser storage is unavailable.')
  storage.setItem(SOURCE_RULES_KEY, JSON.stringify(validated))
}

export function saveProfileTrustedSharedDriveIds(ids: string[]): void {
  saveProfileNotebookPolicy({
    ...loadProfileNotebookPolicy(),
    sharedDriveIds: ids,
  })
}

export function desktopNotebookBridge() {
  return typeof window === 'undefined'
    ? undefined
    : (window as Window & { runmeDesktop?: DesktopBridge }).runmeDesktop
}

/** Keep the sidecar's read-only rules distinct in Settings. */
export function desktopNotebookTrust() {
  const managed = desktopNotebookBridge()?.getNotebookTrustPolicy?.()
  return {
    sharedDriveIds: managed?.sharedDriveIds ?? [],
    myDriveNotebooks: managed?.myDriveNotebooks ?? [],
    folderIds: managed?.folderIds ?? [],
    ownerEmails: managed?.ownerEmails ?? [],
    ownerDomains: managed?.ownerDomains ?? [],
  }
}

/** Preflight ancestry lookup and evaluation must use the same operator rules. */
export function managedNotebookTrust() {
  const desktop = desktopNotebookTrust()
  const deployment = effectiveDeploymentTrust()
  if (!deployment) return desktop
  return {
    ...desktop,
    folderIds: [...desktop.folderIds, ...deployment.folderIds],
    ownerDomains: [...desktop.ownerDomains, ...deployment.ownerDomains],
  }
}

export function loadTrustedSharedDriveIds(
  managed = managedNotebookTrust()
): string[] {
  return [
    ...new Set([
      ...loadProfileNotebookPolicy().sharedDriveIds,
      ...managed.sharedDriveIds,
    ]),
  ]
}

export function evaluateSharedNotebookTrust({
  preflight,
  effectivePrincipal,
  records = loadSharedNotebookTrustRecords(),
  trustedDriveIds,
  profilePolicy = loadProfileNotebookPolicy(),
  managedPolicy = preflight.fromGoogleDriveApi
    ? managedNotebookTrust()
    : desktopNotebookTrust(),
}: {
  preflight: SharedNotebookPreflight
  effectivePrincipal: string | null | undefined
  records?: SharedNotebookTrustRecord[]
  profilePolicy?: ProfileNotebookPolicy
  managedPolicy?: Partial<NotebookSourceRules> &
    Pick<
      ReturnType<typeof managedNotebookTrust>,
      'sharedDriveIds' | 'myDriveNotebooks'
    >
  trustedDriveIds?: string[]
}): SharedNotebookTrustDecision {
  const principal = normalizeGooglePrincipal(effectivePrincipal)
  const principalDomain = emailDomain(principal)
  const ownerDomains = uniqueOwnerDomains(preflight)
  const subjectFingerprint = sharedNotebookSubjectFingerprint(preflight)

  if (!principal) {
    return {
      trusted: false,
      reason: 'Runme could not identify the effective Google Drive account.',
      effectivePrincipal: null,
      principalDomain: null,
      ownerDomains,
      subjectFingerprint,
    }
  }

  const stored = records.find(
    (record) =>
      canRemember(record.basis) &&
      record.effectivePrincipal === principal &&
      record.fileId === preflight.fileId &&
      record.subjectFingerprint === subjectFingerprint
  )
  if (stored) {
    return {
      trusted: true,
      basis: stored.basis,
      reason: 'This Google Drive document was previously trusted.',
      effectivePrincipal: principal,
      principalDomain,
      ownerDomains,
      subjectFingerprint,
    }
  }

  if (preflight.ownedByMe) {
    return {
      trusted: true,
      basis: 'owned_by_me',
      reason: 'Google Drive reports that the current account owns this file.',
      effectivePrincipal: principal,
      principalDomain,
      ownerDomains,
      subjectFingerprint,
    }
  }

  if (
    preflight.driveId &&
    (
      trustedDriveIds ?? [
        ...profilePolicy.sharedDriveIds,
        ...managedPolicy.sharedDriveIds,
      ]
    ).includes(preflight.driveId)
  ) {
    return {
      trusted: true,
      basis: 'trusted_drive',
      reason: 'This file belongs to an explicitly trusted Shared Drive.',
      effectivePrincipal: principal,
      principalDomain,
      ownerDomains,
      subjectFingerprint,
    }
  }

  // A Shared Drive's root folder ID is its driveId. Other folders must be
  // ancestors reported by Drive; never use the pasted URL or a shortcut target.
  const folderIds = [
    ...profilePolicy.folderIds,
    ...(managedPolicy.folderIds ?? []),
  ]
  const emails = [
    ...profilePolicy.ownerEmails,
    ...(managedPolicy.ownerEmails ?? []),
  ]
  const domains = [
    ...profilePolicy.ownerDomains,
    ...(managedPolicy.ownerDomains ?? []),
  ]
  const ownerEmails = preflight.owners.map((owner) =>
    normalizeGooglePrincipal(owner.emailAddress)
  )
  const sourceDecision = (basis: SharedNotebookTrustBasis, reason: string) => ({
    trusted: true,
    basis,
    reason,
    effectivePrincipal: principal,
    principalDomain,
    ownerDomains,
    subjectFingerprint,
  })
  if (
    folderIds.some(
      (id) =>
        id === preflight.driveId || preflight.ancestorFolderIds?.includes(id)
    )
  ) {
    return sourceDecision(
      'trusted_folder',
      'Google Drive places this file under a trusted folder.'
    )
  }
  if (
    !preflight.driveId &&
    ownerEmails.some((email) => email && emails.includes(email))
  ) {
    return sourceDecision(
      'trusted_owner',
      'The Drive-reported file owner is explicitly trusted.'
    )
  }
  if (
    !preflight.driveId &&
    ownerDomains.some((domain) => domains.includes(domain))
  ) {
    return sourceDecision(
      'trusted_owner_domain',
      'The Drive-reported owner belongs to an explicitly trusted domain.'
    )
  }

  if (
    !preflight.driveId &&
    managedPolicy.myDriveNotebooks.some(
      (pin) =>
        pin.fileId === preflight.fileId &&
        preflight.owners.some(
          (owner) =>
            normalizeGooglePrincipal(owner.emailAddress) === pin.ownerEmail
        )
    )
  ) {
    return {
      trusted: true,
      basis: 'pinned_my_drive_document',
      reason:
        'The file ID and Drive-reported owner match a configured My Drive notebook.',
      effectivePrincipal: principal,
      principalDomain,
      ownerDomains,
      subjectFingerprint,
    }
  }

  if (
    isWorkspaceDomain(principalDomain) &&
    ownerDomains.some((domain) => domain === principalDomain)
  ) {
    return {
      trusted: true,
      basis: 'same_domain',
      reason: `The file owner and current Drive account belong to ${principalDomain}.`,
      effectivePrincipal: principal,
      principalDomain,
      ownerDomains,
      subjectFingerprint,
    }
  }

  return {
    trusted: false,
    reason: preflight.driveId
      ? 'This Shared Drive is not trusted by the current policy.'
      : 'The file owner is outside the current Google Workspace domain or could not be verified.',
    effectivePrincipal: principal,
    principalDomain,
    ownerDomains,
    subjectFingerprint,
  }
}

export {
  TRUST_STORAGE_KEY as SHARED_NOTEBOOK_TRUST_STORAGE_KEY,
  TRUSTED_DRIVES_STORAGE_KEY as TRUSTED_SHARED_DRIVES_STORAGE_KEY,
}
