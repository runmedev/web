import { appLogger } from '../logging/runtime'
import { SANDBOX_NOTEBOOKS_API_METHODS } from './notebooksApiBridge'
import { makeJsonSafe } from './runmeConsole'

type KernelHooks = {
  onStdout?: (data: string) => void
  onStderr?: (data: string) => void
  onExit?: (exitCode: number) => void
}

type RunOptions = {
  signal?: AbortSignal | null
}

type SandboxBridge = {
  call: (method: string, args: unknown[]) => Promise<unknown> | unknown
}

type SerializedHostError = {
  name: string
  message: string
  code?: string
  details?: unknown
}

type SandboxMessage =
  | { type: 'ready' }
  | { type: 'stdout'; data?: string }
  | { type: 'stderr'; data?: string }
  | { type: 'exit'; exitCode?: number }
  | { type: 'host-call'; callId?: number; method?: string; args?: unknown[] }

type SandboxSession = {
  iframe: HTMLIFrameElement
  port: MessagePort
  dispose: () => void
}

const SANDBOX_INIT_MESSAGE = 'runme-appkernel-sandbox-init'
const LOAD_TIMEOUT_MS = 3_000
const READY_TIMEOUT_MS = 3_000

function serializeHostError(error: unknown): string | SerializedHostError {
  const message = error instanceof Error ? error.message : String(error)
  if (!error || typeof error !== 'object') {
    return message
  }

  const candidate = error as {
    name?: unknown
    code?: unknown
    details?: unknown
  }
  if (typeof candidate.code !== 'string' && candidate.details === undefined) {
    return message
  }

  return makeJsonSafe({
    name: typeof candidate.name === 'string' ? candidate.name : 'Error',
    message,
    ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
    ...(candidate.details !== undefined ? { details: candidate.details } : {}),
  })
}

const DEFAULT_SANDBOX_ALLOWED_METHODS = [
  'runme.storageWorkers.list',
  'runme.storageWorkers.listSessions',
  'runme.logs.listWorkerSessions',
  'runme.logs.getWorkerStatus',
  'runme.logs.readWorkerLogs',
  'runme.storageWorkers.status',
  'runme.storageWorkers.readLogs',
  'runme.storageWorkers.restart',
  'runme.storageWorkers.help',
  'agents.monitor',
  'agents.get',
  'agents.pause',
  'agents.resume',
  'agents.older',
  'agents.retryHistory',
  'agents.newer',
  'agents.latest',
  'agents.help',
  'runme.clear',
  'runme.clearOutputs',
  'runme.runAll',
  'runme.rerun',
  'runme.getCurrentNotebook',
  'runme.help',
  'tour.show',
  'tour.dismiss',
  'tour.listTargets',
  'tour.getUiSnapshot',
  'tour.waitForUiChange',
  'tour.setActivePanel',
  'tour.help',
  'ui.selectRenderedMarkdown',
  'ui.openContextMenu',
  'ui.prepareRenderedComment',
  'ui.clearSelection',
  'ui.help',
  'embed',
  'notebookDiff.listDriveRevisions',
  'notebookDiff.diffDriveRevision',
  'notebookDiff.openDiffTab',
  'notebookDiff.openConflictDiff',
  'notebookDiff.listConflictCells',
  'notebookDiff.restoreDeletedCell',
  'notebookDiff.restoreAllDeletedCells',
  'notebookDiff.help',
  'trainingExamples.extract',
  'suggestionGrader.listForecasts',
  'suggestionGrader.inspectInstructions',
  'suggestionGrader.getSettings',
  'suggestionGrader.setSettings',
  'suggestionGrader.grade',
  'suggestionGrader.compareVersions',
  'suggestionGrader.prepareWholeSuggestion',
  'suggestionGrader.gradeWholeSuggestion',
  'suggestionGrader.chooseEditAction',
  'suggestionGrader.gradeExample',
  'suggestionGrader.gradePhrase',
  'suggestionGrader.help',
  'trainingExamples.prepareOriginalEdit',
  'trainingExamples.prepare',
  'trainingExamples.preview',
  'trainingExamples.show',
  'trainingExamples.encodeSftExample',
  'trainingExamples.encodeJsonl',
  'trainingExamples.uploadOpenAIJsonl',
  'trainingExamples.submitTrainingJob',
  'trainingExamples.getTrainingJob',
  'trainingExamples.cancel',
  'trainingExamples.help',
  'app.getVersion',
  'app.releases.get',
  'app.releases.cached',
  'app.releases.activate',
  'app.releases.pin',
  'app.releases.status',
  'app.releases.check',
  'app.releases.upgrade',
  'app.releases.retry',
  'app.releases.cancel',
  'app.releases.prune',
  'app.releases.help',
  'app.getSessionId',
  'app.getSessionID',
  'app.startGoogleDriveOAuth',
  'runmeRunners.get',
  'runmeRunners.update',
  'runmeRunners.delete',
  'runmeRunners.getDefault',
  'runmeRunners.setDefault',
  'runmeRunners.help',
  'runmeRunners.ensure',
  'explorer.mountDrive',
  'explorer.removeFolder',
  'explorer.editName',
  'explorer.renameFolder',
  'explorer.listFolders',
  'explorer.sync',
  'credentials.google.getServiceAccountCredentials',
  'credentials.google.setServiceAccountFromFilePath',
  'drive.authorize',
  'drive.refreshAuth',
  'drive.readJournal',
  'drive.list',
  'drive.search',
  'drive.create',
  'drive.update',
  'drive.saveAsCurrentNotebook',
  'documents.list',
  'documents.get',
  'documents.update',
  'documentation.list',
  'documentation.get',
  'comments.list',
  'comments.add',
  'comparisons.list',
  'comparisons.preview',
  'revisions.list',
  'revisions.label',
  'revisions.create',
  'revisions.migrate',
  'revisions.help',
  'comparisons.help',
  'comparisons.comment',
  'comparisons.assess',
  'comparisons.decideCell',
  'suggestions.list',
  'comments.parseAnchor',
  'comments.resolveAnchor',
  'comments.reply',
  'comments.resolve',
  'comments.reopen',
  'comments.help',
  ...SANDBOX_NOTEBOOKS_API_METHODS,
  'notebooks.attach',
  'notebooks.createScratch',
  'notebooks.createLocal',
  'notebooks.appendCell',
  'notebooks.embed',
]

