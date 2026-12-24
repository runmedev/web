import { isCompactLayout, useCompactLayout } from "../../lib/compactLayout";
import { CellPageMoveContext } from "./CellPageMove";
import { memo, useContext, useCallback, useEffect, useRef, useState } from "react";

import MonacoEditor from "@monaco-editor/react";
import useResizeObserver from "use-resize-observer";
import type { CommentSourceRange } from "../CommentedSourceRun";

const MARIMO_THEME = "marimo-light";
let themeRegistered = false;

// Editor component for editing code which won't re-render unless the value changes
const Editor = memo(
  ({
    id,
    value,
    language,
    fontSize = 12.6,
    fontFamily = "Fira Mono, monospace",
    readOnly = false,
    ariaLabel,
    autoFocusWhenEmpty = true,
    shouldFocus = false,
    onFocus,
    onChange,
    onEnter,
    onMount,
    commentRanges = [],
    onSelectComment,
    onCommentSelection,
  }: {
    id: string;
    value: string;
    language: string;
    fontSize?: number;
    fontFamily?: string;
    readOnly?: boolean;
    ariaLabel?: string;
    autoFocusWhenEmpty?: boolean;
    shouldFocus?: boolean;
    onFocus?: () => void;
    onChange: (value: string) => void;
    onEnter: () => void;
    onMount?: (editor: any, monaco: any) => void;
    commentRanges?: readonly CommentSourceRange[];
    onSelectComment?: (id: string) => void;
    onCommentSelection?: (selection: {
      source: string;
      range: { start: number; end: number };
    }) => void;
  }) => {
    const compact = useCompactLayout();
    // Store the latest onEnter in a ref to ensure late binding
    const onEnterRef = useRef(onEnter);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const editorRef = useRef<any>(null);
    const [mountVersion, setMountVersion] = useState(0);
    const monacoRef = useRef<any>(null);

    const moveCell = useContext(CellPageMoveContext);
    useEffect(() => {
      if (!editorRef.current || !moveCell) return;
      const action = editorRef.current.addAction({
        id: "runme.moveCellToPage",
        label: "Move to page…",
        contextMenuGroupId: "navigation",
        run: moveCell,
      });
      return () => action.dispose();
    }, [moveCell, mountVersion]);

    // Read Monaco's model/selection synchronously when the action runs. DOM
    // selections are unrelated to Monaco offsets and disappear on menu focus.
    useEffect(() => {
      const editor = editorRef.current;
      const monaco = monacoRef.current;
      if (!editor || !monaco || !onCommentSelection) return;
      const action = editor.addAction({
        id: "runme.commentSelection",
        label: "Comment on selection",
        precondition: "editorHasSelection",
        contextMenuGroupId: "9_cutcopypaste",
        contextMenuOrder: 4,
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyM,
        ],
        run: () => {
          const model = editor.getModel();
          const selection = editor.getSelection();
          if (!model || !selection || selection.isEmpty()) return;
          const start = model.getOffsetAt(selection.getStartPosition());
          const end = model.getOffsetAt(selection.getEndPosition());
          onCommentSelection({
            source: model.getValue(),
            range: { start, end },
          });
        },
      });
      return () => action.dispose();
    }, [onCommentSelection, mountVersion]);
    // Monaco uses UTF-16 positions; immutable anchors are converted by the view.
    useEffect(() => {
      const editor = editorRef.current,
        model = editor?.getModel?.();
      if (!model || model.getValue() !== value) return;
      const decorations =
        editor.deltaDecorations?.(
          [],
          commentRanges.map((range) => {
            const start = model.getPositionAt(range.start),
              end = model.getPositionAt(range.end);
            return {
              range: {
                startLineNumber: start.lineNumber,
                startColumn: start.column,
                endLineNumber: end.lineNumber,
                endColumn: end.column,
              },
              options: { inlineClassName: "runme-source-comment-underline" },
            };
          })
        ) ?? [];
      const listener = editor.onMouseUp?.((event: any) => {
        if (!editor.getSelection()?.isEmpty() || !event.target.position) return;
        const offset = model.getOffsetAt(event.target.position);
        const range = commentRanges.find(
          (r) => r.start <= offset && offset < r.end
        );
        if (range) onSelectComment?.(range.threadId);
      });
      return () => {
        listener?.dispose();
        editor.deltaDecorations?.(decorations, []);
      };
    }, [commentRanges, onSelectComment, value, mountVersion]);
    // We keep track of the wrapping div so we can read its width. Monaco needs
    // explicit dimensions; without this the editor defaults to width/height 0.
    const containerRef = useRef<HTMLDivElement>(null);
    const [focused, setFocused] = useState(false);
    const [height, setHeight] = useState<number>(160);
    // Tracks whether we've hit the maximum allowed editor height. When clamped
    // we allow Monaco to show a scrollbar; otherwise we hide it so short notes
    // don't render an empty scroll track.
    const [isClamped, setIsClamped] = useState(false);
    const contentSizeListener = useRef<{ dispose: () => void } | null>(null);
    const focusListener = useRef<{ dispose: () => void } | null>(null);
    const previousShouldFocusRef = useRef(false);

    // Keep the ref updated with the latest onEnter
    useEffect(() => {
      onEnterRef.current = onEnter;
    }, [onEnter]);

    const { ref: resizeRef, width = 0 } = useResizeObserver<HTMLDivElement>();
    const setContainerRef = useCallback(
      (node: HTMLDivElement | null) => {
        containerRef.current = node;
        resizeRef(node);
      },
      [resizeRef]
    );

    // Handle resize events
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adjustHeight = useCallback(() => {
      if (!editorRef.current) {
        return;
      }
      // Ask Monaco for the content height so we can expand the editor to fit
      // the text. We clamp the value so the editor never grows beyond ~60% of
      // the viewport height.
      const contentHeight = Math.max(
        120,
        (editorRef.current.getContentHeight?.() ?? 120) + 20
      );
      let maxHeight = Math.max(200, window.innerHeight * 0.6);
      // A keyboard can leave less space than the usual Monaco minimum.
      // Measure the notebook pane and reserve room for the Preview row.
      const container = containerRef.current;
      const pane = isCompactLayout()
        ? container?.closest<HTMLElement>(".notebook-scroll-area")
        : null;
      if (pane?.clientHeight) {
        const toolbar = container?.closest(".preview-editor")
          ?.querySelector<HTMLElement>(".cell-toolbar");
        const available = pane.clientHeight - (toolbar?.offsetHeight ?? 0) - 8;
        maxHeight = Math.min(maxHeight, Math.max(80, available));
      }
      const desiredHeight = Math.min(contentHeight, maxHeight);
      setHeight(desiredHeight);
      setIsClamped(desiredHeight >= maxHeight - 1);
      // Monaco does not auto-size horizontally either, so we read the current
      // container width (falling back to the editor DOM node) and pass both
      // dimensions through layout().
      // IMPORTANT: Never fall back to window.innerWidth - doing so can cause
      // Monaco to expand the container, pushing sibling elements off-screen.
      // If width is unmeasurable, skip layout; the resize observer effect will
      // re-layout once a real width is available.
      const measuredWidth =
        containerRef.current?.clientWidth ??
        editorRef.current.getContainerDomNode?.().clientWidth ??
        0;
      const fallbackWidth = editorRef.current.getLayoutInfo?.()?.width ?? 0;
      const width = measuredWidth || fallbackWidth;
      if (!width) {
        // Don't poison layout with a huge width; the resize observer effect
        // will re-layout once width is known.
        return;
      }
      editorRef.current.layout?.({ width, height: desiredHeight });
    }, []);

    const editorDidMount = (editor: any, monaco: any) => {
      editorRef.current = editor;
      monacoRef.current = monaco;
      setMountVersion((v) => v + 1);

      if (!monaco?.editor) {
        return;
      }

      // Register a Marimo-like light theme with white bg, light gutter, and
      // subtle active-line highlight. Only defined once across all editors.
      if (!themeRegistered) {
        monaco.editor.defineTheme(MARIMO_THEME, {
          base: "vs-dark",
          inherit: true,
          rules: [],
          colors: {
            "editor.background": "#1e1e2e",
            "editorLineNumber.foreground": "#6c7086",
            "editorLineNumber.activeForeground": "#a6adc8",
            "editor.lineHighlightBackground": "#2a2b3d",
            "editorGutter.background": "#1e1e2e",
            "editor.selectionBackground": "#44475a",
            "editor.inactiveSelectionBackground": "#3a3c50",
          },
        });
        themeRegistered = true;
      }
      monaco.editor.setTheme(MARIMO_THEME);

      if (!editor) {
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      editor.onKeyDown((event: any) => {
        if (event.ctrlKey && event.keyCode === 3) {
          // Use the ref to ensure we always have the latest onEnter
          onEnterRef.current();
        }
      });
      // Monaco may mount after the parent has already requested editor focus.
      if (shouldFocus || (!readOnly && autoFocusWhenEmpty && value === "")) {
        editor.focus();
      }

      adjustHeight();
      contentSizeListener.current = editor.onDidContentSizeChange(() => {
        adjustHeight();
      });
      focusListener.current = editor.onDidFocusEditorText(() => {
        onFocus?.();
      });
      onMount?.(editor, monaco);
    };

    useEffect(() => {
      adjustHeight();
    }, [value, compact, adjustHeight]);

    // Observe only the focused editor. A height-only resize doesn't change
    // its width or text, so neither Monaco nor the width observer handles it.
    useEffect(() => {
      const container = containerRef.current;
      if (!compact || !focused || !container) return;
      const pane = container.closest(".notebook-scroll-area");
      if (!pane) return;
      const observer = new ResizeObserver(() => {
        if (!container.contains(document.activeElement)) return;
        adjustHeight();
        const source = container.closest(".preview-editor") ?? container;
        const bounds = source.getBoundingClientRect();
        const visible = pane.getBoundingClientRect();
        if (bounds.top < visible.top || bounds.bottom > visible.bottom) {
          source.scrollIntoView({ block: "start", inline: "nearest" });
        }
      });
      observer.observe(pane);
      return () => observer.disconnect();
    }, [compact, focused, adjustHeight]);

    useEffect(() => {
      if (!editorRef.current || width <= 0) {
        return;
      }
      editorRef.current.layout?.({ width, height });
    }, [width, height]);

    useEffect(() => {
      const wasFocused = previousShouldFocusRef.current;
      previousShouldFocusRef.current = shouldFocus;
      if (!shouldFocus || wasFocused || !editorRef.current) {
        return;
      }
      editorRef.current.focus?.();
    }, [shouldFocus]);

    useEffect(() => {
      return () => {
        contentSizeListener.current?.dispose?.();
        contentSizeListener.current = null;
        focusListener.current?.dispose?.();
        focusListener.current = null;
      };
    }, []);

    return (
      <div
        className="w-full min-w-0 max-w-full"
        style={{ contain: "inline-size" }}
        ref={setContainerRef}
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={() => setFocused(false)}
        // Monaco owns its context menu, including selection and clipboard actions.
        onContextMenu={(event) => event.stopPropagation()}
      >
        <div className="overflow-hidden">
          <MonacoEditor
            key={id}
            height={`${height}px`}
            width="100%"
            defaultLanguage={language}
            value={value}
            options={{
              automaticLayout: false,
              ariaLabel,
              readOnly,
              scrollbar: {
                alwaysConsumeMouseWheel: false,
                vertical: isClamped ? "auto" : "hidden",
                horizontal: "auto",
              },
              minimap: { enabled: false },
              theme: MARIMO_THEME,
              wordWrap: language === "markdown" ? "on" : "wordWrapColumn",
              // Keep touch input legible and leave room for source on narrow screens.
              fontSize: compact ? Math.max(16, fontSize) : fontSize,
              fontFamily,
              lineHeight: compact ? 23 : 18,
              lineNumbersMinChars: compact ? 2 : 5,
              folding: !compact,
              scrollBeyondLastLine: false,
              renderLineHighlight: "all",
              lineNumbers: "on",
              padding: { top: 3, bottom: 3 },
            }}
            onChange={(v) => {
              const nextValue = v ?? "";
              value = nextValue;
              onChange?.(nextValue);
            }}
            onMount={editorDidMount}
            className=""
            wrapperProps={{ className: "" }}
          />
        </div>
      </div>
    );
  }
);

export default Editor;
