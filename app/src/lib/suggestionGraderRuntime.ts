import type LocalNotebooks from '../storage/local'
import type { ComparisonSelection } from './operationLog/comparisons'
import {
  compareVersions,
  getGraderSettings,
  gradeExample,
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
  return {
    compareVersions: (input: Parameters<typeof compareVersions>[0]) =>
      compareVersions(input, deps.signal),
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
        args.requestText ?? (preview.proposalRequest && preview.proposalRequest.source !== 'unresolved'
          ? preview.proposalRequest.text : undefined)
      )
    },
    help: () =>
      [
        'await suggestionGrader.inspectInstructions() // native prompt SHA-256, sourceCount, selectedCellId and instructionsUri; free of inference calls',
        'suggestionGrader.getSettings() // no secrets returned',
        'suggestionGrader.setSettings({enabled, instructionsUri, organization, project}) // select the Key Vault entry in AI grader settings',
        'await suggestionGrader.grade({target:{uri}, comparison:{startRevisionId,endRevisionId}, cellId, requestText?, includePageContext?}) // sends content to OpenAI; advisory only',
        'await suggestionGrader.compareVersions({versionA, versionB, requestText?, rubric:{version,instructions}, choiceOrder:["A","B","no_preference"]}) // send all three labels once in the desired order. Returns {choice, probabilities, model, rubricVersion, requestId}. Missing distribution returns null.',
        'await suggestionGrader.gradeExample({base, diff, pageContext?, includePageContext?, requestText?, choiceOrder?: "accept-first" | "reject-first", rubric: {version, instructions}}) // accept-first by default. acceptProbability always refers to the accept label. Returns acceptProbability, accepted, model, requestId, rubricVersion',
        'await suggestionGrader.gradePhrase({text, context?}) // advisory Decisions classification',
      ].join('\n'),
  }
}
