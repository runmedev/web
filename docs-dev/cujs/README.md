# Critical User Journeys (CUJs)

This directory is the source of truth for scenario-driven UX testing.

Each CUJ markdown file describes a user-visible workflow with machine-verifiable
acceptance criteria. Automation scripts should reference CUJs
from `docs-dev/cujs/`.

## Current CUJs

- [mobile-notebooks.md](mobile-notebooks.md) — navigate and edit notebooks with touch controls, then switch back to desktop.

- [agent-feed.md](../CUJs/agent-feed.md) — connect a dedicated Pub/Sub reader, view multiple agents, and publish a correlated reply.

- [controlled-app-releases.md](../CUJs/controlled-app-releases.md) — immutable production bundles, multi-tab handoff, offline rollback and independent recovery; runs in a separate isolated release job.

- [agent-monitor.md](agent-monitor.md) — JavaScript widget rendering, live history, Edit/Render, and observation lifecycle using the Go Agents API fixture.

- `authentication-settings-persistence.md` — saved OAuth scopes survive refresh under production config precedence.

- [horizontal-rendering.md](horizontal-rendering.md) — viewport-bounded prose with locally scrolling wide
  tables/code and wrapping outputs; verified at normal and narrow widths.

- `hello-world-local-notebook.md` — baseline notebook flow:
  - configure local runner,
  - open local notebook,
  - run bash cell,
  - verify `hello world` output.
- `appkernel-javascript-notebook.md` — AppKernel notebook flow:
  - select `AppKernel (browser JS)` runner,
  - run JavaScript cells in-browser,
  - verify stdout/stderr and exit metadata updates in notebook outputs.
- `jupyter.md` — minimal Jupyter integration flow:
  - start local Jupyter Server with `jupyter server --no-browser`,
  - configure Jupyter runner via Runme proxy,
  - run one Python cell,
  - verify expected stdout is rendered in the notebook.
- `direct-drive-notebook-creation.md` — direct Drive-backed creation flow:
  - create the authoritative file in a mounted Google Drive folder,
  - initialize its editable local mirror,
  - verify Explorer shows exactly one notebook entry.
- `runme-operation-log-concurrency.md` — concurrent `.runme` flow:
  - edit one Drive-backed notebook from two isolated sessions,
  - explicitly Drive-sync, refresh each local OPFS view, and verify
    deterministic convergence,
  - exercise operation-log comment lifecycle and durable reload.

- `colab-export-recovery.md` — retry a failed derived copy after Drive reconnects or from Notebook properties without editing its saved source.
- execution-output-recovery.md — open, edit, save, reload, and rerun notebooks with conflicting execution results; retain history and replace ambiguous output with a cell-level diagnostic.

- `editor-range-comments.md` — select code or Markdown source in Monaco, create a revision-bound comment, edit after capture, and verify durable anchors after reload.

## How CUJs are executed

- Scripted runner(s) live under `app/test/browser/`.
- `run-cuj-scenarios.ts` is the canonical orchestrator that executes all implemented
  CUJ scripts.
- CI can execute CUJs in two modes:
  - **presubmit** (on PR updates)
  - **postsubmit** (on `main` updates)

## Video and artifact expectations

CI should produce these outputs for each CUJ:

1. pass/fail summary with machine-verifiable assertions,
2. screenshots and snapshots,
3. a short walkthrough video (or GIF/MP4 fallback) uploaded to the PR/issue.
