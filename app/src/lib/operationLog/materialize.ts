import {
  CELL_PAGE,
  DEFAULT_PAGE,
  PAGE_PREFIX,
  pageDeletedKey,
  pageNameKey,
} from '../notebookPages'
import {
  type ExecutionFinishRecord,
  advanceExecutionFinishes,
  executionFinishError,
  executionStartError,
  operationObserves,
} from './executionRecovery'
import { committedOperationIds, orderOperationSet } from './order'
import { comparePositionIds, validatePositionId } from './positions'
import { type CommentRecord, serializedRecord } from './records'
import type {
  CellCreatePayload,
  CellIdentityPayload,
  CellMovePayload,
  CellRestorePayload,
  CellUpdatePayload,
  CommentAddPayload,
  CommentReplyPayload,
  ExecutionFinishPayload,
  ExecutionStartPayload,
  JsonValue,
  NotebookUpdatePayload,
  OperationCell,
  PositionId,
  RunmeOperation,
  SuggestionDecision,
  SuggestionReviewPayload,
  ThreadSetStatusPayload,
} from './types'
import { anchorSource } from './versions'

interface Register<T> {
  value: T
  operationId: string
}

interface CellRegisters {
  content?: Register<OperationCell>
  position?: Register<PositionId>
  visible?: Register<boolean>
  outputs?: Register<{
    outputs: JsonValue[]
    executionId?: string
    sourceOperationId?: string
    error?: string
  }>
}

export interface MaterializedCell extends OperationCell {
  cell_id: string
  position: PositionId
  source_operation_id: string
  outputs: JsonValue[]
  output_execution_id?: string
  outputs_stale: boolean
  output_error?: string
}

export interface MaterializedExecution {
  execution_id: string
  start: ExecutionStartPayload
  finish?: ExecutionFinishPayload
  start_operation_id: string
  finish_operation_id?: string
  finish_error?: string
}

export interface MaterializedComment {
  comment_id: string
  thread_id: string
  parent_comment_id?: string
  payload: CommentAddPayload | CommentReplyPayload
  operation_id: string
}

export interface MaterializedOperationLog {
  notebook: {
    frontmatter: Record<string, JsonValue>
    metadata: Record<string, JsonValue>
    cells: MaterializedCell[]
  }
  comments: MaterializedComment[]
  threadStatus: Record<string, 'open' | 'resolved'>
  suggestionReviews: Record<
    string,
    {
      decision: SuggestionDecision
      operationIds: string[]
      reviewOperationId: string
    }
  >
  executions: MaterializedExecution[]
  orderedOperationIds: string[]
  pendingOperationIds: string[]
  unknownOperationIds: string[]
}

const knownKinds = new Set([
  'transaction.commit',
  'page.set',
  'cell.set_page',
  'notebook.update',
  'cell.create',
  'cell.update',
  'cell.move',
  'cell.delete',
  'cell.restore',
  'cell.clear_outputs',
  'execution.start',
  'execution.finish',
  'comment.add',
  'comment.reply',
  'thread.set_status',
  'suggestion.review',
  'review.create',
  'review.submit',
  'review.link_thread',
  'review.cell_decision',
  'revision.label',
  'revision.checkpoint',
  'comment.record',
  'migration.v2',
])

