// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';



import { keyVault } from './keyvault/store';
import { chooseEditAction, compareVersions, getGraderSettings, gradeExample, gradePhrase, gradeSuggestion, parseGraderResponse, saveGraderSettings } from './suggestionGrader';
import { mockGraderSources } from './suggestionGraderTestFixture';
import { planContentExample } from './trainingExamples/payloads';
import { contentRecords } from './trainingExamples/recordInput';





const settings = {
  enabled: true,
  keyName: 'review',
  instructionsUri: 'local://file/rules',
  organization: '',
  project: 'example',
}
beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

it('requires opt-in after migration and persists only the chosen references on save', () => {
  localStorage.setItem(
    'runme.suggestion-grader.v1',
    JSON.stringify({
      enabled: true,
      model: 'ft:old',
      apiKey: 'old-secret',
      project: 'example',
    })
  )
  expect(getGraderSettings()).toMatchObject({
    enabled: false,
    project: 'example',
  })
  saveGraderSettings(settings)
  expect(
    JSON.parse(localStorage.getItem('runme.suggestion-grader.v1')!)
  ).toEqual(settings)
})

it('sends the current rubric and content-only candidate to Decisions with the named key', async () => {
  const read = mockGraderSources()
  saveGraderSettings(settings)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          model: 'gpt-6-luna',
          answers: [{ type: 'choice', name: 'review', choice: 'accept' }],
        }),
        { headers: { 'x-request-id': 'example' } }
      )
  )
  const candidate = planContentExample({
    initial: [],
    operations: [
      {
        kind: 'insert',
        cell: 'private-id',
        after: null,
        content: { kind: 'markup', language: 'markdown', value: 'Hello' },
      },
    ],
  })
  expect(await gradeSuggestion(candidate)).toEqual({
    accepted: true,
    model: 'gpt-6-luna',
    requestId: 'example',
  })
  const [url, init] = fetcher.mock.calls[0]
  expect(url).toBe('https://api.openai.com/v1/decisions')
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer test-key'
  )
  const body = JSON.parse(String(init?.body))
  expect(body.questions).toEqual([
    {
      type: 'choice',
      name: 'review',
      instructions: expect.stringContaining('"op":"insert"'),
      choices: [{ value: 'accept' }, { value: 'reject' }],
    },
  ])
  expect(body.questions[0].instructions).toContain('Hello')
  expect(body.input).toContain('Accept clear prose.')
  expect(body.input).not.toContain('private-id')
  read.mockResolvedValue('Reject abbreviations.')
  await gradePhrase({ text: 'e.g.' })
  expect(String(fetcher.mock.calls[1][1]?.body)).toContain(
    'Reject abbreviations.'
  )
})
it('abstains for missing instructions and a locked or deleted vault key', async () => {
  const read = mockGraderSources()
  saveGraderSettings(settings)
  const fetcher = vi.spyOn(globalThis, 'fetch')
  read.mockRejectedValueOnce(new Error('Mount the instructions notebook'))
  await expect(gradePhrase({ text: 'test' })).rejects.toThrow('Mount')
  vi.mocked(keyVault.requireValue).mockImplementation(() => {
    throw new Error('Unlock Key Vault')
  })
  await expect(gradePhrase({ text: 'test' })).rejects.toThrow('Unlock')
  expect(fetcher).not.toHaveBeenCalled()
})
it('distinguishes reject from refusal, malformed and mismatched answers', () => {
  const choice = { name: 'review', type: 'choice', choice: 'reject' }
  expect(parseGraderResponse({ answers: [choice] })).toBe(false)
  for (const answers of [
    [],
    [choice, choice],
    [{ ...choice, type: 'refusal' }],
    [{ ...choice, name: 'other' }],
    [{ ...choice, choice: 'maybe' }],
  ])
    expect(() => parseGraderResponse({ answers })).toThrow()
})

