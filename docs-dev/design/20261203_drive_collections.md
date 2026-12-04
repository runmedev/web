# Drive collections for recurring reports

Recurring reports can crowd out other files in a shared Drive folder. File Explorer groups reports with the same collection label under one expandable row in that folder. A `reports` folder with three `service_health` editions shows one `service_health` collection, with the newest report first when expanded. The collection row’s **Copy collection link** action shares a link that opens the latest accessible edition.

## Drive metadata

Google Drive supports arbitrary string key/value metadata on files, including native Google Docs and Runme notebook files. Runme uses one key in the Drive file's `properties` map and lets publishers choose its value. Each file has one collection label. Drive custom properties are queryable and available to authorized clients across OAuth applications. Google Drive Labels use separately managed definitions and IDs. [Drive custom properties](https://developers.google.com/workspace/drive/api/guides/properties) · [Drive Labels](https://developers.google.com/workspace/drive/labels/guides/overview)

```json
{
  "properties": {
    "collection": "service_health"
  }
}
```

The collection identity is the immediate parent folder ID plus the exact property value. Two folders with the same label have independent collections. File Explorer offers **Edit collection label** on supported Drive reports. Publishers can set the label at publication time.

```js
await drive.setCollection(reportFileId, 'service_health')
```

The exact key/value predicate makes the label searchable by Drive. Supporting several collections per file would require a queryable representation for each membership. A JSON array in one property would be searchable only as a complete value. [Drive property queries](https://developers.google.com/workspace/drive/api/guides/search-files)

Clearing the label removes membership. Moving the report changes its collection to the one with the same label in its destination folder. Existing untagged notebooks appear directly in their folders.

## File Explorer

File Explorer uses its existing Drive folder listing to group reports. The listing includes the collection label and creation time for each tagged report. Runme stores those fields by local file URI and saves them with the folder’s child list after each successful refresh. That cached information lets Explorer show the last known collections offline. Folders saved before this change gain collection metadata on their next successful refresh.

File Explorer builds the collection rows from the folder’s immediate children in one pass. It groups reports by exact label and sorts each group by Drive creation time, newest first, with file ID as the tie-breaker. Editing an older report leaves its position intact. Each collection row has a stable identity derived from the folder and label. Expanding the row displays reports already in the folder listing without querying Drive or downloading report content.

Collection rows are part of the Explorer view. Each report keeps its original local URI and Drive parent, so file actions still operate on the report in its actual folder. Explorer refreshes and paginates mounted folders through the same code path, including folders in shared drives.

## Collection links

Collection links pair a Drive search scope in `query` with the exact label in `collection`. **Copy collection link** generates the direct-parent predicate `'<folder-id>' in parents` from the current folder. It also includes `collectionFolderKey` if Drive supplied a resource key for that folder. Links copied from Explorer follow the latest edition by default. Runme still accepts earlier links with `collectionFolder`.

```text
/?query=%27reports-folder%27+in+parents&collection=service_health
```

The first release accepts only the direct-parent predicate. Runme extracts the folder ID and reads the folder metadata to choose the right Drive search scope, including the shared drive when applicable. It then builds a paginated search that combines the parent, the exact property value and an exclusion for trashed files. Unsupported predicates show an invalid-link message before Runme queries Drive. Future releases can add supported predicates and their corresponding search scopes without changing the link parameters. [Drive search syntax](https://developers.google.com/workspace/drive/api/guides/search-files)

Runme chooses the newest accessible edition from the complete set of matches. Moving, deleting or relabeling a report can change that result, and an incomplete Drive search produces a retryable error. Runme uses the existing shared-link review for notebooks and previews native Google Docs as read-only PDFs. Readers can expand the collection in a mounted folder to browse earlier editions. [Drive export](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export)

## Verification

- Expand a Drive folder with tagged and untagged reports. Verify one row per label, newest-first members, and direct rows for untagged notebooks.
- Expand a collection and verify that neither Drive nor notebook content is read again.
- Copy its link and open it with a fresh browser profile. Verify the URL’s parent predicate, latest selection and Drive permissions. Check that an earlier folder-parameter link still opens and an unsupported predicate shows an invalid-link message.
- Relabel a member, refresh the folder and verify that it appears in the new group. Exercise notebook actions inside a group to confirm they use the physical parent.
