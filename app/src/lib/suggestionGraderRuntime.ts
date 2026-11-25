import { listForecasts, observeForecast } from './graderForecasts'
import { requestForCell, requestForGrading } from './operationLog/proposalRequest'
import {parseOperationLog} from './operationLog/codec'
import {prepareWholeSuggestion, type WholeSuggestionSelection} from './wholeSuggestionGrader'
import type LocalNotebooks from '../storage/local'
import type { ComparisonSelection } from './operationLog/comparisons'
import {
  chooseEditAction,
  compareVersions,
  getGraderSettings,
  gradeExample,
  gradeFrozenInput,
  frozenRubric,
  gradePhrase,
  gradeSuggestion,
  inspectInstructions,
  saveGraderSettings,
} from './suggestionGrader'
import { prepareSuggestionInput } from './suggestionGraderInput'

/** Shared UI/agent path; a concrete notebook and frozen comparison are mandatory. */
export function createSuggestionGraderApi(deps: {
  localStore: () => LocalNotebooks | null
  signal?: AbortSignal
}) {
  const prepareWhole = async (args: WholeSuggestionSelection) => {
    if (!args?.target?.uri?.startsWith('local://file/') || !args.comparison?.start || !args.comparison.end)
      throw new Error('Expected a local target and immutable start and end version references.')
    const store = deps.localStore()
    if (!store) throw new Error('Local notebook store unavailable')
    return prepareWholeSuggestion(parseOperationLog(await store.loadContent(args.target.uri)).operations, args)
  }
  return {
    prepareWholeSuggestion: prepareWhole,
    async listForecasts(args: {target:{uri:string}; ownerPrincipal?:string}) {
      const store = deps.localStore()
      if (!store || !args?.target?.uri?.startsWith('local://file/')) throw new Error('Expected a local notebook target.')
      return listForecasts(parseOperationLog(await store.loadContent(args.target.uri)), args.ownerPrincipal)
    },
    async gradeWholeSuggestion(args: WholeSuggestionSelection & {
      rubric: {version:string; instructions:string}
      choiceOrder:'accept-first'|'reject-first'
      expectedContentSha256?:string
    }) {
      const {input,...binding}=await prepareWhole(args)
      if (args.expectedContentSha256 !== undefined && args.expectedContentSha256 !== binding.contentSha256)
        throw new Error('Prepared whole-suggestion digest does not match.')
      const store = deps.localStore()
      const observe = store && getGraderSettings().captureForecasts ? observeForecast(store,args.target.uri,args.comparison) : undefined
      const prediction = await gradeFrozenInput(input, frozenRubric(args.rubric),args.choiceOrder,deps.signal,observe)
      return {...binding,choiceOrder:args.choiceOrder,...prediction}
    },
    compareVersions: (input: Parameters<typeof compareVersions>[0]) =>
      compareVersions(input, deps.signal),
    chooseEditAction: (input: Parameters<typeof chooseEditAction>[0]) =>
      chooseEditAction(input, deps.signal),
    gradeExample: (input: Parameters<typeof gradeExample>[0]) =>
      gradeExample(input, deps.signal),
    gradePhrase: (input: Parameters<typeof gradePhrase>[0]) =>
      gradePhrase(input, deps.signal),
    getSettings: getGraderSettings,
    inspectInstructions,
    // A sandbox caller may update preferences but cannot authorize a different vault secret.
    setSettings(input: Parameters<typeof saveGraderSettings>[0]) {
      const selected = getGraderSettings().keyName
      if (input.keyName !== undefined && input.keyName !== selected)
        throw new Error('Select the key in AI grader settings.')
      return saveGraderSettings({ ...input, keyName: selected })
    },
    async grade(args: {
      target: { uri: string }
      includePageContext?: boolean
      comparison: ComparisonSelection
      requestText?: string
      cellId: string
    }) {
      if (
        !args?.target?.uri?.startsWith('local://file/') ||
        !args.cellId ||
        !args.comparison
      )
        throw new Error('Expected target.uri, comparison and cellId')
      const store = deps.localStore()
      if (!store) throw new Error('Local notebook store unavailable')
      const preview = await store.previewNotebookComparison(
        args.target.uri,
        args.comparison
      )
      return gradeSuggestion(
        prepareSuggestionInput(preview, args.cellId, (args.includePageContext ?? getGraderSettings().includePageContext) === true && preview.proposalPagesAvailable === true),
        deps.signal,
        undefined,
        args.requestText ?? requestForCell(requestForGrading(preview.proposalRequest), args.cellId),
        getGraderSettings().captureForecasts ? observeForecast(store,args.target.uri,args.comparison,args.cellId) : undefined
      )
    },
    help: () =>
      [
        'await suggestionGrader.listForecasts({target:{uri},ownerPrincipal?}) // read durable predictions and causal review evidence',
        'await suggestionGrader.prepareWholeSuggestion({target:{uri},comparison:{start,end},requestText?,includePageContext?}) // exact wire input, contentSha256, suggestionId, operationIds, cellIds; no inference',
        'await suggestionGrader.gradeWholeSuggestion({...selection,rubric:{version,instructions},choiceOrder,expectedContentSha256?}) // one whole-suggestion decision',
        'await suggestionGrader.inspectInstructions() // native prompt SHA-256, sourceCount, selectedCellId and instructionsUri; free of inference calls',
        'suggestionGrader.getSettings() // no secrets returned',
        'suggestionGrader.setSettings({enabled, instructionsUri, organization, project}) // select the Key Vault entry in AI grader settings',
        'await suggestionGrader.grade({target:{uri}, comparison:{startRevisionId,endRevisionId}, cellId, requestText?, includePageContext?}) // sends content to OpenAI; advisory only',
        'await suggestionGrader.compareVersions({versionA, versionB, requestText?, rubric:{version,instructions}, choiceOrder:["A","B","no_preference"]}) // send all three labels once in the desired order. Returns {choice, probabilities, model, rubricVersion, requestId}. Missing distribution returns null.',
        'await suggestionGrader.chooseEditAction({base,diff,requestText?,pageContext?,includePageContext?,rubric:{version,instructions},actions}) // One question with 2–4 distinct action names in caller order. Returns choice, probabilities, model, requestId, rubricVersion.',
        'await suggestionGrader.gradeExample({base, diff, pageContext?, includePageContext?, requestText?, choiceOrder?: "accept-first" | "reject-first", rubric: {version, instructions}}) // accept-first by default. acceptProbability always refers to the accept label. Returns acceptProbability, accepted, model, requestId, rubricVersion',
        'await suggestionGrader.gradePhrase({text, context?}) // advisory Decisions classification',
      ].join('\n'),
  }
}
