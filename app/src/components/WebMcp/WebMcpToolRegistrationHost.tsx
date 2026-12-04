import { useEffect } from 'react'

import {
  getDesktopToolContext,
  type ModelContextLike,
  type ToolExecuteOptionsLike,
} from '../../lib/runtime/desktopTools'

import { appLogger } from '../../lib/logging/runtime'
import { getAppConsoleData } from '../../lib/appConsole/appConsoleController'
import {
  buildReadInstructionsForAIAgentsInputSchema,
  readInstructionsForAIAgents,
  READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_DESCRIPTION,
  READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_NAME,
  READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_TITLE,
} from '../../lib/runtime/aiAgentInstructions'
import {
  buildGetDocumentationInputSchema,
  buildListDocumentationInputSchema,
  getDocumentationForAgents,
  GET_DOCUMENTATION_TOOL_DESCRIPTION,
  GET_DOCUMENTATION_TOOL_NAME,
  GET_DOCUMENTATION_TOOL_TITLE,
  listDocumentationForAgents,
  LIST_DOCUMENTATION_TOOL_DESCRIPTION,
  LIST_DOCUMENTATION_TOOL_NAME,
  LIST_DOCUMENTATION_TOOL_TITLE,
} from '../../lib/runtime/documentationTools'
import {
  buildCancelExecuteCodeOperationInputSchema,
  buildExecuteCodeInputSchema,
  buildGetExecuteCodeOperationInputSchema,
  CANCEL_EXECUTE_CODE_OPERATION_TOOL_DESCRIPTION,
  CANCEL_EXECUTE_CODE_OPERATION_TOOL_NAME,
  CANCEL_EXECUTE_CODE_OPERATION_TOOL_TITLE,
  EXECUTE_CODE_TOOL_DESCRIPTION,
  EXECUTE_CODE_TOOL_NAME,
  EXECUTE_CODE_TOOL_TITLE,
  GET_EXECUTE_CODE_OPERATION_TOOL_DESCRIPTION,
  GET_EXECUTE_CODE_OPERATION_TOOL_NAME,
  GET_EXECUTE_CODE_OPERATION_TOOL_TITLE,
} from '../../lib/runtime/executeCodeTool'
import type {
  CancelExecuteCodeOperationInput,
  GetExecuteCodeOperationInput,
} from '../../lib/runtime/codeOperationTypes'
import { useCodeOperationRegistry } from '../../lib/runtime/useCodeOperationRegistry'
import { useCodeModeExecutor } from '../../lib/runtime/useCodeModeExecutor'
import {
  buildDismissTourInputSchema,
  buildShowTourStepInputSchema,
  DISMISS_TOUR_TOOL_DESCRIPTION,
  DISMISS_TOUR_TOOL_NAME,
  DISMISS_TOUR_TOOL_TITLE,
  executeDismissTour,
  executeShowTourStep,
  SHOW_TOUR_STEP_TOOL_DESCRIPTION,
  SHOW_TOUR_STEP_TOOL_NAME,
  SHOW_TOUR_STEP_TOOL_TITLE,
} from '../../lib/runtime/tourGuideTool'
import {
  buildCreateDriveNotebookInputSchema,
  CREATE_DRIVE_NOTEBOOK_TOOL_DESCRIPTION,
  CREATE_DRIVE_NOTEBOOK_TOOL_NAME,
  CREATE_DRIVE_NOTEBOOK_TOOL_TITLE,
  executeCreateDriveNotebook,
} from '../../lib/runtime/createDriveNotebookTool'
import {
  buildListDriveFolderInputSchema,
  buildMountDriveFolderInputSchema,
  buildSearchDriveItemsInputSchema,
  executeListDriveFolder,
  executeMountDriveFolder,
  executeSearchDriveItems,
  LIST_DRIVE_FOLDER_TOOL_DESCRIPTION,
  LIST_DRIVE_FOLDER_TOOL_NAME,
  LIST_DRIVE_FOLDER_TOOL_TITLE,
  MOUNT_DRIVE_FOLDER_TOOL_DESCRIPTION,
  MOUNT_DRIVE_FOLDER_TOOL_NAME,
  MOUNT_DRIVE_FOLDER_TOOL_TITLE,
  SEARCH_DRIVE_ITEMS_TOOL_DESCRIPTION,
  SEARCH_DRIVE_ITEMS_TOOL_NAME,
  SEARCH_DRIVE_ITEMS_TOOL_TITLE,
} from '../../lib/runtime/driveWorkspaceTools'
import { appState } from '../../lib/runtime/AppState'
import { keyVault } from '../../lib/keyvault/store'
import { sessionKeyTools } from '../../lib/keyvault/webMcp'
import { runnerAuthTools } from '../../lib/runtime/runnerAuthTools'
import { storageWorkerTools } from '../../lib/runtime/storageWorkerTools'

