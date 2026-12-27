import { getCellTitle } from './cellContent'
import { markOnboardingTaskComplete } from './onboarding'

function getShareBaseUrl(): URL {
  if (typeof window === 'undefined') {
    throw new Error('Share links are only available in a browser environment')
  }

  return new URL(window.location.pathname, window.location.origin)
}

function extractMarkdownLinkHref(reference: string): string | null {
  const trimmed = reference.trim()
  if (!trimmed.endsWith(')')) {
    return null
  }

  const linkStart = trimmed.lastIndexOf('](')
  if (linkStart < 0 || !trimmed.startsWith('[')) {
    return null
  }

  const href = trimmed.slice(linkStart + 2, -1).trim()
  return href || null
}

function getNotebookLinkText(name: string): string {
  const trimmed = name.trim()
  const withoutJson = trimmed.replace(/\.json$/i, '')
  return withoutJson || trimmed || 'Untitled'
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]')
}

export function buildNotebookShareUrl(
  remoteUri: string,
  pageId?: string,
  cellRefId?: string
): string {
  const trimmed = remoteUri.trim()
  if (!trimmed) {
    throw new Error('A notebook URI is required to build a share link')
  }

  const url = getShareBaseUrl()
  url.searchParams.set('doc', trimmed)
  if (pageId) url.searchParams.set('page', pageId)
  if (cellRefId) url.hash = buildNotebookCellFragment(cellRefId)
  return url.toString()
}

export function buildGoogleColabNotebookUrl(driveFileId: string): string {
  const trimmed = driveFileId.trim()
  if (!trimmed) {
    throw new Error('A Google Drive file ID is required to build a Colab link')
  }

  return `https://colab.research.google.com/drive/${encodeURIComponent(trimmed)}`
}

export function buildNotebookCellShareUrl(
  remoteUri: string,
  cellRefId: string
): string {
  return `${buildNotebookShareUrl(remoteUri)}${buildNotebookCellFragment(
    cellRefId
  )}`
}

export function buildNotebookCellFragment(cellRefId: string): string {
  const trimmedCellRefId = cellRefId.trim()
  if (!trimmedCellRefId) {
    throw new Error('A cell reference ID is required to build a cell link')
  }

  return `#cell=${encodeURIComponent(trimmedCellRefId)}`
}

export function parseNotebookCellFragment(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  if (!fragment.startsWith('cell=')) {
    return null
  }

  try {
    return decodeURIComponent(fragment.slice('cell='.length)) || null
  } catch {
    return fragment.slice('cell='.length) || null
  }
}

export type NotebookShareLinkTarget = {
  notebookUri: string
  cellRefId: string | null
  pageId?: string
}

const RUNME_GATEWAY_HOSTNAME =
  /^runme\.gateway\.unified-\d+\.internal\.api\.openai\.org$/i

function isKnownRunmeAppHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === 'web.runme.dev' ||
    normalized.endsWith('.web.runme.dev') ||
    RUNME_GATEWAY_HOSTNAME.test(normalized)
  )
}

function canOpenNotebookShareLinkInCurrentApp(
  url: URL,
  browserUrl: URL
): boolean {
  return (
    url.origin === browserUrl.origin ||
    (isKnownRunmeAppHostname(url.hostname) &&
      isKnownRunmeAppHostname(browserUrl.hostname))
  )
}

export function parseNotebookShareLink(
  href: string,
  baseUrl?: string
): NotebookShareLinkTarget | null {
  const trimmed = href.trim()
  if (!trimmed) {
    return null
  }

  const browserBaseUrl =
    baseUrl ??
    (typeof window === 'undefined' ? undefined : window.location.href)

  try {
    const url = browserBaseUrl
      ? new URL(trimmed, browserBaseUrl)
      : new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
    if (
      browserBaseUrl &&
      !canOpenNotebookShareLinkInCurrentApp(url, new URL(browserBaseUrl))
    ) {
      return null
    }
    const notebookUri = url.searchParams.get('doc')?.trim()
    if (!notebookUri) {
      return null
    }
    const pageId = url.searchParams.get('page')
    return {
      notebookUri,
      ...(pageId ? { pageId } : {}),
      cellRefId: parseNotebookCellFragment(url.hash),
    }
  } catch {
    return null
  }
}

export function buildNotebookMarkdownLink(
  name: string,
  remoteUri: string,
  pageId?: string,
  cellRefId?: string
): string {
  const linkText = escapeMarkdownLinkText(getNotebookLinkText(name))
  return `[${linkText}](${buildNotebookShareUrl(remoteUri, pageId, cellRefId)})`
}

export function buildNotebookCellMarkdownLink(
  name: string,
  cellValue: string,
  remoteUri: string,
  cellRefId: string
): string {
  const linkText = escapeMarkdownLinkText(
    `${getNotebookLinkText(name)}#${getCellTitle(cellValue)}`
  )
  return `[${linkText}](${buildNotebookCellShareUrl(remoteUri, cellRefId)})`
}

