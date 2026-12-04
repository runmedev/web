---
name: app-console-reference
title: App Console Reference
order: 12
description: >-
  Use this reference to discover supported App Console namespaces and canonical
  JavaScript helpers for notebooks, documents, runners, Drive, authentication,
  comments and anchors, configuration, and diagnostics. It includes practical
  command examples for creating or opening notebooks and inspecting runtime
  state. Prefer a task-specific guide when conceptual setup or troubleshooting
  context is more important than API lookup.
---

# App Console Reference

## Purpose

The App Console is the fastest way to inspect and change runtime state from
inside the web app.

Start with:

```js
help()
```

## High-value namespaces

- `runme`: notebook helpers,
- `notebooks`: notebook document API,
- `documents`: raw URI-based document content API,
- `documentation`: read-only, versioned Runme documentation discovery,
- `comments`: Drive comment threads and Runme anchor resolution,
- `ui`: semantic helpers for selecting rendered Markdown and opening Runme UI,
- `explorer`: workspace and file-mount helpers,
- `runmeRunners`: runner configuration,
- `jupyter`: Jupyter server and kernel lifecycle,
- `agent`: backend agent endpoint,
- `drive`: Drive file and sync helpers,
- `oidc`: sign-in configuration and auth inspection,
- `credentials`: shorthand credential managers,
- `app`: app config and related global controls,
- `opfs`: browser private file storage helpers,
- `net`: browser HTTP GET helper.

## Canonical commands

```js
help()
explorer.help()
runme.help()
notebooks.help()
documents.help()
documentation.help()
comments.help()
ui.help()
runmeRunners.help()
drive.help()
agent.help()
```

## Minimal setup examples

Create a local notebook and append cells:

```js
const created = await notebooks.createLocal('helloworld')
await notebooks.appendCell({
  target: { handle: created.handle },
  kind: 'code',
  languageId: 'python',
  value: 'print("hello world")',
})
await notebooks.appendCell({
  target: { handle: created.handle },
  kind: 'markup',
  value: '# Notes',
})
```

Resolve and open notebook references without changing the visible notebook:

```js
await notebooks.resolve('local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018')
await notebooks.markdownLink(
  'local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018'
)
const opened = await notebooks.open(
  'https://runme.gateway.unified-0.internal.api.openai.org/?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2F149JKKTgljRiwszwb06Ms74GOYhCOPMNg%2Fview'
)
await notebooks.open(
  '[Notebook](https://drive.google.com/file/d/149JKKTgljRiwszwb06Ms74GOYhCOPMNg/view)'
)

// Only move visible focus when the user asks for it.
await notebooks.focus(opened.localUri || opened.opened)
```

Request write access when another Runme session owns a snapshot-format
notebook:

```js
const doc = await notebooks.get()
const writable = await notebooks.requestWriteAccess({
  target: { uri: doc.handle.uri },
})
console.log(writable.summary.readOnly)
```

The request uses the same cooperative takeover path as the
**Request write access** button. The owner saves pending changes before
releasing its lock. Continue mutating the notebook only when the returned
document has `summary.readOnly === false`.

Append-only `.runme` notebooks do not use lifetime ownership. Multiple
sessions can edit them concurrently, and the short write lock is held only
while appending an operation. Incorporate collaborators' operations explicitly:

```js
await notebooks.refresh({ target: { uri: 'local://file/shared' } })
```

Cell edits, executions, and `comments.reply/resolve/reopen` append operations
to the same `.runme` log.

Discover and read versioned Runme documentation:

```js
const available = await documentation.list()
console.log(available)
const guide = await documentation.get('getting-started')
console.log(guide)
```

`await documentation.list()` returns compact `{ name, description }` entries.
`documentation.get(name)` reads the selected Markdown bundled with the running
app version. It works without access to GitHub; source permalinks identify the
version of the included documentation.

List and resolve comments on a Drive-backed notebook:

```js
const doc = await notebooks.get()
const target = { uri: doc.handle.uri }
const annotations = await comments.list({ target, status: 'open' })
console.log(JSON.stringify(annotations, null, 2))
```

