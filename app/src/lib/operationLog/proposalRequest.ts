import { parser_pb } from '../../runme/client'

/** An opt-in instruction to share, or a Markdown cell in the suggestion's causal base. */
export type ProposalRequest = { text: string } | { cellId: string }
export type RequestEvidence =
  | { source: 'caller-supplied'; text: string }
  | { source: 'notebook-cell'; cellId: string; heads: string[]; text: string }
  | { source: 'unresolved' }

/** Never trust a caller's claimed authorship, provenance, or a cached copy of a source cell. */
export function resolveProposalRequest(value: unknown, base: parser_pb.Notebook, heads: string[]): RequestEvidence {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1)
    return { source: 'unresolved' }
  if ('text' in value && typeof value.text === 'string' && value.text.trim())
    return { source: 'caller-supplied', text: value.text }
  if ('cellId' in value && typeof value.cellId === 'string' && value.cellId) {
    const matches = base.cells.filter(cell => cell.refId === value.cellId)
    const cell = matches[0]
    if (matches.length === 1 && cell.kind === parser_pb.CellKind.MARKUP &&
        (!cell.languageId || cell.languageId === 'markdown') && cell.value.trim())
      return { source: 'notebook-cell', cellId: cell.refId, heads, text: cell.value }
  }
  return { source: 'unresolved' }
}
