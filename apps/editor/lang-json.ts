// Lazy zero-dependency JSON CodeMirror 6 language extension chunk for `@avioos/editor`.

import { StreamLanguage } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

const jsonStream = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '"') {
      stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const ch = stream.next();
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          break;
        }
      }
      return stream.match(/^\s*:/, false) ? "propertyName" : "string";
    }
    if (stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return "number";
    if (stream.match(/^(?:true|false)(?![A-Za-z0-9_])/)) return "bool";
    if (stream.match(/^null(?![A-Za-z0-9_])/)) return "null";
    if (stream.match(/^[{}\[\]:,]/)) return "punctuation";
    stream.next();
    return null;
  },
});

export function loadLanguage(): Extension {
  return jsonStream;
}
