import md5 from 'md5'
import { ordinaryReviewIndex } from './reviewEvidence'

import { materializedLogToNotebook } from '../operationLog/notebook'
import { proposalPages, hasPageChange } from './pageContext'
import { materializeOperationLog } from '../operationLog/materialize'
import { committedOperationIds, orderOperationSet } from '../operationLog/order'
import {
  type CommentRecord,
  type VersionRef,
  serializedRecord,
} from '../operationLog/records'
import {
  buildNotebookRevisions,
  notebookRevisionForVersion,
  revisionFollows,
  revisionKey,
} from '../operationLog/revisions'
import type { RunmeOperation } from '../operationLog/types'
import { resolveVersion } from '../operationLog/versions'
import {
  EXAMPLE_RULE_VERSION,
  type ExampleCell,
  type ExampleEdit,
  type ExampleSource,
  type ExtractedExamples,
  type LabelSource,
  type TrainingExample,
  applyExampleEdits,
  exampleJson,
  exampleSnapshot,
} from './model'
import { planContentExample } from './payloads'
import { contentRecords } from './recordInput'

interface Candidate {
  cellId: string
  start?: VersionRef
  end: VersionRef
  accepted: boolean
  labelSource: LabelSource
  reviewer?: CommentRecord['author']
  recordIds: string[]
}

/** Express a scoped transition using only operations on its labeled cell.
 * A generic reorder diff may instead move neighboring, unassessed cells.
 */
function cellEdits(
  before: ExampleCell[],
  after: ExampleCell[],
  cellId: string
): ExampleEdit[] {
  const previous = before.find((c) => c.cell === cellId)
  const next = after.find((c) => c.cell === cellId)
  const position = after.findIndex((c) => c.cell === cellId)
  const anchor = position > 0 ? after[position - 1].cell : null
  const edits: ExampleEdit[] = []
  const content = (c: ExampleCell) => ({
    kind: c.kind,
    language: c.language,
    value: c.value,
  })
  if (previous && !next) edits.push({ kind: 'delete', cell: cellId })
  else if (!previous && next)
    edits.push({
      kind: 'insert',
      cell: cellId,
      after: anchor,
      content: content(next),
    })
  else if (previous && next) {
    if (before.findIndex((c) => c.cell === cellId) !== position)
      edits.push({ kind: 'move', cell: cellId, after: anchor })
    if (exampleJson(content(previous)) !== exampleJson(content(next)))
      edits.push({ kind: 'update', cell: cellId, content: content(next) })
  }
  if (exampleJson(applyExampleEdits(before, edits)) !== exampleJson(after))
    throw new Error('Scoped cell replay mismatch')
  return edits
}

/** Read explicit evidence and infer labels for cell versions. Causal ancestry,
 * not JSONL order or wall-clock time, chooses the preceding named baseline.
 */
