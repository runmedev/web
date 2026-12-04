import type { NotebookDiff } from '../notebookDiff/model'
import type { ExtractedExamples, TrainingExample } from './model'
import type { OriginalEditBinding, originalEdit } from './originalEdit'
import type { PreparedExample } from './payloads'

/** A worker job carries a locator, never a cloned notebook history. */
export interface ExampleJob {
  localUri: string
  sourcePath: string
  driveFileId?: string
  name: string
}
export interface ExampleIndex extends ExtractedExamples {
  sourceChecksum: string
  ruleVersion: string
}
export interface ExtractionOptions {
  includeReviewEvidence?: boolean
  includePageContext?: boolean
  sources?: Array<
    'named-revision' | 'cell-decision' | 'blind-cell-verdict' | 'comment'
  >
  syntheticReverse?: boolean
}
export type ExampleRequest =
  | {
      id: number
      kind: 'generate'
      job: ExampleJob
      options?: ExtractionOptions
    }
  | {
      id: number
      kind: 'originalEdit'
      job: ExampleJob
      binding: OriginalEditBinding
    }
  | { id: number; kind: 'preview'; example: TrainingExample }
export interface ExamplePreview {
  input: PreparedExample
  diff: NotebookDiff
}
export type ExampleResponse =
  | { id: number; kind: 'generate'; result: ExampleIndex }
  | {
      id: number
      kind: 'originalEdit'
      result: ReturnType<typeof originalEdit>
    }
  | { id: number; kind: 'preview'; result: ExamplePreview }
  | { id: number; kind: 'error'; error: string }