const LOW_LEVEL_SANDBOX_ALLOWED_METHODS = [
  'opfs.exists',
  'opfs.readText',
  'opfs.writeText',
  'opfs.readBytes',
  'opfs.writeBytes',
  'opfs.list',
  'opfs.mkdir',
  'opfs.stat',
  'opfs.remove',
  'net.get',
]

export const CODE_MODE_SANDBOX_ALLOWED_METHODS = [
  ...DEFAULT_SANDBOX_ALLOWED_METHODS,
  ...LOW_LEVEL_SANDBOX_ALLOWED_METHODS,
]

export function buildSandboxSrcDoc(options: {
  enableOpfs: boolean
  enableNet: boolean
}): string {
  const opfsHelper = options.enableOpfs
    ? `
        const opfs = {
          exists: (path) => hostCall("opfs.exists", [path]),
          readText: (path) => hostCall("opfs.readText", [path]),
          writeText: (path, text) => hostCall("opfs.writeText", [path, text]),
          readBytes: (path) => hostCall("opfs.readBytes", [path]),
          writeBytes: (path, bytes) => hostCall("opfs.writeBytes", [path, bytes]),
          list: (path) => hostCall("opfs.list", [path]),
          mkdir: (path, options) => hostCall("opfs.mkdir", [path, options]),
          stat: (path) => hostCall("opfs.stat", [path]),
          remove: (path, options) => hostCall("opfs.remove", [path, options]),
          help: () => {
            consoleProxy.log("opfs.exists(path)");
            consoleProxy.log("opfs.readText(path)");
            consoleProxy.log("opfs.writeText(path, text)");
            consoleProxy.log("opfs.readBytes(path)");
            consoleProxy.log("opfs.writeBytes(path, bytes)");
            consoleProxy.log("opfs.list(path)");
            consoleProxy.log("opfs.mkdir(path, { recursive? })");
            consoleProxy.log("opfs.stat(path)");
            consoleProxy.log("opfs.remove(path, { recursive? })");
            consoleProxy.log("opfs.help()");
          },
        };
      `
    : 'const opfs = undefined;'

  const netHelper = options.enableNet
    ? `
        const net = {
          get: (url, options) => hostCall("net.get", [url, options]),
          help: () => {
            consoleProxy.log("net.get(url, { headers?, responseType? })");
            consoleProxy.log("net.help()");
          },
        };
      `
    : 'const net = undefined;'

  const opfsHelpLines = options.enableOpfs
    ? `
          consoleProxy.log("- opfs.exists(path)");
          consoleProxy.log("- opfs.readText(path)");
          consoleProxy.log("- opfs.writeText(path, text)");
          consoleProxy.log("- opfs.readBytes(path)");
          consoleProxy.log("- opfs.writeBytes(path, bytes)");
          consoleProxy.log("- opfs.list(path)");
          consoleProxy.log("- opfs.mkdir(path, { recursive? })");
          consoleProxy.log("- opfs.stat(path)");
          consoleProxy.log("- opfs.remove(path, { recursive? })");
          consoleProxy.log("- opfs.help()");
      `
    : ''

  const netHelpLines = options.enableNet
    ? `
          consoleProxy.log("- net.get(url, { headers?, responseType? })");
          consoleProxy.log("- net.help()");
      `
    : ''

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body>
    <script>
      (() => {
        let port = null;
        let callCounter = 0;
        const pending = new Map();

        const formatArgs = (args) =>
          args
            .map((value) => {
              if (typeof value === "string") {
                return value;
              }
              try {
                return JSON.stringify(
                  value,
                  (_key, item) => (typeof item === "bigint" ? item.toString() : item),
                );
              } catch {
                return String(value);
              }
            })
            .join(" ") + "\\n";

        const formatTableCell = (value) => {
          if (value === undefined) {
            return "";
          }
          if (typeof value === "bigint") {
            return value.toString();
          }
          if (value && typeof value === "object") {
            try {
              return JSON.stringify(
                value,
                (_key, item) => (typeof item === "bigint" ? item.toString() : item),
              );
            } catch {
              return String(value);
            }
          }
          return String(value);
        };

        const formatTable = (data, columns) => {
          if (!Array.isArray(data)) {
            return formatArgs([data]);
          }
          const normalizedRows = data.map((row, index) => {
            if (row && typeof row === "object" && !Array.isArray(row)) {
              return { index, values: row };
            }
            return { index, values: { value: row } };
          });
          const selectedColumns = Array.isArray(columns) && columns.length > 0
            ? columns
            : Array.from(
                normalizedRows.reduce((seen, row) => {
                  Object.keys(row.values).forEach((key) => seen.add(key));
                  return seen;
                }, new Set()),
              );
          const headers = ["(index)", ...selectedColumns];
          const lines = [
            headers.join("\\t"),
            ...normalizedRows.map((row) =>
              [row.index, ...selectedColumns.map((key) => row.values[key])]
                .map(formatTableCell)
                .join("\\t"),
            ),
          ];
          return lines.join("\\n") + "\\n";
        };

        const post = (payload) => {
          if (!port) {
            return;
          }
          port.postMessage(payload);
        };

        const hostCall = (method, args = []) =>
          new Promise((resolve, reject) => {
            if (!port) {
              reject(new Error("Sandbox host bridge is unavailable."));
              return;
            }
            callCounter += 1;
            const callId = callCounter;
            pending.set(callId, { resolve, reject });
            post({ type: "host-call", callId, method, args });
          });

        const createHostError = (payload) => {
          if (payload && typeof payload === "object") {
            const error = new Error(String(payload.message ?? "Host call failed"));
            if (typeof payload.name === "string") {
              error.name = payload.name;
            }
            if (typeof payload.code === "string") {
              error.code = payload.code;
            }
            if ("details" in payload) {
              error.details = payload.details;
            }
            return error;
          }
          return new Error(String(payload ?? "Host call failed"));
        };

        const consoleProxy = {
          log: (...args) => post({ type: "stdout", data: formatArgs(args) }),
          info: (...args) => post({ type: "stdout", data: formatArgs(args) }),
          table: (data, columns) => post({ type: "stdout", data: formatTable(data, columns) }),
          warn: (...args) => post({ type: "stderr", data: formatArgs(args) }),
          error: (...args) => post({ type: "stderr", data: formatArgs(args) }),
        };

        const runme = {
          storageWorkers: {
            list: (options) => hostCall("runme.storageWorkers.list", [options]),
            listSessions: (options) => hostCall("runme.storageWorkers.listSessions", [options]),
            status: (options) => hostCall("runme.storageWorkers.status", [options]),
            readLogs: (options) => hostCall("runme.storageWorkers.readLogs", [options]),
            restart: (options) => hostCall("runme.storageWorkers.restart", [options]),
            help: () => hostCall("runme.storageWorkers.help", []),
          },
          logs: {
            listWorkerSessions: (options) => hostCall("runme.logs.listWorkerSessions", [options]),
            getWorkerStatus: (options) => hostCall("runme.logs.getWorkerStatus", [options]),
            readWorkerLogs: (options) => hostCall("runme.logs.readWorkerLogs", [options]),
          },
          clear: (target) => hostCall("runme.clear", [target]),
          clearOutputs: (target) => hostCall("runme.clearOutputs", [target]),
          runAll: (target) => hostCall("runme.runAll", [target]),
          rerun: (target) => hostCall("runme.rerun", [target]),
          getCurrentNotebook: () => hostCall("runme.getCurrentNotebook", []),
          help: () => hostCall("runme.help", []),
        };
        const embed = (source, options) => hostCall("embed", [source, options]);
        const tour = {
          show: (request) => hostCall("tour.show", [request]),
          dismiss: () => hostCall("tour.dismiss", []),
          listTargets: () => hostCall("tour.listTargets", []),
          getUiSnapshot: () => hostCall("tour.getUiSnapshot", []),
          waitForUiChange: (args) => hostCall("tour.waitForUiChange", [args]),
          setActivePanel: (panel) => hostCall("tour.setActivePanel", [panel]),
          help: () => hostCall("tour.help", []),
        };
        const ui = {
          selectRenderedMarkdown: (request) => hostCall("ui.selectRenderedMarkdown", [request]),
          openContextMenu: (request) => hostCall("ui.openContextMenu", [request]),
          prepareRenderedComment: (request) => hostCall("ui.prepareRenderedComment", [request]),
          clearSelection: () => hostCall("ui.clearSelection", []),
          help: () => hostCall("ui.help", []),
        };

        ${opfsHelper}

        ${netHelper}

        const createSandboxNotebooksApiClient = (callHost) => ({
          help: (topic) => callHost("notebooks.help", [topic]),
          list: (query) => callHost("notebooks.list", [query]),
          get: (target) => callHost("notebooks.get", [target]),
          update: (args) => callHost("notebooks.update", [args]),
          delete: (target) => callHost("notebooks.delete", [target]),
          execute: (args) => callHost("notebooks.execute", [args]),
          refresh: (args) => callHost("notebooks.refresh", [args]),
          requestWriteAccess: (args) => callHost("notebooks.requestWriteAccess", [args]),
          createPage: (args) => callHost("notebooks.createPage", [args]),
          showPage: (args) => callHost("notebooks.showPage", [args]),
          moveCellToPage: (args) => callHost("notebooks.moveCellToPage", [args]),
          removePage: (args) => callHost("notebooks.removePage", [args]),
          movePage: (args) => callHost("notebooks.movePage", [args]),
          renamePage: (args) => callHost("notebooks.renamePage", [args]),
          listPages: (args) => callHost("notebooks.listPages", [args]),
          createScratch: (name) => callHost("notebooks.createScratch", [name]),
          createLocal: (name, options) => callHost("notebooks.createLocal", [name, options]),
          appendCell: (args) => callHost("notebooks.appendCell", [args]),
          embed: (source, options) => callHost("notebooks.embed", [source, options]),
          attach: (source, options) => callHost("notebooks.attach", [source, options]),
          normalizeLink: (text) => callHost("notebooks.normalizeLink", [text]),
          resolve: (reference) => callHost("notebooks.resolve", [reference]),
          open: (reference) => callHost("notebooks.open", [reference]),
          focus: (reference) => callHost("notebooks.focus", [reference]),
          show: (reference) => callHost("notebooks.show", [reference]),
          outputLink: (args) => callHost("notebooks.outputLink", [args]),
          shareUrl: (reference) => callHost("notebooks.shareUrl", [reference]),
          markdownLink: (reference) => callHost("notebooks.markdownLink", [reference]),
          link: (reference) => callHost("notebooks.link", [reference]),
        });

        const notebooks = createSandboxNotebooksApiClient(hostCall);
        const documents = {
          list: () => hostCall("documents.list", []),
          get: (uri) => hostCall("documents.get", [uri]),
          update: (uri, content, options) => hostCall("documents.update", [uri, content, options]),
          help: () => {
            consoleProxy.log("documents.list()");
            consoleProxy.log("documents.get(uri)");
            consoleProxy.log("documents.update(uri, content, { mimeType?, expectedVersion?, flush? })");
          },
        };
        const documentation = {
          list: () => hostCall("documentation.list", []),
          get: (name) => hostCall("documentation.get", [name]),
          help: () => {
            consoleProxy.log("await documentation.list()");
            consoleProxy.log("await documentation.get(name)");
          },
        };
        const comments = {
          add: (args) => hostCall("comments.add", [args]),
          list: (args) => hostCall("comments.list", [args]),
          parseAnchor: (anchor) => hostCall("comments.parseAnchor", [anchor]),
          resolveAnchor: (args) => hostCall("comments.resolveAnchor", [args]),
          reply: (args) => hostCall("comments.reply", [args]),
          resolve: (args) => hostCall("comments.resolve", [args]),
          reopen: (args) => hostCall("comments.reopen", [args]),
          help: () => hostCall("comments.help", []),
        };
        const comparisons = {
          list: (args) => hostCall("comparisons.list", [args]),
          preview: (args) => hostCall("comparisons.preview", [args]),
          comment: (args) => hostCall("comparisons.comment", [args]),
          assess: (args) => hostCall("comparisons.assess", [args]),
          decideCell: (args) => hostCall("comparisons.decideCell", [args]),
          help: () => hostCall("comparisons.help", []),
        };
        const revisions = {
          list: (args) => hostCall("revisions.list", [args]),
          label: (args) => hostCall("revisions.label", [args]),
          create: (args) => hostCall("revisions.create", [args]),
          migrate: (args) => hostCall("revisions.migrate", [args]),
          help: () => hostCall("revisions.help", []),
        };
        const suggestions = { list: (args) => hostCall("suggestions.list", [args]) };
        const trainingExamples = {
          extract: (args) => hostCall("trainingExamples.extract", [args]),
          prepareOriginalEdit: (args) => hostCall("trainingExamples.prepareOriginalEdit", [args]),
          prepare: (example) => hostCall("trainingExamples.prepare", [example]),
          preview: (example) => hostCall("trainingExamples.preview", [example]),
          show: (examples) => hostCall("trainingExamples.show", [examples]),
          encodeSftExample: (input, accepted) => hostCall("trainingExamples.encodeSftExample", [input, accepted]),
          encodeJsonl: (rows) => hostCall("trainingExamples.encodeJsonl", [rows]),
          uploadOpenAIJsonl: (args) => hostCall("trainingExamples.uploadOpenAIJsonl", [args]),
          submitTrainingJob: (args) => hostCall("trainingExamples.submitTrainingJob", [args]),
          getTrainingJob: (args) => hostCall("trainingExamples.getTrainingJob", [args]),
          cancel: () => hostCall("trainingExamples.cancel", []),
          help: () => hostCall("trainingExamples.help", []),
        };
        const suggestionGrader = {
          listForecasts: (args) => hostCall("suggestionGrader.listForecasts", [args]),
          inspectInstructions: () => hostCall("suggestionGrader.inspectInstructions", []),
          getSettings: () => hostCall("suggestionGrader.getSettings", []),
          setSettings: (args) => hostCall("suggestionGrader.setSettings", [args]),
          grade: (args) => hostCall("suggestionGrader.grade", [args]),
          compareVersions: (args) => hostCall("suggestionGrader.compareVersions", [args]),
          prepareWholeSuggestion: (args) => hostCall("suggestionGrader.prepareWholeSuggestion", [args]),
          gradeWholeSuggestion: (args) => hostCall("suggestionGrader.gradeWholeSuggestion", [args]),
          chooseEditAction: (args) => hostCall("suggestionGrader.chooseEditAction", [args]),
          gradeExample: (args) => hostCall("suggestionGrader.gradeExample", [args]),
          gradePhrase: (args) => hostCall("suggestionGrader.gradePhrase", [args]),
          help: () => hostCall("suggestionGrader.help", []),
        };
        const agents = {
          monitor: (id, options) => hostCall("agents.monitor", [id, options]),
          get: (id) => hostCall("agents.get", [id]),
          pause: (id) => hostCall("agents.pause", [id]),
          resume: (id) => hostCall("agents.resume", [id]),
          older: (id) => hostCall("agents.older", [id]),
          retryHistory: (id) => hostCall("agents.retryHistory", [id]),
          newer: (id) => hostCall("agents.newer", [id]),
          latest: (id) => hostCall("agents.latest", [id]),
          help: () => hostCall("agents.help", []),
        };
        const notebookDiff = {
          listDriveRevisions: (target) => hostCall("notebookDiff.listDriveRevisions", [target]),
          diffDriveRevision: (args) => hostCall("notebookDiff.diffDriveRevision", [args]),
          openDiffTab: (diff) => hostCall("notebookDiff.openDiffTab", [diff]),
          openConflictDiff: (args) => hostCall("notebookDiff.openConflictDiff", [args]),
          listConflictCells: (args) => hostCall("notebookDiff.listConflictCells", [args]),
          restoreDeletedCell: (args) => hostCall("notebookDiff.restoreDeletedCell", [args]),
          restoreAllDeletedCells: (args) => hostCall("notebookDiff.restoreAllDeletedCells", [args]),
          help: () => hostCall("notebookDiff.help", []),
        };
        const app = {
          getVersion: () => hostCall("app.getVersion", []),
          releases: {
            cached: () => hostCall("app.releases.cached", []),
            activate: (releaseId) => hostCall("app.releases.activate", [releaseId]),
            pin: () => hostCall("app.releases.pin", []),
            status: () => hostCall("app.releases.status", []),
            get: () => hostCall("app.releases.get", []),
            check: (selection) => hostCall("app.releases.check", [selection]),
            upgrade: () => hostCall("app.releases.upgrade", []),
            retry: () => hostCall("app.releases.retry", []),
            cancel: () => hostCall("app.releases.cancel", []),
            prune: () => hostCall("app.releases.prune", []),
            help: () => hostCall("app.releases.help", []),
          },
          getSessionId: () => hostCall("app.getSessionId", []),
          getSessionID: () => hostCall("app.getSessionID", []),
          startGoogleDriveOAuth: (options) => hostCall("app.startGoogleDriveOAuth", [options]),
        };
        const runmeRunners = {
          get: () => hostCall("runmeRunners.get", []),
          update: (name, endpoint) => hostCall("runmeRunners.update", [name, endpoint]),
          delete: (name) => hostCall("runmeRunners.delete", [name]),
          getDefault: () => hostCall("runmeRunners.getDefault", []),
          setDefault: (name) => hostCall("runmeRunners.setDefault", [name]),
          help: () => hostCall("runmeRunners.help", []),
          ensure: (name, endpoint, options) =>
            hostCall("runmeRunners.ensure", [name, endpoint, options]),
        };
        const explorer = {
          mountDrive: (driveUrl) => hostCall("explorer.mountDrive", [driveUrl]),
          removeFolder: (uri) => hostCall("explorer.removeFolder", [uri]),
          editName: (uri) => hostCall("explorer.editName", [uri]),
          renameFolder: (uri, name) => hostCall("explorer.renameFolder", [uri, name]),
          listFolders: () => hostCall("explorer.listFolders", []),
          sync: () => hostCall("explorer.sync", []),
          help: () => {
            consoleProxy.log("explorer.mountDrive(driveUrl)");
            consoleProxy.log("explorer.removeFolder(uri)");
            consoleProxy.log("explorer.editName(uri)");
            consoleProxy.log("explorer.renameFolder(uri, name)");
            consoleProxy.log("explorer.listFolders()");
            consoleProxy.log("await explorer.sync() - Sync mounted and expanded folder listings");
          },
        };
        const credentials = {
          google: {
            getServiceAccountCredentials: (serviceAccount, options) =>
              hostCall("credentials.google.getServiceAccountCredentials", [serviceAccount, options]),
            setServiceAccountFromFilePath: (path) =>
              hostCall("credentials.google.setServiceAccountFromFilePath", [path]),
          },
        };
        const drive = {
          authorize: (options) => hostCall("drive.authorize", [options]),
          refreshAuth: (options) => hostCall("drive.refreshAuth", [options]),
          readJournal: (args) => hostCall("drive.readJournal", [args]),
          list: (folder) => hostCall("drive.list", [folder]),
          search: (request) => hostCall("drive.search", [request]),
          create: (folder, name) => hostCall("drive.create", [folder, name]),
          createNotebook: (folder, name, options) =>
            hostCall("drive.createNotebook", [folder, name, options]),
          update: (idOrUri, bytes) => hostCall("drive.update", [idOrUri, bytes]),
          saveAsCurrentNotebook: (folder, name) =>
            hostCall("drive.saveAsCurrentNotebook", [folder, name]),
          help: () => {
            consoleProxy.log("drive.authorize({ mode?, prompt? })");
            consoleProxy.log("drive.refreshAuth({ mode?, prompt? })");
            consoleProxy.log("drive.readJournal({fileId, revisionId?, maxBytes?}) returns {text, fileId, revisionId, byteCount, sha256}. Default 16 MiB, maximum 32 MiB. Omit revisionId for a stable head.");
            consoleProxy.log("drive.list(folderIdOrUri)");
            consoleProxy.log("drive.search(filesListRequest)");
            consoleProxy.log("drive.create(folderIdOrUri, name)");
            consoleProxy.log("drive.createNotebook(folderIdOrUri, name, { cells? })");
            consoleProxy.log("drive.update(fileIdOrUri, bytes)");
            consoleProxy.log("drive.saveAsCurrentNotebook(folderIdOrUri, name) // creates a copy and leaves the source unchanged");
          },
        };

        const help = () => {
          consoleProxy.log("Sandbox JS helpers:");
          consoleProxy.log("- runme.clear([target])");
          consoleProxy.log("- runme.clearOutputs([target])");
          consoleProxy.log("- runme.runAll([target])");
          consoleProxy.log("- runme.rerun([target])");
          consoleProxy.log("- runme.getCurrentNotebook()");
          consoleProxy.log("- runme.help()");
          consoleProxy.log("- tour.listTargets()");
          consoleProxy.log("- tour.show({ target, message, title?, placement? })");
          consoleProxy.log("- tour.dismiss()");
          consoleProxy.log("- tour.getUiSnapshot()");
          consoleProxy.log("- tour.waitForUiChange({ afterRevision, timeoutMs })");
          consoleProxy.log("- tour.setActivePanel(panel)");
          consoleProxy.log("- ui.selectRenderedMarkdown({ target: { uri }, cellId, selector })");
          consoleProxy.log("- ui.openContextMenu({ target: { uri }, cellId, anchor: 'selection' })");
          consoleProxy.log("- ui.prepareRenderedComment({ target: { uri }, cellId, selector })");
          consoleProxy.log("- ui.clearSelection()");
          consoleProxy.log("- embed(source, { target?, alt?, name? })");
          ${opfsHelpLines}
          ${netHelpLines}
          consoleProxy.log("- notebooks.help([topic])");
          consoleProxy.log("- notebooks.list([query])");
          consoleProxy.log("- notebooks.get([target]) # omitted target = current UI notebook");
          consoleProxy.log("- notebooks.update({ target, expectedRevision?, operations })");
          consoleProxy.log("- notebooks.execute({ target, refIds })");
          consoleProxy.log("- notebooks.refresh({ target })");
          consoleProxy.log("- notebooks.requestWriteAccess({ target })");
          consoleProxy.log("- notebooks.help('pages') for page management");
          consoleProxy.log("- notebooks.createScratch('fixture.runme')");
          consoleProxy.log("- notebooks.createLocal(name, options?)");
          consoleProxy.log("- notebooks.appendCell({ target?, at?, kind, languageId?, value?, metadata?, execute?, reason? })");
          consoleProxy.log("- notebooks.embed(source, { target?, alt?, name? })");
          consoleProxy.log("- notebooks.attach(source, { target: { uri }, folderUri?, mode?, title?, altText?, expectedRevision?, operationId? })");
          consoleProxy.log("- notebooks.normalizeLink(text)");
          consoleProxy.log("- notebooks.resolve([reference])");
          consoleProxy.log("- notebooks.show([reference])");
          consoleProxy.log("- notebooks.open([reference])");
          consoleProxy.log("- notebooks.focus([reference])");
          consoleProxy.log("- notebooks.outputLink({ target: { uri }, cellId, outputIndex, itemIndex })");
          consoleProxy.log("- notebooks.shareUrl([reference])");
          consoleProxy.log("- notebooks.markdownLink([reference])");
          consoleProxy.log("- documents.list()");
          consoleProxy.log("- documents.get(uri)");
          consoleProxy.log("- documents.update(uri, content, { mimeType?, expectedVersion?, flush? })");
          consoleProxy.log("- await documentation.list()");
          consoleProxy.log("- await documentation.get(name)");
          consoleProxy.log("- await comments.list({ target, status? })");
          consoleProxy.log("- await comments.parseAnchor(anchor)");
          consoleProxy.log("- await comments.resolveAnchor({ anchor, source })");
          consoleProxy.log("- await comments.reply({ target, parent_comment_id, content, anchors?, author? })");
          consoleProxy.log("- await comments.resolve({ target, thread_id })");
          consoleProxy.log("- await comments.reopen({ target, thread_id })");
          consoleProxy.log("- comments.list includes sync.status; .runme writes append to the operation log, while Drive writes reconcile asynchronously");
          consoleProxy.log("- notebookDiff.listDriveRevisions([target])");
          consoleProxy.log("- notebookDiff.diffDriveRevision({ target?, revisionId, includeOutputs?, includeMetadata? })");
          consoleProxy.log("- notebookDiff.openDiffTab(diff)");
          consoleProxy.log("- notebookDiff.openConflictDiff({ target?, localUri? })");
          consoleProxy.log("- notebookDiff.listConflictCells({ target?, localUri? })");
          consoleProxy.log("- notebookDiff.restoreDeletedCell({ target?, localUri?, refId?, rowId? })");
          consoleProxy.log("- notebookDiff.restoreAllDeletedCells({ target?, localUri? })");
          consoleProxy.log("- await app.getVersion() (loaded app build metadata)");
          consoleProxy.log("- await app.getSessionId()");
          consoleProxy.log("- await app.getSessionID()");
          consoleProxy.log("- await app.startGoogleDriveOAuth({ mode?, prompt? })");
          consoleProxy.log("- await runmeRunners.get()");
          consoleProxy.log("- await runmeRunners.getDefault()");
          consoleProxy.log("- await explorer.mountDrive(driveUrl)");
          consoleProxy.log("- await explorer.editName(uri)");
          consoleProxy.log("- await explorer.renameFolder(uri, name)");
          consoleProxy.log("- await explorer.listFolders()");
          consoleProxy.log("- await explorer.sync()");
          consoleProxy.log("- await credentials.google.getServiceAccountCredentials(serviceAccount, options)");
          consoleProxy.log("- await credentials.google.setServiceAccountFromFilePath(path)");
          consoleProxy.log("- await drive.authorize({ mode?, prompt? })");
          consoleProxy.log("- await drive.saveAsCurrentNotebook(folderIdOrUri, fileName)");
          consoleProxy.log("- agents.monitor(sessionId, { pageSize: 50 }); agents.help()");
          consoleProxy.log("- help()");
        };

        const run = async (code) => {
          let exitCode = 0;
          try {
            const runner = new Function(
              "console",
              "agents",
              "runme",
              "tour",
              "ui",
              "opfs",
              "net",
              "embed",
              "notebooks",
              "documents",
              "documentation",
              "comments",
              "comparisons",
              "revisions",
              "suggestions",
              "notebookDiff",
              "trainingExamples",
              "suggestionGrader",
              "app",
              "runmeRunners",
              "explorer",
              "credentials",
              "drive",
              "help",
              '"use strict"; return (async () => {\\n' + code + '\\n})();',
            );
            await runner(consoleProxy, agents, runme, tour, ui, opfs, net, embed, notebooks, documents, documentation, comments, comparisons, revisions, suggestions, notebookDiff, trainingExamples, suggestionGrader, app, runmeRunners, explorer, credentials, drive, help);
          } catch (error) {
            exitCode = 1;
            post({ type: "stderr", data: String(error) + "\\n" });
          } finally {
            post({ type: "exit", exitCode });
          }
        };

        window.addEventListener(
          "message",
          (event) => {
            const data = event.data ?? {};
            if (data.type !== "${SANDBOX_INIT_MESSAGE}") {
              return;
            }
            const transferred = event.ports?.[0];
            if (!transferred) {
              return;
            }
            port = transferred;
            port.onmessage = (innerEvent) => {
              const payload = innerEvent.data ?? {};
              if (payload.type === "run") {
                void run(String(payload.code ?? ""));
                return;
              }
              const callId = Number(payload.callId ?? 0);
              if (!callId || !pending.has(callId)) {
                return;
              }
              const callbacks = pending.get(callId);
              pending.delete(callId);
              if (payload.type === "host-result") {
                callbacks.resolve(payload.result);
                return;
              }
              if (payload.type === "host-error") {
                callbacks.reject(createHostError(payload.error));
              }
            };
            if (typeof port.start === "function") {
              port.start();
            }
            post({ type: "ready" });
          },
          { once: true },
        );
      })();
    </script>
  </body>
</html>`
}

/**
 * SandboxJSKernel executes JavaScript in a sandboxed iframe and only exposes a
 * small RPC bridge back to the host. Code running here cannot access the main
 * window realm directly.
 */
export class SandboxJSKernel {
  private readonly hooks: Required<KernelHooks>
  private readonly bridge: SandboxBridge
  private readonly allowedMethods: Set<string>
  private runCounter = 0
  private activeRunId: number | null = null

  constructor({
    bridge,
    hooks = {},
    allowedMethods = DEFAULT_SANDBOX_ALLOWED_METHODS,
  }: {
    bridge: SandboxBridge
    hooks?: KernelHooks
    allowedMethods?: string[]
  }) {
    this.bridge = bridge
    this.allowedMethods = new Set(allowedMethods)
    this.hooks = {
      onStdout: hooks.onStdout ?? (() => {}),
      onStderr: hooks.onStderr ?? (() => {}),
      onExit: hooks.onExit ?? (() => {}),
    }
  }

  async run(code: string, options: RunOptions = {}): Promise<void> {
    const runId = ++this.runCounter
    this.activeRunId = runId
    let exitCode = 0
    let session: SandboxSession | null = null
    let disposed = false

    const disposeSession = () => {
      if (disposed || !session) {
        return
      }
      disposed = true
      session.dispose()
    }

    const stdout = (data: string) => {
      if (this.activeRunId !== runId) {
        return
      }
      this.hooks.onStdout(data)
    }
    const stderr = (data: string) => {
      if (this.activeRunId !== runId) {
        return
      }
      this.hooks.onStderr(data)
    }

    try {
      if (options.signal?.aborted) {
        throw new Error('Sandbox JS execution cancelled.')
      }
      session = await this.createSession()
      if (options.signal?.aborted) {
        throw new Error('Sandbox JS execution cancelled.')
      }
      const activeSession = session
      await new Promise<void>((resolve, reject) => {
        const abortRun = () => {
          exitCode = 1
          if (this.activeRunId === runId) {
            this.activeRunId = null
          }
          disposeSession()
          reject(new Error('Sandbox JS execution cancelled.'))
        }
        options.signal?.addEventListener('abort', abortRun, { once: true })
        activeSession.port.onmessage = (
          event: MessageEvent<SandboxMessage>
        ) => {
          const payload = event.data
          if (!payload || typeof payload !== 'object') {
            return
          }
          switch (payload.type) {
            case 'stdout':
              stdout(String(payload.data ?? ''))
              break
            case 'stderr':
              stderr(String(payload.data ?? ''))
              break
            case 'host-call':
              void this.handleHostCall(activeSession.port, payload, runId)
              break
            case 'exit':
              exitCode = Number(payload.exitCode ?? 1)
              options.signal?.removeEventListener('abort', abortRun)
              resolve()
              break
            default:
              break
          }
        }
        activeSession.port.postMessage({ type: 'run', code })
      })
      disposeSession()
    } catch (error) {
      exitCode = 1
      appLogger.error('SandboxJSKernel execution failed', {
        attrs: {
          scope: 'appkernel.sandbox',
          error: String(error),
          runId,
          codeLength: code.length,
        },
      })
      stderr(`${String(error)}\n`)
    } finally {
      if (this.activeRunId === runId) {
        this.activeRunId = null
      }
      disposeSession()
      this.hooks.onExit(exitCode)
    }
  }

  private async handleHostCall(
    port: MessagePort,
    payload: Extract<SandboxMessage, { type: 'host-call' }>,
    runId: number
  ): Promise<void> {
    const callId = Number(payload.callId ?? 0)
    const method = String(payload.method ?? '')
    const args = Array.isArray(payload.args) ? payload.args : []

    if (!callId) {
      return
    }
    if (this.activeRunId !== runId) {
      port.postMessage({
        type: 'host-error',
        callId,
        error: 'Sandbox call ignored because the run is no longer active.',
      })
      return
    }
    if (!this.allowedMethods.has(method)) {
      port.postMessage({
        type: 'host-error',
        callId,
        error: `Sandbox method not allowed: ${method}`,
      })
      return
    }

    try {
      const result = await this.bridge.call(method, args)
      port.postMessage({ type: 'host-result', callId, result })
    } catch (error) {
      port.postMessage({
        type: 'host-error',
        callId,
        error: serializeHostError(error),
      })
    }
  }

  protected async createSession(): Promise<SandboxSession> {
    if (!document?.body) {
      throw new Error('SandboxJSKernel requires document.body.')
    }

    const iframe = document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.style.display = 'none'
    iframe.srcdoc = buildSandboxSrcDoc({
      enableOpfs: LOW_LEVEL_SANDBOX_ALLOWED_METHODS.some((method) =>
        this.allowedMethods.has(method)
      ),
      enableNet: this.allowedMethods.has('net.get'),
    })

    await new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error('Timed out waiting for sandbox iframe to load.'))
      }, LOAD_TIMEOUT_MS)
      iframe.onload = () => {
        clearTimeout(timeoutId)
        resolve()
      }
      iframe.onerror = () => {
        clearTimeout(timeoutId)
        reject(new Error('Failed to load sandbox iframe.'))
      }
      document.body.appendChild(iframe)
    })

    if (!iframe.contentWindow) {
      iframe.remove()
      throw new Error('Sandbox iframe content window is unavailable.')
    }

    const channel = new MessageChannel()
    const hostPort = channel.port1
    hostPort.start()

    await new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error('Timed out waiting for sandbox iframe readiness.'))
      }, READY_TIMEOUT_MS)

      const onReady = (event: MessageEvent<SandboxMessage>) => {
        const payload = event.data
        if (!payload || payload.type !== 'ready') {
          return
        }
        clearTimeout(timeoutId)
        hostPort.removeEventListener('message', onReady as EventListener)
        resolve()
      }
      hostPort.addEventListener('message', onReady as EventListener)
      const contentWindow = iframe.contentWindow
      if (!contentWindow) {
        reject(new Error('Sandbox iframe content window is unavailable.'))
        return
      }
      contentWindow.postMessage({ type: SANDBOX_INIT_MESSAGE }, '*', [
        channel.port2,
      ])
    })

    return {
      iframe,
      port: hostPort,
      dispose: () => {
        hostPort.onmessage = null
        try {
          hostPort.close()
        } catch {
          // no-op
        }
        iframe.remove()
      },
    }
  }
}