Each annotation includes the original rendered target, current editable source
ranges, resolution status, and a `sync` field. `pending`, `syncing`, and
`failed` annotations are durable local operations that may not yet be visible
to collaborators in Google Drive. Use `comments.parseAnchor(anchor)` and
`comments.resolveAnchor({ anchor, source })` for standalone anchor inspection.
Reply, resolve, or reopen only when the user requested that collaboration
action:

```js
await comments.reply({ target, commentId, content: 'Addressed.' })
await comments.resolve({ target, commentId })
await comments.reopen({ target, commentId })
```

These mutations persist locally before returning and reconcile with Google
Drive asynchronously. Top-level comments are desired state identified by a
`clientCommentId` in the Drive anchor, so Runme can detect an already-created
comment after an interrupted response. Drive replies have no writable metadata
field, so Runme appends a compact visible footer such as
`[runme:v1;reply=<clientReplyId>]`. This lets Runme reconcile replies by stable
identity while keeping the protocol transparent in Drive's native UI; Runme
strips a valid terminal footer in its own UI. Call `comments.list` again when
remote completion matters and inspect `sync.status` (`pending`, `syncing`,
`uncertain`, `failed`, or `synced`).

The same namespace is available inside WebMCP `ExecuteCode`. Runme does not
register a comment-specific WebMCP tool.

Programmatically exercise the rendered Markdown selection flow through the
semantic `ui` library:

```js
const doc = await notebooks.get()
const notebookUri = doc.summary.uri
const cellId = doc.notebook.cells.find((cell) =>
  cell.value.includes('migration guide')
).refId

const prepared = await ui.prepareRenderedComment({
  target: { uri: notebookUri },
  cellId,
  selector: {
    type: 'TextQuoteSelector',
    exact: 'migration guide',
    prefix: 'Read the ',
    suffix: ' today.',
  },
})
console.log(JSON.stringify(prepared, null, 2))

// Inspect or interact with the open "Comment on selected text" menu, then:
await ui.clearSelection()
```

`ui.selectRenderedMarkdown(request)` creates a native browser `Selection`
without opening a menu. Calling `ui.openContextMenu` with `anchor: 'selection'`
then dispatches the same custom context-menu path used by a user right-click.
`ui.prepareRenderedComment(request)` combines both steps.
The selector is expressed over the versioned rendered Markdown text projection
and may be either a W3C-style `TextQuoteSelector` or a code-point-based
`TextPositionSelector`.

The helpers require the exact active notebook URI and canonical cell `refId`.
They fail instead of guessing when a quote is missing or ambiguous, the cell is
in source-edit mode, or the rendered DOM is stale. They are ephemeral: they do
not create or submit a comment. A synthetic event can validate Runme's custom
menu and anchor-capture path, but it is not a substitute for a manual test of
physical pointer selection or the browser's native menu.

Read and update raw document content, including Excalidraw scenes:

```js
const doc = await documents.get(
  'local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018'
)
const scene = JSON.parse(doc.content)
scene.elements.push({
  id: crypto.randomUUID(),
  type: 'text',
  x: 120,
  y: 80,
  width: 80,
  height: 25,
  angle: 0,
  strokeColor: '#1e1e1e',
  backgroundColor: 'transparent',
  fillStyle: 'solid',
  strokeWidth: 2,
  strokeStyle: 'solid',
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  roundness: null,
  seed: Date.now(),
  version: 1,
  versionNonce: Date.now(),
  isDeleted: false,
  boundElements: null,
  updated: Date.now(),
  link: null,
  locked: false,
  text: 'Box A',
  fontSize: 20,
  fontFamily: 5,
  textAlign: 'left',
  verticalAlign: 'top',
  containerId: null,
  originalText: 'Box A',
  lineHeight: 1.25,
})
await documents.update(doc.uri, JSON.stringify(scene, null, 2), {
  mimeType: doc.mimeType,
})
```

Embed image bytes in the current or a targeted notebook:

```js
await embed('/tmp/screenshot.png', { alt: 'Settings dialog' })
await notebooks.embed('https://example.com/diagram.png', {
  target: { uri: 'local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018' },
  name: 'architecture.png',
})
```

The command appends a non-runnable HTML cell containing an inline image data
URL. It accepts browser `File`/`Blob` objects, image data URLs, HTTP(S) URLs,
and absolute local paths when the Vite development server is running. Images
larger than 10 MiB are rejected.

