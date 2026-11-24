// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf'
import { afterEach, expect, it, vi } from 'vitest'
import { parser_pb } from '../../runme/client'
import type LocalNotebooks from '../../storage/local'
import { saveGraderSettings } from '../suggestionGrader'
import { createSuggestionGraderApi } from '../suggestionGraderRuntime'
import { mockGraderSources } from '../suggestionGraderTestFixture'
import { previewComparison } from './comparisons'
import { buildOperationLogDiff, cloneNotebook } from './editorJournal'
import { buildOperationLogSuggestions } from './suggestions'
import type { ProposalRequest } from './proposalRequest'

afterEach(() => { localStorage.clear(); vi.restoreAllMocks() })

it.each([
  [{cellId: 'request'}, 'notebook-cell', 'Historical request'],
  [{text: 'Explicit instruction'}, 'caller-supplied', 'Explicit instruction'],
  [{cellId: 'missing'}, 'unresolved', undefined],
  [undefined, undefined, undefined],
] as const)('replays provenance and grades the frozen comparison for %j', async (binding, source, text) => {
  mockGraderSources()
  saveGraderSettings({enabled:true,keyName:'review',instructionsUri:'local://file/rules',organization:'',project:''})
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    answers: [{type:'choice',name:'review',choice:'accept'}],
  })))
  const base = create(parser_pb.NotebookSchema, {cells: ['request','draft'].map(refId => ({
    refId, kind: parser_pb.CellKind.MARKUP, languageId:'markdown',
    value:refId === 'draft' ? 'Before' : 'Historical request',
  }))})
  const next = cloneNotebook(base)
  next.cells[1].value = 'After'
  const later = cloneNotebook(next)
  later.cells[0].value = 'Rewritten request'
  const seed = await buildOperationLogDiff({previous:create(parser_pb.NotebookSchema),next:base,
    observedOperations:[],actorId:'seed',firstActorSequence:1})
  const edit = await buildOperationLogDiff({previous:base,next,observedOperations:seed,
    actorId:'edit',firstActorSequence:1,proposalRequest:binding as ProposalRequest | undefined})
  const history = [...seed, ...edit]
  history.push(...await buildOperationLogDiff({previous:next,next:later,observedOperations:history,
    actorId:'later',firstActorSequence:1}))
  const comparison = {start:{kind:'operation' as const,op_id:seed.at(-1)!.op_id},
    end:{kind:'operation' as const,op_id:edit.at(-1)!.op_id}}
  const preview = previewComparison(history,comparison)
  expect(preview.proposalRequest?.source).toBe(source)
  expect(buildOperationLogSuggestions(history).find(s => s.actorId === 'edit')?.proposalRequest)
    .toEqual(preview.proposalRequest)
  expect(previewComparison(history,{...comparison,end:{kind:'operation',op_id:history.at(-1)!.op_id}}).proposalRequest)
    .toBeUndefined()
  const api = createSuggestionGraderApi({localStore:()=>({previewNotebookComparison:async()=>preview} as unknown as LocalNotebooks)})
  await api.grade({target:{uri:'local://file/test'},comparison,cellId:'draft'})
  const input = JSON.parse(String(fetcher.mock.calls[0][1]?.body)).input
  expect(input.startsWith('Proposal-time request (evidence)')).toBe(!!text)
  if (text) expect(input).toContain('\n' + text + '\n')
  expect(input).not.toContain('Rewritten request')
})
