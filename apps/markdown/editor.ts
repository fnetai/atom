// FL15, FL16, UX2, UX3, UX4, UX19: CodeMirror 6 Markdown editor wrapper with explicit
// `EditorState.lineSeparator.of("\n")` for byte-exact CRLF/BOM restoration, accessible
// WCAG AA light/dark syntax highlighting using `theme.ts` tokens, `Mod-s` save shortcut,
// and dynamic read-only compartment.

import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export interface MarkdownEditorHandle {
  setText(display: string): void;
  getText(): string;
  setReadOnly(readOnly: boolean): void;
  focus(): void;
  destroy(): void;
}

const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--tok-key)", fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through", color: "var(--muted)" },
  { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--accent)" },
  { tag: tags.monospace, color: "var(--tok-str)", fontFamily: "var(--font-mono)" },
  { tag: tags.quote, color: "var(--muted)", fontStyle: "italic" },
  { tag: tags.list, color: "var(--tok-bool)" },
  { tag: tags.meta, color: "var(--tok-comment)" },
  { tag: tags.comment, color: "var(--tok-comment)" },
  { tag: tags.string, color: "var(--tok-str)" },
  { tag: tags.number, color: "var(--tok-num)" },
  { tag: tags.bool, color: "var(--tok-bool)" },
  { tag: tags.keyword, color: "var(--tok-key)" },
  { tag: tags.punctuation, color: "var(--tok-punct)" },
]);

const markdownEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--bg)",
    color: "var(--ink)",
    fontFamily: "var(--font-mono)",
    fontSize: "1.0625rem",
  },
  "&.cm-focused": {
    outline: "2px solid var(--accent)",
    outlineOffset: "-2px",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
    padding: "0.75rem 0",
  },
  ".cm-content": {
    padding: "0 1rem",
    caretColor: "var(--accent)",
    minHeight: "100%",
  },
  ".cm-gutters": {
    backgroundColor: "var(--surface)",
    color: "var(--muted)",
    borderRight: "1px solid var(--border)",
    fontSize: "0.875rem",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--surface-2)",
    color: "var(--ink)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--surface) 65%, transparent)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "var(--sel) !important",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  ".cm-placeholder": {
    color: "var(--muted)",
  },
});

export function createMarkdownEditor(opts: {
  parent: HTMLElement;
  onChange: (nextDisplay: string) => void;
  onSaveShortcut: () => void;
}): MarkdownEditorHandle {
  const readOnlyComp = new Compartment();
  const editableComp = new Compartment();
  let suppressChange = false;

  const state = EditorState.create({
    doc: "",
    extensions: [
      // FL16: canonical LF separator inside CodeMirror so `restoreWireText()` restores original CRLF/BOM byte-exact.
      EditorState.lineSeparator.of("\n"),
      lineNumbers(),
      drawSelection(),
      highlightActiveLine(),
      bracketMatching(),
      history(),
      markdown(),
      syntaxHighlighting(markdownHighlightStyle),
      markdownEditorTheme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": "Markdown editor" }),
      placeholder("Write Markdown…"),
      readOnlyComp.of(EditorState.readOnly.of(true)),
      editableComp.of(EditorView.editable.of(false)),
      keymap.of([
        {
          key: "Mod-s",
          run() {
            opts.onSaveShortcut();
            return true;
          },
        },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (update.docChanged && !suppressChange) {
          opts.onChange(update.state.doc.toString());
        }
      }),
    ],
  });

  const view = new EditorView({ state, parent: opts.parent });

  return {
    setText(display: string) {
      const current = view.state.doc.toString();
      if (current === display) return;
      suppressChange = true;
      try {
        view.dispatch({
          changes: { from: 0, to: current.length, insert: display },
        });
      } finally {
        suppressChange = false;
      }
    },
    getText() {
      return view.state.doc.toString();
    },
    setReadOnly(readOnly: boolean) {
      view.dispatch({
        effects: [
          readOnlyComp.reconfigure(EditorState.readOnly.of(readOnly)),
          editableComp.reconfigure(EditorView.editable.of(!readOnly)),
        ],
      });
    },
    focus() {
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
