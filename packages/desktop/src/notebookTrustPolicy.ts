/** Values here are operator policy, never read from a notebook or its URL. */
export interface NotebookSourceRules {
  folderIds: string[]
  ownerEmails: string[]
  ownerDomains: string[]
}
export interface NotebookTrustPolicy extends NotebookSourceRules {
  sharedDriveIds: string[]
  myDriveNotebooks: { fileId: string; ownerEmail: string }[]
}

export function isDriveId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value)
}

export function parseSharedDriveIds(values: string[]): string[] {
  if (!values.every(isDriveId)) {
    throw new Error(
      'Use exact Shared Drive IDs, not names, URLs, or wildcards.'
    )
  }
  return [...new Set(values)]
}

// Match a whole DNS name. Neither suffixes, wildcard domains, nor display names
// are valid policy inputs. Owner comparisons use only Drive's owner metadata.
export function normalizeSourceRules(
  input: NotebookSourceRules
): NotebookSourceRules {
  const domain = (value: string) => {
    if (
      value.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(
        value
      )
    ) {
      throw new Error(
        'Use an exact owner domain such as example.org (no wildcards or @).'
      )
    }
    return value.toLowerCase()
  }
  if (!input.folderIds.every((id) => isDriveId(id) && id !== 'root'))
    throw new Error('Use exact folder IDs, not URLs, names, or the root alias.')
  const emails = input.ownerEmails.map((value) => {
    const parts = value.split('@')
    if (parts.length !== 2 || !/^[a-zA-Z0-9.!#$%&'+_=^{}~-]+$/.test(parts[0]))
      throw new Error(
        'Use an exact owner email, not a display name or wildcard.'
      )
    return parts[0].toLowerCase() + '@' + domain(parts[1])
  })
  return {
    folderIds: [...new Set(input.folderIds)],
    ownerEmails: [...new Set(emails)],
    ownerDomains: [...new Set(input.ownerDomains.map(domain))],
  }
}

export function notebookTrustPolicyFromArgs(
  args: string[]
): NotebookTrustPolicy {
  const rules: NotebookSourceRules = {
    folderIds: [],
    ownerEmails: [],
    ownerDomains: [],
  }
  const drives: string[] = []
  const myDriveNotebooks: NotebookTrustPolicy['myDriveNotebooks'] = []
  for (let i = 0; i < args.length; i++) {
    const [flag] = args[i].split('=', 1)
    if (
      flag !== '--trusted-shared-drive' &&
      flag !== '--trusted-my-drive-notebook' &&
      flag !== '--trusted-folder' &&
      flag !== '--trusted-owner' &&
      flag !== '--trusted-owner-domain'
    )
      continue
    const value = args[i] === flag ? args[++i] : args[i].slice(flag.length + 1)
    if (!value || value.startsWith('--'))
      throw new Error(`Missing value for ${flag}`)
    if (
      flag === '--trusted-owner' ||
      flag === '--trusted-owner-domain' ||
      flag === '--trusted-folder'
    ) {
      const key =
        flag === '--trusted-owner'
          ? 'ownerEmails'
          : flag === '--trusted-folder'
            ? 'folderIds'
            : 'ownerDomains'
      rules[key].push(...value.split(',').map((item) => item.trim()))
    } else if (flag === '--trusted-shared-drive') {
      drives.push(...value.split(',').map((id) => id.trim()))
    } else {
      const [fileId, ownerEmail, ...rest] = value.split(':')
      if (
        !isDriveId(fileId) ||
        !ownerEmail ||
        rest.length ||
        !/^[^:\s*@]+@[^:\s*@]+\.[^:\s*@]+$/.test(ownerEmail)
      ) {
        throw new Error(
          'Use --trusted-my-drive-notebook=<fileId>:<exact-owner-email>.'
        )
      }
      myDriveNotebooks.push({ fileId, ownerEmail: ownerEmail.toLowerCase() })
    }
  }
  return {
    ...normalizeSourceRules(rules),
    sharedDriveIds: parseSharedDriveIds(drives),
    myDriveNotebooks,
  }
}