Runner setup:

```js
runmeRunners.ensure('default', 'ws://localhost:9977/ws', { setDefault: true })
```

OIDC + Drive setup:

```js
oidc.setGoogleDefaults()
oidc.setClientToDrive()
credentials.google.setClientId('...')
credentials.google.setClientSecret('...')
await credentials.google.setServiceAccountFromFile()
await credentials.google.setServiceAccountFromFilePath(
  '/Users/jlewi/secrets/aisre-gdrive-oai-test-8ba1a40f228e.json'
)
```

Start or refresh Google Drive OAuth:

```js
await drive.authorize()
await drive.refreshAuth()
await app.startGoogleDriveOAuth()
```

These commands clear stale Drive OAuth handoff state before starting a new
Google OAuth flow. They are useful when the Drive status button does not appear
to launch auth, or when a human or agent needs an explicit auth refresh from App
Console.

Search Google Drive with the complete Drive v3 `files.list` request surface:

```js
const result = await drive.search({
  q: "name = 'example.runme.md' and trashed = false",
  orderBy: 'modifiedTime desc',
  pageSize: 100,
  fields:
    'nextPageToken,incompleteSearch,files(id,name,mimeType,parents,modifiedTime)',
})
console.table(result.files)
await notebooks.open(result.files[0].uri)
```

The request is passed through unchanged, so use Google Drive's native `q`,
corpora, shared-drive, ordering, pagination, spaces, and fields parameters.
Include `id` and `mimeType` in `fields` when the returned file should have a
Runme-ready `uri`. Continue with `result.nextPageToken` when it is present.

App version (available in sandbox code, browser JS, and WebMCP `ExecuteCode`):

```js
const version = await app.getVersion()
console.log(version)
// { buildDate, webRepo, webBranch, webCommit, bucket }
```

The result identifies the app bundle currently loaded in this tab, using the
same metadata as the Version Information window. Each field is a string or
`null` when unavailable (for example, in an unversioned local build). It does
not fetch the latest deployment or report the runner/backend version. The
returned object is a copy; modifying it does not change the app's metadata.

App config:

```js
app.getDefaultConfigUrl()
app.setConfig(app.getDefaultConfigUrl())
```

## Key facts

- The App Console is a supported user surface, not just a developer escape hatch.
- Current namespace names matter. Prefer exact names from code over stale README examples.
- If a user wants an action that has no visible button, check the App Console before saying the feature is missing.
- Prefer `notebooks.appendCell({ kind, ... })` for simple inserts before writing
  raw `notebooks.update(...)` mutations by hand.
- Use `embed(source, options)` or `notebooks.embed(source, options)` to preserve
  screenshots and other image bytes as authored notebook content.
- Use `documents.get(uri)` and `documents.update(uri, content, options)` for
  raw content edits to non-notebook documents such as Excalidraw diagrams.
- Use `notebooks.resolve(reference)` to turn local URIs, Runme share URLs,
  Drive URLs, and Markdown links into a title, `localUri`, `remoteUri`,
  `shareUrl`, and replacement-ready `markdownLink`.
- Use `notebooks.open(reference)` by default. It opens a local notebook tab or
  hands a Drive reference to shared-link coordination without changing focus.
- Use `notebooks.focus(reference)` only when the visible notebook should change.
  `notebooks.show(reference)` remains as an open-and-focus compatibility helper.
- Prefer `drive.search(...)` over DOM inspection when automation knows a Drive file
  name or can express the intended file with the Drive query grammar. Resolve a
  unique result, then pass its `uri` to `notebooks.open(...)`.

### Read an original Drive journal

An authorized AppKernel cell can read a Drive file directly, including a file
in a shared drive. Supply the exact Drive file ID. To reproduce an inventory
entry, also supply its Drive revision ID.

```js
const { text, byteCount, sha256, revisionId } = await drive.readJournal({
  fileId: sourceDriveId,
  revisionId: inventoryRevisionId,
})
```

The result includes the file ID, original UTF-8 text, byte count, and lowercase
SHA-256 hex digest. The default size limit is 16 MiB. Set `maxBytes` to a positive
integer up to 33,554,432 (32 MiB) for either head or revision reads. Omitting `revisionId` reads the current
head and checks Drive metadata before and after downloading. A changed head or
unavailable requested revision raises an error. The returned revision ID is
`null` when Drive provides only a version or checksum for the head. This method
uses read-only Drive requests and works independently of the local notebook mirror.

