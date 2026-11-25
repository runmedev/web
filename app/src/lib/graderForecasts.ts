import md5 from 'md5'
import type { CommittedProposal } from './operationLog/editorJournal'
import { revisionKey } from './operationLog/revisions'
import type LocalNotebooks from '../storage/local'
import { sha256Text } from './markdown/renderedMarkdownProjection'
import { parseOperationLog } from './operationLog/codec'
import {
  type ComparisonSelection,
  previewComparison,
} from './operationLog/comparisons'
import { operationObserves } from './operationLog/executionRecovery'
import { causalHeads, createRunmeOperation } from './operationLog/mutations'
import { committedOperationIds } from './operationLog/order'
import {
  type Attribution,
  type VersionRef,
  serializedRecord,
} from './operationLog/records'
import type {
  JsonValue,
  RunmeOperation,
  SuggestionReviewPayload,
} from './operationLog/types'
import {
  ancestorClosure,
  completeSuggestionBinding,
  resolveVersion,
} from './operationLog/versions'
import { reviewer } from './trainingExamples/reviewEvidence'

export type ForecastAnswer = {
  body: string
  input: string
  instructions: string
  requestedModel: string
  choiceOrder: 'accept-first' | 'reject-first'
  model: string
  accepted: boolean
  acceptProbability?: number
  requestId: string | null
}
export type ForecastObserver = (
  answer: ForecastAnswer
) => Promise<{ forecastId: string; responseSha256: string } | undefined>

interface Forecast {
  origin?: 'graded-update'
  notebookId: string
  start: string
  end: string
  startNamed: boolean
  endNamed: boolean
  baseHeads: string[]
  endHeads: string[]
  suggestionId: string
  operationIds: string[]
  cellIds: string[]
  scope: 'cell' | 'suggestion'
  inputSha256: string
  rubricSha256: string
  providerRequestSha256: string
  responseSha256: string
  providerRequestIdSha256?: string
  requestedModel: string
  model: string
  choiceOrder: string
  accepted: boolean
  acceptProbability?: number
}

type Store = Pick<LocalNotebooks, 'loadContent' | 'commitEditorOperations'>
type Journal = ReturnType<typeof parseOperationLog>
const refId = (ref: VersionRef) =>
  ref.kind === 'revision' ? ref.revision_id : ref.op_id
const sameSet = (left: string[], right: string[]) =>
  left.length === right.length &&
  new Set(left).size === left.length &&
  left.every((id) => right.includes(id))

// A deterministic actor owns a single append. If another tab wins, retain its original answer.
async function appendOnce(
  store: Store,
  uri: string,
  journal: Journal,
  kind: string,
  key: string,
  payload: JsonValue
) {
  const actorId = kind + ':' + key
  const id = actorId + ':1'
  if (journal.operations.some((op) => op.op_id === id && op.kind === kind))
    return id
  const committed = committedOperationIds(journal.operations)
  const history = journal.operations.filter((op) => committed.has(op.op_id))
  const operation = createRunmeOperation({
    actorId,
    actorSequence: 1,
    kind,
    payload,
    dependencies: causalHeads(history),
    knownOperations: history,
  })
  try {
    await store.commitEditorOperations(uri, journal.header.notebook_id, [
      operation,
    ])
  } catch (error) {
    const fresh = parseOperationLog(await store.loadContent(uri))
    if (
      fresh.header.notebook_id !== journal.header.notebook_id ||
      !fresh.operations.some((op) => op.op_id === id && op.kind === kind)
    )
      throw error
  }
  return id
}

