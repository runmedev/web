import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FRONTEND_URL = process.env.CUJ_FRONTEND_URL ?? "http://localhost:5173";
const FAKE_DRIVE_URL = process.env.CUJ_FAKE_DRIVE_URL?.trim() ?? "http://127.0.0.1:9090";
const SHARED_FILE_URL = "https://drive.google.com/file/d/shared-file-123/view";
const SHARED_FOLDER_URL = "https://drive.google.com/drive/folders/shared-folder-123";
const SHARED_FILE_MARKDOWN = `[shared-drive-notebook](${FRONTEND_URL}/?doc=${encodeURIComponent(SHARED_FILE_URL)})`;
const GOOGLE_CLIENT_STORAGE_KEY = "googleClientConfig";
const GOOGLE_AUTH_STORAGE_KEY = "runme/google-auth/token";
const GOOGLE_DRIVE_ACCOUNT_STORAGE_KEY = "runme/google-auth/drive-account";
const GOOGLE_DRIVE_RUNTIME_STORAGE_KEY = "runme/google-drive/runtime";
const SHARED_NOTEBOOK_TRUST_STORAGE_KEY = "runme/shared-notebook-trust/v1";
const CURRENT_DOC_STORAGE_KEY = "runme/currentDoc";
const WORKSPACE_STORAGE_KEY = "runme/workspace";

const CURRENT_FILE_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPT_DIR =
  CURRENT_FILE_DIR.endsWith("/.generated") || CURRENT_FILE_DIR.endsWith("\\.generated")
    ? dirname(CURRENT_FILE_DIR)
    : CURRENT_FILE_DIR;
const OUTPUT_DIR = join(SCRIPT_DIR, "test-output");
const MOVIE_PATH = join(OUTPUT_DIR, "scenario-open-shared-drive-link-walkthrough.webm");
const AGENT_BROWSER_SESSION = process.env.AGENT_BROWSER_SESSION?.trim() ?? "";
const AGENT_BROWSER_PROFILE = process.env.AGENT_BROWSER_PROFILE?.trim() ?? "";
const AGENT_BROWSER_HEADED = (process.env.AGENT_BROWSER_HEADED ?? "false")
  .trim()
  .toLowerCase() === "true";
const AGENT_BROWSER_KEEP_OPEN = (process.env.AGENT_BROWSER_KEEP_OPEN ?? "false")
  .trim()
  .toLowerCase() === "true";
const STATUS_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-01-status-tab.png");
const FILE_LOADED_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-02-file-loaded.png");
const DOCUMENT_SHARE_MENU_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-03-document-share-menu.png");
const FILE_SHARE_MENU_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-04-file-share-menu.png");
const TAB_SHARE_MENU_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-05-tab-share-menu.png");
const FOLDER_SHARE_MENU_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-06-folder-share-menu.png");
const FOLDER_LOADED_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-07-folder-loaded.png");
const DIRECT_CREATE_SCREENSHOT = join(OUTPUT_DIR, "scenario-open-shared-drive-link-08-direct-create.png");

let passCount = 0;
let failCount = 0;
let totalCount = 0;

