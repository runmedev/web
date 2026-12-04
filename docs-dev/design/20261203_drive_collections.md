# Drive collections for recurring reports

A collection groups dated reports that readers can browse in Runme. Opening a collection link shows the newest accessible edition and keeps earlier editions in Runme’s shared left sidebar. Publishers create one Drive file per edition and apply the same collection label to each file.

## Membership and ordering

Store the label as the custom Drive file property `properties.collection`. The property is visible across OAuth clients to principals that can read the file. Google Drive remains the source of truth for membership and permissions. Runme can set or remove a single property through the sidebar or from a publishing notebook.

```js
await drive.setCollection(reportFileId, 'service-health-report')
```

A selector combines a direct parent folder ID with an exact label. The Collections panel accepts `folder:<id> collection=service-health-report`. Runme builds a Drive `files.list` query for the parent, property and trash status. It resolves the folder's shared drive when applicable, follows every result page and filters for Google Docs and supported Runme notebook formats. An incomplete search produces a retryable error.

Order editions by Drive `createdTime` descending and use file ID as a stable tie-breaker. An edit to a previous edition leaves its position in the history intact. Moving a file or changing its label changes membership on the next lookup.

## Navigation and links

A Drive-backed notebook with a label opens Collections in the shared sidebar for its parent folder and highlights the notebook. Open a native Google Doc from the Collections panel to read it and discover its collection. The label field is available to editors of files in a folder. Local-only notebooks can still use the Collections toolbar button to open a Drive selector.

```text
/?collectionFolder=<id>&collection=service-health-report
/?collectionFolder=<id>&collection=service-health-report&edition=<file-id>
```

The selector-only URL resolves latest on open or refresh. Clicking an edition pins its file ID in the URL and supports browser back and forward. **Copy latest link** shares the selector alone. A pinned edition that leaves the collection shows an unavailable state with an option to open latest. Readers need Drive access to the folder and the editions they want to see.

Runme notebooks use the shared-link review and import flow. Native Google Docs open as read-only PDFs exported by Drive, with the original available in Google Docs. The PDF preserves report formatting and charts. Browser PDF support and Drive export permissions determine whether the preview is available. [Drive export reference](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export)

## Verification

Exercise direct opens, latest resolution, history navigation, and label changes. Verify that editing an older report preserves ordering, page boundaries retain older results, inaccessible editions are absent, and a missing pinned edition never substitutes another file. Open a notebook edition under an unfamiliar principal to verify that the shared-link review still gates import.