function forecastRange(journal: Journal, selection: ComparisonSelection | CommittedProposal) {
  const history = journal.operations
  if ('endOpId' in selection) {
    if (journal.header.notebook_id !== selection.notebookId) throw new Error('Notebook identity changed')
    const base = ancestorClosure(history, selection.baseHeads)
    const head = resolveVersion(history,{kind:'operation',op_id:selection.endOpId})
    const baseKey = revisionKey(base,base.map(op => op.op_id))
    return {base,head,startId:baseKey === '[]' ? 'empty' : 'revision:' + md5(baseKey),
      endId:selection.endOpId,startNamed:false,endNamed:false}
  }
  const {start,end} = previewComparison(history,selection)
  const snapshot = (r: typeof start) => {
    if (r.version) return resolveVersion(history,r.version)
    const ids = new Set(r.operationIds)
    return history.filter(op => ids.has(op.op_id))
  }
  return {base:snapshot(start),head:snapshot(end),startId:start.id,endId:end.id,
    startNamed:start.version?.kind === 'revision',endNamed:end.version?.kind === 'revision'}
}

export function observeForecast(
  store: Store,
  uri: string,
  selection: ComparisonSelection | CommittedProposal,
  cellId?: string
): ForecastObserver {
  return async (answer) => {
    const journal = parseOperationLog(await store.loadContent(uri))
    const {base,head,startId,endId,startNamed,endNamed} = forecastRange(journal,selection)
    const binding = completeSuggestionBinding(journal.operations, base, head, {
      allowLegacySingleton: true,
      includePageContext: true,
    })
    if ('endOpId' in selection && binding.suggestionId !== selection.suggestionId) return
    if (cellId && !binding.cellIds.includes(cellId)) return
    const scope = cellId ? 'cell' : 'suggestion'
    const cellIds = cellId ? [cellId] : binding.cellIds.sort()
    const providerRequestSha256 = await sha256Text(answer.body)
    const identity = {
      notebookId: journal.header.notebook_id,
      start: startId,
      end: endId,
      startNamed,
      endNamed,
      baseHeads: causalHeads(base),
      endHeads: causalHeads(head),
      scope,
      cellIds,
      suggestionId: binding.suggestionId,
      operationIds: binding.operationIds.sort(),
      providerRequestSha256,
    }
    const key = await sha256Text(JSON.stringify(identity))
    // Without a provider ID, two answers cannot establish they are the same invocation.
    const responseSha256 = await sha256Text(
      JSON.stringify([
        answer.requestId ?? crypto.randomUUID(),
        answer.model,
        answer.accepted,
        answer.acceptProbability ?? null,
      ])
    )
    const payload = {
      ...identity,
      ...('endOpId' in selection && {origin:'graded-update'}),
      responseSha256,
      inputSha256: await sha256Text(answer.input),
      rubricSha256: await sha256Text(answer.instructions),
      requestedModel: answer.requestedModel,
      model: answer.model,
      choiceOrder: answer.choiceOrder,
      accepted: answer.accepted,
      ...(answer.acceptProbability !== undefined && {
        acceptProbability: answer.acceptProbability,
      }),
      ...(answer.requestId && {
        providerRequestIdSha256: await sha256Text(answer.requestId),
      }),
    }
    const forecastId = await appendOnce(
      store,
      uri,
      journal,
      'grader.forecast',
      key,
      payload
    )
    return { forecastId, responseSha256 }
  }
}

export async function recordForecastDisplay(
  store: Store,
  uri: string,
  forecastId: string,
  responseSha256: string
) {
  const journal = parseOperationLog(await store.loadContent(uri))
  if (
    !journal.operations.some(
      (op) => op.op_id === forecastId && op.kind === 'grader.forecast'
    )
  )
    return
  await appendOnce(
    store,
    uri,
    journal,
    'grader.display',
    await sha256Text(JSON.stringify([forecastId, responseSha256])),
    { forecastId, responseSha256 }
  )
}

interface Decision {
  op: RunmeOperation
  author?: Attribution
  scope: 'cell' | 'suggestion' | 'document'
  cellIds?: string[]
  memberIds?: string[]
  suggestionId?: string
  versions?: [string, string]
  outcome: string
  blind?: boolean
  displayed?: boolean
}

