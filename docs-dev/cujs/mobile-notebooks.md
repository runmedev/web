# Navigate and edit a notebook on a phone

From the repository root, build the app and run the touch test in Chromium.
The fixture creates a notebook in an isolated browser filesystem through the
app's public tools.

```sh
pnpm run build
pnpm -C app run cuj:mobile
```

The test starts and stops a Vite preview. Set `CUJ_FRONTEND_URL` to use a running
app, or `CHROMIUM_PATH` to use a system browser. Viewport screenshots go in
`app/test/browser/test-output/mobile/`.

## Acceptance criteria

- Start at 390 × 844 with a stored desktop Explorer preference. The notebook
  occupies the full width. Use More → Open notebook to find the file by name.
  Open Comments through More, then open Files.
  The comments overlay closes without changing the desktop preference.
- Open Files. Expand a folder and check that the drawer stays open. Tap the
  current notebook and check that the drawer closes. Repeat with Open.
- Select a page in Outline. Reopen Outline and tap a heading near the end of a
  long cell. The heading must be visible. A selected cell receives focus.
- Edit the last long cell and shrink the screen to 390 × 430. Check that
  Preview and the focused editor both fit before touching the screen again.
  The test records this in `short-viewport.png`.
- Tap Edit, enter Markdown, rotate the phone, then tap Preview. The updated
  heading must render. Use Cell actions to insert a cell below and delete the
  new cell. Check the HTML preview round trip as well.
- At 320 × 580 the Run button fits. Tapping outside a drawer closes it.
  At 844 × 390 the compact controls are still present.
- At desktop width the saved panel returns, selecting a heading leaves it open,
  and Escape switches between source and rendered Markdown. Narrow the window
  with Outline open while editing. The drawer starts closed, the editor keeps
  focus, and widening the window restores Outline. Escape still previews the cell.
- Make one more edit and tap Preview and Sync immediately. Open Files and reload
  as soon as sync finishes. Verify that the drawer starts closed, both updated
  headings survive and the cell count is unchanged.
- At 320 × 580, use More → Documentation to open Editing And Running Cells
  and Keyboard Shortcuts. Both guides must close the drawer and fit the screen
  even when they contain wide examples or tables. See `editing-guide.png`
  and `shortcuts.png`.

On a physical phone, also check soft keyboard activation, text selection,
rotation while editing, and that Preview remains reachable with the keyboard up.
