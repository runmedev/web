import { materializedLogToNotebook } from '../operationLog/notebook'
import { hasPageChange, proposalPages } from './pageContext'
import { materializeOperationLog } from '../operationLog/materialize'
import type {
  CellCreatePayload,
  CellUpdatePayload,
  RunmeOperation,
} from '../operationLog/types'
import { ancestorClosure, snapshotHeads } from '../operationLog/versions'
import { exampleJson } from './model'
import { normalizePreparedExample, replayContent } from './payloads'
import type { ContentOperation } from './payloads'
import { contentRecords } from './recordInput'

export interface OriginalEditBinding {
  includePageContext?: boolean
  operationId: string
  cellId: string
}

export function unsupported(reason: string) {
  return { status: 'unsupported' as const, reason }
}

/** Isolate a single observable write, including earlier causal siblings in
 * the same suggestion. A transaction member has no independent visible write. */
export function originalEdit(
  operations: RunmeOperation[],
  source: { driveFileId: string },
  binding: OriginalEditBinding
) {
  const op = operations.find((op) => op.op_id === binding.operationId)
  if (!op) return unsupported('Original operation not found in source journal')
  const assignment = binding.includePageContext === true && op.kind === 'cell.set_page'
  if (!assignment && op.kind !== 'cell.create' && op.kind !== 'cell.update')
    return unsupported('Original operation is not a cell content write')
  const payload = op.payload as unknown as CellUpdatePayload
  if (!binding.cellId || payload.cell_id !== binding.cellId)
    return unsupported('Original operation targets a different cell')
  if (op.transaction_id)
    return unsupported(
      'A transaction member has no independently verified visible write boundary'
    )
  try {
    const before = ancestorClosure(operations, op.deps)
    const heads = snapshotHeads(
      before,
      before.map((entry) => entry.op_id)
    )
    const initial = materializeOperationLog(before)
    const final = materializeOperationLog([...before, op])
    if (initial.unknownOperationIds.length || final.unknownOperationIds.length)
      return unsupported('Unknown operation at the causal frontier')
    const target = final.notebook.cells.find(
      (c) => c.cell_id === binding.cellId
    )
    if (!target || (!assignment && target.source_operation_id !== op.op_id))
      return unsupported(
        'Original operation is not the visible cell content producer'
      )

    const cells = (snapshot: typeof initial): CellCreatePayload[] =>
      snapshot.notebook.cells.map((cell) => ({
        cell_id: cell.cell_id,
        position: cell.position,
        cell,
      }))
    const edit = {
      kind: op.kind,
      payload: op.payload,
    } as unknown as ContentOperation
    const baseCells = cells(initial)
    const edits = assignment ? [] : [edit]
    const proposed = replayContent(baseCells, edits)
    const expected = replayContent(cells(final), [])
    // Compare the complete ordered, content-only snapshots using original IDs.
    if (exampleJson(proposed) !== exampleJson(expected))
      return unsupported(
        'Original write does not reproduce the visible notebook'
      )
    const pageContext = binding.includePageContext === true ? proposalPages(materializedLogToNotebook(initial),
      materializedLogToNotebook(final),baseCells.map(c=>c.cell_id),proposed.map(c=>c.cell_id),binding.cellId) : undefined
    if (!hasPageChange(pageContext) && exampleJson(proposed) === exampleJson(replayContent(baseCells, [])))
      return unsupported('Original operation has no visible content change')
    return {
      status: 'prepared' as const,
      ...(pageContext && {pageContext}),
      ...contentRecords(
        normalizePreparedExample({ initial: baseCells, operations: edits })
      ),
      provenance: {
        scope: 'single-operation' as const,
        source,
        operationId: op.op_id,
        cellId: binding.cellId,
        kind: op.kind,
        beforeHeads: heads,
        suggestionId: op.suggestion_id ?? null,
      },
    }
  } catch (error) {
    return unsupported(
      error instanceof Error
        ? error.message
        : 'Cannot prove historical write boundary'
    )
  }
}