function getModelContext(
  waitForOperations: () => Promise<void>
): ModelContextLike | null {
  // Desktop uses the same handlers over IPC, independent of experimental browser APIs.
  const desktopContext = getDesktopToolContext(waitForOperations)
  if (desktopContext) return desktopContext
  const documentModelContext =
    typeof document === 'undefined'
      ? undefined
      : (
          document as Document & {
            modelContext?: Partial<ModelContextLike>
          }
        ).modelContext
  if (typeof documentModelContext?.registerTool === 'function') {
    return documentModelContext as ModelContextLike
  }

  // Compatibility fallback for implementations of the earlier WebMCP draft.
  const navigatorModelContext =
    typeof navigator === 'undefined'
      ? undefined
      : (
          navigator as Navigator & {
            modelContext?: Partial<ModelContextLike>
          }
        ).modelContext
  if (typeof navigatorModelContext?.registerTool === 'function') {
    return navigatorModelContext as ModelContextLike
  }

  return null
}

function isDriveAuthorizationRequired(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith('Google Drive authorization is required')
  )
}

async function executeDriveToolWithAuthorization(
  toolName: string,
  execute: (input: Record<string, unknown>) => Promise<string>,
  input: Record<string, unknown>,
  options?: ToolExecuteOptionsLike,
  retryInstruction = toolName
): Promise<string> {
  try {
    // Preserve the no-UI path for cached tokens and service-account sessions.
    return await execute(input)
  } catch (error) {
    if (
      !isDriveAuthorizationRequired(error) ||
      typeof options?.requestUserInteraction !== 'function'
    ) {
      throw error
    }

    const result = await options.requestUserInteraction(async () => {
      const authorization = await appState.startGoogleDriveOAuth({
        mode: 'popup',
      })
      if (authorization.status !== 'authorized') {
        throw new Error(
          `Google Drive authorization opened in a new tab. Complete authorization, then retry ${retryInstruction}.`
        )
      }
      return execute(input)
    })

    if (typeof result !== 'string') {
      throw new Error(`${toolName} returned an invalid result`)
    }
    return result
  }
}