### Blind review of a changed cell

In **Compare changes**, enable **Blind cell review**, choose the start and end
revisions, and select a changed cell. Sign in with a personal Google Drive
account. **Keep as submitted** records a positive verdict and **Request changes**
records a negative verdict. Both preserve the proposed text. The mode hides
predictions and review discussions and stays selected for this browser tab.

```js
const { examples, issues } = await trainingExamples.extract({
  source: { driveFileId },
  sources: ['blind-cell-verdict'],
})
```

Each example includes the boolean `accepted`, the original cell ID, start and
end version references, assessment record IDs, and the Drive reviewer identity
in `provenance.reviewer`. Use its `authenticatedPrincipal` to select one reviewer.
Conflicting verdicts from the same reviewer on the same pair are reported in
`issues`. The blind verdict is an authenticated UI submission recorded in the
journal. It does not provide a cryptographic signature over the file.

### Compare two full-text versions

With the AI grader enabled and its named key available, a notebook cell or
WebMCP ExecuteCode call can submit one Decisions preference question.

```js
const result = await suggestionGrader.compareVersions({
  versionA, versionB, requestText,
  rubric: { version: rubricVersion, instructions },
  choiceOrder: ['B', 'no_preference', 'A'],
})
```

Supply both version strings verbatim. Omit `requestText` when there is no reviewer
request. Supply each of the three labels exactly once in the desired order.
The result contains `choice`, `probabilities`, `model`, `rubricVersion`, and
`requestId`. The probability map contains only the labels supplied by Decisions.
An absent distribution or request ID is returned as `null`.

For an edit spanning several cells, enable **Blind cell review**, select the
revisions immediately before and after one suggestion, and choose **Entire
suggestion** in the changed-cell picker. Review every displayed diff, then
choose **Keep as submitted** or **Request changes**. Runme checks the reviewed
cell set, the original suggestion ID, and its complete operation set against
the journal before recording the verdict. Both choices preserve the edits.

Read whole-suggestion verdicts with
`(await comparisons.list({target: {uri}})).flatMap(c => c.blindSuggestionVerdicts ?? [])`.
Each verdict includes the reviewer, outcome, assessment record ID, suggestion ID,
all original operation IDs, and the comparison's start, end, and cell IDs.

### Ordinary suggestion decisions

Open **Review suggestions → Suggestions** to accept or reject a complete journal suggestion. Each new `suggestion.review` operation stores `payload.suggestion_id`, `operation_ids`, `decision`, `author` and `grader_exposure`. An authenticated Google Drive reviewer has a stable `author.authenticatedPrincipal` and a `kind` of `human` or `service-account`. An anonymous decision uses `kind: "unknown"`. The operation’s actor ID identifies a journal writer and cannot establish reviewer identity.

`displayed` means the active comparison UI displayed at least one cell prediction for this exact suggestion during this review session. Otherwise exposure is `unknown`. Treat missing historical fields as unknown. Ordinary reviews carry no blind designation.

`await suggestions.list({target})` exposes the effective decision in each suggestion’s `review`, including `reviewOperationId`, `operationIds`, `author` and `graderExposure`. To count individual decisions, use the original journal operations, including superseded decisions.

### Blind review evidence

Use `(await comparisons.list({target})).flatMap(c => c.blindReviews ?? [])` for the event history. Each event identifies the reviewer, frozen comparison and journal record. New events include `provenance: {version: 1, scope: 'cell' | 'suggestion', contextOpened: boolean}`. Opening the source context counts even after collapsing it. Missing provenance means unknown. An open panel records access to the context, not whether someone read every cell.

**Need more context** appends an authenticated `need_more_context` observation. It carries no binary assessment. A later vote by that reviewer for the same frozen scope sets the observation’s derived `supersededBy` to the newer record ID. Read the raw fields `blind_review` and `blind_observation` on the journal comment. Binary votes retain their existing `assessment`. Cell examples can be joined to review events through their provenance record IDs.

### Proposal-time page context in Decisions

