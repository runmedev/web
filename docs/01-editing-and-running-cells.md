---
name: editing-and-running-cells
title: Editing And Running Cells
order: 1
description: >-
  Use this guide for the core notebook editing and execution model after a
  notebook is open. It explains code and Markdown cells, runner selection,
  execution, saved outputs, and the App Console helpers that support common
  editing operations. Storage setup and runner-specific configuration are
  covered by their dedicated guides.
---

# Editing And Running Cells

## Core editing model

Users edit notebook cells directly in the main notebook pane.

- code cells can be executed,
- markdown cells are rendered,
- notebooks preserve cell order and outputs.

On a phone, tap **Edit** below a Markdown cell or **Edit HTML** above an HTML
preview. Tap **Preview** above the editor to see the result. Enter some text
first if the cell is empty.

With a keyboard, focus a rendered Markdown cell and press **Esc** to edit its
source. Press **Esc** again to render it. See [Keyboard shortcuts](23-keyboard-shortcuts.md)
for other cell and panel commands.

## Execution model

A code cell executes against the active runner for that notebook context.
Runner selection matters. Backend runners, AppKernel, and Jupyter behave
differently.

## What users can do

- run a single code cell from the notebook UI,
- inspect stdout and stderr inline,
- interact with long-running or terminal-style processes in the cell console,
- embed an image with the **Embed image** button or by dropping an image file
  onto the notebook,
- rerun or clear notebook output through App Console helpers.

## Useful App Console helpers

```js
runme.help()
runme.clear()
runme.clearOutputs()
runme.runAll()
runme.rerun()
await embed('/tmp/screenshot.png', { alt: 'Screenshot' })
```

`embed(...)` stores the image bytes in a non-runnable HTML cell. It accepts
image URLs, data URLs, browser `File`/`Blob` objects, and absolute local paths
when Runme is running through the local development server.

## Output behavior

- code cell output is kept with the notebook,
- interactive terminal input is supported for console-style execution paths,
- Jupyter output may be translated from kernel messages before rendering.

## Key facts

- "Run this notebook" is often best interpreted as `runme.runAll()` or repeated
  cell execution, depending on context.
- If output looks incomplete, inspect the bottom `Logs` pane before assuming the
  cell failed silently.
- Backend execution failures and runner misconfiguration often surface outside
  the cell itself, especially in logs.