export default function WebMcpToolRegistrationHost() {
  const codeModeExecutor = useCodeModeExecutor({ mode: 'sandbox' })
  const codeOperationRegistry = useCodeOperationRegistry(codeModeExecutor)
  const appConsoleData = getAppConsoleData()

  useEffect(() => {
    const modelContext = getModelContext(() =>
      codeOperationRegistry.waitForIdle()
    )
    if (!modelContext) {
      appLogger.debug('WebMCP unavailable; skipping tool registration', {
        attrs: {
          scope: 'webmcp',
        },
      })
      return
    }

    const registrationController = new AbortController()
    const registrationPromises: Promise<undefined>[] = []

    const registerTool: ModelContextLike['registerTool'] = (tool, options) => {
      const result = modelContext.registerTool(tool, options)
      const registration = Promise.resolve(result)
      registrationPromises.push(registration)
      return registration
    }

    try {
      for (const tool of storageWorkerTools())
        registerTool(tool, { signal: registrationController.signal })
      for (const tool of sessionKeyTools(keyVault, registrationController.signal))
        registerTool(tool, { signal: registrationController.signal })
      for (const tool of runnerAuthTools())
        registerTool(tool, { signal: registrationController.signal })
      registerTool(
        {
          name: EXECUTE_CODE_TOOL_NAME,
          title: EXECUTE_CODE_TOOL_TITLE,
          description: EXECUTE_CODE_TOOL_DESCRIPTION,
          inputSchema: buildExecuteCodeInputSchema(),
          annotations: {
            readOnlyHint: false,
            untrustedContentHint: true,
          },
          execute: async (input, options) => {
            const code =
              typeof input?.code === 'string'
                ? input.code
                : String(input?.code ?? '')
            const signal = options?.signal
            if (signal?.aborted) {
              throw (
                signal.reason ??
                new DOMException('ExecuteCode was cancelled.', 'AbortError')
              )
            }
            const executionState: {
              current: ReturnType<typeof appConsoleData.startExternalExecution>
            } = { current: null }
            const updateConsole = (update: () => void) =>
              appConsoleData.queueHistoryUpdate(update)
            let acceptedOperationId: string | null = null
            let cancellationPromise: Promise<unknown> | null = null

            // WebMCP cancellation can arrive before the registry assigns an
            // operation ID. Once accepted, schedule cancellation after the
            // registry has installed its live control handle.
            const cancelAcceptedOperation = () => {
              if (!acceptedOperationId || cancellationPromise) {
                return
              }
              const operationId = acceptedOperationId
              cancellationPromise = codeOperationRegistry
                .cancel({ operationId })
                .catch((error) => {
                  appLogger.error(
                    'Failed to cancel WebMCP ExecuteCode operation',
                    {
                      attrs: {
                        scope: 'webmcp.execute_code',
                        operationId,
                        error: String(error),
                      },
                    }
                  )
                })
            }
            const handleAbort = () => {
              queueMicrotask(cancelAcceptedOperation)
            }
            signal?.addEventListener('abort', handleAbort, { once: true })

            try {
              if (signal?.aborted) {
                throw (
                  signal.reason ??
                  new DOMException('ExecuteCode was cancelled.', 'AbortError')
                )
              }
              // Restore history in the background; it must not gate acceptance
              // or the operation's execution timeout. The model preserves live
              // cells if history is still unavailable when execution starts.
              void appConsoleData.hydrate()
              const result = await codeOperationRegistry.start({
                code,
                ...(typeof input?.timeoutMs === 'number'
                  ? { timeoutMs: input.timeoutMs }
                  : {}),
                ...(input?.timeoutBehavior === 'cancel' ||
                input?.timeoutBehavior === 'continue'
                  ? { timeoutBehavior: input.timeoutBehavior }
                  : {}),
                ...(typeof input?.maxRuntimeMs === 'number'
                  ? { maxRuntimeMs: input.maxRuntimeMs }
                  : {}),
                ...(typeof input?.idempotencyKey === 'string'
                  ? { idempotencyKey: input.idempotencyKey }
                  : {}),
                onAccepted: (operationId) => {
                  acceptedOperationId = operationId
                  updateConsole(() => {
                    executionState.current =
                      appConsoleData.startExternalExecution(code)
                  })
                  if (signal?.aborted) {
                    queueMicrotask(cancelAcceptedOperation)
                  }
                },
                hooks: {
                  onStdout: (chunk) =>
                    updateConsole(() => {
                      const execution = executionState.current
                      if (execution) {
                        appConsoleData.appendStdout(execution.cellId, chunk)
                      }
                    }),
                  onStderr: (chunk) =>
                    updateConsole(() => {
                      const execution = executionState.current
                      if (execution) {
                        appConsoleData.appendStderr(execution.cellId, chunk)
                      }
                    }),
                },
                onSettled: (operation) =>
                  updateConsole(() => {
                    const execution = executionState.current
                    if (!execution) {
                      return
                    }
                    if (operation.status === 'succeeded') {
                      appConsoleData.completeExecution(execution.cellId, {
                        exitCode: operation.exitCode ?? 0,
                      })
                      return
                    }
                    appConsoleData.failExecution(execution.cellId, {
                      exitCode: operation.exitCode ?? 1,
                      message:
                        operation.error?.message ??
                        `ExecuteCode operation ended with status ${operation.status}.`,
                    })
                  }),
              })
              if (signal?.aborted) {
                acceptedOperationId ??= result.operationId
                cancelAcceptedOperation()
                await cancellationPromise
              }
              return JSON.stringify(result)
            } catch (error) {
              updateConsole(() => {
                const execution = executionState.current
                if (execution) {
                  appConsoleData.failExecution(execution.cellId, {
                    message:
                      error instanceof Error ? error.message : String(error),
                  })
                }
              })
              throw error
            } finally {
              signal?.removeEventListener('abort', handleAbort)
            }
          },
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: GET_EXECUTE_CODE_OPERATION_TOOL_NAME,
          title: GET_EXECUTE_CODE_OPERATION_TOOL_TITLE,
          description: GET_EXECUTE_CODE_OPERATION_TOOL_DESCRIPTION,
          inputSchema: buildGetExecuteCodeOperationInputSchema(),
          annotations: {
            readOnlyHint: true,
            untrustedContentHint: true,
          },
          execute: async (input) =>
            JSON.stringify(
              await codeOperationRegistry.get(
                input as GetExecuteCodeOperationInput
              )
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: CANCEL_EXECUTE_CODE_OPERATION_TOOL_NAME,
          title: CANCEL_EXECUTE_CODE_OPERATION_TOOL_TITLE,
          description: CANCEL_EXECUTE_CODE_OPERATION_TOOL_DESCRIPTION,
          inputSchema: buildCancelExecuteCodeOperationInputSchema(),
          annotations: {
            readOnlyHint: false,
            untrustedContentHint: true,
          },
          execute: async (input) =>
            JSON.stringify(
              await codeOperationRegistry.cancel(
                input as CancelExecuteCodeOperationInput
              )
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_NAME,
          title: READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_TITLE,
          description: READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_DESCRIPTION,
          inputSchema: buildReadInstructionsForAIAgentsInputSchema(),
          annotations: {
            readOnlyHint: true,
            untrustedContentHint: false,
          },
          execute: () => readInstructionsForAIAgents(window.location.origin),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: LIST_DOCUMENTATION_TOOL_NAME,
          title: LIST_DOCUMENTATION_TOOL_TITLE,
          description: LIST_DOCUMENTATION_TOOL_DESCRIPTION,
          inputSchema: buildListDocumentationInputSchema(),
          annotations: {
            readOnlyHint: true,
            untrustedContentHint: false,
          },
          execute: () => listDocumentationForAgents(),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: GET_DOCUMENTATION_TOOL_NAME,
          title: GET_DOCUMENTATION_TOOL_TITLE,
          description: GET_DOCUMENTATION_TOOL_DESCRIPTION,
          inputSchema: buildGetDocumentationInputSchema(),
          annotations: {
            readOnlyHint: true,
            untrustedContentHint: false,
          },
          execute: (input) =>
            getDocumentationForAgents(
              typeof input?.name === 'string' ? input.name : ''
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: SHOW_TOUR_STEP_TOOL_NAME,
          title: SHOW_TOUR_STEP_TOOL_TITLE,
          description: SHOW_TOUR_STEP_TOOL_DESCRIPTION,
          inputSchema: buildShowTourStepInputSchema(),
          annotations: {
            readOnlyHint: false,
            untrustedContentHint: false,
          },
          execute: (input) => executeShowTourStep(input),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: DISMISS_TOUR_TOOL_NAME,
          title: DISMISS_TOUR_TOOL_TITLE,
          description: DISMISS_TOUR_TOOL_DESCRIPTION,
          inputSchema: buildDismissTourInputSchema(),
          annotations: {
            readOnlyHint: false,
            untrustedContentHint: false,
          },
          execute: () => executeDismissTour(),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: SEARCH_DRIVE_ITEMS_TOOL_NAME,
          title: SEARCH_DRIVE_ITEMS_TOOL_TITLE,
          description: SEARCH_DRIVE_ITEMS_TOOL_DESCRIPTION,
          inputSchema: buildSearchDriveItemsInputSchema(),
          annotations: {
            readOnlyHint: true,
            untrustedContentHint: true,
          },
          execute: (input, options) =>
            executeDriveToolWithAuthorization(
              SEARCH_DRIVE_ITEMS_TOOL_NAME,
              executeSearchDriveItems,
              input,
              options
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: LIST_DRIVE_FOLDER_TOOL_NAME,
          title: LIST_DRIVE_FOLDER_TOOL_TITLE,
          description: LIST_DRIVE_FOLDER_TOOL_DESCRIPTION,
          inputSchema: buildListDriveFolderInputSchema(),
          annotations: {
            readOnlyHint: true,
            untrustedContentHint: true,
          },
          execute: (input, options) =>
            executeDriveToolWithAuthorization(
              LIST_DRIVE_FOLDER_TOOL_NAME,
              executeListDriveFolder,
              input,
              options
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: MOUNT_DRIVE_FOLDER_TOOL_NAME,
          title: MOUNT_DRIVE_FOLDER_TOOL_TITLE,
          description: MOUNT_DRIVE_FOLDER_TOOL_DESCRIPTION,
          inputSchema: buildMountDriveFolderInputSchema(),
          annotations: {
            readOnlyHint: false,
            untrustedContentHint: true,
          },
          execute: (input, options) =>
            executeDriveToolWithAuthorization(
              MOUNT_DRIVE_FOLDER_TOOL_NAME,
              executeMountDriveFolder,
              input,
              options
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      registerTool(
        {
          name: CREATE_DRIVE_NOTEBOOK_TOOL_NAME,
          title: CREATE_DRIVE_NOTEBOOK_TOOL_TITLE,
          description: CREATE_DRIVE_NOTEBOOK_TOOL_DESCRIPTION,
          inputSchema: buildCreateDriveNotebookInputSchema(),
          annotations: {
            readOnlyHint: false,
            untrustedContentHint: false,
          },
          execute: (input, options) =>
            executeDriveToolWithAuthorization(
              CREATE_DRIVE_NOTEBOOK_TOOL_NAME,
              executeCreateDriveNotebook,
              input,
              options,
              'createDriveNotebook with the same idempotencyKey'
            ),
        },
        {
          signal: registrationController.signal,
        }
      )
      void Promise.all(registrationPromises)
        .then(() => {
          if (registrationController.signal.aborted) {
            return
          }
          appLogger.info('WebMCP tools registered', {
            attrs: {
              scope: 'webmcp',
              toolNames: [
                ...storageWorkerTools().map((tool) => tool.name),
                EXECUTE_CODE_TOOL_NAME,
                GET_EXECUTE_CODE_OPERATION_TOOL_NAME,
                CANCEL_EXECUTE_CODE_OPERATION_TOOL_NAME,
                READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_NAME,
                LIST_DOCUMENTATION_TOOL_NAME,
                GET_DOCUMENTATION_TOOL_NAME,
                SHOW_TOUR_STEP_TOOL_NAME,
                DISMISS_TOUR_TOOL_NAME,
                SEARCH_DRIVE_ITEMS_TOOL_NAME,
                LIST_DRIVE_FOLDER_TOOL_NAME,
                MOUNT_DRIVE_FOLDER_TOOL_NAME,
                CREATE_DRIVE_NOTEBOOK_TOOL_NAME,
              ],
            },
          })
        })
        .catch((error) => {
          if (registrationController.signal.aborted) {
            return
          }
          registrationController.abort(error)
          appLogger.error('Failed to register WebMCP tools', {
            attrs: {
              scope: 'webmcp',
              error: String(error),
            },
          })
        })
    } catch (error) {
      registrationController.abort()
      appLogger.error('Failed to register WebMCP tools', {
        attrs: {
          scope: 'webmcp',
          error: String(error),
        },
      })
      return
    }

    return () => {
      registrationController.abort()
      appLogger.info('WebMCP tools unregistered', {
        attrs: {
          scope: 'webmcp',
          toolNames: [
            ...storageWorkerTools().map((tool) => tool.name),
            EXECUTE_CODE_TOOL_NAME,
            GET_EXECUTE_CODE_OPERATION_TOOL_NAME,
            CANCEL_EXECUTE_CODE_OPERATION_TOOL_NAME,
            READ_INSTRUCTIONS_FOR_AI_AGENTS_TOOL_NAME,
            LIST_DOCUMENTATION_TOOL_NAME,
            GET_DOCUMENTATION_TOOL_NAME,
            SHOW_TOUR_STEP_TOOL_NAME,
            DISMISS_TOUR_TOOL_NAME,
            SEARCH_DRIVE_ITEMS_TOOL_NAME,
            LIST_DRIVE_FOLDER_TOOL_NAME,
            MOUNT_DRIVE_FOLDER_TOOL_NAME,
            CREATE_DRIVE_NOTEBOOK_TOOL_NAME,
          ],
        },
      })
    }
  }, [appConsoleData, codeOperationRegistry])

  return null
}