To grade a recorded edit with editor pages, pass `includePageContext: true` to both `trainingExamples.prepareOriginalEdit({source, operationId, cellId, includePageContext: true})` and `suggestionGrader.gradeExample({...prepared, rubric, includePageContext: true})`. Filter `prepared.status === 'prepared'` first. The object form of `trainingExamples.extract` also accepts this option. Keep the returned `pageContext` alongside `base` and `diff`. For self-contained native records with page declarations or assignments, gradeExample can reconstruct the outline directly. Older sanitized records require their original proposal-time context to recover page information.

For a live proposal, pass `grade: true, includePageContext: true` to `notebooks.update`, or pass `includePageContext: true` to `suggestionGrader.grade` for a frozen authored suggestion. **AI grader → Include proposal-time page names and cell order in live grading** opts automatic review into the same representation. A per-call false overrides the live preference. Recorded experiments opt in per call.

The Decisions input gains a `pageContext` object containing ordered `before` and `after` page groups. Each group has a normalized page alias, an optional editor name, and ordered normalized cell IDs. Unnamed pages omit the name. The original-edit reader uses the selected operation and its dependencies. Separate page assignments must be requested at their own operation boundary. Context is omitted when the frozen source lacks page evidence.

### Joining extracted examples to ordinary review evidence

Call `const {examples} = await trainingExamples.extract({source, includeReviewEvidence: true})`. Join a frozen dataset by `example.id`. Each original example carries a `reviewEvidence` array with one entry per matching journal record: `{recordId, scope, reviewer, decision}`. Use `example.provenance.labelSource` for the label source. For an ordinary explicit label, select `cell-decision` and evidence with `scope === 'cell'`. Preserve multiple reviewers if several assessments contributed to one example.

A `suggestion` entry is a separate review of the complete group of authored operations between the example’s frozen versions. It may cover several cells. Named saves and comments remain inferences even when an exact matching group was reviewed. An empty array means no matching ordinary evidence. Synthetic reversals carry only their existing derivation. Re-extract from the same journal and with the same extraction options to compare IDs.

Reviewer values are `authenticated-human` (a recorded Google Drive human principal), `agent`, `service-account`, or `unknown`. A legacy human display name alone yields `unknown`. Human authentication establishes no notebook ownership. The evidence contains no display names or principal IDs and stays outside grader inputs.

### Grading an entire suggestion

Use the immutable revision references immediately before and after the authored suggestion. Preparation is local. Its SHA-256 covers the exact UTF-8 Decisions `input` string, including optional request and page context. The prediction returns the same digest, notebook URI, endpoints, suggestion ID, complete operation IDs, and touched cell IDs for joining to a human verdict.

```js
const selection = { target: { uri }, comparison: { start, end }, includePageContext: true }
const prepared = await suggestionGrader.prepareWholeSuggestion(selection)
const prediction = await suggestionGrader.gradeWholeSuggestion({
  ...selection,
  expectedContentSha256: prepared.contentSha256,
  rubric: { version: rubricVersion, instructions: frozenInstructions },
  choiceOrder: 'reject-first',
})
```

The answer order is required. Supported values are `accept-first` and `reject-first`. An explicit `requestText` overrides the proposal’s shared request. Page context is opt-in per call. Only this explicit grading call sends the complete proposal. Use `prepared.input` to inspect the exact classifier text locally.


### Browser-local scratch journals

`await notebooks.createScratch('fictional-study.runme')` returns a new notebook document. Every call allocates a distinct local URI, including calls with the same filename. Journal contents persist in this browser profile’s OPFS across refreshes. Runme indexes the local handle in IndexedDB. This method requires no folder mount or Drive account.

```js
const scratch = await notebooks.createScratch('fictional-study.runme')
const target = { uri: scratch.handle.uri }
const start = await revisions.create({ target, name: 'Before proposal' })
await notebooks.update({
  target,
  operations: [{ op: 'insert', at: { index: 0 }, cells: [
    { kind: 'markup', languageId: 'markdown', value: 'Observe the moons.' },
    { kind: 'markup', languageId: 'markdown', value: 'Record the count.' },
  ] }],
})
const end = await revisions.create({ target, name: 'After proposal' })
const selection = { target, comparison: { start, end } }
const prepared = await suggestionGrader.prepareWholeSuggestion(selection)
```