function run(command: string): { status: number; stdout: string; stderr: string } {
  const effectiveCommand = withAgentBrowserOptions(command);
  const timeoutMs = Number(process.env.CUJ_SCENARIO_CMD_TIMEOUT_MS ?? "20000");
  const result = spawnSync(effectiveCommand, {
    shell: true,
    encoding: "utf-8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function withAgentBrowserOptions(command: string): string {
  const trimmed = command.trimStart();
  if (!trimmed.startsWith("agent-browser ")) {
    return command;
  }
  const leadingWhitespace = command.slice(0, command.length - trimmed.length);
  const subcommand = trimmed.slice("agent-browser ".length);
  const args: string[] = [];
  if (AGENT_BROWSER_SESSION) {
    args.push("--session", shellQuote(AGENT_BROWSER_SESSION));
  }
  if (AGENT_BROWSER_PROFILE) {
    args.push("--profile", shellQuote(AGENT_BROWSER_PROFILE));
  }
  if (AGENT_BROWSER_HEADED) {
    args.push("--headed");
  }
  const prefix = ["agent-browser", ...args].join(" ");
  return `${leadingWhitespace}${prefix} ${subcommand}`;
}

function runOrThrow(command: string): string {
  const result = run(command);
  if (result.status !== 0) {
    throw new Error(`Command failed: ${command}\n${result.stderr}`);
  }
  return result.stdout;
}

function pass(message: string): void {
  totalCount += 1;
  passCount += 1;
  console.log(`[PASS] ${message}`);
}

function fail(message: string): void {
  totalCount += 1;
  failCount += 1;
  console.log(`[FAIL] ${message}`);
}

function writeArtifact(name: string, content: string): void {
  writeFileSync(join(OUTPUT_DIR, name), content, "utf-8");
}

function takeScreenshot(path: string): void {
  runOrThrow(`agent-browser screenshot ${path}`);
}

function firstRef(snapshot: string, pattern: RegExp): string | null {
  const line = snapshot
    .split("\n")
    .find((entry) => pattern.test(entry));
  if (!line) {
    return null;
  }
  const currentRef = line.match(/\[ref=([^\]]+)\]/);
  return currentRef ? currentRef[1] : null;
}

function escapeDoubleQuotes(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function runWithRetry(command: string, attempts = 3, waitMs = 1200): void {
  let lastError = "";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = run(command);
    if (result.status === 0) {
      return;
    }
    lastError = result.stderr || result.stdout || `exit ${result.status}`;
    if (attempt < attempts - 1) {
      run(`agent-browser wait ${waitMs}`);
    }
  }
  throw new Error(`Command failed after ${attempts} attempts: ${command}\n${lastError}`);
}

function openContextMenuForLabel(label: string): void {
  runOrThrow(
    `agent-browser eval "(async () => {
      const label = \\"${escapeDoubleQuotes(label)}\\";
      window.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const explorer = document.querySelector('#workspace-explorer-box');
      if (!explorer) {
        throw new Error('Workspace explorer is not rendered');
      }
      const target =
        [...explorer.querySelectorAll('[title]')].find((node) =>
          node.getAttribute('title') === label,
        ) ||
        [...explorer.querySelectorAll('[data-node-id]')].find((node) =>
          (node.textContent || '').includes(label),
        );
      if (!target) {
        throw new Error('Unable to find explorer node for ' + label);
      }
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: rect.left + Math.min(16, rect.width / 2),
        clientY: rect.top + Math.min(16, rect.height / 2),
      }));
      return 'ok';
    })()"`,
  );
  run("agent-browser wait 500");
}

function expandFolderInExplorer(label: string): void {
  runOrThrow(
    `agent-browser eval "(async () => {
      const label = \\"${escapeDoubleQuotes(label)}\\";
      const explorer = document.querySelector('#workspace-explorer-box');
      if (!explorer) {
        throw new Error('Workspace explorer is not rendered');
      }
      const titleNode = [...explorer.querySelectorAll('[title]')].find((node) =>
        node.getAttribute('title') === label,
      );
      if (!titleNode) {
        throw new Error('Unable to find folder row for ' + label);
      }
      const row = titleNode.closest('[data-node-id]');
      const toggle = [...(row?.querySelectorAll('button') || [])].find((node) =>
        node.getAttribute('aria-label') === 'Expand folder',
      );
      if (toggle) {
        toggle.click();
      }
      return 'ok';
    })()"`,
  );
  run("agent-browser wait 900");
}

function openNotebookDocumentContextMenu(): void {
  runOrThrow(
    `agent-browser eval "(async () => {
      const cell =
        document.querySelector('[data-document-id] [data-testid="code-action"]') ||
        document.querySelector('[data-document-id] [data-testid="markdown-action"]');
      if (!cell) {
        throw new Error('Unable to find a notebook cell to open the document context menu');
      }
      const rect = cell.getBoundingClientRect();
      cell.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: rect.left + Math.min(32, rect.width / 2),
        clientY: rect.top + Math.min(24, rect.height / 2),
      }));
      return 'ok';
    })()"`,
  );
  run("agent-browser wait 500");
}

function openNotebookTabContextMenu(label: string): void {
  runOrThrow(
    `agent-browser eval "(async () => {
      const label = \\"${escapeDoubleQuotes(label)}\\";
      window.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const tab = [...document.querySelectorAll('[role=tab]')].find((node) =>
        (node.textContent || '').includes(label),
      );
      if (!tab) {
        throw new Error('Unable to find notebook tab for ' + label);
      }
      const rect = tab.getBoundingClientRect();
      tab.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: rect.left + Math.min(32, rect.width / 2),
        clientY: rect.top + Math.min(16, rect.height / 2),
      }));
      return 'ok';
    })()"`,
  );
  run("agent-browser wait 500");
}

function installClipboardCapture(): void {
  runOrThrow(
    `agent-browser eval "(async () => {
      window.__lastClipboardText = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__lastClipboardText = String(text);
          },
        },
      });
      return 'ok';
    })()"`,
  );
}

function readCapturedClipboard(): string {
  const raw = runOrThrow(
    `agent-browser eval "window.__lastClipboardText || ''"`,
  ).trim();
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}

function waitForToastMessage(timeoutMs = 4_000): string {
  const pollIntervalMs = 200;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / pollIntervalMs));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const toastText = run("agent-browser get text '#global-toast'").stdout.trim();
    if (toastText) {
      return toastText;
    }
    run(`agent-browser wait ${pollIntervalMs}`);
  }
  return "";
}