export function extractExamples(
  operations: RunmeOperation[],
  notebookId: string,
  options: { includeReviewEvidence?: boolean; includePageContext?: boolean; syntheticReverse?: boolean; sources?: LabelSource[] } = {}
): ExtractedExamples {
  const issues: ExtractedExamples['issues'] = []
  const examples: TrainingExample[] = []
  const source: ExampleSource = notebookId.startsWith('local://')
    ? { localUri: notebookId }
    : { driveFileId: notebookId }
  const committed = committedOperationIds(operations)
  const history = orderOperationSet(operations)
  // The editor can recover partial history, but a dataset must never silently
  // train on that recovery. Leave the source untouched and require a full log.
  if (
    history.pending.length ||
    history.ordered.some((op) => !committed.has(op.op_id))
  )
    throw new Error(
      'Cannot extract examples from incomplete history or transactions'
    )
  if (materializeOperationLog(operations).unknownOperationIds.length)
    throw new Error('Cannot extract examples from unsupported history')
  const ordered = history.ordered.filter((op) => committed.has(op.op_id))
  const reviewIndex = options.includeReviewEvidence ? ordinaryReviewIndex(ordered) : undefined
  const groups = new Map<
    string,
    ReturnType<typeof buildNotebookRevisions>[number]
  >()
  for (const revision of buildNotebookRevisions(ordered)
    .filter((r) => r.name?.trim() && r.version && !/^Review forecast [0-9a-f]{64} [0-9a-f]{64}$/.test(r.name))
    .sort((a, b) => a.id.localeCompare(b.id))) {
    const key = revisionKey(ordered, revision.operationIds)
    if (!groups.has(key)) groups.set(key, revision)
  }
  const named = [...groups.values()]
  const snapshots = new Map<string, ExampleCell[]>()
  const versionOperations = new Map<string, RunmeOperation[]>()
  const resolve = (v: VersionRef) => {
    const key = exampleJson(v)
    if (!versionOperations.has(key))
      versionOperations.set(key, resolveVersion(ordered, v))
    return versionOperations.get(key)!
  }
  const snapshot = (v: VersionRef): ExampleCell[] => {
    const key = exampleJson(v)
    if (!snapshots.has(key)) snapshots.set(key, exampleSnapshot(ordered, v))
    return snapshots.get(key)!
  }
  const predecessors = (end: VersionRef) => {
    const target = notebookRevisionForVersion(ordered, end)
    const earlier = named.filter((r) => revisionFollows(r, target))
    return earlier.filter(
      (r) => !earlier.some((other) => revisionFollows(r, other))
    )
  }
  // Content, position and visibility are independent CRDT registers. A last
  // operation ID alone conflates concurrent content edits followed by the same
  // move. Track each register's winning mutation, excluding unrelated cells.
  const cellVersion = (v: VersionRef, cellId: string) => {
    const registers: Record<string, string> = {}
    for (const op of resolve(v)) {
      const payload = op.payload as { cell_id?: string; position?: unknown }
      if (payload.cell_id !== cellId) continue
      if (options.includePageContext === true && op.kind === 'cell.set_page') registers.page = op.op_id
      if (op.kind === 'cell.create' || op.kind === 'cell.update')
        registers.content = op.op_id
      if (
        op.kind === 'cell.create' ||
        op.kind === 'cell.move' ||
        (op.kind === 'cell.restore' && payload.position)
      )
        registers.position = op.op_id
      if (['cell.create', 'cell.delete', 'cell.restore'].includes(op.kind))
        registers.visibility = op.op_id
    }
    return exampleJson(registers)
  }
  const evidence = new Map<string, Candidate[]>()
  const add = (candidate: Candidate) => {
    const key = exampleJson([
      candidate.cellId,
      cellVersion(candidate.end, candidate.cellId),
    ])
    evidence.set(key, [...(evidence.get(key) ?? []), candidate])
  }
  for (const revision of named) {
    const end = revision.version!
    const prior = predecessors(end)
    // Include deletions, which have no cell in the end snapshot.
    const ids = new Set(snapshot(end).map((c) => c.cell))
    for (const start of prior)
      for (const cell of snapshot(start.version!)) ids.add(cell.cell)
    for (const cellId of ids)
      add({
        cellId,
        end,
        accepted: true,
        labelSource: 'named-revision',
        recordIds: [revision.id],
      })
  }
  const blindVersions = new Set<string>()
  const blind = new Map<string, Candidate[]>()
  const roots = new Map<string, CommentRecord>()
  for (const op of ordered) {
    if (op.kind !== 'comment.record') continue
    const record = serializedRecord(op) as CommentRecord
    if (!record.parent_comment_id) roots.set(record.thread_id, record)
    const root = roots.get(record.thread_id)
    const comparison = record.comparison ?? root?.comparison
    if (record.blind_observation || root?.blind_observation) continue
    if (
      record.assessment?.kind === 'scope' &&
      record.assessment.reviewMode === 'blind' &&
      comparison?.cell_ids?.length === 1
    ) {
      const cellId = comparison.cell_ids[0]
      blindVersions.add(
        exampleJson([cellId, cellVersion(comparison.end, cellId)])
      )
      const key = exampleJson([
        comparison.start,
        comparison.end,
        cellId,
        record.author.authenticatedPrincipal,
      ])
      const group = blind.get(key) ?? []
      group.push({
        cellId,
        start: comparison.start,
        end: comparison.end,
        accepted: record.assessment.outcome === 'good_enough',
        labelSource: 'blind-cell-verdict',
        reviewer: record.author,
        recordIds: [record.op_id],
      })
      blind.set(key, group)
    } else if (record.assessment?.kind === 'cell' && comparison) {
      add({
        cellId: record.assessment.cell_id,
        start: comparison.start,
        end: comparison.end,
        accepted: record.assessment.decision === 'accept',
        labelSource: 'cell-decision',
        recordIds: [record.op_id],
      })
    } else if (!record.assessment && record.body.value.trim()) {
      for (const anchor of record.anchors ?? root?.anchors ?? []) {
        if (anchor.kind !== 'cell') continue
        add({
          cellId: anchor.cell_id,
          end: anchor.version,
          accepted: false,
          labelSource: 'comment',
          recordIds: [record.op_id],
        })
      }
    }
  }
  const priority: Record<LabelSource, number> = {
    'blind-cell-verdict': 3,
    'cell-decision': 3,
    'named-revision': 2,
    comment: 1,
    'synthetic-reverse': 0,
  }
  const groupsToExtract: Candidate[][] = []
  for (const [version, candidates] of evidence) {
    const rank = Math.max(...candidates.map((c) => priority[c.labelSource]))
    if (rank < priority['cell-decision'] && blindVersions.has(version)) continue
    const selected = candidates.filter((c) => priority[c.labelSource] === rank)
    if (options.sources && !options.sources.includes(selected[0].labelSource))
      continue
    // Explicit assessments label the reviewed pair. Two reviews of the same
    // final cell can legitimately differ when their baselines differ.
    if (selected[0].labelSource === 'cell-decision') {
      const comparisons = new Map<string, Candidate[]>()
      for (const assessment of selected) {
        const key = exampleJson([assessment.start, assessment.end])
        const group = comparisons.get(key)
        if (group) group.push(assessment)
        else comparisons.set(key, [assessment])
      }
      groupsToExtract.push(...comparisons.values())
    } else {
      groupsToExtract.push(selected)
    }
  }
  if (!options.sources || options.sources.includes('blind-cell-verdict'))
    groupsToExtract.push(...blind.values())
  for (const selected of groupsToExtract) {
    if (new Set(selected.map((c) => c.accepted)).size > 1) {
      issues.push({
        recordIds: selected.flatMap((c) => c.recordIds),
        reason: 'Conflicting explicit labels for one cell version; deferred',
      })
      continue
    }
    // The same cell version can occur in many named snapshots. Consider its
    // earliest causal occurrence first, avoiding duplicate positives.
    selected.sort((a, b) => {
      const av = notebookRevisionForVersion(ordered, a.end),
        bv = notebookRevisionForVersion(ordered, b.end)
      if (revisionFollows(av, bv)) return -1
      if (revisionFollows(bv, av)) return 1
      return exampleJson(a.end).localeCompare(exampleJson(b.end))
    })
    for (const candidate of selected) {
      const nearest = candidate.start ? [] : predecessors(candidate.end)
      if (nearest.length > 1) {
        issues.push({
          recordIds: candidate.recordIds,
          reason:
            'Multiple incomparable named predecessors; cell example deferred',
        })
        break
      }
      const start = candidate.start ?? nearest[0]?.version ?? null
      const before = start ? snapshot(start) : []
      const endCells = snapshot(candidate.end)
      const targetCell = endCells.find((c) => c.cell === candidate.cellId)
      // Change only the assessed cell. Unselected cells stay at the baseline.
      const after = before.filter((c) => c.cell !== candidate.cellId)
      if (targetCell) {
        const endIndex = endCells.indexOf(targetCell)
        const predecessor = endCells
          .slice(0, endIndex)
          .reverse()
          .find((c) => after.some((b) => b.cell === c.cell))
        const at = predecessor
          ? after.findIndex((c) => c.cell === predecessor.cell) + 1
          : 0
        after.splice(at, 0, targetCell)
      }
      // Pure content updates must not move the cell because an unrelated cell
      // was reordered. Preserve its baseline position unless this cell moved.
      const previous = before.findIndex((c) => c.cell === candidate.cellId)
      const baseIds = new Set(start ? resolve(start).map((op) => op.op_id) : [])
      const moved = resolve(candidate.end).some(
        (op) =>
          op.kind === 'cell.move' &&
          (op.payload as { cell_id?: string }).cell_id === candidate.cellId &&
          !baseIds.has(op.op_id)
      )
      if (previous >= 0 && targetCell && !moved) {
        after.splice(
          after.findIndex((c) => c.cell === candidate.cellId),
          1
        )
        after.splice(previous, 0, targetCell)
      }
      const ids = new Map<string, string>()
      for (const cell of [...before, ...after])
        if (!ids.has(cell.cell)) ids.set(cell.cell, `cell-${ids.size + 1}`)
      const normalize = (cells: ExampleCell[]) =>
        cells.map((c) => ({ ...c, cell: ids.get(c.cell)! }))
      const initial = normalize(before),
        final = normalize(after)
      const edits = cellEdits(initial, final, ids.get(candidate.cellId)!)
      const endOps = resolve(candidate.end)
      // A transition containing feedback cannot establish an uncontaminated proposal boundary.
      const pageContext = options.includePageContext === true && endOps.every(op => baseIds.has(op.op_id) ||
        ['page.set','notebook.update','cell.create','cell.update','cell.move','cell.delete','cell.restore',
         'cell.set_page','revision.checkpoint','revision.label','grader.forecast','grader.display','transaction.commit'].includes(op.kind))
        ? proposalPages(materializedLogToNotebook(materializeOperationLog(start ? resolve(start) : [])),
            materializedLogToNotebook(materializeOperationLog(endOps)), before.map(c=>c.cell),
            after.map(c=>c.cell),candidate.cellId) : undefined
      if (!edits.length && !hasPageChange(pageContext)) continue
      const records = contentRecords(
        planContentExample({ initial, operations: edits })
      )
      const provenance: TrainingExample['provenance'] = {
        source,
        labelSource: candidate.labelSource,
        ...(candidate.reviewer ? { reviewer: candidate.reviewer } : {}),
        recordIds: [...new Set(selected.flatMap((c) => c.recordIds))].sort(),
        cellIds: [candidate.cellId],
        start,
        end: candidate.end,
      }
      const id = md5(
        exampleJson([
          EXAMPLE_RULE_VERSION,
          notebookId,
          provenance,
          records,
          ...(pageContext ? [pageContext] : []),
          candidate.accepted,
        ])
      )
      examples.push({
        id,
        ...(reviewIndex && { reviewEvidence: reviewIndex(provenance, endOps, baseIds) }),
        ...records,
        ...(pageContext && {pageContext}),
        accepted: candidate.accepted,
        provenance,
      })
      // Synthetic reversal is opt-in compatibility, never an automatic label.
      if (
        edits.length > 0 && options.syntheticReverse &&
        candidate.accepted &&
        !candidate.reviewer
      ) {
        const reverse = contentRecords(
          planContentExample({
            initial: final,
            operations: cellEdits(final, initial, ids.get(candidate.cellId)!),
          })
        )
        examples.push({
          id: md5(exampleJson([id, 'reverse'])),
          ...reverse,
          accepted: false,
          provenance: {
            ...provenance,
            labelSource: 'synthetic-reverse',
            derivedFrom: id,
          },
        })
      }
      break
    }
  }
  return { examples: examples.sort((a, b) => a.id.localeCompare(b.id)), issues }
}