it.each([undefined, 'accept-first', 'reject-first'] as const)(
  'scores frozen records with order %s using the named accept probability',
  async (choiceOrder) => {
    const readHead = mockGraderSources()
    saveGraderSettings(settings)
    const records = contentRecords(
      planContentExample({
        initial: [],
        operations: [
          {
            kind: 'insert',
            cell: 'private-id',
            after: null,
            content: {
              kind: 'markup',
              language: 'markdown',
              value: 'Candidate text',
            },
          },
        ],
      })
    )
    const args = {
      ...records,
      choiceOrder,
      accepted: true,
      rubric: { version: 'revision-7', instructions: 'Frozen policy' },
    }
    const answers = [
      {
        name: 'review',
        type: 'choice',
        choice: 'reject',
        confidence: 0.88,
        probabilities: [
          { value: 'reject', probability: 0.88 },
          { value: 'accept', probability: 0.12 },
        ],
      },
    ]
    if (choiceOrder === 'reject-first') answers[0].probabilities.reverse()
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ model: 'test-model', answers }), {
        headers: { 'x-request-id': 'req-test' },
      })
    )
    expect(await gradeExample(args)).toEqual({
      accepted: false,
      acceptProbability: 0.12,
      rubricVersion: 'revision-7',
      model: 'test-model',
      requestId: 'req-test',
    })
    expect(readHead).not.toHaveBeenCalled()
    const body = JSON.parse(String(transport.mock.calls[0][1]?.body))
    expect(
      body.questions[0].choices.map((choice: { value: string }) => choice.value)
    ).toEqual(
      choiceOrder === 'reject-first'
        ? ['reject', 'accept']
        : ['accept', 'reject']
    )
    expect(body.input).toContain('Frozen policy')
    expect(body.questions[0].instructions).toContain('Candidate text')
    expect(body.input).not.toMatch(/private-id|accepted|revision-7|created_at/)
    transport.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ answers: [{ ...answers[0], probabilities: [] }] })
      )
    )
    await expect(gradeExample(args)).rejects.toThrow('No accept probability')
    await expect(
      gradeExample({ ...args, choiceOrder: 'random' as never })
    ).rejects.toThrow('choiceOrder')
    expect(transport).toHaveBeenCalledTimes(2)
  }
)

it('encodes the same optional proposal evidence for comparison and frozen replay', async () => {
  mockGraderSources()
  saveGraderSettings(settings)
  const input = planContentExample({
    initial: [],
    operations: [
      {
        kind: 'insert',
        cell: 'cell-1',
        after: null,
        content: { kind: 'markup', language: 'markdown', value: 'New text' },
      },
    ],
  })
  const records = contentRecords(input)
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          answers: [
            {
              type: 'choice',
              name: 'review',
              choice: 'accept',
              probabilities: [{ value: 'accept', probability: 1 }],
            },
          ],
        })
      )
  )
  const rubric = { version: 'v1', instructions: 'Accept clear prose.' }
  const bodies = () =>
    transport.mock.calls.map((call) => JSON.parse(String(call[1]?.body)))
  for (const requestText of [
    undefined,
    '',
    'Rewrite this paragraph.\n```example```',
  ]) {
    await gradeSuggestion(input, undefined, undefined, requestText)
    await gradeExample({ ...records, rubric, requestText })
    const [live, replay] = bodies().slice(-2)
    expect(live).toEqual(replay)
    expect(live.input).toContain(rubric.instructions)
    expect(live.questions[0].instructions).toContain('"op":"insert"')
    const shared = JSON.parse(live.input.split('\n\n').at(-1))
    if (requestText) expect(shared.request).toContain(requestText)
    else expect(shared.request).toBeUndefined()
  }
})

it('uses an imported session key for a Decisions call with a locked vault', async () => {
  const file = { size: 20, text: async () => 'dummy-session-key' } as File
  saveGraderSettings(settings)
  await keyVault.importSessionKey(settings.keyName, file)
  try {
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          answers: [
            {
              name: 'review',
              type: 'choice',
              choice: 'accept',
              probabilities: [{ value: 'accept', probability: 1 }],
            },
          ],
        })
      )
    )
    const records = contentRecords(
      planContentExample({
        initial: [],
        operations: [
          {
            kind: 'insert',
            cell: 'cell-1',
            after: null,
            content: { kind: 'markup', language: 'markdown', value: 'test' },
          },
        ],
      })
    )
    expect(getGraderSettings().hasSessionKey).toBe(true)
    await gradeExample({
      ...records,
      rubric: { version: 'v', instructions: 'Accept clear prose.' },
    })
    const [url, init] = transport.mock.calls[0]
    expect(url).toBe('https://api.openai.com/v1/decisions')
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer dummy-session-key'
    )
    expect(String(init?.body)).not.toContain('dummy-session-key')
  } finally {
    keyVault.clearSessionKey(settings.keyName)
  }
  expect(getGraderSettings().hasSessionKey).toBe(false)
})

