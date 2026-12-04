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
import { exampleJournal } from '../trainingExamples/fixtures.test-helper'
import { resolveProposalRequest, type ProposalRequest } from './proposalRequest'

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

it('binds the exact earlier human review message, its target and recorded identity', () => {
  const j = exampleJournal()
  j.cell('draft','Before',true)
  j.cell('sibling','Another cell',true,200)
  const start=j.name('baseline')
  const earlier=j.comment('draft',start)
  const selected=j.comment('draft',start,earlier)
  const author={kind:'human' as const,displayName:'Fixture guest',source:'google-drive' as const,authenticatedPrincipal:'fixture-guest'}
  Object.assign(j.operations.at(-1)!.payload as object,{author,body:{format:'text/markdown',value:'Add the fictional plot.'}})
  const before=j.operations.slice()
  const beforeHead=before.at(-1)!.op_id
  j.cell('draft','After')
  const edit=j.operations.at(-1)!
  edit.suggestion_id='fictional-repair'
  edit.proposal_request={commentOpId:selected.op_id}
  const end={kind:'operation' as const,op_id:edit.op_id}
  const later=j.comment('draft',end)
  Object.assign(j.operations.at(-1)!.payload as object,{author})
  const comparison={start,end}
  const view=previewComparison(j.operations,comparison)
  expect(view.proposalRequest).toEqual({source:'notebook-comment',text:'Add the fictional plot.',commentOpId:selected.op_id,threadId:earlier.thread_id,cellId:'draft',heads:[beforeHead],recordedAuthor:author})
  expect(buildOperationLogSuggestions(j.operations).find(s=>s.id===edit.suggestion_id)?.proposalRequest).toEqual(view.proposalRequest)
  const resolve=(value:unknown,cellIds=['draft'],history=j.operations,heads=[beforeHead])=>
    resolveProposalRequest(value,view.before,heads,{history,cellIds})
  const binding=edit.proposal_request
  expect(resolve(binding,['sibling'])).toEqual({source:'unresolved'})
  expect(resolve({commentOpId:later.op_id})).toEqual({source:'unresolved'})
  expect(resolve(binding,['draft'],before,[earlier.op_id])).toEqual({source:'unresolved'})
  expect(resolve({commentOpId:'foreign:123'})).toEqual({source:'unresolved'})
  expect(resolve({...binding,authenticatedPrincipal:'claimed-owner'})).toEqual({source:'unresolved'})
  const ambiguous=structuredClone(before)
  Object.assign(ambiguous.at(-1)!.payload as object,{anchors:[...earlier.anchors!,{...earlier.anchors![0],cell_id:'sibling'}]})
  expect(resolve(binding,['draft','sibling'],ambiguous)).toEqual({source:'unresolved'})
  const unsigned=structuredClone(before)
  Object.assign(unsigned.at(-1)!.payload as object,{author:{kind:'human',displayName:'Fixture guest'}})
  expect(resolve(binding,['draft'],unsigned)).toEqual({source:'unresolved'})
})