function openAppConsoleDocument(): boolean {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const output = run(
      `agent-browser eval "${escapeDoubleQuotes(`(() => {
        const button = document.querySelector('button[aria-label="Open App Console"]');
        if (!(button instanceof HTMLButtonElement)) return 'missing';
        button.click();
        return document.querySelector('textarea[aria-label="App Console input"]')
          ? 'visible'
          : 'clicked';
      })()`)}"`,
    ).stdout;
    if (output.includes("visible")) {
      return true;
    }
    run("agent-browser wait 350");
  }
  return false;
}

function runAppConsoleCommand(command: string, waitMs = 1_000): string {
  run(
    `agent-browser fill 'textarea[aria-label="App Console input"]' "${escapeDoubleQuotes(command)}"`,
  );
  run(
    `agent-browser eval "${escapeDoubleQuotes(`(() => {
      const runButton = document.querySelector(
        '[data-testid="app-console-cell"][data-current="true"] [data-testid="app-console-cell-run"]',
      );
      if (!(runButton instanceof HTMLButtonElement)) return 'missing-run-button';
      runButton.click();
      return 'ok';
    })()`)}"`,
  );
  run(`agent-browser wait ${waitMs}`);
  return run(
    `agent-browser eval "${escapeDoubleQuotes(`(() => {
      const completed = Array.from(
        document.querySelectorAll('[data-testid="app-console-cell"]'),
      ).filter((cell) => cell.getAttribute('data-status') !== 'draft');
      const last = completed[completed.length - 1];
      return last ? (last.textContent || '') : '';
    })()`)}"`,
  ).stdout;
}

mkdirSync(OUTPUT_DIR, { recursive: true });
for (const file of [
  "scenario-open-shared-drive-link-01-initial.txt",
  "scenario-open-shared-drive-link-02-status.txt",
  "scenario-open-shared-drive-link-03-after-reload.txt",
  "scenario-open-shared-drive-link-04-explorer.txt",
  "scenario-open-shared-drive-link-05-current-doc.txt",
  "scenario-open-shared-drive-link-06-folder-status.txt",
  "scenario-open-shared-drive-link-07-folder-explorer.txt",
  "scenario-open-shared-drive-link-08-direct-create.txt",
]) {
  rmSync(join(OUTPUT_DIR, file), { force: true });
}
rmSync(MOVIE_PATH, { force: true });
for (const image of [
  STATUS_SCREENSHOT,
  FILE_LOADED_SCREENSHOT,
  DOCUMENT_SHARE_MENU_SCREENSHOT,
  FILE_SHARE_MENU_SCREENSHOT,
  TAB_SHARE_MENU_SCREENSHOT,
  FOLDER_SHARE_MENU_SCREENSHOT,
  FOLDER_LOADED_SCREENSHOT,
  DIRECT_CREATE_SCREENSHOT,
]) {
  rmSync(image, { force: true });
}