### Choosing an editorial action for a recorded cell edit

Pass the same `base`, `diff`, and optional context you would pass to `gradeExample`. Put the editorial question and decision criteria in the frozen rubric. Runme sends one Decisions question with the two to four distinct actions in the order supplied.

```js
const result = await suggestionGrader.chooseEditAction({
  base: example.base,
  diff: example.diff,
  rubric: {
    version: 'editorial-v1',
    instructions: 'Which action should the editor take? Choose keep_as_written to keep the proposal, presentation_change for wording or layout, substantive_change for a correction to the content, or other_change for another edit.',
  },
  actions: ['keep_as_written', 'presentation_change', 'substantive_change', 'other_change'],
})
console.log(result.choice, result.probabilities, result.model, result.requestId)
```

The result also includes `rubricVersion`. Probabilities are keyed by action name. Missing entries remain absent, and a missing distribution returns `null`. The request ID is `null` when the response omits it.

### Binding a revision to a review comment

For a human review comment with a recorded Google Drive principal, pass its immutable message operation ID. The editor must already have observed that record. Refresh or reopen the notebook before preparing the edit if the comment was added in another view, and reread the revision handle.

```js
const doc = await notebooks.get({ uri })
await notebooks.update({
  target: { uri },
  expectedRevision: doc.handle.revision,
  operations: [{ op: 'update', refId: reviewedCellId, patch: { value: revisedText } }],
  proposalRequest: { commentOpId: selectedCommentOpId },
})
```

`suggestions.list({target:{uri}})` and an exact `comparisons.preview` return `proposalRequest` with `source: 'notebook-comment'`, `commentOpId`, `threadId`, `cellId`, historical `text`, causal `heads`, and `recordedAuthor`. A reply can inherit its thread’s cell anchor. Comment-bound updates support edits and removals of existing cells. The referenced cell must have a net change. Individual predictions use the comment only for its target cell. The attribution describes what the journal records. An owner relationship and a later accept or reject decision each require independent evidence.

### Capture a prediction before review

In **AI grader**, enable **Save predictions and display history in the reviewed notebook** and save settings. Capture defaults off. With a configured grader, opening Compare changes records the answer from each ordinary per-cell Decisions call on an exact suggestion. The same setting applies to explicit cell and whole-suggestion grading. Capture adds a typed journal operation, which syncs with the notebook. It stores the decision, model, choice order, source notebook ID, immutable range and membership, plus SHA-256 digests of the actual request body, input, instructions and provider request ID when available. Repeating an identical request keeps its first receipt. Grading still works if capture fails. When a receipt was saved, the API result includes its forecastId.

```js
const target = {uri}
const settings = await suggestionGrader.getSettings()
await suggestionGrader.setSettings({...settings, captureForecasts:true})
const answer = await suggestionGrader.grade({target, comparison:{start,end}, cellId})
const receipts = await suggestionGrader.listForecasts({target, ownerPrincipal})
```

Supply an independently verified Google Drive owner principal to compare against authenticated review records. Omit it to leave ownership unknown. Readback is local and read-only. Each receipt lists subsequent, prior and concurrent evidence, including scope and version mismatches. A direct suggestion decision identifies its full operation set. A comparison assessment identifies its selected revisions. The first causally subsequent matching owner review has a separate exposure field. A display of the original provider response is marked displayed. Showing a different response to the same request, an overlapping cell prediction, or a legacy group display flag gives related-displayed exposure and disqualifies a blind match. A whole-document assessment needs an explicit matching cell set to qualify. Ordinary reviews without display evidence have unknown exposure. Use Blind cell review before viewing an answer, or have a separate operator obtain the forecast. The readback contains predictions and is intended for the operator. A recorded UI display describes the notebook UI; it cannot identify who saw an answer outside Runme.


With capture enabled, `await notebooks.update({target, operations, grade:true})` also saves each successful per-cell prediction for its committed proposal. A captured entry in `result.grading.cells` includes `forecastId` and `responseSha256`. If the save cannot establish the exact proposal, the advisory grade still returns. Inspect receipts with `await suggestionGrader.listForecasts({target, ownerPrincipal})`. Receiving the answer through WebMCP leaves human exposure unknown.
