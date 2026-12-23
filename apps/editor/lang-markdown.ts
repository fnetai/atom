// Lazy CodeMirror 6 Markdown language extension chunk for `@avioos/editor`.

import { markdown } from "@codemirror/lang-markdown";
import type { Extension } from "@codemirror/state";

export function loadLanguage(): Extension {
  return markdown();
}