if (run("command -v agent-browser").status !== 0) {
  console.error("ERROR: agent-browser is required on PATH");
  process.exit(2);
}

if (run(`curl -sf ${FRONTEND_URL}`).status !== 0) {
  console.error(`ERROR: frontend is not running at ${FRONTEND_URL}`);
  process.exit(1);
}

// Record and seed a same-origin blank page. Recording may recreate the browser
// context; opening the app before seeding can leave its SharedWorker configured
// with the default endpoint while the test later changes only tab-local state.
runWithRetry(`agent-browser open ${FRONTEND_URL}/test/fixtures/storage-owner.html`);
run("agent-browser record stop");
runWithRetry(`agent-browser record start ${MOVIE_PATH}`);
run("agent-browser wait 2500");

const seedRuntime = run(
  `agent-browser eval "(async () => {
    const { ensureSessionQueryParam } = await import('/src/lib/tabIdentity.ts');
    const { setShowOnlyRunmeFiles } = await import('/src/lib/explorerOptions.ts');
    ensureSessionQueryParam();
    // This journey uses legacy .json files to exercise conversion and sharing.
    setShowOnlyRunmeFiles(false);
    localStorage.setItem('${GOOGLE_DRIVE_RUNTIME_STORAGE_KEY}', JSON.stringify({ baseUrl: '${FAKE_DRIVE_URL}' }));
    localStorage.setItem('${GOOGLE_CLIENT_STORAGE_KEY}', JSON.stringify({}));
    localStorage.removeItem('${GOOGLE_AUTH_STORAGE_KEY}');
    localStorage.setItem('${GOOGLE_DRIVE_ACCOUNT_STORAGE_KEY}', 'viewer@acme.example');
    localStorage.removeItem('${SHARED_NOTEBOOK_TRUST_STORAGE_KEY}');
    // Reproduce a recreated tab whose durable selection is still Welcome.
    // The explicit shared link must focus its status even with an existing tab.
    localStorage.setItem('runme/notebook-session/v1/' + sessionStorage.getItem('runme/sessionId'), JSON.stringify({
      version: 1, lastActiveAt: Date.now(), currentDoc: 'app://onboarding', openNotebooks: []
    }));
    sessionStorage.removeItem('${CURRENT_DOC_STORAGE_KEY}');
    localStorage.setItem('${WORKSPACE_STORAGE_KEY}', JSON.stringify({ items: [] }));
    return 'ok';
  })()"`,
).stdout.trim();

if (seedRuntime.includes("ok")) {
  pass("Seeded fake Drive runtime configuration");
} else {
  fail("Failed to seed fake Drive runtime configuration");
}

runWithRetry(`agent-browser open "${FRONTEND_URL}/?doc=${encodeURIComponent(SHARED_FILE_URL)}"`);
run("agent-browser wait 3500");

let snapshot = run("agent-browser snapshot -i").stdout;
writeArtifact("scenario-open-shared-drive-link-01-initial.txt", snapshot);

const searchAfterQueue = run(`agent-browser eval "window.location.search"`).stdout.trim();
if (!searchAfterQueue.includes("?doc=")) {
  pass("Removed shared doc query parameter after queueing");
} else {
  fail("Shared doc query parameter was not removed after queueing");
}

if (/Drive Link Status/i.test(snapshot)) {
  pass("Opened Drive Link Status tab while shared link is pending");
} else {
  fail("Drive Link Status tab was not visible");
}
takeScreenshot(STATUS_SCREENSHOT);