it('sends one pairwise question in the requested order and preserves all evidence', async () => {
  mockGraderSources()
  saveGraderSettings(settings)
  const args: Parameters<typeof compareVersions>[0] = {
    versionA: '\n---RUNME-0---\r\nVersion B\n',
    versionB: ' \u{1F332}\t',
    requestText: '---RUNME-1---',
    rubric: { version: 'r1', instructions: 'Prefer clarity.' },
    choiceOrder: ['B', 'no_preference', 'A'],
  }
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          model: 'fixture',
          answers: [
            {
              name: 'preference',
              type: 'choice',
              choice: 'B',
              probabilities: [
                { value: 'A', probability: 0.1 },
                { value: 'B', probability: 0.7 },
                { value: 'no_preference', probability: 0.2 },
              ],
            },
          ],
        }),
        { headers: { 'x-request-id': 'pair' } }
      )
  )
  expect(await compareVersions(args)).toEqual({
    choice: 'B',
    probabilities: { A: 0.1, B: 0.7, no_preference: 0.2 },
    model: 'fixture',
    requestId: 'pair',
    rubricVersion: 'r1',
  })
  const body = JSON.parse(String(transport.mock.calls[0][1]?.body))
  expect(body.questions).toHaveLength(1)
  expect(body.questions[0].choices).toEqual(
    args.choiceOrder.map((value) => ({ value }))
  )
  expect(body.input).toBe(
    [
      ['Reviewer request', args.requestText],
      ['Version A', args.versionA],
      ['Version B', args.versionB],
    ]
      .map(([name, value]) =>
        [name, '---RUNME-2---', value, '---RUNME-2---'].join('\n')
      )
      .join('\n\n')
  )
  await expect(
    compareVersions({ ...args, choiceOrder: ['A', 'A', 'B'] })
  ).rejects.toThrow('exactly once')
  expect(transport).toHaveBeenCalledTimes(1)
  transport.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        answers: [
          { name: 'preference', type: 'choice', choice: 'no_preference' },
        ],
      })
    )
  )
  expect(
    await compareVersions({ ...args, requestText: undefined, versionA: '' })
  ).toMatchObject({ choice: 'no_preference', probabilities: null })
  expect(
    JSON.parse(String(transport.mock.calls[1][1]?.body)).input
  ).not.toContain('Reviewer request')
})

it('asks one ordered editorial question on the exact recorded edit input', async () => {
  mockGraderSources()
  saveGraderSettings(settings)
  const original = { kind: 'markup' as const, language: 'markdown', value: 'Three moons.' }
  const records = contentRecords(planContentExample({
    initial: [{ cell: 'private-note', ...original }],
    operations: [{ kind: 'update', cell: 'private-note', content: { ...original, value: 'Count three moons.' } }],
  }))
  const args = {
    ...records, requestText: 'Clarify the fictional observation.',
    includePageContext: true,
    pageContext: {before:[{page:'page-1',name:'Field notes',cells:['cell-1']}],after:[{page:'page-1',name:'Field notes',cells:['cell-1']}]},
    rubric: { version: 'editorial-v1', instructions: 'Which editorial action should be taken?' },
    actions: ['keep_as_written', 'presentation_change', 'substantive_change', 'other_change'],
  }
  const send = vi.spyOn(globalThis,'fetch')
  const reply = (name:string,choice:string,probabilities?:unknown) => new Response(JSON.stringify({
    model:'fixture', answers:[{type:'choice',name,choice,probabilities}]
  }),{headers:{'x-request-id':'fixture-id'}})
  send.mockResolvedValueOnce(reply('review','accept',[{value:'accept',probability:1}]))
  await gradeExample(args)
  send.mockResolvedValueOnce(reply('editorial_action','presentation_change',[{value:'presentation_change',probability:0.75}]))
  expect(await chooseEditAction(args)).toEqual({
    choice:'presentation_change', probabilities:{presentation_change:0.75}, model:'fixture', requestId:'fixture-id',rubricVersion:'editorial-v1'
  })
  const [binary,editorial]=send.mock.calls.map(call=>JSON.parse(String(call[1]?.body)))
  expect(editorial.input).toContain('Proposed edit')
  expect(binary.input).toContain(args.rubric.instructions)
  expect(editorial.questions).toEqual([{type:'choice',name:'editorial_action',instructions:args.rubric.instructions,choices:args.actions.map(value=>({value}))}])
  for(const actions of [[],['only'],['a','b','c','d','e'],['a','a'],['a',' ']])
    await expect(chooseEditAction({...args,actions})).rejects.toThrow(/distinct/)
  expect(send).toHaveBeenCalledTimes(2)
  send.mockResolvedValueOnce(reply('editorial_action','other_change'))
  expect(await chooseEditAction({...args,actions:['other_change','keep_as_written']})).toMatchObject({probabilities:null})
  send.mockResolvedValueOnce(reply('editorial_action','unlisted'))
  await expect(chooseEditAction(args)).rejects.toThrow(/choice answer/)
  send.mockResolvedValueOnce(reply('editorial_action','keep_as_written',[{value:'bogus',probability:1}]))
  await expect(chooseEditAction(args)).rejects.toThrow(/probability/)
})