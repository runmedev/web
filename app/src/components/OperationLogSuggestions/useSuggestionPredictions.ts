import { observeForecast } from '../../lib/graderForecasts'
import type LocalNotebooks from '../../storage/local'
import { type GradingRequest, requestForCell } from '../../lib/operationLog/proposalRequest'
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  getGraderSettings,
  gradeSuggestion,
  subscribeGraderSettings,
} from '../../lib/suggestionGrader'
import { hasPageChange } from '../../lib/trainingExamples/pageContext'
import { prepareSuggestionInput } from '../../lib/suggestionGraderInput'
import type { ReviewPreview } from './ReviewRevisionPicker'
import { useGraderRubric } from './useGraderRubric'

export type PredictionState =
  | { status: 'none' | 'loading' | 'error'; text: string }
  | { status: 'ready'; accepted: boolean; text: string; forecastId?: string; responseSha256?:string }

/** Per-view ephemeral cache: exact input/config matches only. Two requests at a time;
 * hiding the tab or changing revisions cancels old work, never displaying stale results.
 * Failed calls remain an abstention until the comparison/config changes (no POST retry loop).
 */
export function useSuggestionPredictions(
  preview: ReviewPreview | undefined,
  active: boolean,
  requestText?: GradingRequest,
  store?: LocalNotebooks,
  uri?: string
) {
  const [generation, setGeneration] = useState(0)
  const [states, setStates] = useState<Record<string, PredictionState>>({})
  const cache = useRef(new Map<string, PredictionState>())
  useEffect(
    () =>
      subscribeGraderSettings(() => {
        cache.current.clear()
        setGeneration((n) => n + 1)
      }),
    []
  )
  const settings = getGraderSettings()
  const rubric = useGraderRubric(
    settings.instructionsUri,
    preview,
    active && settings.enabled && settings.hasApiKey
  )
  const instructions = rubric?.text
  const tasks = useMemo(
    () =>
      !instructions
        ? []
        : (preview?.diff.cells
            .filter((r) => r.kind !== 'unchanged' || r.moved)
            .map((row) => {
              const id = (row.compareCell ?? row.baseCell)!.refId
              try {
                const input = prepareSuggestionInput(preview, id, settings.includePageContext === true && preview.proposalPagesAvailable === true)
                return {
                  id,
                  input,
                  request: requestForCell(requestText, id),
                  key: JSON.stringify([
                    generation,
                    ...(settings.captureForecasts ? [uri,preview.start.id,preview.end.id,id] : []),
                    rubric?.digest,
                    input,
                    requestForCell(requestText, id),
                  ]),
                }
              } catch {
                return { id, key: generation + ':invalid:' + row.id }
              }
            }) ?? []),
    [uri,settings.captureForecasts,preview, generation, instructions, rubric?.digest, requestText, settings.includePageContext]
  )
  useEffect(() => {
    if (!instructions) return
    const controller = new AbortController()
    setStates(
      Object.fromEntries(
        tasks.flatMap((t) => {
          const cached = cache.current.get(t.key)
          return cached ? [[t.key, cached]] : []
        })
      )
    )
    let cursor = 0
    const publish = (key: string, state: PredictionState) => {
      if (controller.signal.aborted) return
      setStates((old) => ({ ...old, [key]: state }))
    }
    const worker = async () => {
      while (!controller.signal.aborted && cursor < tasks.length) {
        const task = tasks[cursor++]
        const existing = cache.current.get(task.key)
        if (existing) {
          publish(task.key, existing)
          continue
        }
        if (!task.input || (!task.input.operations.length && !hasPageChange(task.input.pageContext))) {
          publish(task.key, {
            status: 'none',
            text: 'AI: no prediction (no supported content change)',
          })
          continue
        }
        publish(task.key, { status: 'loading', text: 'AI: prediction pending' })
        let state: PredictionState
        try {
          const result = await gradeSuggestion(
            task.input,
            controller.signal,
            {
              settings,
              instructions: instructions!,
            },
            task.request,
            settings.captureForecasts && store && uri && preview
              ? observeForecast(store,uri,{startRevisionId:preview.start.id,endRevisionId:preview.end.id},task.id)
              : undefined
          )
          state = {
            status: 'ready',
            accepted: result.accepted,
            forecastId: result.forecastId,
            responseSha256: result.responseSha256,
            text: `AI predicts ${result.accepted ? 'accept' : 'reject'} (${result.model}). Advisory only; no confidence score.`,
          }
        } catch (error) {
          state = {
            status: 'error',
            text:
              error instanceof Error
                ? error.message
                : 'AI prediction unavailable',
          }
        }
        if (controller.signal.aborted) return
        // Bound retained source-text cache keys in long browsing sessions.
        if (cache.current.size >= 128)
          cache.current.delete(cache.current.keys().next().value!)
        cache.current.set(task.key, state)
        publish(task.key, state)
      }
    }
    void worker()
    void worker()
    return () => controller.abort()
  }, [active, tasks, settings.enabled, settings.hasApiKey, requestText, store, uri, preview, settings.captureForecasts])
  const taskKeys = new Map(tasks.map((task) => [task.id, task.key]))
  return new Map(
    (preview?.diff.cells ?? []).map((row) => {
      const id = (row.compareCell ?? row.baseCell)!.refId
      return [
        id,
        !settings.enabled
          ? {
              status: 'none' as const,
              text: 'AI: no prediction — configure the AI grader',
            }
          : !settings.hasApiKey
            ? {
                status: 'none' as const,
                text: 'AI: no prediction — select an available OpenAI key in AI grader settings',
              }
            : rubric?.error
              ? { status: 'error' as const, text: rubric.error }
              : (states[taskKeys.get(id) ?? ''] ?? {
                  status: 'none' as const,
                  text: 'AI: no prediction yet',
                }),
      ] as const
    })
  )
}

/** Bright chosen action, subdued alternative, neutral without a prediction.
 * Color communicates a binary recommendation, not an invented probability.
 */
export function predictionButtonClass(
  prediction: PredictionState | undefined,
  action: 'accept' | 'undo'
) {
  if (prediction?.status !== 'ready') return 'text-nb-accent hover:bg-blue-50'
  if (prediction.accepted === (action === 'accept'))
    return action === 'accept'
      ? 'bg-emerald-700 text-white hover:bg-emerald-800'
      : 'bg-red-700 text-white hover:bg-red-800'
  return 'bg-slate-100 text-slate-500 hover:bg-slate-200'
}