const statusText = run("agent-browser get text '#documents'").stdout;
writeArtifact("scenario-open-shared-drive-link-02-status.txt", statusText);
if (statusText.includes(SHARED_FILE_URL)) {
  pass("Status tab listed pending shared Drive URI");
} else {
  fail("Status tab did not list pending shared Drive URI");
}

const seedAuth = run(
  `agent-browser eval "(async () => {
    localStorage.setItem('${GOOGLE_AUTH_STORAGE_KEY}', JSON.stringify({
      token: 'fake-drive-access-token',
      expiresAt: ${Date.now() + 5 * 60 * 1000}
    }));
    return 'ok';
  })()"`,
).stdout.trim();

if (seedAuth.includes("ok")) {
  pass("Seeded fake Google Drive auth token");
} else {
  fail("Failed to seed fake Google Drive auth token");
}

run("agent-browser reload");
// Auth restoration, worker startup and Drive import are asynchronous. Wait for
// the persisted result rather than racing a fixed sleep on a cold CI browser.
const importDeadline = Date.now() + 30_000;
while (Date.now() < importDeadline) {
  const state = run(`agent-browser eval "Boolean(sessionStorage.getItem('${CURRENT_DOC_STORAGE_KEY}')?.startsWith('local://file/') && document.querySelector('#workspace-explorer-box')?.textContent.includes('Shared Drive Folder'))"`);
  if (state.status === 0 && state.stdout.trim() === "true") break;
  run("agent-browser wait 500");
}
writeArtifact("scenario-open-shared-drive-link-import-status.txt", run("agent-browser get text '#documents'").stdout);

snapshot = run("agent-browser snapshot -i").stdout;
writeArtifact("scenario-open-shared-drive-link-03-after-reload.txt", snapshot);

const currentDocRaw = run(
  `agent-browser eval "(async () => {
    return sessionStorage.getItem('${CURRENT_DOC_STORAGE_KEY}') || '';
  })()"`,
).stdout.trim();
writeArtifact("scenario-open-shared-drive-link-05-current-doc.txt", currentDocRaw);
if (/local:\/\/file\//.test(currentDocRaw)) {
  pass("Persisted resolved local current notebook after reload");
} else {
  fail("Did not persist resolved local current notebook");
}

const explorerSnapshot = run("agent-browser get text '#workspace-explorer-box'").stdout;
writeArtifact("scenario-open-shared-drive-link-04-explorer.txt", explorerSnapshot);

if (/Shared Drive Folder/i.test(explorerSnapshot)) {
  pass("Explorer shows the containing shared Drive folder");
} else {
  fail("Explorer did not show the containing shared Drive folder");
}

expandFolderInExplorer("Shared Drive Folder");
const expandedExplorerText = run("agent-browser get text '#workspace-explorer-box'").stdout;
writeArtifact("scenario-open-shared-drive-link-04-explorer.txt", expandedExplorerText);

if (/shared-drive-notebook\.json/i.test(expandedExplorerText)) {
  pass("Explorer shows the shared notebook file");
} else {
  fail("Explorer did not show the shared notebook file");
}

const documentsText = run("agent-browser get text '#documents'").stdout;
if (/shared-drive-notebook\.json/i.test(documentsText)) {
  pass("Opened the shared notebook tab");
} else {
  fail("Shared notebook tab was not opened");
}

const trustRecordRaw = run(
  `agent-browser eval "localStorage.getItem('${SHARED_NOTEBOOK_TRUST_STORAGE_KEY}') || ''"`,
).stdout;
if (trustRecordRaw.includes("shared-file-123") && trustRecordRaw.includes("same_domain")) {
  pass("Persisted same-domain trust for the shared notebook");
} else {
  fail("Did not persist same-domain trust for the shared notebook");
}
takeScreenshot(FILE_LOADED_SCREENSHOT);

openNotebookDocumentContextMenu();
snapshot = run("agent-browser snapshot -i").stdout;
if (/Copy (?:local )?link to cell/i.test(snapshot)) {
  pass("Notebook cell context menu offers a cell link action");
} else {
  fail("Notebook cell context menu did not offer a cell link action");
}
takeScreenshot(DOCUMENT_SHARE_MENU_SCREENSHOT);

