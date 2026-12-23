// Lazy zero-dependency YAML CodeMirror 6 language extension chunk for `@avioos/editor`.

import { StreamLanguage } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

const yamlStream = StreamLanguage.define({
  token(stream) {
    if (stream.sol()) {
      if (stream.match(/^\s*(?:---|\.\.\.)\s*$/)) return "meta";
    }
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.peek() === '"' || stream.peek() === "'") {
      const quote = stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const ch = stream.next();
        if (quote === '"' && escaped) {
          escaped = false;
        } else if (quote === '"' && ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          break;
        }
      }
      return stream.match(/^\s*:/, false) ? "propertyName" : "string";
    }
    if (stream.sol() || stream.string.slice(0, stream.pos).trim() === "" || stream.string.slice(0, stream.pos).endsWith("- ")) {
      if (stream.match(/^-\s/)) return "punctuation";
      if (stream.match(/^[^:\s#][^:#]*?(?=\s*:(?:\s|$))/)) return "propertyName";
    }
    if (stream.match(/^[:,\[\]{}|>]/)) return "punctuation";
    if (stream.match(/^(?:true|false|yes|no|on|off)(?=\s|$|[,\]}#])/i)) return "bool";
    if (stream.match(/^(?:null|~)(?=\s|$|[,\]}#])/i)) return "null";
    if (stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s|$|[,\]}#])/)) return "number";
    stream.match(/^[^\s#,\[\]{}:]+/) || stream.next();
    return "string";
  },
});

export function loadLanguage(): Extension {
  return yamlStream;
}