export function materializeOperationLog(
  operations: RunmeOperation[]
): MaterializedOperationLog {
  const ordered = orderOperationSet(operations)
  const committed = committedOperationIds(operations)
  const cells = new Map<string, CellRegisters>()
  const executionStarts = new Map<
    string,
    { payload: ExecutionStartPayload; operationId: string }
  >()
  const executionFinishes = new Map<string, ExecutionFinishRecord[]>()
  // Keep concurrent starts; only a causally later start supersedes an old run.
  const activeExecutions = new Map<string, RunmeOperation[]>()
  const comments: MaterializedComment[] = []
  const historicalSources = new Map<string, string>()
  const migratedComments = new Set(
    operations
      .filter((op) => op.kind === 'migration.v2')
      .flatMap((op) => Object.keys((op.payload as any).comment_ids ?? {}))
  )
  const threadStatus = new Map<string, Register<'open' | 'resolved'>>()
  const unknownOperationIds: string[] = []
  const suggestionReviews = new Map<
    string,
    {
      decision: SuggestionDecision
      operationIds: string[]
      reviewOperationId: string
    }
  >()
  const operationById = new Map(
    ordered.ordered.map((operation) => [operation.op_id, operation])
  )
  const pageProperties = new Map<string, string | null>()
  const firstPositions = new Map<
    string,
    { opId: string; value: string | null }
  >()
  let reordered = false
  const cellPages = new Map<string, string | null>()
  let notebookState: Register<NotebookUpdatePayload> | undefined

  // Review decisions are registers: the latest causally ordered decision for
  // a suggestion wins. Rejected operations remain in the log but are omitted
  // from notebook materialization.
  for (const operation of ordered.ordered) {
    if (
      !committed.has(operation.op_id) ||
      operation.kind !== 'suggestion.review'
    ) {
      continue
    }
    const payload = operation.payload as unknown as SuggestionReviewPayload
    if (
      typeof payload.suggestion_id !== 'string' ||
      (payload.decision !== 'accept' && payload.decision !== 'reject') ||
      !Array.isArray(payload.operation_ids) ||
      payload.operation_ids.length === 0 ||
      payload.operation_ids.some(
        (operationId) => typeof operationId !== 'string'
      ) ||
      new Set(payload.operation_ids).size !== payload.operation_ids.length
    ) {
      throw new Error(`Suggestion review ${operation.op_id} is invalid`)
    }
    for (const reviewedOperationId of payload.operation_ids) {
      const reviewed = operationById.get(reviewedOperationId)
      const reviewedSuggestionId = reviewed
        ? (reviewed.suggestion_id ??
          reviewed.transaction_id ??
          `legacy:${reviewed.op_id}`)
        : undefined
      if (reviewedSuggestionId !== payload.suggestion_id) {
        throw new Error(
          `Suggestion review ${operation.op_id} targets operation ${reviewedOperationId} outside ${payload.suggestion_id}`
        )
      }
    }
    suggestionReviews.set(payload.suggestion_id, {
      decision: payload.decision,
      operationIds: payload.operation_ids,
      reviewOperationId: operation.op_id,
    })
  }
  const rejectedOperationIds = new Set(
    [...suggestionReviews.values()].flatMap((review) =>
      review.decision === 'reject' ? review.operationIds : []
    )
  )

  // Index all effective aliases before replay. A later duplicate is an observation
  // of the same run, not a new run that can supersede a genuine rerun or a clear.
  const startAliases = new Map<string, RunmeOperation[]>()
  for (const operation of ordered.ordered) {
    if (
      !committed.has(operation.op_id) ||
      rejectedOperationIds.has(operation.op_id) ||
      operation.kind !== 'execution.start'
    )
      continue
    const payload = operation.payload as unknown as ExecutionStartPayload
    const aliases = startAliases.get(payload.execution_id) ?? []
    aliases.push(operation)
    startAliases.set(payload.execution_id, aliases)
  }
  const startErrors = new Map(
    [...startAliases].map(([id, aliases]) => [id, executionStartError(aliases)])
  )

  const registersFor = (cellId: string): CellRegisters => {
    const existing = cells.get(cellId)
    if (existing) return existing
    const created: CellRegisters = {}
    cells.set(cellId, created)
    return created
  }

  /** Project all live runs together without letting actor sort order hide results. */
  const updateExecutionOutputs = (cellId: string, operationId: string) => {
    const finishes = (activeExecutions.get(cellId) ?? []).flatMap(
      (start) =>
        executionFinishes.get(
          (start.payload as unknown as ExecutionStartPayload).execution_id
        ) ?? []
    )
    const error =
      (activeExecutions.get(cellId) ?? [])
        .map((start) =>
          startErrors.get(
            (start.payload as unknown as ExecutionStartPayload).execution_id
          )
        )
        .find(Boolean) ??
      (finishes.length ? executionFinishError(finishes) : undefined)
    const finish = finishes.at(-1)
    const start = finish
      ? executionStarts.get(finish.payload.execution_id)
      : undefined
    registersFor(cellId).outputs = {
      value: {
        outputs: error ? [] : (finish?.payload.outputs ?? []),
        error,
        executionId: finish?.payload.execution_id,
        sourceOperationId: start?.payload.source_op_id,
      },
      operationId,
    }
  }

  for (const operation of ordered.ordered) {
    if (!committed.has(operation.op_id)) continue
    if (rejectedOperationIds.has(operation.op_id)) continue
    if (!knownKinds.has(operation.kind)) {
      unknownOperationIds.push(operation.op_id)
      continue
    }

    switch (operation.kind) {
      case 'transaction.commit':
        break
      case 'page.set': {
        const { key, value } = operation.payload as {
          key: string
          value: string | null
        }
        if (
          typeof key === 'string' &&
          key.startsWith(PAGE_PREFIX) &&
          (typeof value === 'string' || value === null)
        ) {
          if (!pageProperties.has(DEFAULT_PAGE) && key.endsWith('/position')) {
            const first = firstPositions.get(key)
            if (!first)
              firstPositions.set(key, { opId: operation.op_id, value })
            else if (
              !reordered &&
              operationObserves(operation, first.opId, operationById)
            )
              reordered = true
          }
          pageProperties.set(key, value)
        }
        break
      }
      case 'cell.set_page': {
        const { cell_id, page_id } = operation.payload as {
          cell_id: string
          page_id: string | null
        }
        if (
          typeof cell_id === 'string' &&
          (typeof page_id === 'string' || page_id === null)
        )
          cellPages.set(cell_id, page_id)
        break
      }
      case 'notebook.update':
        notebookState = {
          value: operation.payload as unknown as NotebookUpdatePayload,
          operationId: operation.op_id,
        }
        break
      case 'cell.create': {
        const payload = operation.payload as unknown as CellCreatePayload
        validatePositionId(payload.position)
        const registers = registersFor(payload.cell_id)
        if (registers.content) {
          throw new Error(
            `Cell ${payload.cell_id} has more than one cell.create`
          )
        }
        registers.content = {
          value: payload.cell,
          operationId: operation.op_id,
        }
        registers.position = {
          value: payload.position,
          operationId: operation.op_id,
        }
        registers.visible = { value: true, operationId: operation.op_id }
        registers.outputs = {
          value: { outputs: [] },
          operationId: operation.op_id,
        }
        break
      }
      case 'cell.update': {
        const payload = operation.payload as unknown as CellUpdatePayload
        registersFor(payload.cell_id).content = {
          value: payload.cell,
          operationId: operation.op_id,
        }
        break
      }
      case 'cell.move': {
        const payload = operation.payload as unknown as CellMovePayload
        validatePositionId(payload.position)
        registersFor(payload.cell_id).position = {
          value: payload.position,
          operationId: operation.op_id,
        }
        break
      }
      case 'cell.delete': {
        const payload = operation.payload as unknown as CellIdentityPayload
        registersFor(payload.cell_id).visible = {
          value: false,
          operationId: operation.op_id,
        }
        break
      }
      case 'cell.restore': {
        const payload = operation.payload as unknown as CellRestorePayload
        const registers = registersFor(payload.cell_id)
        registers.visible = { value: true, operationId: operation.op_id }
        if (payload.position) {
          validatePositionId(payload.position)
          registers.position = {
            value: payload.position,
            operationId: operation.op_id,
          }
        }
        break
      }
      case 'cell.clear_outputs': {
        const payload = operation.payload as unknown as CellIdentityPayload
        registersFor(payload.cell_id).outputs = {
          value: { outputs: [] },
          operationId: operation.op_id,
        }
        break
      }
      case 'execution.start': {
        const payload = operation.payload as unknown as ExecutionStartPayload
        if (!executionStarts.has(payload.execution_id)) {
          executionStarts.set(payload.execution_id, {
            payload,
            operationId: operation.op_id,
          })
        }
        const aliases = startAliases.get(payload.execution_id)!
        // A conflicting cell association gets a diagnostic in each affected cell.
        // Within a cell, only its first occurrence activates this execution.
        if (
          aliases.find(
            (alias) =>
              (alias.payload as unknown as ExecutionStartPayload).cell_id ===
              payload.cell_id
          )!.op_id !== operation.op_id
        )
          break
        activeExecutions.set(payload.cell_id, [
          ...(activeExecutions.get(payload.cell_id) ?? []).filter((start) => {
            const id = (start.payload as unknown as ExecutionStartPayload)
              .execution_id
            const aliases = startAliases.get(id)!
            const observes = (alias: RunmeOperation) =>
              operationObserves(operation, alias.op_id, operationById)
            // Conflicting concurrent claims must all be observed before a rerun
            // resolves them. A later re-recording cannot resurrect the old run.
            const superseded = startErrors.get(id)
              ? aliases
                  .filter(
                    (alias) =>
                      !operationObserves(alias, operation.op_id, operationById)
                  )
                  .every(observes)
              : aliases.some(observes)
            return !superseded
          }),
          operation,
        ])
        updateExecutionOutputs(payload.cell_id, operation.op_id)
        break
      }
      case 'execution.finish': {
        const payload = operation.payload as unknown as ExecutionFinishPayload
        const start = executionStarts.get(payload.execution_id)
        if (!start) {
          throw new Error(
            `Execution ${payload.execution_id} finished before its start`
          )
        }
        const finishes = advanceExecutionFinishes(
          executionFinishes.get(payload.execution_id) ?? [],
          operation,
          operationById
        )
        executionFinishes.set(payload.execution_id, finishes)
        const cellIds = new Set(
          startAliases
            .get(payload.execution_id)!
            .map(
              (alias) =>
                (alias.payload as unknown as ExecutionStartPayload).cell_id
            )
        )
        for (const cellId of cellIds) {
          if (
            (activeExecutions.get(cellId) ?? []).some(
              (active) =>
                (active.payload as unknown as ExecutionStartPayload)
                  .execution_id === payload.execution_id
            )
          )
            updateExecutionOutputs(cellId, operation.op_id)
        }
        break
      }
      case 'comment.add': {
        const payload = operation.payload as unknown as CommentAddPayload
        if (migratedComments.has(payload.comment_id)) break
        comments.push({
          comment_id: payload.comment_id,
          thread_id: payload.thread_id,
          payload,
          operation_id: operation.op_id,
        })
        break
      }
      case 'comment.reply': {
        const payload = operation.payload as unknown as CommentReplyPayload
        if (migratedComments.has(payload.comment_id)) break
        comments.push({
          comment_id: payload.comment_id,
          thread_id: payload.thread_id,
          parent_comment_id: payload.parent_comment_id,
          payload,
          operation_id: operation.op_id,
        })
        break
      }
      case 'comment.record': {
        const record = serializedRecord(operation) as CommentRecord
        const anchorSources = record.anchors
          ?.filter((a) => a.kind === 'cell')
          .map((a) => {
            const wholeCell = { ...a, range: undefined },
              key = JSON.stringify(wholeCell)
            let source = historicalSources.get(key)
            if (source === undefined) {
              source = anchorSource(operations, wholeCell)!
              historicalSources.set(key, source)
            }
            return { anchor: a, source }
          })
        // Quotes exist only in this UI projection. They are never serialized.
        const anchor = record.anchors?.find((a) => a.kind === 'cell')
        const source = anchorSources?.[0]?.source
        const quote =
          anchor?.kind === 'cell' && anchor.range
            ? Array.from(source!)
                .slice(anchor.range.start_index, anchor.range.end_index)
                .join('')
            : source
        const diffTarget =
          anchor?.kind === 'cell' && (record.comparison || anchor.range)
            ? {
                cellId: anchor.cell_id,
                side:
                  record.comparison &&
                  JSON.stringify(anchor.version) ===
                    JSON.stringify(record.comparison.start)
                    ? 'base'
                    : 'head',
                quote,
                ...(anchor.range
                  ? {
                      sourceRange: {
                        start: Array.from(source!)
                          .slice(0, anchor.range.start_index)
                          .join('').length,
                        end: Array.from(source!)
                          .slice(0, anchor.range.end_index)
                          .join('').length,
                        unit: 'utf-16',
                      },
                    }
                  : {}),
              }
            : undefined
        const targets = [
          {
            anchor: JSON.stringify({
              runme: {
                version: 1,
                type: 'cell',
                ...(anchor?.kind === 'cell'
                  ? { cellId: anchor.cell_id, quote }
                  : {}),
                ...(diffTarget ? { diffTarget } : {}),
                anchors: record.anchors,
                // Historical sources are a read-only UI projection, never log fields.
                anchorSources,
                comparison: record.comparison,
              },
            }),
          },
        ]
        const payload = {
          comment_id: record.op_id,
          thread_id: record.thread_id,
          ...(record.parent_comment_id
            ? { parent_comment_id: record.parent_comment_id }
            : {}),
          author: {
            principal_id: record.actor_id,
            display_name: record.author.displayName,
            kind: record.author.kind,
            ...(record.author.source
              ? {
                  source: record.author.source,
                  authenticated_principal: record.author.authenticatedPrincipal,
                }
              : {}),
          },
          body: record.body,
          annotation: {
            motivation: record.assessment
              ? ('assessing' as const)
              : ('commenting' as const),
            targets,
          },
        }
        comments.push({
          comment_id: record.op_id,
          thread_id: record.thread_id,
          parent_comment_id: record.parent_comment_id,
          payload,
          operation_id: record.op_id,
        })
        break
      }
      case 'thread.set_status': {
        const payload = operation.payload as unknown as ThreadSetStatusPayload
        threadStatus.set(payload.thread_id, {
          value: payload.status,
          operationId: operation.op_id,
        })
        break
      }
      case 'suggestion.review':
        break
    }
  }

  const visibleCells: MaterializedCell[] = []
  for (const [cellId, registers] of cells) {
    if (
      !registers.content ||
      !registers.position ||
      registers.visible?.value !== true
    ) {
      continue
    }
    const output = registers.outputs?.value ?? { outputs: [] }
    const stale = Boolean(
      output.sourceOperationId &&
        output.sourceOperationId !== registers.content.operationId
    )
    const metadata = { ...registers.content.value.metadata }
    if (cellPages.has(cellId)) {
      const page = cellPages.get(cellId)
      if (page) metadata[CELL_PAGE] = page
      else delete metadata[CELL_PAGE]
    }
    visibleCells.push({
      cell_id: cellId,
      ...registers.content.value,
      metadata,
      position: registers.position.value,
      source_operation_id: registers.content.operationId,
      outputs: output.outputs,
      output_execution_id: output.executionId,
      outputs_stale: stale,
      output_error: output.error,
    })
  }
  visibleCells.sort((left, right) => {
    const order = comparePositionIds(left.position, right.position)
    return order !== 0
      ? order
      : left.cell_id < right.cell_id
        ? -1
        : left.cell_id > right.cell_id
          ? 1
          : 0
  })

  const executions: MaterializedExecution[] = [...executionStarts].map(
    ([executionId, start]) => {
      const finishes = executionFinishes.get(executionId)
      const error =
        startErrors.get(executionId) ??
        (finishes ? executionFinishError(finishes) : undefined)
      const finish = error ? undefined : finishes?.at(-1)
      return {
        execution_id: executionId,
        start: start.payload,
        finish: finish?.payload,
        start_operation_id: start.operationId,
        finish_operation_id: finish?.operationId,
        finish_error: error,
      }
    }
  )

  const metadata = { ...notebookState?.value.metadata }
  for (const [key, value] of pageProperties) {
    if (value === null) delete metadata[key]
    else metadata[key] = value
  }
  // Older editors did not record a default. Only recover one when the log
  // retains the original allocation followed by a reorder. A flat import,
  // duplicate origin, or deleted original gives no reliable ownership signal.
  if (
    reordered &&
    !pageProperties.has(DEFAULT_PAGE) &&
    !(DEFAULT_PAGE in metadata)
  ) {
    const origins: string[] = []
    for (const [key, { value }] of firstPositions) {
      try {
        const position = JSON.parse(value ?? 'null')
        validatePositionId(position)
        // pagePosition() starts at zero in an empty notebook. Every
        // subsequent creation appends to the right of that first page.
        if (position.length === 1 && position[0][0] === 0)
          origins.push(key.slice(PAGE_PREFIX.length, -'/position'.length))
      } catch {
        // A corrupt allocation cannot establish the original default.
        origins.length = 0
        break
      }
    }
    const [id] = origins
    if (
      origins.length === 1 &&
      id &&
      !id.includes('/') &&
      typeof metadata[pageNameKey(id)] === 'string' &&
      metadata[pageDeletedKey(id)] !== 'true'
    )
      metadata[DEFAULT_PAGE] = id
  }
  return {
    notebook: {
      frontmatter: notebookState?.value.frontmatter ?? {},
      metadata,
      cells: visibleCells,
    },
    comments,
    threadStatus: Object.fromEntries(
      [...threadStatus].map(([threadId, register]) => [
        threadId,
        register.value,
      ])
    ),
    suggestionReviews: Object.fromEntries(suggestionReviews),
    executions,
    orderedOperationIds: ordered.ordered.map((operation) => operation.op_id),
    pendingOperationIds: ordered.pending.map((operation) => operation.op_id),
    unknownOperationIds,
  }
}
