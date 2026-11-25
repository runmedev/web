import { parser_pb } from '../runme/client'
import { sha256Text } from './markdown/renderedMarkdownProjection'
import { previewComparison } from './operationLog/comparisons'
import type { ComparisonContext } from './operationLog/records'
import type { RunmeOperation } from './operationLog/types'
import {
  completeSuggestionBinding,
  resolveVersion,
} from './operationLog/versions'
import { editDecisionInput } from './suggestionGrader'
import { compressSnapshots } from './trainingExamples/model'
import { hasPageChange, proposalPages } from './trainingExamples/pageContext'
import {
  normalizePreparedExample,
  planContentExample,
} from './trainingExamples/payloads'

export interface WholeSuggestionSelection {
  target: { uri: string }
  comparison: ComparisonContext
  requestText?: string
  includePageContext?: boolean
}

/** Resolve everything from a single journal read. Only the wire input is
 * passed to Decisions. The binding and digest stay local to the audit. */
export async function prepareWholeSuggestion(
  history: RunmeOperation[],
  args: WholeSuggestionSelection
) {
  const { start, end, cell_ids } = args.comparison
  const base = resolveVersion(history, start)
  const head = resolveVersion(history, end)
  const binding = completeSuggestionBinding(history, base, head, {
    allowLegacySingleton: true,
    includePageContext: args.includePageContext === true,
  })
  if (
    cell_ids &&
    (cell_ids.length !== binding.cellIds.length ||
      !binding.cellIds.every((id) => cell_ids.includes(id)))
  )
    throw new Error('Whole grading requires every cell in the suggestion.')
  const baseIds = new Set(base.map((op) => op.op_id))
  const members = new Set(binding.operationIds)
  const transactions = new Set(
    head
      .filter((op) => members.has(op.op_id))
      .map((op) => op.transaction_id)
      .filter(Boolean)
  )
  for (const op of head) {
    if (
      baseIds.has(op.op_id) ||
      members.has(op.op_id) ||
      op.kind === 'revision.checkpoint' ||
      op.kind === 'grader.forecast' || op.kind === 'grader.display' ||
      op.kind === 'revision.label'
    )
      continue
    if (
      op.kind === 'transaction.commit' &&
      transactions.has(
        (op.payload as { transaction_id: string }).transaction_id
      )
    )
      continue
    throw new Error('Comparison contains an operation outside the suggestion.')
  }
  const { before, after, proposalRequest } = previewComparison(history, {
    start,
    end,
  })
  const cells = (doc: parser_pb.Notebook) =>
    doc.cells.map((c) => ({
      cell: c.refId,
      kind:
        c.kind === parser_pb.CellKind.MARKUP
          ? ('markup' as const)
          : ('code' as const),
      language: c.languageId,
      value: c.value,
    }))
  const initial = cells(before),
    final = cells(after)
  const input = normalizePreparedExample(
    planContentExample({
      initial,
      operations: compressSnapshots(initial, final),
    })
  )
  if (args.includePageContext === true) {
    const pages = proposalPages(
      before,
      after,
      initial.map((c) => c.cell),
      final.map((c) => c.cell)
    )
    if (pages) input.pageContext = pages
  }
  if (!input.operations.length && !hasPageChange(input.pageContext))
    throw new Error('No prediction: no representable changes')
  const text =
    args.requestText ??
    (proposalRequest && proposalRequest.source !== 'unresolved'
      ? proposalRequest.text
      : undefined)
  const wireInput = editDecisionInput(input, text)
  return {
    target: { uri: args.target.uri },
    start,
    end,
    ...binding,
    input: wireInput,
    contentSha256: await sha256Text(wireInput),
  }
}
