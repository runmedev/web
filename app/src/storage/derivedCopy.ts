import md5 from 'md5'
import { v4 as uuidv4 } from 'uuid'

import { IPYNB_MIME_TYPE } from '../lib/ipynb'
import {
  type DerivedCopyKind,
  DriveCreateNotCommittedError,
  type DriveNotebookStore,
  driveFileUrl,
  parseDriveItem,
} from './drive'
import type { NotebookStoreItem } from './notebook'

/** Shared Drive POSTs cannot be safely retried without an explicit recovery decision. */
export class UnconfirmedDerivedCopyError extends Error {
  constructor(
    readonly claim: string,
    kind: DerivedCopyKind = 'ipynb'
  ) {
    super(
      kind === 'markdown'
        ? 'Markdown index creation is awaiting Drive confirmation. Check Drive before clearing the pending claim.'
        : 'Colab copy creation is awaiting Drive confirmation. If it persists, check Drive and use Retry unconfirmed creation in Notebook properties.'
    )
  }
}

/** Ignore inherited claims on a copied source and never move a pending target. */
export function confirmedCopyId(
  sourceUri: string,
  claim?: string
): string | undefined {
  if (!claim || !/^f:[a-f0-9]{32}:[A-Za-z0-9_-]+$/.test(claim)) return
  const [, hash, id] = claim.split(':')
  return hash === md5(driveFileUrl(parseDriveItem(sourceUri).id))
    ? id
    : undefined
}

/**
 * Profiles coordinate a shared identity with client-side checks of a public
 * property. This is best-effort coordination, not an atomic election.
 * r = reserved ID, f = confirmed ID, p = unconfirmed Shared Drive POST. Claims include the source hash so copied metadata is re-elected.
 * A caller must observe its own p claim before issuing that POST.
 */
export async function ensureDerivedCopy(
  drive: DriveNotebookStore,
  sourceUri: string,
  parentUri: string,
  name: string,
  content: () => Promise<string | null>,
  kind: DerivedCopyKind = 'ipynb'
): Promise<NotebookStoreItem | null> {
  const markdown = kind === 'markdown'
  const sourceHash = md5(driveFileUrl(parseDriveItem(sourceUri).id))
  let ownedPending: string | undefined
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const claim = await drive.getDerivedCopyClaim(sourceUri, kind)
    if (claim && !/^[rfp]:[a-f0-9]{32}:[A-Za-z0-9_-]+$/.test(claim)) {
      throw new Error(
        'Invalid derived copy coordination property on the source notebook.'
      )
    }
    if (claim && claim.split(':')[1] !== sourceHash) {
      // Drive copies custom properties. Detach the inherited identity without
      // touching the original notebook's copy (including pending reservations).
      await drive.updateDerivedCopyClaimAfterCheck(sourceUri, claim, null, kind)
      continue
    }
    let target: NotebookStoreItem | null = null
    if (claim?.startsWith('r:') || claim?.startsWith('f:')) {
      target = await drive.getDerivedCopyTarget(
        driveFileUrl(claim.split(':')[2]),
        sourceUri,
        kind
      )
    } else {
      // A source can move while its create is unconfirmed. Search by its
      // source-scoped identity across folders, then move the recovered target.
      target = await drive.waitForDerivedCopy(sourceUri, kind)
    }
    if (target) {
      const confirmed = `f:${sourceHash}:${parseDriveItem(target.uri).id}`
      if (
        claim === confirmed ||
        (await drive.updateDerivedCopyClaimAfterCheck(
          sourceUri,
          claim,
          confirmed,
          kind
        ))
      )
        return target
      continue
    }
    if (!claim || claim.startsWith('f:')) {
      if (markdown) {
        // A 404 can mean loss of access. Never replace a confirmed index blindly.
        if (claim) throw new Error('Linked Markdown index is unavailable.')
        await drive.checkMarkdownNameAvailable(parentUri, name)
      }
      const next = (await drive.canUsePreGeneratedFileId(parentUri))
        ? `r:${sourceHash}:${await drive.generateFileId()}`
        : `p:${sourceHash}:${uuidv4()}`
      if (
        await drive.updateDerivedCopyClaimAfterCheck(
          sourceUri,
          claim,
          next,
          kind
        )
      ) {
        if (next.startsWith('p:')) ownedPending = next
      }
      continue
    }
    if (claim.startsWith('p:') && ownedPending !== claim) {
      throw new UnconfirmedDerivedCopyError(claim, kind)
    }
    // Before a POST, our pending claim is safe to release on cancellation
    // or failure. Never clear a different worker's claim or a reusable ID.
    let bytes: string | null = null
    try {
      const prepared = await content()
      if (prepared === null) return null
      if ((await drive.getDerivedCopyClaim(sourceUri, kind)) !== claim) continue
      bytes = prepared
    } finally {
      if (bytes === null && ownedPending === claim)
        await drive.updateDerivedCopyClaimAfterCheck(
          sourceUri,
          claim,
          null,
          kind
        )
    }
    try {
      target = await drive.createContent(
        parentUri,
        name,
        bytes,
        markdown ? 'text/markdown' : IPYNB_MIME_TYPE,
        {
          ...(markdown ? { derivedKind: kind } : {}),
          derivedFromSourceId: parseDriveItem(sourceUri).id,
          ...(claim.startsWith('r:') ? { fileId: claim.split(':')[2] } : {}),
        }
      )
    } catch (error) {
      if (error instanceof DriveCreateNotCommittedError) {
        await drive.updateDerivedCopyClaimAfterCheck(
          sourceUri,
          claim,
          null,
          kind
        )
      } else if (claim.startsWith('p:')) {
        throw new UnconfirmedDerivedCopyError(claim, kind)
      }
      throw error
    }
    const confirmed = `f:${sourceHash}:${parseDriveItem(target.uri).id}`
    if (
      await drive.updateDerivedCopyClaimAfterCheck(
        sourceUri,
        claim,
        confirmed,
        kind
      )
    )
      return target
    // Another profile changed the claim. Reread before further actions.
  }
  throw new Error(
    'Derived copy coordination changed repeatedly; retry Drive sync.'
  )
}