export async function copyNotebookShareUrl(
  remoteUri: string,
  pageId?: string
): Promise<string> {
  if (
    typeof window === 'undefined' ||
    !window.navigator?.clipboard?.writeText
  ) {
    throw new Error('Clipboard access is unavailable in this browser')
  }

  const shareUrl = buildNotebookShareUrl(remoteUri, pageId)
  await window.navigator.clipboard.writeText(shareUrl)
  markOnboardingTaskComplete('share-notebook')
  return shareUrl
}

export async function copyGoogleColabNotebookUrl(
  driveFileId: string
): Promise<string> {
  if (
    typeof window === 'undefined' ||
    !window.navigator?.clipboard?.writeText
  ) {
    throw new Error('Clipboard access is unavailable in this browser')
  }

  const colabUrl = buildGoogleColabNotebookUrl(driveFileId)
  await window.navigator.clipboard.writeText(colabUrl)
  markOnboardingTaskComplete('share-notebook')
  return colabUrl
}

/** Copy a generated notebook's Colab URL with its filename as Markdown text. */
export async function copyGoogleColabNotebookMarkdownLink(
  name: string,
  driveFileId: string
): Promise<string> {
  if (
    typeof window === 'undefined' ||
    !window.navigator?.clipboard?.writeText
  ) {
    throw new Error('Clipboard access is unavailable in this browser')
  }

  const link = `[${escapeMarkdownLinkText(name)}](${buildGoogleColabNotebookUrl(driveFileId)})`
  await window.navigator.clipboard.writeText(link)
  markOnboardingTaskComplete('share-notebook')
  return link
}

export async function copyNotebookCellShareUrl(
  remoteUri: string,
  cellRefId: string
): Promise<string> {
  if (
    typeof window === 'undefined' ||
    !window.navigator?.clipboard?.writeText
  ) {
    throw new Error('Clipboard access is unavailable in this browser')
  }

  const shareUrl = buildNotebookCellShareUrl(remoteUri, cellRefId)
  await window.navigator.clipboard.writeText(shareUrl)
  markOnboardingTaskComplete('share-notebook')
  return shareUrl
}

export async function copyNotebookCellMarkdownLink(
  name: string,
  cellValue: string,
  remoteUri: string,
  cellRefId: string
): Promise<string> {
  if (
    typeof window === 'undefined' ||
    !window.navigator?.clipboard?.writeText
  ) {
    throw new Error('Clipboard access is unavailable in this browser')
  }

  const markdownLink = buildNotebookCellMarkdownLink(
    name,
    cellValue,
    remoteUri,
    cellRefId
  )
  await window.navigator.clipboard.writeText(markdownLink)
  markOnboardingTaskComplete('share-notebook')
  return markdownLink
}

export async function copyNotebookMarkdownLink(
  name: string,
  remoteUri: string
): Promise<string> {
  if (
    typeof window === 'undefined' ||
    !window.navigator?.clipboard?.writeText
  ) {
    throw new Error('Clipboard access is unavailable in this browser')
  }

  const markdownLink = buildNotebookMarkdownLink(name, remoteUri)
  await window.navigator.clipboard.writeText(markdownLink)
  markOnboardingTaskComplete('share-notebook')
  return markdownLink
}

export function buildNotebookShareBaseUrl(): string {
  return getShareBaseUrl().toString()
}

export function getNotebookShareTarget(
  localUri: string | undefined,
  remoteUri?: string | null
): string {
  const trimmedRemote = remoteUri?.trim()
  if (trimmedRemote) {
    return trimmedRemote
  }
  const trimmedLocal = localUri?.trim()
  if (!trimmedLocal) {
    throw new Error('A notebook URI is required to build a share target')
  }
  return trimmedLocal
}

/** Unwrap pasted Markdown and encoded URLs before inspecting their targets. */
function unwrapNotebookReference(reference: string): string {
  const unformatted = reference
    .trim()
    .replace(/^\*\*([\s\S]+)\*\*$/, '$1')
    .replace(/\\([:()])/g, '$1')
  const href = extractMarkdownLinkHref(unformatted) ?? unformatted
  // Decode only a fully encoded URI. Escapes inside an ordinary URL are data.
  return /^[a-z][a-z\d+.-]*%3a%2f%2f/i.test(href)
    ? decodeURIComponent(href)
    : href
}

/** Pasting explicitly opens the reference in this workspace, even from a different Runme host. */
export function parsePastedNotebookReference(reference: string): {
  notebookUri: string
  pageId?: string
  cellRefId?: string
} {
  const trimmed = unwrapNotebookReference(reference)
  if (!trimmed) {
    throw new Error('A notebook reference is required')
  }

  try {
    const url = new URL(trimmed)
    const doc = url.searchParams.get('doc')?.trim()
    if (doc) {
      const cellRefId = parseNotebookCellFragment(url.hash)
      return {
        notebookUri: doc,
        pageId: url.searchParams.get('page') || undefined,
        ...(cellRefId ? { cellRefId } : {}),
      }
    }
  } catch {
    // Not a URL; return the trimmed local/fs/Drive reference as-is.
  }

  return { notebookUri: trimmed }
}

export function normalizeNotebookReferenceUri(reference: string): string {
  return parsePastedNotebookReference(reference).notebookUri
}
