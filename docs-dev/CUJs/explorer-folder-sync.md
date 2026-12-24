# CUJ: Refresh explorer folders without a context menu

1. Mount a Drive folder with a nested folder and open the nested folder. Change
   folder contents in Drive (add, rename and remove files).
2. With Runme visible, wait one minute. Verify the root and expanded folder show
   the upstream changes without collapsing the tree or replacing notebook edits.
   Collapsed descendants should not be recursively fetched. Expand one to load it.
3. Switch to a 390px phone viewport. Tap **Files** and verify that the folder
   is still expanded. Tap **Sync folders**. Verify the button has a 44px target
   and is visible even without File System Access support. On desktop, verify
   it sits immediately left of **Open local folder**.
4. Delay a request and tap repeatedly. Verify one pass, a spinning disabled button,
   and continued access to the existing listing. Disconnect and retry; verify an
   error message, preserved listing and successful refresh after reconnecting.
5. Check automatic refresh pauses offline/hidden and unmounting stops its timer.
   With Drive unavailable, expand a previously cached folder and verify its
   notebooks remain accessible. Create a notebook during a delayed refresh and
   verify the eventual listing does not hide it.
6. Run `await explorer.sync()` in App Console and sandbox code mode; verify the
   same behavior and `{ refreshed, failed }` result.

Automated coverage: `explorerSync.test.ts`, `WorkspaceExplorer.test.tsx`, the
shallow-folder regression in `local.test.ts`, and the app/sandbox/code-mode runtime
suites. Browser verification should capture toolbar screenshots at desktop and
phone sizes in `app/test/browser/test-output/`.

`test-scenario-explorer-folder-sync.ts` runs in the canonical CUJ suite. It uses
real local storage to verify automatic rename discovery, manual phone-width
refresh, the shared runtime, and toolbar placement, and saves screenshots and
a walkthrough video. Drive authentication failures and concurrent local edits
are covered by the component/storage tests above.