function reviewOf(op: RunmeOperation): Decision | undefined {
  if (op.kind === 'suggestion.review') {
    const p = op.payload as unknown as SuggestionReviewPayload
    if (
      !Array.isArray(p.operation_ids) ||
      !['accept', 'reject'].includes(p.decision)
    )
      return
    return {
      op,
      author: p.author,
      scope: 'suggestion',
      memberIds: p.operation_ids,
      suggestionId: p.suggestion_id,
      outcome: p.decision,
      displayed: p.grader_exposure === 'displayed',
    }
  }
  if (op.kind !== 'comment.record') return
  const r = serializedRecord(op)
  if (r.record_type !== 'runme.comment' || !r.comparison)
    return
  const common = {
    op,
    author: r.author,
    versions: [refId(r.comparison.start), refId(r.comparison.end)] as [
      string,
      string,
    ],
  }
  const marker = r.cell_revision_request
  if (marker) {
    const version = marker.change === 'deleted' ? r.comparison.start : r.comparison.end
    if (marker.version !== 1 || !['inserted','modified','deleted'].includes(marker.change) ||
        typeof marker.prediction_displayed !== 'boolean' || reviewer(r.author) !== 'authenticated-human' ||
        !sameSet(r.comparison.cell_ids ?? [], [marker.cell_id]) ||
        !r.anchors?.some(a => a.kind === 'cell' && a.surface === 'source' &&
          a.cell_id === marker.cell_id && refId(a.version) === refId(version))) return
    return { ...common, scope: 'cell', cellIds: [marker.cell_id], outcome: 'request_changes',
      displayed: marker.prediction_displayed }
  }
  const a = r.assessment
  if (!a) return
  if (a.kind === 'cell')
    return {
      ...common,
      scope: 'cell',
      cellIds: [a.cell_id],
      outcome: a.decision,
    }
  if (!a.reviewMode)
    return {
      ...common,
      scope: r.comparison.cell_ids?.length ? 'suggestion' : 'document',
      cellIds: r.comparison.cell_ids,
      outcome: a.outcome,
    }
  if (r.blind_review?.version !== 1) return
  return {
    ...common,
    scope: r.blind_review.scope,
    cellIds: r.comparison.cell_ids,
    outcome: a.outcome,
    blind: true,
    ...(a.reviewMode === 'blind-suggestion' && {
      memberIds: a.operation_ids,
      suggestionId: a.suggestion_id,
    }),
  }
}

