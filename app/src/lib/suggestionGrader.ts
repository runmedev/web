import { styleGuideReview } from './styleGuideDecision'
import type { ForecastObserver } from './graderForecasts'
import { LOCAL_FOLDER_URI } from '../storage/local';
import { keyVault } from './keyvault/store';
import { sha256Text } from './markdown/renderedMarkdownProjection';
import { request } from './openaiTraining';
import { appState } from './runtime/AppState';
import { type PageContext, checkedPages, hasPageChange } from './trainingExamples/pageContext';
import { type PreparedExample, normalizePreparedExample } from './trainingExamples/payloads';
import { prepareRecordExample } from './trainingExamples/recordInput';





const storageKey = 'runme.suggestion-grader.v1'
const changedEvent = 'runme-suggestion-grader-changed'
const model = 'gpt-6-luna'
export interface GraderSettings {
  captureForecasts?: boolean
  includePageContext?: boolean
  enabled: boolean
  instructionsUri: string
  keyName: string
  organization: string
  project: string
}
const defaults: GraderSettings = {
  enabled: false,
  instructionsUri: '',
  keyName: '',
  organization: '',
  project: '',
}

/** Read only named preferences. Legacy settings require explicit selection and opt-in. */
function readSettings(): GraderSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}')
    const text = (key: string) =>
      typeof saved?.[key] === 'string' ? saved[key] : ''
    return {
      enabled:
        saved?.enabled === true &&
        !!text('instructionsUri') &&
        !!text('keyName'),
      ...(saved?.captureForecasts === true && {captureForecasts:true}),
      ...(saved?.includePageContext === true && {includePageContext:true}),
      instructionsUri: text('instructionsUri'),
      keyName: text('keyName'),
      organization: text('organization'),
      project: text('project'),
    }
  } catch {
    return defaults
  }
}

export function getGraderSettings() {
  const settings = readSettings()
  const vault = keyVault.getSnapshot()
  const hasSessionKey = vault.sessionNames?.includes(settings.keyName) ?? false
  return {
    ...settings,
    hasSessionKey,
    hasApiKey: hasSessionKey || vault.names.includes(settings.keyName),
  }
}

/** Whitelist fields so neither old plaintext keys nor extra caller fields get persisted. */
export function saveGraderSettings(input: GraderSettings) {
  if (typeof input?.enabled !== 'boolean')
    throw new Error('Choose whether to enable predictions')
  const settings = { ...defaults, enabled: input.enabled, ...(input.captureForecasts === true && {captureForecasts:true}), ...(input.includePageContext === true && {includePageContext:true}) }
  for (const field of [
    'instructionsUri',
    'keyName',
    'organization',
    'project',
  ] as const) {
    if (typeof input[field] !== 'string' || /[\r\n]/.test(input[field]))
      throw new Error('Invalid grader settings')
    settings[field] = input[field].trim()
  }
  if (settings.enabled && !settings.instructionsUri.startsWith('local://file/'))
    throw new Error('Select a mounted instructions notebook.')
  if (settings.enabled && !settings.keyName)
    throw new Error('Select a key from Key Vault.')
  localStorage.setItem(storageKey, JSON.stringify(settings))
  window.dispatchEvent(new Event(changedEvent))
  return getGraderSettings()
}

/** Vault lock, rotation, deletion and cross-tab settings edits invalidate visible results. */
export function subscribeGraderSettings(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (!event.key || event.key === storageKey) listener()
  }
  const unsubscribe = keyVault.subscribe(listener)
  window.addEventListener(changedEvent, listener)
  window.addEventListener('storage', storage)
  return () => {
    unsubscribe()
    window.removeEventListener(changedEvent, listener)
    window.removeEventListener('storage', storage)
  }
}

/** Explorer always includes Local Notebooks, even before any folder is mounted. */
function rubricRoots() {
  return [...new Set([LOCAL_FOLDER_URI, ...appState.getWorkspaceItems()])]
}

export async function* listRubrics(signal: AbortSignal) {
  const store = appState.localNotebooks
  if (!store) throw new Error('Local notebook storage is unavailable.')
  const roots = rubricRoots()
  let after: string | undefined
  do {
    const page = await store.listMountedRubrics(roots, after)
    if (signal.aborted) return
    yield page.rows
    after = page.nextAfter
  } while (after && !signal.aborted)
}

