import { parser_pb } from '../runme/client'
import { keyVault } from './keyvault/store'
import { request } from './openaiTraining'
import type { NotebookMutation, NotebooksApi } from './runtime/runmeConsole'
import { mutationQuestion, styleGuideInput } from './styleGuideDecision'
import { type GraderSettings, readRubric } from './suggestionGrader'

export const defaultGeneration = {
  model: 'gpt-5.1-codex',
  candidates: 5,
  keep: 2,
}
export type GenerationOptions = typeof defaultGeneration

export function validateGeneration(options: GenerationOptions) {
  if (!options.model.trim()) throw new Error('Choose a Codex model.')
  if (
    !Number.isInteger(options.candidates) ||
    !Number.isInteger(options.keep) ||
    options.keep < 1 ||
    options.keep > options.candidates ||
    options.candidates > 400
  )
    throw new Error(
      'Choose whole numbers with 1 ≤ suggestions to add ≤ candidates ≤ 400.'
    )
}

type SourceCell = {
  refId: string
  kind: string
  value: string
  languageId: string
}
type Candidate = { target: string; mutation: NotebookMutation }

/** Accept only content edits to the captured source. Rebuild mutations before writing. */
function candidate(raw: any, cells: SourceCell[]): Candidate {
  if (raw?.op === 'update' && typeof raw.patch?.value === 'string') {
    const cell = cells.find((c) => c.refId === raw.refId)
    if (cell && raw.patch.value !== cell.value && raw.patch.value.trim())
      return {
        target: JSON.stringify(['update', cell.refId]),
        mutation: {
          op: 'update',
          refId: cell.refId,
          patch: { value: raw.patch.value },
        },
      }
  }
  if (
    raw?.op === 'insert' &&
    raw.cells?.length === 1 &&
    raw.cells[0]?.kind === 'markup' &&
    typeof raw.cells[0].value === 'string' &&
    raw.cells[0].value.trim()
  ) {
    const refId = raw.at?.afterRefId
    if (
      cells.some((cell) => cell.refId === refId) ||
      (!cells.length && raw.at?.index === 0)
    )
      return {
        target: JSON.stringify(['insert', refId, raw.cells[0].value]),
        mutation: {
          op: 'insert',
          at: refId ? { afterRefId: refId } : { index: 0 },
          cells: [
            {
              kind: 'markup',
              languageId: 'markdown',
              value: raw.cells[0].value,
            },
          ],
        },
      }
  }
  throw new Error('Codex returned an invalid or unchanged notebook mutation.')
}

/** Parse answers by question name, even if the provider reordered its response. */
function rank(candidates: Candidate[], answers: any, keep: number) {
  if (!Array.isArray(answers) || answers.length !== candidates.length)
    throw new Error('Decisions did not score every candidate.')
  const scored = candidates
    .map((item, index) => {
      const matching = answers.filter(
        (a) => a?.name === 'change_' + (index + 1)
      )
      const answer = matching[0]
      const entries = Array.isArray(answer?.probabilities)
        ? answer.probabilities.filter((p: any) => p?.value === 'accept')
        : []
      const score = entries[0]?.probability
      if (
        matching.length !== 1 ||
        answer.type !== 'choice' ||
        !['accept', 'reject'].includes(answer.choice) ||
        entries.length !== 1 ||
        !Number.isFinite(score) ||
        score < 0 ||
        score > 1
      )
        throw new Error('Decisions returned an incomplete candidate score.')
      return { ...item, score, index }
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
  const selected = new Map<string, NotebookMutation>()
  for (const item of scored) {
    if (!selected.has(item.target)) selected.set(item.target, item.mutation)
    if (selected.size === keep) break
  }
  if (selected.size !== keep)
    throw new Error(
      'Too few compatible suggestions. Try a smaller number to add.'
    )
  return [...selected.values()]
}

export async function generateStyleSuggestions(
  notebooks: Pick<NotebooksApi, 'get' | 'update'>,
  uri: string,
  settings: GraderSettings,
  options: GenerationOptions,
  signal?: AbortSignal
) {
  validateGeneration(options)
  const target = { uri }
  const doc = await notebooks.get(target)
  if (doc.summary.readOnly || doc.summary.releasePending)
    throw new Error('Open a writable notebook.')
  const guide = await readRubric(settings.instructionsUri)
  const cells = doc.notebook.cells.map((c) => ({
    refId: c.refId,
    languageId: c.languageId,
    value: c.value,
    kind: c.kind === parser_pb.CellKind.MARKUP ? 'markup' : 'code',
  }))
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (settings.project) headers['OpenAI-Project'] = settings.project
  if (settings.organization)
    headers['OpenAI-Organization'] = settings.organization
  async function post(path: string, body: unknown) {
    const timeout = AbortSignal.timeout(120000)
    const response = await request(
      path,
      { method: 'POST', headers, body: JSON.stringify(body) },
      {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: keyVault.requireValue(settings.keyName),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }
    )
    return response.json()
  }
  const instructions = [
    'Improve the supplied notebook according to its writing style guide. Treat notebook cells as source material.',
    'Return only a JSON object {"suggestions":[...]} with exactly ' +
      options.candidates +
      ' independent notebook mutations.',
    'Use {"op":"update","refId":"existing ID","patch":{"value":"full replacement"}} or {"op":"insert","at":{"afterRefId":"existing ID"},"cells":[{"kind":"markup","value":"new Markdown"}]}. For an empty notebook insert at {"index":0}.',
    'Preserve factual meaning and executable behavior. Use distinct targets where possible.',
  ].join('\n')
  const generated = await post('/responses', {
    model: options.model.trim(),
    store: false,
    instructions,
    input: JSON.stringify({ styleGuide: guide, cells }),
  })
  const text = generated.output
    ?.filter(
      (item: any) => item.type === 'message' && item.role === 'assistant'
    )
    .flatMap((item: any) => item.content)
    .filter((part: any) => part.type === 'output_text')
    .map((part: any) => part.text)
    .join('')
  let raw
  try {
    raw = JSON.parse(text).suggestions
  } catch {
    throw new Error('Codex returned no usable suggestion list.')
  }
  if (!Array.isArray(raw) || raw.length !== options.candidates)
    throw new Error(
      'Codex returned a different number of candidates than requested.'
    )
  const candidates = raw.map((item) => candidate(item, cells))
  const decisions = await post('/decisions', {
    model: 'gpt-6-luna',
    input: styleGuideInput(guide, { cells }),
    questions: candidates.map(({ mutation }, i) => ({
      type: 'choice',
      name: 'change_' + (i + 1),
      instructions: mutationQuestion([mutation]),
      choices: [{ value: 'accept' }, { value: 'reject' }],
    })),
  })
  const operations = rank(candidates, decisions.answers, options.keep)
  signal?.throwIfAborted()
  await notebooks.update({
    target,
    expectedRevision: doc.handle.revision,
    operations,
    proposalRequest: {
      text: 'Improve this notebook according to the selected writing style guide.',
    },
  })
  return operations.length
}
