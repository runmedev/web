import { recordForecastDisplay } from '../../lib/graderForecasts'
import { requestForGrading } from '../../lib/operationLog/proposalRequest'
import { BlindReviewRating } from './BlindReviewRating'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  historicalAnchors,
  locateComment,
  isLocated,
  type LocatedAnchor,
} from '../../lib/commentAnchorMapping'
import type { CommentSourceRange } from '../CommentedSourceRun'
import {
  CheckIcon,
  XMarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from '@heroicons/react/20/solid'
import {
  acceptedCell,
  cellDecisionFor,
} from '../../lib/operationLog/cellReview'
import { useCommentAuthor } from '../../contexts/GoogleAuthContext'
import { getNotebookDataController } from '../../lib/notebookDataController'
import {
  parseCommentAnchor,
  resolveRenderedTextAnchor,
} from '../../lib/notebookComments'
import {
  revisionLabel,
  type NotebookRevision,
} from '../../lib/operationLog/revisions'
import { type NotebookComparison } from '../../lib/operationLog/comparisons'
import type { DiffCommentTarget } from '../../lib/operationLog/diffCommentAnchor'
import {
  requestComparisonCellChanges,
  recordBlindSuggestionVerdict,
  recordBlindCellVerdict,
  assessComparison,
  commentOnComparison,
  decideComparisonCell,
} from '../../lib/operationLog/comparisonFeedback'
import type { DriveComment } from '../../storage/drive'
import type LocalNotebooks from '../../storage/local'
import {
  ReviewRevisionPicker,
  type ReviewPreview,
} from './ReviewRevisionPicker'
import { DiffCommentControls } from './DiffCommentControls'
import {
  CellDiscussion,
  CellChangeInput,
  DiffCommentComposer,
  ReviewConversation,
} from './ReviewDiscussion'
import { ChangedCell, OperationLogSuggestionView } from './OperationLogSuggestionView'
import { TrainingExamplesView } from './TrainingExamplesView'
import { predictionButtonClass, useSuggestionPredictions } from './useSuggestionPredictions'
import { getExampleSelection, subscribeExampleSelections } from '../../lib/trainingExamples/registry'

type Props = {
  active?: boolean
  docUri: string
  store: LocalNotebooks
  readOnly: boolean
  onClose: () => void
}
const button =
  'rounded border border-nb-border px-2 py-1 text-sm disabled:opacity-40'

/** The comparison and its feedback are projections of revision-bound comments.
 * Browsing never creates a persisted Review entity.
 */
export function NotebookReviewFlow(props: Props) {
  const [mode, setMode] = useState<'compare' | 'suggestions' | 'examples'>(() =>
    getExampleSelection(props.docUri) ? 'examples' : 'compare')
  const examples = mode === 'examples'
  const displayed = useRef(new Set<string>())
  const scopeKey = (scope: { id: string; operationIds: string[] }) =>
    JSON.stringify([props.docUri, scope.id, [...scope.operationIds].sort()])
  const [openedExamples, setOpenedExamples] = useState(Boolean(getExampleSelection(props.docUri)))
  useEffect(() => {
    // A recipe for another notebook must not switch this notebook's review mode.
    let previous = getExampleSelection(props.docUri)
    return subscribeExampleSelections(() => {
      const selection = getExampleSelection(props.docUri)
      if (selection && selection !== previous) { setMode('examples'); setOpenedExamples(true) }
      previous = selection
    })
  }, [props.docUri])
  return (
    <div id="notebook-review-modes" className="flex h-full min-h-0 flex-col">
      <nav aria-label="Review mode" className="flex shrink-0 gap-2 border-b border-nb-border p-2">
        <button className={button} aria-pressed={mode === 'compare'} onClick={() => setMode('compare')}>
          Compare changes
        </button>
        <button className={button} aria-pressed={mode === 'suggestions'} onClick={() => setMode('suggestions')}>
          Suggestions
        </button>
        <button className={button} aria-pressed={examples} onClick={() => {
          setOpenedExamples(true)
          setMode('examples')
        }}>
          Training examples
        </button>
      </nav>
      <div id="notebook-comparison-mode" className="min-h-0 flex-1" style={{ display: mode === 'compare' ? undefined : 'none' }}>
        <NotebookComparisonFlow {...props} active={(props.active ?? true) && mode === 'compare'}
          onPredictionDisplayed={scope => displayed.current.add(scopeKey(scope))} />
      </div>
      {mode === 'suggestions' && <OperationLogSuggestionView {...props}
        wasPredictionDisplayed={scope => displayed.current.has(scopeKey(scope))} />}
      {openedExamples && (
        <div id="notebook-examples-mode" className="min-h-0 flex-1" style={{ display: examples ? undefined : 'none' }}>
          <TrainingExamplesView docUri={props.docUri} store={props.store} active={(props.active ?? true) && examples} />
        </div>
      )}
    </div>
  )
}

/** Keep comparison controls mounted when switching to dataset inspection. */
function NotebookComparisonFlow({
  onPredictionDisplayed,
  active = true,
  docUri,
  store,
  readOnly,
  onClose,
}: Props & { onPredictionDisplayed: (scope: { id: string; operationIds: string[] }) => void }) {
  const [revisions, setRevisions] = useState<NotebookRevision[]>([])
  const viewRoot = useRef<HTMLDivElement>(null)
  // Other mounted notebook tabs can contain the same notebook-local operation IDs.
  const findInView = (id: string) =>
    Array.from(
      viewRoot.current?.querySelectorAll<HTMLElement>('[id]') ?? []
    ).find((element) => element.id === id)
  const [records, setRecords] = useState<NotebookComparison[]>([])
  const [comments, setComments] = useState<DriveComment[]>([])
  const [preview, setPreview] = useState<ReviewPreview>()
  const [diffTarget, setDiffTarget] = useState<DiffCommentTarget>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Hide, rather than unmount, the controls so comparison selection and drafts
  // survive collapsing the panel and switching between notebook tabs.
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [commentsCollapsed, setCommentsCollapsed] = useState(false)
  const pendingGutterFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (commentsCollapsed || !pendingGutterFocus.current) return
    const gutter = pendingGutterFocus.current
    pendingGutterFocus.current = null
    gutter.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    gutter.focus({ preventScroll: true })
  }, [commentsCollapsed])
  const sequence = useRef(0)
  const author = useCommentAuthor()
  const load = useCallback(async () => {
    const id = ++sequence.current
    await getNotebookDataController()
      .getNotebookData(docUri)
      ?.flushPendingPersist()
    const [versions, threads, rounds] = await Promise.all([
      store.listNotebookRevisions(docUri),
      store.listOperationLogComments(docUri),
      store.listNotebookComparisons(docUri),
    ])
    if (id !== sequence.current) return
    // Comment-only writes must not reset the selected diff or its composer.
    setRevisions((old) =>
      JSON.stringify(old) === JSON.stringify(versions) ? old : versions
    )
    setComments(threads)
    setRecords(rounds)
  }, [docUri, store])
  useEffect(() => {
    void load().catch((e) => setError(String(e)))
    const changed = (event: Event) => {
      if ((event as CustomEvent).detail?.uri === docUri)
        void load().catch((e) => setError(String(e)))
    }
    window.addEventListener('local-notebook-sync-updated', changed)
    return () => {
      sequence.current++
      window.removeEventListener('local-notebook-sync-updated', changed)
    }
  }, [load, docUri])
  const identity = preview
    ? JSON.stringify([preview.start.id, preview.end.id, preview.cellIds])
    : ''
  // Associate supplied evidence with this notebook and comparison only.
  const requestKey = JSON.stringify([docUri, identity])
  const [request, setRequest] = useState({ key: '', text: '' })
  const evidence = preview?.proposalRequest
  const boundText = evidence && evidence.source !== 'unresolved' ? evidence.text : ''
  const boundRequest = useMemo(() => requestForGrading(evidence), [evidence])
  const requestText = request.key === requestKey ? request.text : boundText
  const [blind, setBlind] = useState(() => sessionStorage.getItem('runme.blind-cell-review') === 'true')
  const [blindCell, setBlindCell] = useState('')
  const changedRows = preview?.diff.cells.filter(row => row.kind !== 'unchanged') ?? []
  const blindRow = changedRows.find(row => row.id === blindCell) ?? changedRows[0]
  const blindCellId = (blindRow?.compareCell ?? blindRow?.baseCell)?.refId
  const wholeSuggestion = blindCell === 'whole-suggestion' && changedRows.length > 1
  const verdictKey = JSON.stringify([docUri,identity,wholeSuggestion ? 'whole-suggestion' : blindCellId])
  const predictions = useSuggestionPredictions(
    blind ? undefined : preview,
    active && !blind,
    request.key === requestKey ? request.text || undefined : boundRequest,
    readOnly ? undefined : store, docUri
  )
  const markedForecasts = useRef(new Set<string>())
  const revealed = useRef(new Set<string>())
  const cellPairKey = (id: string) => JSON.stringify([docUri, preview?.start.id, preview?.end.id, id])
  useEffect(() => {
    const observe = () => {
      if (!active || blind || commentsCollapsed || document.hidden) return
      for (const row of changedRows) {
        const id = (row.compareCell ?? row.baseCell)!.refId
        const prediction = predictions.get(id)
        if (prediction?.status !== 'ready') continue
        const forecastId = prediction.forecastId
        const displayKey = JSON.stringify([forecastId,prediction.responseSha256])
        if (forecastId && prediction.responseSha256 && !markedForecasts.current.has(displayKey)) {
          markedForecasts.current.add(displayKey)
          void recordForecastDisplay(store,docUri,forecastId,prediction.responseSha256).catch(() => markedForecasts.current.delete(displayKey))
        }
        revealed.current.add(cellPairKey(id))
        if (preview?.suggestionScope) onPredictionDisplayed(preview.suggestionScope)
      }
    }
    observe()
    document.addEventListener('visibilitychange', observe)
    return () => document.removeEventListener('visibilitychange', observe)
  })
  useEffect(() => {
    setDiffTarget(undefined)
  }, [identity])
  const run = async (action: () => Promise<void>) => {
    if (readOnly || busy) return false
    setBusy(true)
    setError('')
    try {
      await action()
      await load()
      return true
    } catch (e) {
      setError(String(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  // Compare content operation IDs rather than names or dates; comment/label
  // operations may be different while the frozen content is identical.
  const knownChanges = new Set(revisions.flatMap((r) => r.changeIds))
  const contentKey = (ids: string[]) =>
    JSON.stringify(ids.filter((id) => knownChanges.has(id)).sort())
  const record =
    preview &&
    records.find(
      (r) =>
        contentKey(r.baseOperationIds) ===
          contentKey(preview.start.operationIds) &&
        contentKey(r.headOperationIds) ===
          contentKey(preview.end.operationIds) &&
        JSON.stringify(r.cellIds) ===
          JSON.stringify(preview.cellIds?.slice().sort())
    )
  const reviewedIds = wholeSuggestion ? changedRows.map(row => (row.compareCell ?? row.baseCell)!.refId).sort()
    : blindCellId ? [blindCellId] : []
  const blindEvents = blind && preview ? records.find(r =>
    contentKey(r.baseOperationIds) === contentKey(preview.start.operationIds) &&
    contentKey(r.headOperationIds) === contentKey(preview.end.operationIds) &&
    JSON.stringify(r.cellIds) === JSON.stringify(reviewedIds))?.blindReviews?.filter(event =>
      (!preview.start.version || preview.start.version.kind !== 'revision' ||
        JSON.stringify(event.comparison.start) === JSON.stringify(preview.start.version)) &&
      (!preview.end.version || preview.end.version.kind !== 'revision' ||
        JSON.stringify(event.comparison.end) === JSON.stringify(preview.end.version))) : undefined
  const selection = (chosen: ReviewPreview) => ({
    startRevisionId: chosen.start.id,
    endRevisionId: chosen.end.id,
    cellIds: chosen.cellIds,
  })
  const cellId = (thread: DriveComment) =>
    parseCommentAnchor(thread.anchor)?.cellId
  const locations = useMemo(
    () =>
      new Map(
        comments.map((c) => [
          c.id,
          preview
            ? [
                ...locateComment(c, preview.before.cells, 'base'),
                ...locateComment(c, preview.after.cells, 'head'),
              ].filter(
                (l) =>
                  l.anchor.kind !== 'cell' ||
                  !preview.cellIds ||
                  preview.cellIds.includes(l.anchor.cell_id)
              )
            : [],
        ])
      ),
    [comments, preview]
  )
  // Assign a conversation to one gutter; other anchors link to that same thread.
  const threadHome = (c: DriveComment) => {
    const entries = locations.get(c.id) ?? []
    if (!historicalAnchors(c).length) return cellId(c)
    const entry = entries.find(
      (l) => isLocated(l.location) && l.anchor.kind === 'cell'
    )
    return entry?.anchor.kind === 'cell' ? entry.anchor.cell_id : undefined
  }
  const anchoredTo = (c: DriveComment, id: string) =>
    historicalAnchors(c).length
      ? (locations.get(c.id) ?? []).some(
          (l) => l.anchor.kind === 'cell' && l.anchor.cell_id === id
        )
      : cellId(c) === id
  const openThread = (id: string) => {
    setCommentsCollapsed(false)
    const element = findInView(`review-thread-${id}`)
    pendingGutterFocus.current = element ?? null
    if (!commentsCollapsed) {
      element?.scrollIntoView?.({ block: 'nearest' })
      element?.focus({ preventScroll: true })
    }
  }
  const navigateLocation = (entry: LocatedAnchor) => {
    const id = entry.anchor.kind === 'cell' ? entry.anchor.cell_id : undefined
    const row = preview?.diff.cells.find(
      (r) => (r.compareCell ?? r.baseCell)?.refId === id
    )
    if (row)
      findInView(`review-diff-${row.id}`)?.scrollIntoView({ block: 'center' })
  }
  const rangesForCell = (id: string): CommentSourceRange[] =>
    comments
      .filter((c) => !c.deleted && !c.resolved)
      .flatMap((c) =>
        (locations.get(c.id) ?? []).flatMap((l) => {
          if (
            l.anchor.kind !== 'cell' ||
            l.anchor.cell_id !== id ||
            !('start' in l.location)
          )
            return []
          const source =
            (l.side === 'base' ? preview?.before : preview?.after)?.cells.find(
              (cell) => cell.refId === id
            )?.value ?? ''
          const points = Array.from(source)
          return [
            {
              start: points.slice(0, l.location.start).join('').length,
              end: points.slice(0, l.location.end).join('').length,
              threadId: c.id!,
              side: l.side,
            },
          ]
        })
      )
  const cellThreads = comments.filter(
    (c) =>
      !c.deleted &&
      (historicalAnchors(c).length
        ? (locations.get(c.id)?.length ?? 0) > 0
        : cellId(c) &&
          (!preview?.cellIds || preview.cellIds.includes(cellId(c)!)))
  )
  const discussion = comments.filter(
    (c) =>
      !c.deleted && !cellId(c) && record && record.threadIds.includes(c.id!)
  )
  const reply = (id: string, content: string) =>
    run(async () => {
      await store.replyToOperationLogComment(docUri, id, content, {
        author: await author(),
      })
    })
  const resolve = (id: string, resolved: boolean) =>
    run(async () => {
      await store.setOperationLogCommentResolved(docUri, id, resolved)
    })
  const renderThread = (thread: DriveComment) => {
    const anchor = parseCommentAnchor(thread.anchor)
    const source = preview?.after.cells.find(
      (c) => c.refId === anchor?.cellId
    )?.value
    const outdated =
      source === undefined ||
      (anchor?.type === 'cell-text'
        ? ['outdated', 'ambiguous'].includes(
            resolveRenderedTextAnchor(anchor, source).status
          )
        : Boolean(anchor?.quote && !source.includes(anchor.quote)))
    return (
      <CellDiscussion
        key={thread.id}
        thread={thread}
        disabled={busy || readOnly}
        outdated={!locations.get(thread.id)?.length && outdated}
        locations={locations.get(thread.id)}
        onSelectLocation={navigateLocation}
        onReply={reply}
        onResolve={resolve}
      />
    )
  }
  return (
    <div
      id="notebook-review-flow"
      ref={viewRoot}
      className="flex h-full min-w-0 bg-white text-nb-text"
    >
      <aside
        id="review-round-panel"
        aria-label="Notebook comparison"
        className={`flex shrink-0 flex-col overflow-y-auto border-r border-nb-border bg-nb-surface-1 ${panelCollapsed ? 'w-12 p-2' : 'w-[380px] max-w-[45%] p-4'}`}
      >
        <div
          id="comparison-heading"
          className="flex items-center justify-between gap-2"
        >
          <h2 hidden={panelCollapsed} className="font-semibold">
            Compare changes
          </h2>
          <button hidden={panelCollapsed} className={button} onClick={onClose}>
            Edit view
          </button>
          <button
            type="button"
            aria-label={
              panelCollapsed
                ? 'Expand comparison panel'
                : 'Collapse comparison panel'
            }
            title={
              panelCollapsed
                ? 'Expand comparison panel'
                : 'Collapse comparison panel'
            }
            aria-expanded={!panelCollapsed}
            aria-controls="comparison-controls"
            className="shrink-0 rounded p-1 hover:bg-nb-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
            onClick={() => setPanelCollapsed((collapsed) => !collapsed)}
          >
            {panelCollapsed ? (
              <ChevronRightIcon className="h-5 w-5" aria-hidden="true" />
            ) : (
              <ChevronLeftIcon className="h-5 w-5" aria-hidden="true" />
            )}
          </button>
        </div>
        <div id="comparison-controls" hidden={panelCollapsed}>
          <label className="my-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={blind} disabled={busy} onChange={event => {
              setBlind(event.target.checked)
              sessionStorage.setItem('runme.blind-cell-review', String(event.target.checked))
            }} />
            Blind cell review
          </label>
          {revisions.length > 0 && (
            <ReviewRevisionPicker
              revisions={revisions}
              store={store}
              docUri={docUri}
              disabled={busy}
              onPreview={setPreview}
              readOnly={readOnly}
              onLabel={(revisionId, name, description) =>
                run(async () => {
                  await store.labelNotebookRevision(docUri, {
                    revisionId,
                    name,
                    description,
                    author: await author(),
                  })
                })
              }
            />
          )}
          {error && (
            <p role="alert" className="my-2 text-sm text-red-700">
              {error}
            </p>
          )}
          {preview && (
            <>
              <p className="text-sm">{evidence?.source === 'notebook-cell'
                ? 'Request source: Markdown cell ' + evidence.cellId + ' at the proposal base.'
                : evidence?.source === 'notebook-comment' ? 'Request source: notebook comment ' + evidence.commentOpId + ' on cell ' + evidence.cellId + '.'
                : evidence?.source === 'caller-supplied' ? 'Request source: supplied by the suggestion writer.'
                : evidence ? 'The linked request could not be resolved.'
                : 'No originating request is bound to this comparison.'}
                {request.key === requestKey && ' A reviewer override is active.'}</p>
              {blind && boundText && <p className="whitespace-pre-wrap">{boundText}</p>}
            </>
          )}
          {preview && !blind && (
            <>
              <ProposalRequest
                key={requestKey}
                applied={requestText}
                onApply={(text) => setRequest({ key: requestKey, text })}
              />
              <ReviewConversation
                key={identity}
                comments={discussion}
                disabled={busy || readOnly}
                onSend={(content, rootId) =>
                  rootId
                    ? reply(rootId, content)
                    : run(async () => {
                        await commentOnComparison(store, docUri, {
                          ...selection(preview),
                          content,
                          author: await author(),
                        })
                      })
                }
              />
              <section
                id="comparison-assessment"
                aria-label="Suggestion assessment"
                className="border-t pt-3"
              >
                <h3 className="font-medium">Is this suggestion good enough?</h3>
                <p className="my-2 text-xs">
                  Applies to these revisions and{' '}
                  {preview.cellIds
                    ? `${preview.cellIds.length} selected cells`
                    : 'the whole document'}
                  . Does not undo edits or resolve comments.
                </p>
                {record?.outcome && (
                  <p role="status" className="my-2 text-sm">
                    {record.outcome === 'good_enough' ||
                    record.outcome === 'approve'
                      ? 'Good Enough'
                      : record.outcome === 'comment'
                        ? 'Commented'
                        : 'Needs More Work'}
                  </p>
                )}
                <div id="comparison-assessment-actions" className="flex gap-2">
                  {(['good_enough', 'needs_more_work'] as const).map(
                    (outcome) => (
                      <button
                        key={outcome}
                        className={button}
                        disabled={busy || readOnly}
                        onClick={() =>
                          void run(async () => {
                            await assessComparison(store, docUri, {
                              ...selection(preview),
                              outcome,
                              author: await author(),
                            })
                          })
                        }
                      >
                        {outcome === 'good_enough'
                          ? 'Good Enough'
                          : 'Needs More Work'}
                      </button>
                    )
                  )}
                </div>
              </section>
            </>
          )}
        </div>
      </aside>
      <main
        id="review-round-canvas"
        className="min-w-0 flex-1 overflow-auto p-6"
      >
        {panelCollapsed && error && (
          <p role="alert" className="mb-2 text-sm text-red-700">
            {error}
          </p>
        )}
        {!preview ? (
          <p>Select start and end revisions to compare changes.</p>
        ) : blind ? (
          blindRow && blindCellId ? (
            <section className="space-y-4" aria-label="Blind cell review">
              <label className="block">Changed cell
                <select value={wholeSuggestion ? 'whole-suggestion' : blindRow.id} disabled={busy} onChange={event => setBlindCell(event.target.value)}>
                  {changedRows.length > 1 && <option value="whole-suggestion">Entire suggestion</option>}
                  {changedRows.map(row => <option key={row.id} value={row.id}>
                    Cell {preview.diff.cells.indexOf(row)+1} · {row.kind}
                  </option>)}
                </select>
              </label>
              <h3 className="font-semibold">{wholeSuggestion
                ? `Review the entire suggestion (${changedRows.length} changed cells)`
                : `Review the ${blindRow.kind} cell`}</h3>
              {wholeSuggestion ? changedRows.map(row => <ChangedCell key={row.id} row={row} />) : <ChangedCell row={blindRow} />}
              <BlindReviewRating key={verdictKey} notebook={preview.after}
                reviewed={new Set(reviewedIds)} events={blindEvents}
                disabled={busy || readOnly} blocked={(wholeSuggestion ? changedRows : [blindRow]).some(row =>
                  revealed.current.has(cellPairKey((row.compareCell ?? row.baseCell)!.refId)))}
                submit={(outcome, contextOpened) => run(async () => {
                  const input = { ...selection(preview), outcome, author: await author(), contextOpened }
                  if (wholeSuggestion) await recordBlindSuggestionVerdict(store, docUri, input)
                  else await recordBlindCellVerdict(store, docUri, { ...input, cellId: blindCellId })
                })} />
            </section>
          ) : <p>No changed cells in this comparison.</p>
        ) : (
          <>
            <div
              id="comparison-canvas-heading"
              className="mb-4 flex items-start justify-between gap-3"
            >
              <h2 className="min-w-0 font-semibold">
                {revisionLabel(preview.start)} → {revisionLabel(preview.end)}
              </h2>
              <button
                type="button"
                className={`${button} shrink-0`}
                aria-expanded={!commentsCollapsed}
                aria-controls={
                  preview.diff.cells
                    .map((row) => `review-comments-${row.id}`)
                    .join(' ') || undefined
                }
                onClick={() => setCommentsCollapsed((collapsed) => !collapsed)}
              >
                {commentsCollapsed ? 'Show comments' : 'Hide comments'}
              </button>
            </div>
            {preview.diff.cells.map((row, i) => {
              const rowCellId = (row.compareCell ?? row.baseCell)?.refId
              const decision = cellDecisionFor(row, records)
              const shownRow = decision
                ? acceptedCell(
                    decision.decision === 'undo'
                      ? { ...row, compareCell: row.baseCell }
                      : row
                  )
                : row
              const threads = cellThreads.filter((c) =>
                anchoredTo(c, rowCellId!)
              )
              const ownedThreads = cellThreads.filter(
                (c) => threadHome(c) === rowCellId
              )
              const gutterId = `review-comments-${row.id}`
              // A shared two-column layout keeps threads beside their cell,
              // without measuring text or overlapping neighboring discussions.
              // Preserve the gutter on empty rows so the diff width stays stable.
              return (
                <article
                  id={`review-diff-${row.id}`}
                  key={identity + row.id}
                  tabIndex={-1}
                  aria-label={`Cell ${i + 1} · ${row.kind}`}
                  className={`mb-4 grid items-start gap-4 focus:outline focus:outline-2 focus:outline-nb-accent ${commentsCollapsed ? 'min-w-0 grid-cols-1' : 'min-w-[480px] grid-cols-[minmax(0,1fr)_clamp(220px,40%,320px)]'}`}
                >
                  <div
                    id={`review-cell-content-${row.id}`}
                    className="relative min-w-0 pr-4"
                  >
                    {shownRow && (
                      <DiffCommentControls
                        row={row}
                        defaultSide={
                          decision?.decision === 'undo' ? 'base' : undefined
                        }
                        disabled={readOnly || busy}
                        onComment={(target) => {
                          setCommentsCollapsed(false)
                          setDiffTarget(target)
                        }}
                      >
                        <ChangedCell
                          row={shownRow}
                          commentRanges={rangesForCell(rowCellId!)}
                          onSelectComment={openThread}
                          plainSide={
                            decision?.decision === 'undo'
                              ? 'base'
                              : decision
                                ? 'head'
                                : 'both'
                          }
                        />
                      </DiffCommentControls>
                    )}
                    {threads.length > 0 && (
                      <button
                        type="button"
                        aria-label={`Show ${threads.length} comment threads for cell ${i + 1}`}
                        aria-controls={gutterId}
                        title={`${threads.length} comment threads — view in right gutter`}
                        className="absolute inset-y-0 right-0 w-3 rounded-r border-r-4 border-nb-accent hover:bg-blue-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
                        onClick={() => {
                          if (
                            threads[0]?.id &&
                            historicalAnchors(threads[0]).length
                          ) {
                            openThread(threads[0].id)
                            return
                          }
                          const gutter = findInView(gutterId) ?? null
                          if (commentsCollapsed) {
                            pendingGutterFocus.current = gutter
                            setCommentsCollapsed(false)
                            return
                          }
                          gutter?.scrollIntoView({
                            block: 'nearest',
                            inline: 'nearest',
                          })
                          gutter?.focus({ preventScroll: true })
                        }}
                      />
                    )}
                    {!decision &&
                      JSON.stringify(row.baseCell?.outputs ?? []) !==
                        JSON.stringify(row.compareCell?.outputs ?? []) && (
                        <details>
                          <summary className="text-xs">Outputs changed</summary>
                          <pre className="whitespace-pre-wrap text-xs">
                            {JSON.stringify(
                              {
                                before: row.baseCell?.outputs,
                                after: row.compareCell?.outputs,
                              },
                              null,
                              2
                            )}
                          </pre>
                        </details>
                      )}
                  </div>
                  <aside
                    id={gutterId}
                    hidden={commentsCollapsed}
                    aria-label={`Comments for cell ${i + 1}`}
                    tabIndex={-1}
                    className="min-w-0 space-y-2 break-words rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
                  >
                    {row.kind !== 'unchanged' && (
                      <section
                        aria-label={`Changes for cell ${i + 1}`}
                        className="rounded border border-nb-border bg-white p-3"
                      >
                        <div
                          id={`cell-decision-${row.id}`}
                          className="flex items-center justify-between gap-2"
                        >
                          <p role="status" className="text-sm font-medium">
                            {decision?.decision === 'accept'
                              ? 'Changes accepted'
                              : decision?.decision === 'undo'
                                ? 'Changes undone'
                                : 'Suggested changes'}
                          </p>
                          <div
                            id={`cell-decision-actions-${row.id}`}
                            className="flex gap-1"
                          >
                            {(['accept', 'undo'] as const).map((action) => (
                              <button
                                key={action}
                                type="button"
                                title={(action === 'accept'
                                    ? 'Accept changes to this cell'
                                    : 'Undo changes to this cell'
                                ) + '. ' + (predictions.get(rowCellId!)?.text ?? 'AI: no prediction yet')}
                                aria-label={`${action === 'accept' ? 'Accept' : 'Undo'} changes to cell ${i + 1}`}
                                aria-description={predictions.get(rowCellId!)?.text ?? 'AI: no prediction yet'}
                                disabled={
                                  busy ||
                                  readOnly ||
                                  decision?.decision === action ||
                                  decision?.decision === 'undo'
                                }
                                className={`rounded p-1 disabled:opacity-40 ${decision ? 'text-nb-accent hover:bg-blue-50' : predictionButtonClass(predictions.get(rowCellId!), action)}`}
                                onClick={() =>
                                  void run(async () => {
                                    await decideComparisonCell(
                                      store,
                                      docUri,
                                      {
                                        ...selection(preview),
                                        cellId: rowCellId!,
                                        decision: action,
                                        author: await author(),
                                      },
                                      getNotebookDataController().getNotebookData(
                                        docUri
                                      ) ?? undefined
                                    )
                                  })
                                }
                              >
                                {action === 'accept' ? (
                                  <CheckIcon
                                    className="h-5 w-5"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <XMarkIcon
                                    className="h-5 w-5"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                        <CellChangeInput
                          key={cellPairKey(rowCellId!)}
                          onRequestChanges={blind ? undefined : content => run(async () => {
                            await requestComparisonCellChanges(store, docUri, {
                              ...selection(preview), cellId: rowCellId!, content, author: await author(),
                              displayed: revealed.current.has(cellPairKey(rowCellId!)),
                            })
                          })}
                          label={`Comment on changes to cell ${i + 1}`}
                          disabled={busy || readOnly}
                          onSend={(content) =>
                            run(async () => {
                              await commentOnComparison(store, docUri, {
                                ...selection(preview),
                                content,
                                cellId: rowCellId!,
                                author: await author(),
                              })
                            })
                          }
                        />
                      </section>
                    )}
                    {ownedThreads.map(renderThread)}
                    {diffTarget && diffTarget.cellId === rowCellId && (
                      <DiffCommentComposer
                        key={identity + diffTarget.cellId}
                        target={diffTarget}
                        disabled={busy || readOnly}
                        onCancel={() => setDiffTarget(undefined)}
                        onSend={(content) =>
                          run(async () => {
                            await commentOnComparison(store, docUri, {
                              ...selection(preview),
                              content,
                              cellId: diffTarget.cellId,
                              side: diffTarget.side,
                              sourceRange: diffTarget.sourceRange,
                              author: await author(),
                            })
                          })
                        }
                      />
                    )}
                  </aside>
                </article>
              )
            })}
            {cellThreads.some(
              (c) =>
                !preview.diff.cells.some(
                  (row) =>
                    (row.compareCell ?? row.baseCell)?.refId === threadHome(c)
                )
            ) && (
              <section
                hidden={commentsCollapsed}
                aria-label="Discussions on earlier cells"
                className="ml-auto w-[clamp(220px,40%,320px)]"
              >
                <h3>Outdated anchors / Deleted cells</h3>
                {cellThreads
                  .filter(
                    (c) =>
                      !preview.diff.cells.some(
                        (row) =>
                          (row.compareCell ?? row.baseCell)?.refId ===
                          threadHome(c)
                      )
                  )
                  .map(renderThread)}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  )
}

/** Apply explicitly so typing a request never starts a paid grading call. */
function ProposalRequest({
  applied,
  onApply,
}: {
  applied: string
  onApply: (text: string) => void
}) {
  const [draft, setDraft] = useState(applied)
  return (
    <details className="my-2 text-sm">
      <summary>Proposal-time request (optional)</summary>
      <label className="block">
        Request sent with this comparison for grading
        <textarea
          className="block w-full rounded border p-2"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <button
        type="button"
        className="text-nb-accent"
        disabled={draft === applied}
        onClick={() => {
          const text = draft.trim() ? draft : ''
          setDraft(text)
          onApply(text)
        }}
      >
        Apply request
      </button>
    </details>
  )
}
