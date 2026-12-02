import type { NotebookMutation } from './runtime/runmeConsole'
import type { PreparedExample } from './trainingExamples/payloads'
import { replayContent } from './trainingExamples/payloads'

export function styleGuideInput(guide: string, document: unknown) {
  return [
    "Here's a writing style guide.",
    guide,
    'Use this style guide to decide whether to accept or reject each proposed change to the document. Evaluate each question against this original document.',
    JSON.stringify(document),
  ].join('\n\n')
}

export function mutationQuestion(mutations: unknown) {
  return (
    'Should the reviewer accept this proposed change as submitted? Preserve the document’s meaning and follow the writing style guide.\n\n' +
    JSON.stringify(mutations)
  )
}

/** Translate the historical classifier representation at the transport boundary.
 * Frozen example identities continue to use their original serialized evidence. */
export function styleGuideReview(guide: string, candidate: string) {
  const boundary = '\nProposed edit\n'
  const split = candidate.startsWith('Proposal-time request (evidence)\n')
    ? candidate.lastIndexOf(boundary)
    : -1
  const evidence = JSON.parse(
    split < 0 ? candidate : candidate.slice(split + boundary.length)
  )
  const request = split < 0 ? undefined : candidate.slice(0, split)
  if (!Array.isArray(evidence.initial)) {
    return {
      input: styleGuideInput(guide, { context: evidence.context }),
      question: mutationQuestion([
        {
          op: 'insert',
          at: { index: 0 },
          cells: [
            { kind: 'markup', languageId: 'markdown', value: evidence.text },
          ],
        },
      ]),
    }
  }
  const { initial, operations, pageContext } = evidence as PreparedExample
  const document = replayContent(initial, [])
  const proposed = replayContent(initial, operations)
  const remaining = new Map(document.map((cell) => [cell.cell_id, cell.cell]))
  const final = new Map(proposed.map((cell) => [cell.cell_id, cell.cell]))
  const moved = new Set(
    operations
      .filter((op) => op.kind === 'cell.move')
      .map((op) => op.payload.cell_id)
  )
  const mutations: NotebookMutation[] = []
  // The public editor API repositions a cell by removing and reinserting it.
  // Fold its final text into the insert, since an inserted cell gets a fresh ID.
  for (const [refId, cell] of remaining) {
    if (moved.has(refId) || final.get(refId)?.kind !== cell.kind) {
      mutations.push({ op: 'remove', refIds: [refId] })
      remaining.delete(refId)
    }
  }
  for (const [index, { cell_id: refId, cell }] of proposed.entries()) {
    const previous = remaining.get(refId)
    if (!previous) {
      mutations.push({
        op: 'insert',
        at: { index },
        cells: [
          { kind: cell.kind, languageId: cell.language_id, value: cell.value },
        ],
      })
    } else if (
      previous.value !== cell.value ||
      previous.language_id !== cell.language_id
    ) {
      mutations.push({
        op: 'update',
        refId,
        patch: { value: cell.value, languageId: cell.language_id },
      })
    }
  }
  const cells = document.map(({ cell_id, cell }) => ({
    refId: cell_id,
    kind: cell.kind,
    languageId: cell.language_id,
    value: cell.value,
  }))
  return {
    input: styleGuideInput(guide, {
      cells,
      request,
      pages: pageContext?.before,
    }),
    question: mutationQuestion(
      pageContext
        ? { operations: mutations, proposedPages: pageContext.after }
        : mutations
    ),
  }
}
