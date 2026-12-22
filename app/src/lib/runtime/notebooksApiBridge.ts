import { notebookMethodNames } from './notebookMethods'
import { type NotebooksApi, makeJsonSafe } from './runmeConsole'

export type NotebooksApiBridgeRequest = {
  method: string
  args?: unknown[]
}

export type NotebooksApiBridgeServer = {
  handleMessage: (request: NotebooksApiBridgeRequest) => Promise<unknown>
}

/** Resolve exact registered names only. Never walk a caller-provided object path. */
export function createNotebooksApiBridgeServer({
  notebooksApi,
}: {
  notebooksApi: NotebooksApi
}): NotebooksApiBridgeServer {
  const methods = new Map<string, (...args: unknown[]) => unknown>()
  for (const name of notebookMethodNames) {
    const fn = Object.getOwnPropertyDescriptor(notebooksApi, name)?.value
    if (typeof fn === 'function') methods.set(`notebooks.${name}`, fn)
  }
  return {
    handleMessage: async ({ method, args = [] }) => {
      const fn = methods.get(method)
      if (!fn)
        throw new Error(`Unsupported sandbox NotebooksApi method: ${method}`)
      return makeJsonSafe(await fn(...args))
    },
  }
}
