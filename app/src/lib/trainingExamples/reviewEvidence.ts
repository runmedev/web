import { type Attribution, serializedRecord } from '../operationLog/records'
import {
  isSuggestibleOperation,
  suggestionId,
} from '../operationLog/suggestions'
import type {
  RunmeOperation,
  SuggestionReviewPayload,
} from '../operationLog/types'
import type { TrainingExample } from './model'

type Reviewer = 'authenticated-human' | 'agent' | 'service-account' | 'unknown'
export interface ReviewEvidence {
  recordId: string
  reviewer: Reviewer
  scope: 'cell' | 'suggestion'
  decision: 'accept' | 'undo' | 'reject'
}

export function reviewer(author?: Attribution): Reviewer {
  if (author?.kind === 'agent' || author?.kind === 'service-account')
    return author.kind
  if (
    author?.kind === 'human' &&
    author.source === 'google-drive' &&
    typeof author.authenticatedPrincipal === 'string' &&
    author.authenticatedPrincipal.trim()
  )
    return 'authenticated-human'
  return 'unknown'
}

/** Direct cell assessments supply labels. A review of the exact authored group
 * is related evidence and never supplies a replacement per-cell label. */
export function ordinaryReviewIndex(ordered: RunmeOperation[]) {
  const cells = new Map<string, ReviewEvidence>()
  const groups = new Map<string, Set<string>>()
  const reviews = new Map<string, ReviewEvidence[]>()
  for (const op of ordered) {
    if (isSuggestibleOperation(op)) {
      const id = suggestionId(op)
      if (!groups.has(id)) groups.set(id, new Set())
      groups.get(id)!.add(op.op_id)
    } else if (op.kind === 'comment.record') {
      const record = serializedRecord(op)
      if (
        record.record_type === 'runme.comment' &&
        record.assessment?.kind === 'cell'
      )
        cells.set(op.op_id, {
          recordId: op.op_id,
          reviewer: reviewer(record.author),
          scope: 'cell',
          decision: record.assessment.decision,
        })
    }
  }
  for (const op of ordered) {
    if (op.kind !== 'suggestion.review') continue
    const payload = op.payload as unknown as SuggestionReviewPayload
    const group = groups.get(payload.suggestion_id)
    const ids = payload.operation_ids
    if (
      !group ||
      !Array.isArray(ids) ||
      ids.length !== group.size ||
      new Set(ids).size !== group.size ||
      !ids.every((id) => group.has(id)) ||
      !['accept', 'reject'].includes(payload.decision)
    )
      continue
    const evidence: ReviewEvidence = {
      recordId: op.op_id,
      reviewer: reviewer(payload.author),
      scope: 'suggestion',
      decision: payload.decision,
    }
    const list = reviews.get(payload.suggestion_id) ?? []
    list.push(evidence)
    reviews.set(payload.suggestion_id, list)
  }
  return (
    provenance: TrainingExample['provenance'],
    end: RunmeOperation[],
    base: Set<string>
  ) => {
    const direct =
      provenance.labelSource === 'cell-decision'
        ? provenance.recordIds.flatMap((id) => cells.get(id) ?? [])
        : []
    if (!reviews.size) return direct
    const delta = end.filter(
      (op) => !base.has(op.op_id) && isSuggestibleOperation(op)
    )
    if (!delta.length) return direct
    const id = suggestionId(delta[0])
    if (
      delta.length !== groups.get(id)?.size ||
      !delta.every((op) => suggestionId(op) === id) ||
      !delta.some((op) =>
        provenance.cellIds.includes((op.payload as { cell_id: string }).cell_id)
      )
    )
      return direct
    return [...direct, ...(reviews.get(id) ?? [])]
  }
}
