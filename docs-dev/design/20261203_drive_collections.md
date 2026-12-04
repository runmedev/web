# Drive collections for recurring reports

File Explorer groups recurring reports under their Drive folder. A `reports` folder with three `service_health` editions shows one expandable `service_health` collection. Expanding it reveals the individual reports in reverse creation order. Right-click the collection and choose **Copy collection link** to share a link that opens the latest accessible edition.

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

Group immediate children in one pass by exact label when projecting Explorer rows. Sort each group by Drive `createdTime` descending, breaking ties by file ID. Editing an older report leaves its position intact. The rendered rows use stable identities derived from the folder and label. Expanding a collection reveals members already present in the folder listing. It performs no Drive request or report-content download.

Virtual collection rows support expansion and link copying. Each member keeps its original local URI and physical Drive parent so file actions use the actual folder. Use the existing Explorer refresh and pagination behavior for mounted folders, including folders in Shared Drives.

## Collection links

**Copy collection link** serializes the folder and label into a Runme URL. Include the folder resource key when the folder URI carries one. The URL contains no pinned edition.

```text
/?collectionFolder=<id>&collection=service_health
```

Runme resolves the link using one folder-scoped, paginated Drive search with the exact property predicate. Readers need access to the folder and reports. Moving, deleting or relabeling an edition changes what the link resolves to. Incomplete Drive searches surface a retryable error. Runme preserves the existing shared-link review for notebooks and previews native Google Docs as read-only Drive PDF exports. A reader can expand the corresponding collection from a mounted folder to browse its history. [Drive search syntax](https://developers.google.com/workspace/drive/api/guides/search-files) · [Drive export](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export)

## Verification

- Expand a Drive folder with tagged and untagged reports. Verify one row per label, newest-first members, and direct rows for untagged notebooks.
- Expand a collection and verify that neither Drive nor notebook content is read again.
- Copy its link and open it with a fresh browser profile. Verify latest selection and Drive permissions.
- Relabel a member, refresh the folder and verify that it appears in the new group. Exercise notebook actions inside a group to confirm they use the physical parent.
