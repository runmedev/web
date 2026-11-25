import { observeForecast } from './graderForecasts'
import type { CommittedProposal } from './operationLog/editorJournal'
import type LocalNotebooks from '../storage/local'
import { type GradingRequest, requestForCell } from './operationLog/proposalRequest'
import { computeNotebookDiff } from './notebookDiff/diff'
import type {
  NotebookCellGrade,
  NotebookDocument,
} from './runtime/runmeConsole'
import { hasPageChange } from './trainingExamples/pageContext'
import { gradeSuggestion, prepareGrader } from './suggestionGrader'
import { prepareSuggestionInput } from './suggestionGraderInput'

/** Grade the net content changes of one update, using immutable captured copies.
 * Two workers bound requests; errors remain advisory and never roll back edits.
 */
export async function gradeNotebookUpdate(
  before: NotebookDocument,
  after: NotebookDocument,
  signal?: AbortSignal,
  requestText?: GradingRequest,
  includePageContext = false,
  capture?: {store: LocalNotebooks; proposal: CommittedProposal}
): Promise<NotebookCellGrade[]> {
  const preview = {
    before: before.notebook,
    after: after.notebook,
    diff: computeNotebookDiff(before.notebook, after.notebook, {
      matchCellIdsOnly: true,
    }),
  }
  const tasks = preview.diff.cells
    .filter((row) => row.kind !== 'unchanged' || row.moved)
    .map((row) => {
      const cellId = (row.compareCell ?? row.baseCell)!.refId
      return { cellId, input: prepareSuggestionInput(preview, cellId, includePageContext) }
    })
    .filter((task) => task.input.operations.length > 0 || hasPageChange(task.input.pageContext))
  const results: NotebookCellGrade[] = new Array(tasks.length)
  if (!tasks.length) return []
  if (signal?.aborted)
    return tasks.map(({ cellId }) => ({
      cellId,
      status: 'error',
      error: 'Grading cancelled; changes were already applied.',
    }))
  const snapshot = prepareGrader()
  let cursor = 0
  const worker = async () => {
    while (cursor < tasks.length) {
      const index = cursor++
      const { cellId, input } = tasks[index]
      if (signal?.aborted) {
        results[index] = {
          cellId,
          status: 'error',
          error: 'Grading cancelled; changes were already applied.',
        }
        continue
      }
      try {
        const grader = await snapshot
        const observe = capture && grader.settings?.captureForecasts
          ? observeForecast(capture.store, after.handle.uri, capture.proposal, cellId) : undefined
        const prediction = await gradeSuggestion(input, signal, grader, requestForCell(requestText, cellId), observe)
        results[index] = { cellId, status: 'graded', ...prediction }
      } catch (error) {
        results[index] = {
          cellId,
          status: 'error',
          error:
            error instanceof Error ? error.message : 'Prediction unavailable',
        }
      }
    }
  }
  await Promise.all([worker(), worker()])
  return results
}