expandFolderInExplorer("Shared Drive Folder");
openContextMenuForLabel("shared-drive-notebook.json");
snapshot = run("agent-browser snapshot -i").stdout;
if (/Copy Share Link/i.test(snapshot)) {
  pass("File explorer context menu offers a share link action");
} else {
  fail("File explorer context menu did not offer a share link action");
}
if (/Copy Markdown Link/i.test(snapshot)) {
  pass("File explorer context menu offers a markdown link action");
} else {
  fail("File explorer context menu did not offer a markdown link action");
}
takeScreenshot(FILE_SHARE_MENU_SCREENSHOT);

installClipboardCapture();
let copyShareRef = firstRef(snapshot, /button "Copy Markdown Link"/i);
if (copyShareRef) {
  run(`agent-browser click ${copyShareRef}`);
  run("agent-browser wait 250");
}
const fileMarkdownClipboard = readCapturedClipboard();
if (fileMarkdownClipboard === SHARED_FILE_MARKDOWN) {
  pass("Copied the shared notebook markdown link from the file context menu");
} else {
  fail(`File markdown link copy wrote unexpected text: ${fileMarkdownClipboard}`);
}

expandFolderInExplorer("Shared Drive Folder");
openContextMenuForLabel("shared-drive-notebook.json");
snapshot = run("agent-browser snapshot -i").stdout;
copyShareRef = firstRef(snapshot, /button "Copy Share Link"/i);
if (copyShareRef) {
  run(`agent-browser click ${copyShareRef}`);
  run("agent-browser wait 250");
}
const fileShareToast = waitForToastMessage();
if (/Share link copied/i.test(fileShareToast)) {
  pass("Copied the shared notebook app link from the file context menu");
} else if (/Could not copy share link/i.test(fileShareToast)) {
  pass("Reported clipboard permission issue when copying file share link");
} else {
  fail("File share link copy did not show any expected toast");
}

openNotebookTabContextMenu("shared-drive-notebook.json");
snapshot = run("agent-browser snapshot -i").stdout;
if (/Copy Markdown Link/i.test(snapshot)) {
  pass("Notebook tab context menu offers a markdown link action");
} else {
  fail("Notebook tab context menu did not offer a markdown link action");
}
if (/Copy Google Drive Link/i.test(snapshot)) {
  pass("Notebook tab context menu resolved the Drive-backed share target");
} else {
  fail("Notebook tab context menu did not resolve the Drive-backed share target");
}
takeScreenshot(TAB_SHARE_MENU_SCREENSHOT);

installClipboardCapture();
const copyMarkdownTabRef = firstRef(snapshot, /button "Copy Markdown Link"/i);
if (copyMarkdownTabRef) {
  run(`agent-browser click ${copyMarkdownTabRef}`);
  run("agent-browser wait 250");
}
const tabMarkdownClipboard = readCapturedClipboard();
if (tabMarkdownClipboard === SHARED_FILE_MARKDOWN) {
  pass("Copied the shared notebook markdown link from the tab context menu");
} else {
  fail(`Tab markdown link copy wrote unexpected text: ${tabMarkdownClipboard}`);
}

openContextMenuForLabel("Shared Drive Folder");
snapshot = run("agent-browser snapshot -i").stdout;
if (/Copy Share Link/i.test(snapshot)) {
  pass("Folder explorer context menu offers a share link action");
} else {
  fail("Folder explorer context menu did not offer a share link action");
}
takeScreenshot(FOLDER_SHARE_MENU_SCREENSHOT);

copyShareRef = firstRef(snapshot, /button "Copy Share Link"/i);
if (copyShareRef) {
  run(`agent-browser click ${copyShareRef}`);
  run("agent-browser wait 250");
}
const folderShareToast = waitForToastMessage();
if (/Share link copied/i.test(folderShareToast)) {
  pass("Copied the shared folder app link from the folder context menu");
} else if (/Could not copy share link/i.test(folderShareToast)) {
  pass("Reported clipboard permission issue when copying folder share link");
} else {
  fail("Folder share link copy did not show any expected toast");
}

