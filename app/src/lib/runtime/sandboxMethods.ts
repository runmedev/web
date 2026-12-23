import { notebookMethods } from './notebookMethods'

/**
 * Explicit capability boundary. The keys select RPCs, and values describe
 * arguments for discovery. Never enumerate host objects to grant access.
 */
export const sharedMethods = {
  'runme.clear': 'target',
  'runme.clearOutputs': 'target',
  'runme.runAll': 'target',
  'runme.rerun': 'target',
  'runme.getCurrentNotebook': '',
  'runme.help': '',
  embed: 'source, options',
  'tour.show': 'request',
  'tour.dismiss': '',
  'tour.listTargets': '',
  'tour.getUiSnapshot': '',
  'tour.waitForUiChange': 'args',
  'tour.setActivePanel': 'panel',
  'tour.help': '',
  'ui.selectRenderedMarkdown': 'request',
  'ui.openContextMenu': 'request',
  'ui.prepareRenderedComment': 'request',
  'ui.clearSelection': '',
  'ui.help': '',
  'documents.get': 'uri',
  'documents.update': 'uri, content, options',
  'agents.monitor': 'id, options',
  'agents.get': 'id',
  'agents.pause': 'id',
  'agents.resume': 'id',
  'agents.older': 'id',
  'agents.retryHistory': 'id',
  'agents.newer': 'id',
  'agents.latest': 'id',
  'agents.help': '',
  'app.getVersion': '',
  'app.getSessionId': '',
  'app.getSessionID': '',
}

// Notebook cells must not inherit ExecuteCode's account, network,
// storage, release or other application controls simply by sharing a host dispatcher.
export const executeCodeMethods = {
  'notebooks.sync': '{ target, readOnly? }',
  'opfs.exists': 'path',
  'opfs.readText': 'path',
  'opfs.writeText': 'path, text',
  'opfs.readBytes': 'path',
  'opfs.writeBytes': 'path, bytes',
  'opfs.list': 'path',
  'opfs.mkdir': 'path, options',
  'opfs.stat': 'path',
  'opfs.remove': 'path, options',
  'net.get': 'url, options',
  'runme.storageWorkers.list': 'options',
  'runme.storageWorkers.listSessions': 'options',
  'runme.storageWorkers.status': 'options',
  'runme.storageWorkers.readLogs': 'options',
  'runme.storageWorkers.restart': 'options',
  'runme.storageWorkers.help': '',
  'runme.logs.listWorkerSessions': 'options',
  'runme.logs.getWorkerStatus': 'options',
  'runme.logs.readWorkerLogs': 'options',
  'documents.list': '',
  'documentation.list': '',
  'documentation.get': 'name',
  'comments.add': 'args',
  'comments.list': 'args',
  'comments.parseAnchor': 'anchor',
  'comments.resolveAnchor': 'args',
  'comments.reply': 'args',
  'comments.resolve': 'args',
  'comments.reopen': 'args',
  'comments.help': '',
  'comparisons.list': 'args',
  'comparisons.preview': 'args',
  'comparisons.comment': 'args',
  'comparisons.assess': 'args',
  'comparisons.decideCell': 'args',
  'comparisons.help': '',
  'revisions.list': 'args',
  'revisions.label': 'args',
  'revisions.create': 'args',
  'revisions.migrate': 'args',
  'revisions.help': '',
  'suggestions.list': 'args',
  'trainingExamples.extract': 'args',
  'trainingExamples.prepare': 'example',
  'trainingExamples.preview': 'example',
  'trainingExamples.show': 'examples',
  'trainingExamples.encodeSftExample': 'input, accepted',
  'trainingExamples.encodeJsonl': 'rows',
  'trainingExamples.uploadOpenAIJsonl': 'args',
  'trainingExamples.submitTrainingJob': 'args',
  'trainingExamples.getTrainingJob': 'args',
  'trainingExamples.cancel': '',
  'trainingExamples.help': '',
  'suggestionGrader.getSettings': '',
  'suggestionGrader.setSettings': 'args',
  'suggestionGrader.grade': 'args',
  'suggestionGrader.help': '',
  'notebookDiff.listDriveRevisions': 'target',
  'notebookDiff.diffDriveRevision': 'args',
  'notebookDiff.openDiffTab': 'diff',
  'notebookDiff.openConflictDiff': 'args',
  'notebookDiff.listConflictCells': 'args',
  'notebookDiff.restoreDeletedCell': 'args',
  'notebookDiff.restoreAllDeletedCells': 'args',
  'notebookDiff.help': '',
  'app.releases.cached': '',
  'app.releases.activate': 'releaseId',
  'app.releases.pin': '',
  'app.releases.status': '',
  'app.releases.get': '',
  'app.releases.check': 'selection',
  'app.releases.upgrade': '',
  'app.releases.retry': '',
  'app.releases.cancel': '',
  'app.releases.prune': '',
  'app.releases.help': '',
  'app.startGoogleDriveOAuth': 'options',
  'runmeRunners.get': '',
  'runmeRunners.update': 'name, endpoint',
  'runmeRunners.delete': 'name',
  'runmeRunners.getDefault': '',
  'runmeRunners.setDefault': 'name',
  'runmeRunners.help': '',
  'runmeRunners.ensure': 'name, endpoint, options',
  'explorer.mountDrive': 'driveUrl',
  'explorer.removeFolder': 'uri',
  'explorer.editName': 'uri',
  'explorer.renameFolder': 'uri, name',
  'explorer.listFolders': '',
  'explorer.sync': '',
  'explorer.getShowOnlyRunmeFiles': '',
  'explorer.setShowOnlyRunmeFiles': 'enabled',
  'credentials.google.getServiceAccountCredentials': 'serviceAccount, options',
  'credentials.google.setServiceAccountFromFilePath': 'path',
  'drive.authorize': 'options',
  'drive.refreshAuth': 'options',
  'drive.list': 'folder',
  'drive.search': 'request',
  'drive.setCollection': 'file, label',
  'drive.create': 'folder, name',
  'drive.createNotebook': 'folder, name, options',
  'drive.update': 'idOrUri, bytes',
  'drive.saveAsCurrentNotebook': 'folder, name',
}

export type SharedMethod = keyof typeof sharedMethods
export type ExecuteCodeMethod = keyof typeof executeCodeMethods

/** Narrow untrusted wire names before dispatch, including prototype names. */
export function isExecuteCodeMethod(
  method: string
): method is ExecuteCodeMethod {
  return Object.prototype.hasOwnProperty.call(executeCodeMethods, method)
}

export function isSharedMethod(method: string): method is SharedMethod {
  return Object.prototype.hasOwnProperty.call(sharedMethods, method)
}

export const notebookSignatures = Object.fromEntries(
  Object.entries(notebookMethods).map(([name, signature]) => [
    `notebooks.${name}`,
    signature,
  ])
)
export const cellMethods = { ...sharedMethods, ...notebookSignatures }
export const sandboxMethods = { ...cellMethods, ...executeCodeMethods }

/** Adding a method without its host branch is a type error. */
export function unhandledMethod(method: never): never {
  throw new Error(`Unsupported sandbox AppKernel method: ${method}`)
}
