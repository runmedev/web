# Edit two pages in the same notebook

1. Open a local .runme notebook with a timeline cell and an introduction. In Outline, use **Add page** (+) to create Investigation. The original cell is still on Main.
2. Open Main from Outline. Right-click the timeline cell, choose **Move to page…**, and select Investigation. Expand Investigation to see the timeline's Markdown headings.
3. Create Postmortem and add a Markdown cell. Select Investigation from Outline and edit its timeline. Verify both page tabs share a border with the notebook tab. Select a heading under Postmortem and verify the editor focuses the corresponding cell.
4. Rename a page through its row menu. Drag its title or page icon above or below another page and check the new order. Move Postmortem above Main. Verify the introduction stays on Main and the timeline stays on Investigation. Close the original notebook tab and verify its name still labels the group.
5. Reload and reopen the notebook. Verify that both edits and the new page order persist. Removing a page keeps its cells accessible on the first remaining page.

## Link to a page

1. In Outline, use the chain icon beside Investigation to copy its link. Open the link in another browser tab and verify Investigation is selected.
2. Right-click the Investigation page tab and choose **Copy link to page**. Rename and reorder the page. Paste the original URL into **Open notebook** and verify it opens the renamed page.
3. Remove the linked page and reopen its link. Use **Open first page** to return to the remaining content.

## Reopen a reordered notebook

1. In a test notebook, alternate between Notes and Summary while adding two cells to each. Copy a cell link from Notes. Scroll down in the notebook tab, then move Summary to the top of the Outline.
2. Check that the notebook tab starts at the top of Summary and shows only its two cells. Reload the bare document link and verify the same result.
3. Paste the Notes cell link in **Open notebook**. Confirm the Outline marks Notes and the editor scrolls to the linked cell. Open the Summary page tab and check that only Summary cells appear.
4. Close the notebook tab and reopen its bare link. Confirm Summary appears first. Compare the original cell IDs and outputs with the saved notebook and verify the copied link still works.

## Arrange and close workspace tabs

1. Open a notebook and two of its pages. Drag a page title onto the left half of the notebook tab, then onto the right half of another page tab. Verify the insertion marker and resulting order. Reload and verify the tab order. The page order in the Outline stays the same.
2. Select each tab. Its white surface, including its close button, should meet the document below. Inactive tabs have a short vertical separator.
3. Right-click a middle tab and choose **Close All Tabs to the Right**. Verify the clicked tab and its left neighbors remain. The command is disabled on the last tab.
4. Right-click a remaining tab and choose **Close All Tabs**. Reopen the notebook from Explorer and verify its pages and cells are still available.

## Check reading order in generated copies

1. Create a disposable .runme notebook with four Markdown cells in order N1, S1, N2, S2. Name the original page Notes, add Summary, and assign S1 and S2 to Summary.
2. Move Summary first. Save and reopen. Check that Summary contains S1 then S2 and Notes contains N1 then N2.
3. Generate a Drive Markdown index and a Colab copy. Both should read S1, S2, N1, N2 after any generated notice. Move Notes first and regenerate. Expect N1, N2, S1, S2.
4. Compare the cell IDs with `notebooks.listPages({target})` in Outline order. The editable `notebooks.get(target).notebook.cells` array stays in source order N1, S1, N2, S2. Numeric insertions and Runme's Run All use that source order. Colab runs its own copy in exported order, so review cross-page dependencies before running it.