/** Read-only projection. Owner identity is independently supplied by the study operator. */
export function listForecasts(journal: Journal, ownerPrincipal?: string) {
  const committed = committedOperationIds(journal.operations)
  const ops = journal.operations.filter((op) => committed.has(op.op_id))
  const byId = new Map(ops.map((op) => [op.op_id, op]))
  const decisions = ops.map(reviewOf).filter((d): d is Decision => !!d)
  const forecasts = ops.filter((op) => op.kind === 'grader.forecast')
  const displays = ops.filter((op) => op.kind === 'grader.display')
  return forecasts.flatMap((op) => {
    const f = op.payload as unknown as Forecast
    if (
      f.notebookId !== journal.header.notebook_id ||
      !Array.isArray(f.cellIds) ||
      !Array.isArray(f.operationIds)
    )
      return []
    const relevantDisplays = displays.filter((display) => {
      const id = (display.payload as { forecastId: string }).forecastId
      const prior = byId.get(id)
      if (
        prior?.kind !== 'grader.forecast' ||
        !operationObserves(display, id, byId)
      )
        return false
      const other = prior.payload as unknown as Forecast
      return (
        other.suggestionId === f.suggestionId &&
        Array.isArray(other.cellIds) &&
        other.cellIds.some((id) => f.cellIds.includes(id))
      )
    })
    const exactDisplay = (show: RunmeOperation) => {
      const display = show.payload as {
        forecastId: string
        responseSha256?: string
      }
      return (
        display.forecastId === op.op_id &&
        !!display.responseSha256 &&
        display.responseSha256 === f.responseSha256
      )
    }
    const reviews = decisions.map((d) => {
      // The picker freezes anonymous operation snapshots to a checkpoint at review time.
      // Named selections require the original checkpoint ID even when two names alias identical content.
      const matchesVersion = (
        id: string,
        expected: string,
        named: boolean,
        heads: string[]
      ) => {
        if (id === expected) return true
        const checkpoint = byId.get(id)
        if (named || checkpoint?.kind !== 'revision.checkpoint') return false
        const snapshotHeads = (checkpoint.payload as {snapshot_heads:string[]}).snapshot_heads
        if (sameSet(snapshotHeads,heads)) return true
        if (f.origin !== 'graded-update') return false
        // A reviewer can name the submitted pair after receipt creation. Ignore only
        // annotations that cannot change notebook state; retain every actual edit ID.
        const stateIds = (frontier:string[]) => ancestorClosure(ops,frontier)
          .filter(o => !['revision.checkpoint','revision.label','grader.forecast','grader.display','comment.record'].includes(o.kind))
          .map(o => o.op_id)
        return sameSet(stateIds(snapshotHeads),stateIds(heads))
      }
      const versionsMatch =
        !d.versions ||
        (matchesVersion(d.versions[0], f.start, f.startNamed, f.baseHeads) &&
          matchesVersion(d.versions[1], f.end, f.endNamed, f.endHeads))
      const scopeMatch =
        d.scope === f.scope &&
        (!d.cellIds || sameSet(d.cellIds, f.cellIds)) &&
        (!d.memberIds ||
          (d.suggestionId === f.suggestionId &&
            sameSet(d.memberIds, f.operationIds)))
      const match = !versionsMatch
        ? 'wrong-versions'
        : scopeMatch
          ? 'exact'
          : 'wrong-scope'
      const order = operationObserves(d.op, op.op_id, byId)
        ? 'later'
        : operationObserves(op, d.op.op_id, byId)
          ? 'prior'
          : 'concurrent'
      const attribution = reviewer(d.author)
      const principal =
        attribution === 'authenticated-human'
          ? d.author?.authenticatedPrincipal
          : undefined
      const precedingDisplays = relevantDisplays.filter((show) =>
        operationObserves(d.op, show.op_id, byId)
      )
      const concurrentDisplay = relevantDisplays.some(
        (show) =>
          !operationObserves(show, d.op.op_id, byId) &&
          !operationObserves(d.op, show.op_id, byId)
      )
      const exposure = precedingDisplays.some(exactDisplay)
        ? 'displayed'
        : precedingDisplays.length || d.displayed
          ? 'related-displayed'
          : d.blind && !concurrentDisplay
            ? 'blind'
            : 'unknown'
      return {
        recordId: d.op.op_id,
        kind: d.op.kind,
        mode: d.blind ? 'blind-review' : 'ordinary',
        match,
        order,
        reviewer: attribution,
        principal,
        owner:
          principal && ownerPrincipal ? principal === ownerPrincipal : null,
        exposure,
        outcome: d.outcome,
      }
    })
    const exactOwner = reviews.filter(
      (r) => r.match === 'exact' && r.owner === true
    )
    const earlierReview = exactOwner.some((r) => r.order !== 'later')
    const subsequent = exactOwner.filter((r) => r.order === 'later')
    const first = subsequent.filter(
      (r) =>
        !subsequent.some((other) =>
          operationObserves(byId.get(r.recordId)!, other.recordId, byId)
        )
    )
    const prospectiveStatus = earlierReview
      ? 'prior-or-concurrent-owner-review'
      : first.length > 1
        ? 'ambiguous-owner-review'
        : first.length === 1
          ? first[0].exposure
          : 'pending'
    return [
      {
        ...f,
        recordId: op.op_id,
        prospectiveStatus,
        displayRecorded: relevantDisplays.some(exactDisplay),
        relatedDisplayRecorded: relevantDisplays.some(
          (show) => !exactDisplay(show)
        ),
        status: reviews.some(
          (r) => r.match === 'exact' && r.order === 'later' && r.owner === true
        )
          ? 'reviewed-by-owner'
          : 'pending',
        reviews,
      },
    ]
  })
}