async function resolveRubric(uri: string, flushEditor = true) {
  const store = appState.localNotebooks
  if (!store) throw new Error('Local notebook storage is unavailable.')
  if (flushEditor) await appState.flushOpenNotebook?.(uri)
  return store.resolveGradingInstructions(uri, rubricRoots())
}

export async function readRubric(uri: string, flushEditor = true) {
  return (await resolveRubric(uri, flushEditor)).instructions
}

/** Fingerprint the configured native prompt without resolving credentials or grading. */
export async function inspectInstructions() {
  const instructionsUri = readSettings().instructionsUri
  if (!instructionsUri) throw new Error('Select a mounted instructions notebook.')
  const { instructions, sourceCount, selectedCellId } = await resolveRubric(instructionsUri)
  return { instructionsUri, sha256: await sha256Text(instructions), sourceCount, selectedCellId }
}

export interface GraderPrediction {
  forecastId?: string
  responseSha256?: string
  accepted: boolean
  model: string
  requestId: string | null
}

/** Only a named binary choice is a prediction. Refusals and malformed answers abstain. */
export function parseGraderResponse(value: any): boolean {
  const answer = value?.answers?.[0]
  if (
    !Array.isArray(value?.answers) ||
    value.answers.length !== 1 ||
    answer?.type !== 'choice' ||
    answer.name !== 'review' ||
    !['accept', 'reject'].includes(answer.choice)
  )
    throw new Error('No prediction: expected an accept or reject choice.')
  return answer.choice === 'accept'
}

/** Capture one rubric per grading action, including a multi-cell agent update. */
export async function prepareGrader() {
  const settings = readSettings()
  if (!settings.enabled) throw new Error('AI predictions are not configured')
  const instructions = await readRubric(settings.instructionsUri)
  return { settings, instructions }
}
type Grader = Awaited<ReturnType<typeof prepareGrader>>

type ChoiceOrder = 'accept-first' | 'reject-first'

async function requestChoice(
  candidate: string,
  { settings, instructions }: Grader,
  signal: AbortSignal | undefined,
  name: string,
  choices: readonly string[]
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (settings.organization)
    headers['OpenAI-Organization'] = settings.organization
  if (settings.project) headers['OpenAI-Project'] = settings.project
  const body = JSON.stringify({
        model,
        input: candidate,
        questions: [
          {
            type: 'choice',
            name,
            instructions,
            choices: choices.map((value) => ({ value })),
          },
        ],
      })
  const timeout = AbortSignal.timeout(120000)
  const response = await request(
    '/decisions',
    {
      method: 'POST',
      headers,
      body,
    },
    {
      baseUrl: 'https://api.openai.com/v1',
      apiKey: keyVault.requireValue(settings.keyName),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }
  )
  const result = await response.json()
  return {
    body,
    result,
    model: result.model ?? model,
    requestId: response.headers.get('x-request-id'),
  }
}

async function requestDecision(
  candidate: string,
  grader: Grader,
  signal?: AbortSignal,
  order: ChoiceOrder = 'accept-first'
) {
  const choices =
    order === 'reject-first' ? ['reject', 'accept'] : ['accept', 'reject']
  const review = styleGuideReview(grader.instructions, candidate)
  const response = await requestChoice(
    review.input,
    { ...grader, instructions: review.question },
    signal,
    'review',
    choices
  )
  return { ...response, input: review.input, accepted: parseGraderResponse(response.result) }
}

// A capture failure must never turn a successful advisory answer into a failed grade.
async function captureAnswer(observe: ForecastObserver | undefined, response: Awaited<ReturnType<typeof requestDecision>>,
  instructions: string, choiceOrder: ChoiceOrder) {
  if (!observe) return
  try {
    const probability = response.result.answers[0].probabilities?.find((p: {value:string}) => p.value === 'accept')?.probability
    return await observe({body:response.body,input:response.input,instructions,choiceOrder,requestedModel:model,
      model:response.model,accepted:response.accepted,requestId:response.requestId,
      ...(typeof probability === 'number' && probability >= 0 && probability <= 1 && {acceptProbability:probability})})
  } catch {
    return undefined
  }
}

async function decide(candidate: string, signal?: AbortSignal, snapshot?: Grader, observe?: ForecastObserver): Promise<GraderPrediction> {
  const grader = snapshot ?? await prepareGrader()
  const response = await requestDecision(candidate, grader, signal)
  const receipt = await captureAnswer(observe,response,grader.instructions,'accept-first')
  const {accepted,model,requestId} = response
  return {accepted,model,requestId,...receipt}
}

