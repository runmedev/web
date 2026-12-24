// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { clone, create } from "@bufbuild/protobuf";
import React from "react";

import { parser_pb } from "../../runme/client";
import type { CellData } from "../../lib/notebookData";
import * as layout from "../../lib/compactLayout";
import MarkdownCell from "./MarkdownCell";

vi.mock("./Editor", () => ({
  default: ({
    id,
    value,
    onChange,
    shouldFocus = false,
    readOnly = false,
  }: {
    id: string;
    value: string;
    onChange: (value: string) => void;
    shouldFocus?: boolean;
    readOnly?: boolean;
  }) => {
    const ref = React.useRef<HTMLTextAreaElement | null>(null);
    const previousShouldFocusRef = React.useRef(false);

    React.useEffect(() => {
      const wasFocused = previousShouldFocusRef.current;
      previousShouldFocusRef.current = shouldFocus;
      if (!shouldFocus || wasFocused) {
        return;
      }
      ref.current?.focus();
    }, [shouldFocus]);

    return (
      <textarea
        ref={ref}
        data-testid="mock-markdown-editor-input"
        id={id}
        value={value}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  },
}));

class StubCellData {
  snapshot: parser_pb.Cell;
  private listeners = new Set<() => void>();

  constructor(cell: parser_pb.Cell) {
    this.snapshot = cell;
  }

  subscribeToContentChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(nextCell: parser_pb.Cell) {
    this.snapshot = clone(parser_pb.CellSchema, nextCell);
    this.listeners.forEach((listener) => listener());
  }
}

function renderMarkdownCell(
  cellData: CellData,
  props?: Partial<React.ComponentProps<typeof MarkdownCell>>,
) {
  return render(
    <MarkdownCell
      cellData={cellData}
      selectedLanguage="markdown"
      languageSelectId="lang-md-focus"
      languageOptions={[{ label: "Markdown", value: "markdown" }]}
      onLanguageChange={() => {}}
      {...props}
    />,
  );
}

describe("MarkdownCell", () => {
  it.each(["Scrollable code block", "Scrollable table"])(
    "preserves focus on %s when its cell becomes active",
    async (label) => {
      const stub = new StubCellData(
        create(parser_pb.CellSchema, {
          refId: "md-nested-scroll-focus",
          kind: parser_pb.CellKind.MARKUP,
          languageId: "markdown",
          value: "```sh\necho hello\n```\n\n| Column |\n| --- |\n| value |",
        }),
      );
      /** Model the parent activation caused by a descendant's focus event. */
      function ActivatingCell() {
        const [active, setActive] = React.useState(false);
        return (
          <MarkdownCell
            cellData={stub as unknown as CellData}
            selectedLanguage="markdown"
            languageSelectId="lang-nested-focus"
            languageOptions={[{ label: "Markdown", value: "markdown" }]}
            onLanguageChange={() => {}}
            isActiveCell={active}
            activeFocusRole="rendered"
            isWindowFocused
            onFocusRoleChange={() => setActive(true)}
          />
        );
      }
      render(<ActivatingCell />);
      const scroller = screen.getByLabelText(label);
      await act(async () => scroller.focus());
      expect(document.activeElement).toBe(scroller);
    },
  );

  it("starts markdown cells in editor mode when persisted focus target is editor", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-active-editor",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "editor",
    });

    expect(screen.getByTestId("markdown-editor")).toBeTruthy();
    expect(screen.queryByTestId("markdown-rendered")).toBeNull();
  });

  it("opens source when comment navigation changes the role of an already active cell", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-comment-navigation",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      value: "first second",
    });
    const stub = new StubCellData(cell);
    const props = {
      cellData: stub as unknown as CellData,
      selectedLanguage: "markdown",
      languageSelectId: "lang-comment-navigation",
      languageOptions: [{ label: "Markdown", value: "markdown" }],
      onLanguageChange: () => {},
      isActiveCell: true,
      isWindowFocused: true,
    };
    const view = render(<MarkdownCell {...props} activeFocusRole="rendered" />);
    expect(screen.getByTestId("markdown-rendered")).toBeTruthy();
    view.rerender(<MarkdownCell {...props} activeFocusRole="editor" />);
    expect(screen.getByTestId("markdown-editor")).toBeTruthy();
    expect(screen.queryByTestId("markdown-rendered")).toBeNull();
  });

  it("focuses the editor when the window regains focus", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-focus-editor",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);

    const { rerender } = renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "editor",
      isWindowFocused: false,
    });

    await act(async () => {
      rerender(
        <MarkdownCell
          cellData={stub as unknown as CellData}
          selectedLanguage="markdown"
          languageSelectId="lang-md-focus-editor"
          languageOptions={[{ label: "Markdown", value: "markdown" }]}
          onLanguageChange={() => {}}
          isActiveCell
          activeFocusRole="editor"
          isWindowFocused
        />,
      );
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(
      screen.getByTestId("mock-markdown-editor-input"),
    );
  });

  it("does not replay restore behavior on each editor change", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-typing",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "editor",
      isWindowFocused: true,
    });

    const input = screen.getByTestId("mock-markdown-editor-input");
    fireEvent.change(input, { target: { value: "hello world" } });

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("markdown-editor")).toBeTruthy();
    expect(screen.queryByTestId("markdown-rendered")).toBeNull();
  });

  it("keeps editor mode when focus leaves the markdown cell", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-copy-paste",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);
    const onFocusRoleChange = vi.fn();
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);

    renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "editor",
      isWindowFocused: true,
      onFocusRoleChange,
    });

    fireEvent.blur(screen.getByTestId("markdown-editor"), {
      relatedTarget: outsideButton,
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("markdown-editor")).toBeTruthy();
    expect(screen.queryByTestId("markdown-rendered")).toBeNull();
    expect(onFocusRoleChange).not.toHaveBeenCalledWith("rendered");

    outsideButton.remove();
  });

  it("renders an edited markdown cell when another notebook cell becomes active", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-loses-active-cell",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);
    const onFocusRoleChange = vi.fn();

    const { rerender } = renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "editor",
      isWindowFocused: true,
      onFocusRoleChange,
    });

    expect(screen.getByTestId("markdown-editor")).toBeTruthy();

    await act(async () => {
      rerender(
        <MarkdownCell
          cellData={stub as unknown as CellData}
          selectedLanguage="markdown"
          languageSelectId="lang-md-loses-active-cell"
          languageOptions={[{ label: "Markdown", value: "markdown" }]}
          onLanguageChange={() => {}}
          isActiveCell={false}
          activeFocusRole="editor"
          isWindowFocused
          onFocusRoleChange={onFocusRoleChange}
        />,
      );
      await Promise.resolve();
    });

    expect(screen.getByTestId("markdown-rendered")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
  });

  it("supports touch editing, empty cells and read-only preview without Escape", () => {
    const compact = vi.spyOn(layout, "useCompactLayout").mockReturnValue(true);
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const stub = new StubCellData(create(parser_pb.CellSchema, {
        refId: "md-touch",
        kind: parser_pb.CellKind.MARKUP,
        languageId: "markdown",
        value: "# Initial",
      }));
      const data = stub as unknown as CellData;
      const view = renderMarkdownCell(data);
      fireEvent.click(screen.getByRole("button", { name: "Edit Markdown" }));
      const editor = screen.getByTestId("mock-markdown-editor-input");
      expect(document.activeElement).toBe(editor);
      expect(scroll).toHaveBeenCalledTimes(1);
      const preview = screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement;
      fireEvent.change(editor, { target: { value: "  " } });
      expect(preview.disabled).toBe(true);
      fireEvent.change(editor, { target: { value: "# Updated" } });
      expect(scroll).toHaveBeenCalledTimes(1);
      fireEvent.click(preview);
      expect(screen.getByRole("heading").textContent).toBe("Updated");
      expect(document.activeElement).toBe(screen.getByTestId("markdown-rendered"));
      view.unmount();

      renderMarkdownCell(data, { readOnly: true });
      expect(screen.queryByRole("button", { name: "Edit Markdown" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "View Markdown source" }));
      expect(screen.getByTestId("mock-markdown-editor-input").hasAttribute("readonly")).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      expect(screen.getByRole("heading").textContent).toBe("Updated");
    } finally {
      compact.mockRestore();
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("focuses the editor when rendered markdown is opened for editing", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-manual-edit",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData);

    expect(screen.queryByRole("button", {name: "Edit Markdown"})).toBeNull();
    const rendered = screen.getByTestId("markdown-rendered");
    rendered.focus();
    fireEvent.keyDown(rendered, {key: "Escape"});

    await act(async () => {
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(
      screen.getByTestId("mock-markdown-editor-input"),
    );
  });

  it("keeps selected rendered text on double-click", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-selected-edit",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello world",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData);

    const rendered = screen.getByTestId("markdown-rendered");
    const text = screen.getByText("hello world").firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 5);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.doubleClick(rendered);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("markdown-rendered")).toBeTruthy();
    expect(selection.toString()).toBe("hello");
    selection.removeAllRanges();
  });

  it("opens read-only markdown source without allowing changes", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-read-only",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "# Copy me",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData, { readOnly: true });

    const rendered = screen.getByTestId("markdown-rendered");
    expect(rendered.getAttribute("aria-label")).toContain(
      "view read-only markdown source",
    );
    fireEvent.click(screen.getByRole("button", { name: "View Markdown source" }));

    await act(async () => {
      await Promise.resolve();
    });

    const input = screen.getByTestId(
      "mock-markdown-editor-input",
    ) as HTMLTextAreaElement;
    expect(input.readOnly).toBe(true);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "changed" } });
    expect(stub.snapshot.value).toBe("# Copy me");
  });

  it("keeps empty read-only markdown in rendered mode", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-read-only-empty",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData, {
      readOnly: true,
      isActiveCell: true,
      activeFocusRole: "editor",
      isWindowFocused: true,
    });

    const rendered = screen.getByTestId("markdown-rendered");
    expect(rendered.getAttribute("role")).toBeNull();
    expect(rendered.getAttribute("tabindex")).toBeNull();
    expect(rendered.getAttribute("aria-label")).toBeNull();
    fireEvent.doubleClick(rendered);
    fireEvent.keyDown(rendered, { key: "Enter" });

    expect(screen.getByTestId("markdown-rendered")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
  });

  it("starts inactive empty read-only markdown in rendered mode", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-read-only-empty-inactive",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "",
    });

    renderMarkdownCell(
      new StubCellData(cell) as unknown as CellData,
      { readOnly: true },
    );

    expect(screen.getByTestId("markdown-rendered")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
  });

  it("focuses rendered markdown when leaving editor mode with escape", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-escape-rendered",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);

    renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "editor",
      isWindowFocused: true,
    });

    fireEvent.keyDown(screen.getByTestId("markdown-editor"), {
      key: "Escape",
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(
      screen.getByTestId("markdown-rendered"),
    );
  });

  it("focuses rendered markdown when the window regains focus", async () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-focus-rendered",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "hello",
    });
    const stub = new StubCellData(cell);

    const { rerender } = renderMarkdownCell(stub as unknown as CellData, {
      isActiveCell: true,
      activeFocusRole: "rendered",
      isWindowFocused: false,
    });

    await act(async () => {
      rerender(
        <MarkdownCell
          cellData={stub as unknown as CellData}
          selectedLanguage="markdown"
          languageSelectId="lang-md-focus-rendered"
          languageOptions={[{ label: "Markdown", value: "markdown" }]}
          onLanguageChange={() => {}}
          isActiveCell
          activeFocusRole="rendered"
          isWindowFocused
        />,
      );
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(
      screen.getByTestId("markdown-rendered"),
    );
  });

  it("opens ordinary links in a new tab", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-external-link",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "[Runme](https://runme.dev/)",
    });
    const onLinkClick = vi.fn(() => false);
    const openWindow = vi.spyOn(window, "open").mockImplementation(() => null);

    renderMarkdownCell(new StubCellData(cell) as unknown as CellData, {
      onLinkClick,
    });

    const link = screen.getByRole("link", { name: "Runme" });
    expect(link.getAttribute("href")).toBe("https://runme.dev/");
    expect(link.getAttribute("target")).toBe("_blank");

    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    expect(link.dispatchEvent(event)).toBe(false);
    expect(onLinkClick).toHaveBeenCalledWith("https://runme.dev/");
    expect(openWindow).toHaveBeenCalledWith(
      "https://runme.dev/",
      "_blank",
      "noopener,noreferrer",
    );

    openWindow.mockRestore();
  });

  it("prevents native navigation for intercepted Runme notebook links", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-notebook-link",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "[Notes](https://runme.example/?doc=local%3A%2F%2Ffile%2Fnotes)",
    });
    const onLinkClick = vi.fn(() => true);
    const openWindow = vi.spyOn(window, "open").mockImplementation(() => null);

    renderMarkdownCell(new StubCellData(cell) as unknown as CellData, {
      onLinkClick,
    });

    const link = screen.getByRole("link", { name: "Notes" });
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    expect(link.dispatchEvent(event)).toBe(false);
    expect(onLinkClick).toHaveBeenCalledOnce();
    expect(openWindow).not.toHaveBeenCalled();

    openWindow.mockRestore();
  });

  it("does not enter edit mode when a rendered link is double-clicked", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-double-click-link",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "[Runme](https://runme.dev/)",
    });

    renderMarkdownCell(new StubCellData(cell) as unknown as CellData);

    fireEvent.doubleClick(screen.getByRole("link", { name: "Runme" }));

    expect(screen.getByTestId("markdown-rendered")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
  });

  it("defers rendered selector capture until the context-menu action", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-comment-selection",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "Read **the [migration guide](https://example.com)** today.",
    });
    const onRenderedSelectionContextMenu = vi.fn();

    renderMarkdownCell(new StubCellData(cell) as unknown as CellData, {
      onRenderedSelectionContextMenu,
    });

    const rendered = screen.getByTestId("markdown-rendered");
    expect(rendered.getAttribute("data-runme-cell-id")).toBe(
      "md-comment-selection",
    );
    expect(rendered.getAttribute("data-runme-projection")).toBe(
      "runme-markdown-text@1",
    );
    const selectedSpan = screen.getByText("migration guide");
    expect(selectedSpan.getAttribute("data-runme-projection-start")).toBe("9");
    expect(selectedSpan.getAttribute("data-runme-source-start")).toBe("12");

    const range = document.createRange();
    range.setStart(selectedSpan.firstChild!, 0);
    range.setEnd(selectedSpan.firstChild!, "migration guide".length);
    Object.defineProperty(range, "getBoundingClientRect", {
      value: () => ({
        bottom: 20,
        height: 10,
        left: 10,
        right: 90,
        top: 10,
        width: 80,
        x: 10,
        y: 10,
        toJSON: () => ({}),
      }),
    });
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.contextMenu(rendered, { clientX: 40, clientY: 20 });

    expect(onRenderedSelectionContextMenu).toHaveBeenCalledOnce();
    const request = onRenderedSelectionContextMenu.mock.calls[0][0];
    expect(request).toMatchObject({
      x: 40,
      y: 20,
      selectedText: "migration guide",
    });

    selection.removeAllRanges();
    expect(request.captureSelection()).toEqual(
      expect.objectContaining({
        type: "cell-text",
        cellId: "md-comment-selection",
        selectors: [
          { type: "TextPositionSelector", start: 9, end: 24 },
          expect.objectContaining({
            type: "TextQuoteSelector",
            exact: "migration guide",
          }),
        ],
      }),
    );
  });

  it("keeps resolved comment ranges highlighted after selection collapses", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-comment-highlight",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "Read **the [migration guide](https://example.com)** today.",
    });

    renderMarkdownCell(new StubCellData(cell) as unknown as CellData, {
      commentRanges: [{ start: 9, end: 24, active: true }],
    });

    const rendered = screen.getByTestId("markdown-rendered");
    expect(rendered.dataset.runmeCommentRangeCount).toBe("1");
    expect(screen.getByText("migration guide").dataset).toMatchObject({
      runmeCommentHighlight: "active",
    });
    expect(
      screen.getByText("1 commented text range in this cell."),
    ).toBeTruthy();

    window.getSelection()?.removeAllRanges();
    expect(screen.getByText("migration guide").dataset).toMatchObject({
      runmeCommentHighlight: "active",
    });
  });

  it("registers comment ranges that arrive after the rendered cell mounts", () => {
    const cell = create(parser_pb.CellSchema, {
      refId: "md-comment-highlight-sync",
      kind: parser_pb.CellKind.MARKUP,
      languageId: "markdown",
      outputs: [],
      metadata: {},
      value: "Read **the [migration guide](https://example.com)** today.",
    });
    const stub = new StubCellData(cell);
    const baseProps = {
      cellData: stub as unknown as CellData,
      selectedLanguage: "markdown",
      languageSelectId: "lang-md-comment-highlight-sync",
      languageOptions: [{ label: "Markdown", value: "markdown" }],
      onLanguageChange: () => {},
    };
    const { rerender } = render(<MarkdownCell {...baseProps} />);

    expect(screen.getByText("migration guide").dataset).not.toHaveProperty(
      "runmeCommentHighlight",
    );

    rerender(
      <MarkdownCell
        {...baseProps}
        commentRanges={[{ start: 9, end: 24, active: true }]}
      />,
    );

    expect(screen.getByText("migration guide").dataset).toMatchObject({
      runmeCommentHighlight: "active",
    });
  });
});
