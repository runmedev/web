import { parser_pb } from '../../runme/client'
import { committedOperationIds } from './order'
import {
  type Attribution,
  normalizeAttribution,
  serializedRecord,
} from './records'
import type { RunmeOperation } from './types'
import { ancestorClosure } from './versions'

/** Share an instruction directly or bind to immutable evidence in the causal base. */
export type ProposalRequest =
  | { text: string }
  | { cellId: string }
  | { commentOpId: string }
export type RequestEvidence =
  | { source: 'caller-supplied'; text: string }
  | { source: 'notebook-cell'; cellId: string; heads: string[]; text: string }
  | {
      source: 'notebook-comment'
      commentOpId: string
      threadId: string
      cellId: string
      heads: string[]
      text: string
      recordedAuthor: Attribution
    }
  | { source: 'unresolved' }

export type GradingRequest = string | { cellId: string; text: string }

export function requestForGrading(evidence?: RequestEvidence): GradingRequest | undefined {
  if (!evidence || evidence.source === 'unresolved') return undefined
  return evidence.source === 'notebook-comment'
    ? { cellId: evidence.cellId, text: evidence.text }
    : evidence.text
}

export function requestForCell(request: GradingRequest | undefined, cellId: string) {
  if (typeof request === 'string') return request
  return request?.cellId === cellId ? request.text : undefined
}

export function changedRequestCells(group: RunmeOperation[]): string[] {
  return group.flatMap((op) => {
    const id = (op.payload as { cell_id?: string })?.cell_id
    return op.kind.startsWith('cell.') && typeof id === 'string' ? [id] : []
  })
}

/** Never trust a caller's claimed authorship, provenance, or a cached copy of a source cell. */
export function resolveProposalRequest(
  value: unknown,
  base: parser_pb.Notebook,
  heads: string[],
  journal?: { history: RunmeOperation[]; cellIds: string[] }
): RequestEvidence {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1)
    return { source: 'unresolved' }
  if ('text' in value && typeof value.text === 'string' && value.text.trim())
    return { source: 'caller-supplied', text: value.text }
  if ('cellId' in value && typeof value.cellId === 'string' && value.cellId) {
    const matches = base.cells.filter((cell) => cell.refId === value.cellId)
    const cell = matches[0]
    if (
      matches.length === 1 &&
      cell.kind === parser_pb.CellKind.MARKUP &&
      (!cell.languageId || cell.languageId === 'markdown') &&
      cell.value.trim()
    )
      return {
        source: 'notebook-cell',
        cellId: cell.refId,
        heads,
        text: cell.value,
      }
  }
  if (
    'commentOpId' in value &&
    typeof value.commentOpId === 'string' &&
    journal
  ) {
    const past = ancestorClosure(journal.history, heads)
    const committed = committedOperationIds(past)
    const comment = (id: string) => {
      const op = past.find(
        (op) =>
          op.op_id === id && op.kind === 'comment.record' && committed.has(id)
      )
      const record = op && serializedRecord(op)
      return record?.record_type === 'runme.comment' ? record : undefined
    }
    const record = comment(value.commentOpId)
    const root = record && comment(record.thread_id)
    if (
      !record ||
      !root ||
      record.assessment ||
      root.assessment ||
      record.blind_observation ||
      root.blind_observation ||
      record.author.kind !== 'human' ||
      !record.author.displayName?.trim() ||
      record.author.source !== 'google-drive' ||
      typeof record.author.authenticatedPrincipal !== 'string' ||
      !record.author.authenticatedPrincipal.trim() ||
      !record.body.value.trim()
    )
      return { source: 'unresolved' }
    const anchors = record.anchors ?? root.anchors ?? []
    const anchored = anchors.flatMap((a) =>
      a.kind === 'cell' ? [a.cell_id] : []
    )
    const scope = (record.comparison ?? root.comparison)?.cell_ids
    const ids = [...new Set(anchored.length ? anchored : scope)]
    const id = ids[0]
    if (
      ids.length === 1 &&
      (!scope || scope.includes(id)) &&
      journal.cellIds.includes(id) &&
      base.cells.some((c) => c.refId === id)
    )
      return {
        source: 'notebook-comment',
        commentOpId: record.op_id,
        threadId: record.thread_id,
        cellId: id,
        heads,
        text: record.body.value,
        recordedAuthor: normalizeAttribution(record.author, true),
      }
  }
  return { source: 'unresolved' }
}