/** Keep request evidence outside the rubric and preserve the legacy wire input
 * when omitted. A fence absent from the request also handles pasted Markdown.
 */
export function editDecisionInput(input: PreparedExample, requestText?: string) {
  const edit = JSON.stringify(input)
  if (requestText === undefined) return edit
  if (typeof requestText !== 'string')
    throw new Error('Expected requestText to be a string.')
  if (!requestText.trim()) return edit
  const width = Array.from(requestText.matchAll(/`+/g)).reduce(
    (length, run) => Math.max(length, run[0].length + 1),
    3
  )
  const fence = '`'.repeat(width)
  return [
    'Proposal-time request (evidence)',
    fence,
    requestText,
    fence,
    'Proposed edit',
    edit,
  ].join('\n')
}

type FrozenRubric = { version: string; instructions: string }

export function frozenRubric(rubric: FrozenRubric) {
  const settings = readSettings()
  if (!settings.enabled)
    throw new Error(
      'Enable the grader and select its Key Vault entry in AI grader settings.'
    )
  const { version, instructions } = rubric ?? {}
  if (
    typeof version !== 'string' ||
    !version.trim() ||
    typeof instructions !== 'string' ||
    !instructions.trim()
  )
    throw new Error('Provide a rubric version and its frozen instructions.')
  return { settings, version, instructions }
}

const pairLabels = ['A', 'B', 'no_preference'] as const
type PairLabel = (typeof pairLabels)[number]

export async function compareVersions(
  args: {
    versionA: string
    versionB: string
    requestText?: string
    rubric: FrozenRubric
    choiceOrder: PairLabel[]
  },
  signal?: AbortSignal
) {
  const { versionA, versionB, requestText, choiceOrder } = args ?? {}
  if (
    typeof versionA !== 'string' ||
    typeof versionB !== 'string' ||
    (requestText !== undefined && typeof requestText !== 'string')
  )
    throw new Error(
      'Supply versionA and versionB as text, and optionally requestText.'
    )
  if (
    !Array.isArray(choiceOrder) ||
    choiceOrder.length !== pairLabels.length ||
    !pairLabels.every((label) => choiceOrder.includes(label))
  )
    throw new Error(
      'choiceOrder must contain A, B, and no_preference exactly once.'
    )
  const { settings, version, instructions } = frozenRubric(args.rubric)
  const sections: [string, string][] = []
  if (requestText !== undefined)
    sections.push(['Reviewer request', requestText])
  sections.push(['Version A', versionA], ['Version B', versionB])
  // Choose a delimiter absent from all evidence, preserving every source character.
  let sequence = 0
  let boundary = '---RUNME-0---'
  while (sections.some(([, value]) => value.includes(boundary)))
    boundary = '---RUNME-' + ++sequence + '---'
  const evidence = sections
    .map(([label, value]) => [label, boundary, value, boundary].join('\n'))
    .join('\n\n')
  const question =
    'Which version do you prefer under the rubric? Select the preferred version, or no_preference if neither is preferred.\n\n' +
    instructions
  const { result, model, requestId } = await requestChoice(
    evidence,
    { settings, instructions: question },
    signal,
    'preference',
    choiceOrder
  )
  return {
    ...parseNamedChoice(result, 'preference', pairLabels),
    model,
    rubricVersion: version,
    requestId,
  }
}

function parseNamedChoice<T extends string>(
  result: Awaited<ReturnType<typeof requestChoice>>['result'],
  name: string,
  labels: readonly T[]
) {
  const answer = result?.answers?.[0]
  if (
    !Array.isArray(result?.answers) ||
    result.answers.length !== 1 ||
    answer?.name !== name ||
    answer.type !== 'choice' ||
    !labels.includes(answer.choice)
  )
    throw new Error(`Expected one named ${name} choice answer.`)
  let probabilities: Partial<Record<T, number>> | null = null
  if (answer.probabilities != null) {
    if (!Array.isArray(answer.probabilities))
      throw new Error('Invalid choice probability distribution.')
    const entries = new Map<T, number>()
    for (const entry of answer.probabilities) {
      const label = entry?.value
      const p = entry?.probability
      if (
        !labels.includes(label) ||
        entries.has(label) ||
        !Number.isFinite(p) ||
        p < 0 ||
        p > 1
      )
        throw new Error('Invalid choice probability entry.')
      entries.set(label, p)
    }
    probabilities = Object.fromEntries(entries) as Partial<Record<T, number>>
  }
  return { choice: answer.choice as T, probabilities }
}

type RecordedEdit = Parameters<typeof prepareRecordExample>[0] & {
  includePageContext?: boolean
  pageContext?: PageContext
  requestText?: string
  rubric: FrozenRubric
}

function recordedEditInput(args: RecordedEdit) {
  const input = prepareRecordExample(args, args.includePageContext === true)
  if (args.includePageContext === true && args.pageContext)
    input.pageContext = checkedPages(args.pageContext, input)
  if (!input.operations.length && !hasPageChange(input.pageContext))
    throw new Error('No prediction: no content changes')
  return editDecisionInput(input, args.requestText)
}

export async function chooseEditAction(
  args: RecordedEdit & { actions: string[] },
  signal?: AbortSignal
) {
  const actions = Array.isArray(args?.actions) ? [...args.actions] : []
  if (
    actions.length < 2 ||
    actions.length > 4 ||
    actions.some(
      (value) => typeof value !== 'string' || !value || value !== value.trim()
    ) ||
    new Set(actions).size !== actions.length
  )
    throw new Error(
      'Provide 2–4 distinct, nonblank action names without surrounding whitespace.'
    )
  const { settings, version, instructions } = frozenRubric(args.rubric)
  const { result, model, requestId } = await requestChoice(
    recordedEditInput(args),
    { settings, instructions },
    signal,
    'editorial_action',
    actions
  )
  return {
    ...parseNamedChoice(result, 'editorial_action', actions),
    model,
    requestId,
    rubricVersion: version,
  }
}

export async function gradeExample(
  args: RecordedEdit & { choiceOrder?: ChoiceOrder },
  signal?: AbortSignal
) {
  const { choiceOrder = 'accept-first' } = args ?? {}
  if (choiceOrder !== 'accept-first' && choiceOrder !== 'reject-first')
    throw new Error('choiceOrder must be accept-first or reject-first.')
  const rubric = frozenRubric(args?.rubric)
  return gradeFrozenInput(recordedEditInput(args), rubric, choiceOrder, signal)
}

export async function gradeFrozenInput(
  wireInput: string,
  {settings, version, instructions}: ReturnType<typeof frozenRubric>,
  choiceOrder: ChoiceOrder,
  signal?: AbortSignal,
  observe?: ForecastObserver
) {
  if (choiceOrder !== 'accept-first' && choiceOrder !== 'reject-first')
    throw new Error('Specify choiceOrder as accept-first or reject-first.')
  const response = await requestDecision(
    wireInput,
    { settings, instructions },
    signal,
    choiceOrder
  )
  const { result, accepted, model, requestId } = response
  const distribution = result.answers[0].probabilities
  const entries = Array.isArray(distribution)
    ? distribution.filter((entry) => entry?.value === 'accept')
    : []
  const probability = entries[0]?.probability
  if (
    entries.length !== 1 ||
    typeof probability !== 'number' ||
    !Number.isFinite(probability) ||
    probability < 0 ||
    probability > 1
  )
    throw new Error('No accept probability in the Decisions answer.')
  const receipt = await captureAnswer(observe,response,instructions,choiceOrder)
  return {
    accepted,
    ...receipt,
    acceptProbability: probability,
    model,
    requestId,
    rubricVersion: version,
  }
}

export async function gradeSuggestion(
  input: PreparedExample,
  signal?: AbortSignal,
  snapshot?: Grader,
  requestText?: string,
  observe?: ForecastObserver
) {
  const normalized = normalizePreparedExample(input)
  if (input.pageContext) normalized.pageContext = checkedPages(input.pageContext, normalized)
  if (!normalized.operations.length && !hasPageChange(normalized.pageContext))
    throw new Error('No prediction: no content changes')
  return decide(
    editDecisionInput(normalized, requestText),
    signal,
    snapshot,
    observe
  )
}

export async function gradePhrase(
  input: { text: string; context?: string },
  signal?: AbortSignal
) {
  if (
    typeof input?.text !== 'string' ||
    !input.text.trim() ||
    (input.context !== undefined && typeof input.context !== 'string')
  )
    throw new Error('Provide a phrase and optional text context.')
  return decide(
    JSON.stringify({ text: input.text, context: input.context }),
    signal
  )
}