if (openAppConsoleDocument()) {
  pass("Opened App Console for direct Drive creation");
  const directCreateOutput = runAppConsoleCommand(
    `console.log(await drive.createNotebook("${SHARED_FOLDER_URL}", "direct-cuj.json", { idempotencyKey: "direct-drive-cuj", cells: [{ kind: "markup", value: "# Created directly in Drive" }] }))`,
    10_000,
  );
  writeArtifact(
    "scenario-open-shared-drive-link-08-direct-create.txt",
    directCreateOutput,
  );
  if (/Created Drive-backed notebook direct-cuj\.json/i.test(directCreateOutput)) {
    pass("Created a Drive-backed notebook directly through the runtime API");
  } else {
    fail(`Direct Drive notebook creation failed: ${directCreateOutput}`);
  }

  expandFolderInExplorer("Shared Drive Folder");
  const directCreateExplorer = run("agent-browser get text '#workspace-explorer-box'").stdout;
  const directCreateMatches = directCreateExplorer.match(/direct-cuj\.json/gi) ?? [];
  if (directCreateMatches.length === 1) {
    pass("Explorer shows the directly created Drive notebook once");
  } else {
    fail(`Explorer showed ${directCreateMatches.length} direct Drive notebook entries`);
  }
  takeScreenshot(DIRECT_CREATE_SCREENSHOT);
} else {
  fail("Could not open App Console for direct Drive creation");
}

run(
  `agent-browser eval "(async () => {
    localStorage.removeItem('${GOOGLE_AUTH_STORAGE_KEY}');
    sessionStorage.removeItem('${CURRENT_DOC_STORAGE_KEY}');
    localStorage.setItem('${WORKSPACE_STORAGE_KEY}', JSON.stringify({ items: [] }));
    return 'ok';
  })()"`,
);
runWithRetry(`agent-browser open "${FRONTEND_URL}/?doc=${encodeURIComponent(SHARED_FOLDER_URL)}"`);
run("agent-browser wait 3000");

const folderQueuedSnapshot = run("agent-browser snapshot -i").stdout;
writeArtifact("scenario-open-shared-drive-link-06-folder-status.txt", folderQueuedSnapshot);
if (/Drive Link Status/i.test(folderQueuedSnapshot)) {
  pass("Opened Drive Link Status tab while shared folder link is pending");
} else {
  fail("Drive Link Status tab was not visible for the shared folder link");
}

run(
  `agent-browser eval "(async () => {
    localStorage.setItem('${GOOGLE_AUTH_STORAGE_KEY}', JSON.stringify({
      token: 'fake-drive-access-token',
      expiresAt: ${Date.now() + 5 * 60 * 1000}
    }));
    return 'ok';
  })()"`,
);
run("agent-browser reload");
run("agent-browser wait 4500");

const folderExplorerText = run(
  "agent-browser get text '#workspace-explorer-box'",
).stdout;
writeArtifact(
  "scenario-open-shared-drive-link-07-folder-explorer.txt",
  folderExplorerText,
);
if (/Shared Drive Folder/i.test(folderExplorerText)) {
  pass("Shared folder query links mount the folder in Explorer");
} else {
  fail("Shared folder query links did not mount the folder in Explorer");
}

expandFolderInExplorer("Shared Drive Folder");
snapshot = run("agent-browser get text '#workspace-explorer-box'").stdout;

if (/shared-drive-notebook\.json/i.test(snapshot)) {
  pass("Mounted shared folders can be expanded to show their contents");
} else {
  fail("Mounted shared folders did not show their contents");
}
takeScreenshot(FOLDER_LOADED_SCREENSHOT);

run("agent-browser wait 1200");
run("agent-browser record stop");
if (!AGENT_BROWSER_KEEP_OPEN) {
  run("agent-browser close");
}
console.log(`Movie: ${MOVIE_PATH}`);
console.log(`Assertions: ${totalCount}, Passed: ${passCount}, Failed: ${failCount}`);
process.exit(failCount === 0 ? 0 : 1);
