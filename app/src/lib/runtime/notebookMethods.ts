import type { createAppJsGlobals } from './appJsGlobals'

type NotebookHelpers = ReturnType<typeof createAppJsGlobals>['notebooks']

// Only explicitly listed methods can cross the iframe boundary. Adding or
// removing a host helper requires updating its public signature here.
export const notebookMethods = {
  help: 'topic?',
  list: 'query?',
  get: 'target?',
  update: '{ target, expectedRevision?, operations, grade? }',
  delete: 'target',
  execute: '{ target, refIds }',
  refresh: '{ target }',
  requestWriteAccess: '{ target }',
  createPage: 'args',
  listPages: 'args',
  renamePage: 'args',
  movePage: 'args',
  removePage: 'args',
  moveCellToPage: 'args',
  showPage: 'args',
  createLocal: 'name, options?',
  appendCell:
    '{ target?, pageId?, at?, kind, languageId?, value?, metadata?, execute?, reason? }',
  embed: 'source, options?',
  attach:
    'source, { target, folderUri?, mode?, title?, altText?, expectedRevision?, operationId? }',
  normalizeLink: 'text',
  resolve: 'reference?',
  open: 'reference?',
  focus: 'reference?',
  show: 'reference?',
  outputLink: '{ target: { uri }, cellId, outputIndex, itemIndex }',
  shareUrl: 'reference?',
  markdownLink: 'reference?',
  link: 'reference?',
} satisfies Record<keyof NotebookHelpers, string>

export type NotebookMethodName = keyof typeof notebookMethods
export const notebookMethodNames = Object.keys(
  notebookMethods
) as NotebookMethodName[]

/** Use the same discovery text in direct JavaScript and the sandbox. */
export function notebookHelpLines(): string[] {
  return notebookMethodNames.map(
    (name) => `- notebooks.${name}(${notebookMethods[name]})`
  )
}
