---
name: sharing-and-opening-drive-links
title: Sharing And Opening Drive Links
order: 6
description: >-
  Use this guide when opening a shared Google Drive notebook or folder link,
  generating a share link, or troubleshooting the link handoff flow. It
  explains authentication and synchronization implications, explorer
  behavior, and the relevant App Console helpers. Use the broader Google Drive
  integration guide for initial Drive configuration and storage behavior.
---

# Sharing And Opening Drive Links

## Purpose

The app supports opening shared Google Drive files and folders from links.

## Open a pasted notebook link

Press **⌘O** on macOS or **Ctrl+O** on Windows and Linux, or select the
link icon below Outline in the left toolbar. Type part of a notebook name to
search mounted Explorer folders, including collapsed folders. For example,
`error` matches `error_investigator.runme`. Use the arrow keys and **Enter** or
click a result to open it. You can also paste a Runme share URL, Markdown link, Drive
file URL, or percent-encoded URL and press **Enter**. Runme opens the notebook
in the current app and selects its tab, even if the link names another Runme
host. Press **Escape** to dismiss the dialog.

In JavaScript cells and WebMCP code, use `await notebooks.normalizeLink(text)`
to extract the notebook URI or `await notebooks.show(text)` to open it.

## Expected behavior

When a shared Drive link is introduced, the app may need to:

- authenticate Drive access,
- inspect the linked file or folder,
- mirror it into local state,
- mount the necessary folder hierarchy,
- switch the current document once the local entry is ready.

## User-visible implications

- opening a shared link can be asynchronous,
- the app may show a status tab rather than failing immediately,
- the final editable notebook may use a local URI, not the original link.

## Explorer interaction

Drive folders or files associated with a shared link should appear in the
explorer once coordination completes.

## Share-link actions

To link to a specific page, click the chain icon beside its name in **Outline**,
or right-click its page tab and choose **Copy link to page**. The link opens
that page even after you rename or reorder it. A local-only notebook link
requires access to the same local notebook.

The explorer can copy share links for remote items that retain a `remoteUri`.
For a Drive-backed `.ipynb` notebook, open the notebook tab's context menu and
choose **Copy Google Colab Link** to copy a link that opens the same Drive file
in Colab. See [IPYNB Notebooks](17-ipynb-notebooks.md) for format and
compatibility details.

## App Console helpers

Use these helpers when a human or AI agent has a notebook reference and needs a
single command from App Console.

```js
const info = await notebooks.resolve(
  'local://file/cb1c8a9f-6dad-4e1a-9cbc-467ddebc3018'
)
console.log(info.title)
console.log(info.googleDriveUrl)
console.log(info.markdownLink)
```

`notebooks.resolve(reference)` accepts:

- `local://file/...` local mirror URIs,
- Runme share URLs with a `doc=` query parameter,
- Google Drive file URLs,
- Markdown links whose destination is one of the supported URL forms.

It returns the display title, `localUri`, `remoteUri`, `shareTarget`,
`shareUrl`, and `markdownLink`. `shareTarget` is the base reference used in
Runme share links: the Drive URL when the local notebook has a remote backing
file, otherwise the local URI.

To open a reference without changing the notebook the user is viewing, run:

```js
const opened = await notebooks.open(
  'https://runme.gateway.unified-0.internal.api.openai.org/?doc=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2F149JKKTgljRiwszwb06Ms74GOYhCOPMNg%2Fview'
)
```

Local references open directly in a notebook tab. Drive references are queued
through the shared-link coordinator, which handles auth, local mirroring, and
opening the resulting local notebook. Neither path changes visible focus. When
the user wants to switch to the opened notebook, call
`await notebooks.focus(opened.localUri || opened.opened)`. The legacy
`notebooks.show(reference)` helper performs both operations.

## Key facts

- Treat link opening as a coordination flow, not just "navigate to URL."
- If the user is not authenticated yet, failure may be temporary and recoverable.
- If the user says "open this shared file," check for Drive-link status or
  coordination progress before concluding the feature is broken.
- Prefer `await notebooks.markdownLink(reference)` when replacing
  `local://file/...` text in Markdown with a title and Runme share URL.

## Trust and diagnose a shared notebook

In **Authentication → Notebook trust**, configure Shared Drive IDs, folder IDs, owner
emails or owner domains. A matching rule lets a notebook open without individual
review. Folder grants include nested folders. An owner domain trusts every
Drive-reported owner in that exact domain, not subdomains or lookalike names. This setting
belongs to the browser profile. Sidecar-configured drives appear separately
and cannot be removed in the UI. Saving rechecks matching pending reviews.
Removing an ID does not remove an already imported local copy or an explicit
individual approval. Only trust drives whose contributors you trust.

### Set defaults for a web deployment

Serve an optional block in `/configs/app-configs.yaml` on the app's origin.

```yaml
notebookTrust:
  ownerDomains: ["example.org"]
  folderIds: ["FOLDER_ID"]
```

Either rule can match. Use a folder whose contributors you trust. A Shared Drive
root includes the entire drive. Drive omits individual owners on Shared Drives,
so the owner rule only covers My Drive files. Neither rule grants Drive access.

Runme reads these defaults at startup from the direct response at that path.
Redirects, manual imports, inline YAML and custom Drive endpoints cannot supply
deployment grants. An invalid entry disables the entire block. Removing the
block takes effect on reload. Matches do not create personal approvals.

Clear **Use deployment trust defaults** in **Authentication → Notebook trust**
to opt out in this browser. This leaves personal rules, sidecar rules, previous
approvals and existing local copies intact.

### Review a link that still prompts

For a developer's My Drive file, Google does not supply a Shared Drive ID.
Use **Trust This Document And Open** in the shared link status tab, or configure
an [exact file and owner pin in the sidecar](22-desktop-runtime.md#configure-unattended-notebook-trust).
Sharing the file with a service account grants access, not provenance.

WebMCP `notebooks.open` and `notebooks.show` return `opened: null` until
there is an actual local notebook. Inspect `code`, `message`, `stage`, and
`intentId`. Poll only for `DRIVE_LINK_QUEUED`. A trust review needs a decision;
an authentication failure needs credentials; a Drive 403/404 needs an access
or existence check, not a new trust grant. Use the intent ID to find the same
event in Runme logs or desktop sidecar stderr.
