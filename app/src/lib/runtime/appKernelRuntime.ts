import { callAgentsBridge } from '../agents/bridge'
import { createAppJsGlobals } from './appJsGlobals'
import { createNotebooksApiBridgeServer } from './notebooksApiBridge'
import { isSharedMethod, unhandledMethod } from './sandboxMethods'

type GlobalsOptions = Parameters<typeof createAppJsGlobals>[0]
export type NotebookActions = Pick<
  GlobalsOptions,
  'refreshNotebook' | 'requestNotebookWriteAccess'
>

/** Standalone models have no tab owner or persisted mirror to act on. */
export const detachedNotebookActions: NotebookActions = {
  async refreshNotebook() {
    throw new Error('Cannot refresh a detached notebook.')
  },
  async requestNotebookWriteAccess() {
    throw new Error('Cannot request write access for a detached notebook.')
  },
}

/**
 * Each invocation owns its output, abort signal and current notebook. Direct
 * JS and sandbox RPC use the same helper instances. ExecuteCode handles its
 * extra capabilities separately so cells cannot inherit privileged methods.
 */
export function createAppKernelRuntime(
  options: GlobalsOptions &
    Required<Pick<GlobalsOptions, 'resolveNotebook' | 'listNotebooks'>>
) {
  const globals = createAppJsGlobals(options)
  const { runme } = options
  const notebookBridge = createNotebooksApiBridgeServer({
    notebooksApi: globals.notebooks,
  })

  async function call(method: string, args: unknown[]): Promise<unknown> {
    const target = args[0]
    if (method.startsWith('notebooks.'))
      return notebookBridge.handleMessage({ method, args })
    if (!isSharedMethod(method))
      throw new Error(`Unsupported sandbox AppKernel method: ${method}`)
    switch (method) {
      case 'agents.monitor':
      case 'agents.get':
      case 'agents.pause':
      case 'agents.resume':
      case 'agents.older':
      case 'agents.retryHistory':
      case 'agents.newer':
      case 'agents.latest':
      case 'agents.help':
        return callAgentsBridge(globals.agents, method, args)
      case 'runme.clear':
        return runme.clear(target)
      case 'runme.clearOutputs':
        return runme.clearOutputs(target)
      case 'runme.runAll':
        return runme.runAll(target)
      case 'runme.rerun':
        return runme.rerun(target)
      case 'runme.help':
        return runme.help()
      case 'tour.show':
        return globals.tour.show(
          args[0] as Parameters<typeof globals.tour.show>[0]
        )
      case 'tour.dismiss':
        return globals.tour.dismiss()
      case 'tour.listTargets':
        return globals.tour.listTargets()
      case 'tour.getUiSnapshot':
        return globals.tour.getUiSnapshot()
      case 'tour.waitForUiChange':
        return globals.tour.waitForUiChange(
          args[0] as Parameters<typeof globals.tour.waitForUiChange>[0]
        )
      case 'tour.setActivePanel':
        return globals.tour.setActivePanel(
          args[0] as Parameters<typeof globals.tour.setActivePanel>[0]
        )
      case 'tour.help':
        return globals.tour.help()
      case 'ui.selectRenderedMarkdown':
        return globals.ui.selectRenderedMarkdown(
          args[0] as Parameters<typeof globals.ui.selectRenderedMarkdown>[0]
        )
      case 'ui.openContextMenu':
        return globals.ui.openContextMenu(
          args[0] as Parameters<typeof globals.ui.openContextMenu>[0]
        )
      case 'ui.prepareRenderedComment':
        return globals.ui.prepareRenderedComment(
          args[0] as Parameters<typeof globals.ui.prepareRenderedComment>[0]
        )
      case 'ui.clearSelection':
        return globals.ui.clearSelection()
      case 'ui.help':
        return globals.ui.help()
      case 'runme.getCurrentNotebook': {
        const notebook = runme.getCurrentNotebook()
        if (!notebook) {
          return null
        }
        return {
          uri: notebook.getUri(),
          name: notebook.getName(),
          cellCount: notebook.getNotebook().cells.length,
        }
      }
      case 'app.getVersion':
        return globals.app.getVersion()
      case 'app.getSessionId':
        return globals.app.getSessionId()
      case 'app.getSessionID':
        return globals.app.getSessionId()
      case 'embed':
        return globals.embed(
          args[0] as Parameters<typeof globals.embed>[0],
          (args[1] as
            | { target?: unknown; alt?: string; name?: string }
            | undefined) ?? undefined
        )
      case 'documents.get':
        return globals.documents.get(String(args[0] ?? ''))
      case 'documents.update':
        return globals.documents.update(
          String(args[0] ?? ''),
          String(args[1] ?? ''),
          (args[2] as {
            mimeType?: string
            expectedVersion?: string
            flush?: boolean
          }) ?? undefined
        )
      default:
        return unhandledMethod(method)
    }
  }

  return { globals, bridge: { call } }
}
