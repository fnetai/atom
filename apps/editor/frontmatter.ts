// FL7, FL16: pure Markdown frontmatter splitter, bounded YAML frontmatter parser, and
// serializer for `@avioos/markdown`'s structured Fields form beside raw text.
// Operates strictly on LF-normalized display text (BOM/CRLF restoration stays in `file-io.ts`).

export type FieldValue = string | number | boolean | null | string[] | { readonly complex: true; readonly raw: string };

export interface FrontmatterField {
  key: string;
  value: FieldValue;
}

export interface SplitFrontmatter {
  hasFrontmatter: boolean;
  /** Raw YAML lines between opening `---` and closing `---`/`...` (without delimiters). */
  rawFrontmatter: string;
  /** Closing delimiter (`---` or `...`), preserved on rewrite. */
  closeDelimiter: "---" | "...";
  /** Markdown body after the frontmatter block (verbatim). */
  body: string;
}

export interface ParsedFrontmatter {
  split: SplitFrontmatter;
  fields: FrontmatterField[];
  /** Plain-language error when frontmatter YAML is invalid or uses unsupported features (FL7). */
  error: string | null;
}

const MAX_FRONTMATTER_BYTES = 64 * 1024;
const MAX_FIELDS = 256;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_KEY_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_BARE_VALUE_RE = /^[A-Za-z0-9._/@ -]+$/;

/**
 * Splits LF-normalized Markdown display text into optional YAML frontmatter and body,
 * matching `FL7`: line 1 must be exactly `---` followed by `\n`, closed by `---` or `...`.
 */
export function splitFrontmatter(display: string): SplitFrontmatter {
  if (!display.startsWith("---\n")) {
    return { hasFrontmatter: false, rawFrontmatter: "", closeDelimiter: "---", body: display };
  }
  const rest = display.slice(4);
  const lines = rest.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "---" || line === "...") {
      const rawFrontmatter = lines.slice(0, i).join("\n");
      const body = lines.slice(i + 1).join("\n");
      return {
        hasFrontmatter: true,
        rawFrontmatter,
        closeDelimiter: line,
        body,
      };
    }
  }
  return { hasFrontmatter: false, rawFrontmatter: "", closeDelimiter: "---", body: display };
}

function unquoteYamlString(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  if (raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith('"')) return { ok: false, error: "Unclosed double-quoted string in frontmatter." };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: "Invalid escape sequence in double-quoted frontmatter string." };
    }
  }
  if (raw.startsWith("'")) {
    if (raw.length < 2 || !raw.endsWith("'")) return { ok: false, error: "Unclosed single-quoted string in frontmatter." };
    return { ok: true, value: raw.slice(1, -1).replace(/''/g, "'") };
  }
  return { ok: true, value: raw };
}

function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalar(rawInput: string): { ok: true; value: string | number | boolean | null } | { ok: false; error: string } {
  const raw = stripInlineComment(rawInput).trim();
  if (raw === "" || raw === "null" || raw === "~") return { ok: true, value: null };
  if (raw.startsWith("&") || raw.startsWith("*") || raw.startsWith("!")) {
    return { ok: false, error: "YAML anchors, aliases, and custom tags are not allowed in frontmatter." };
  }
  if (raw.startsWith('"') || raw.startsWith("'")) {
    return unquoteYamlString(raw);
  }
  const lower = raw.toLowerCase();
  if (lower === "true") return { ok: true, value: true };
  if (lower === "false") return { ok: true, value: false };
  if (lower === ".nan" || lower === ".inf" || lower === "+.inf" || lower === "-.inf") {
    return { ok: false, error: "Non-finite numbers are not allowed in frontmatter." };
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, error: "Non-finite number in frontmatter." };
    return { ok: true, value: Object.is(n, -0) ? 0 : n };
  }
  return { ok: true, value: raw };
}

function parseInlineList(rawInput: string): { ok: true; value: string[] | { readonly complex: true; readonly raw: string } } | { ok: false; error: string } {
  const raw = stripInlineComment(rawInput).trim();
  if (!raw.endsWith("]")) return { ok: false, error: "Unclosed inline list '[' in frontmatter." };
  const inner = raw.slice(1, -1).trim();
  if (inner === "") return { ok: true, value: [] };
  // Split top-level commas respecting quotes; nested brackets fall back to read-only complex value.
  const items: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < inner.length) {
        cur += inner[++i]!;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'" && inner[i + 1] === "'") {
        cur += inner[++i]!;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[" || ch === "{") {
      depth++;
      cur += ch;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) return { ok: false, error: "Mismatched bracket in frontmatter list." };
      cur += ch;
    } else if (ch === "," && depth === 0) {
      items.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (quote !== null || depth !== 0) return { ok: false, error: "Unclosed quote or bracket in frontmatter list." };
  if (cur.trim() !== "") items.push(cur.trim());

  const out: string[] = [];
  for (const item of items) {
    if (item.startsWith("[") || item.startsWith("{")) {
      return { ok: true, value: { complex: true, raw } };
    }
    const parsed = parseScalar(item);
    if (!parsed.ok) return parsed;
    if (parsed.value === null) out.push("");
    else out.push(String(parsed.value));
  }
  return { ok: true, value: out };
}

/**
 * Parses frontmatter for live Fields UI without external YAML dependencies.
 * Matches FL7 bounds (64 KiB cap, no anchors/aliases/merge keys/tags/dangerous keys).
 * When `serverError` is supplied for an unmodified document, it takes precedence.
 */
export function parseFrontmatter(display: string, serverError: string | null = null): ParsedFrontmatter {
  const split = splitFrontmatter(display);
  if (!split.hasFrontmatter) {
    return { split, fields: [], error: serverError };
  }
  if (serverError !== null) {
    return { split, fields: [], error: serverError };
  }
  const bytes = new TextEncoder().encode(split.rawFrontmatter).byteLength;
  if (bytes > MAX_FRONTMATTER_BYTES) {
    return { split, fields: [], error: "Frontmatter exceeds the 64 KiB limit." };
  }

  const lines = split.rawFrontmatter === "" ? [] : split.rawFrontmatter.split("\n");
  const fields: FrontmatterField[] = [];
  const seenKeys = new Set<string>();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    if (line.startsWith(" ") || line.startsWith("\t")) {
      return { split, fields: [], error: `Unexpected indentation at frontmatter line ${i + 1}.` };
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { split, fields: [], error: `Expected 'key: value' at frontmatter line ${i + 1}.` };
    }
    const rawKey = line.slice(0, colon).trim();
    const unqKey = unquoteYamlString(rawKey);
    if (!unqKey.ok) return { split, fields: [], error: unqKey.error };
    const key = unqKey.value;
    if (key === "<<") {
      return { split, fields: [], error: "YAML merge keys ('<<') are not allowed in frontmatter." };
    }
    if (DANGEROUS_KEYS.has(key)) {
      return { split, fields: [], error: `Reserved key '${key}' is not allowed in frontmatter.` };
    }
    if (fields.length >= MAX_FIELDS) {
      return { split, fields: [], error: `Too many frontmatter fields (limit ${MAX_FIELDS}).` };
    }

    const rest = line.slice(colon + 1);
    const valuePart = stripInlineComment(rest).trim();

    let value: FieldValue;
    if (valuePart === "") {
      // Collect indented block children (either a simple `- item` list or complex nested block).
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j]!;
        if (nextLine.trim() === "" || nextLine.trim().startsWith("#")) {
          blockLines.push(nextLine);
          j++;
          continue;
        }
        if (nextLine.startsWith(" ") || nextLine.startsWith("\t")) {
          blockLines.push(nextLine);
          j++;
          continue;
        }
        break;
      }
      const nonEmpty = blockLines.filter(l => l.trim() !== "" && !l.trim().startsWith("#"));
      if (nonEmpty.length === 0) {
        value = null;
      } else if (nonEmpty.every(l => /^\s+-\s/.test(l) || /^\s+-$/.test(l))) {
        const listItems: string[] = [];
        let isComplex = false;
        for (const bl of nonEmpty) {
          const itemRaw = bl.replace(/^\s+-\s?/, "").trim();
          if (itemRaw.includes(": ") || itemRaw.startsWith("{") || itemRaw.startsWith("[")) {
            isComplex = true;
            break;
          }
          const parsed = parseScalar(itemRaw);
          if (!parsed.ok) return { split, fields: [], error: parsed.error };
          listItems.push(parsed.value === null ? "" : String(parsed.value));
        }
        value = isComplex ? { complex: true, raw: blockLines.join("\n").trimEnd() } : listItems;
      } else {
        // Check for banned YAML tokens inside nested block lines.
        for (const bl of nonEmpty) {
          const t = bl.trim();
          if (t.startsWith("<<:") || /(?:^|\s)[&*!]\S/.test(t)) {
            return { split, fields: [], error: "YAML anchors, aliases, merge keys, and tags are not allowed in frontmatter." };
          }
        }
        value = { complex: true, raw: blockLines.join("\n").trimEnd() };
      }
      i = j;
    } else if (valuePart.startsWith("[")) {
      const parsed = parseInlineList(valuePart);
      if (!parsed.ok) return { split, fields: [], error: parsed.error };
      value = parsed.value;
      i++;
    } else if (valuePart.startsWith("{")) {
      if (!valuePart.endsWith("}")) {
        return { split, fields: [], error: "Unclosed inline mapping '{' in frontmatter." };
      }
      value = { complex: true, raw: valuePart };
      i++;
    } else if (valuePart === "|" || valuePart === ">" || valuePart === "|-" || valuePart === ">-") {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && (lines[j]!.startsWith(" ") || lines[j]!.startsWith("\t") || lines[j]!.trim() === "")) {
        blockLines.push(lines[j]!);
        j++;
      }
      value = { complex: true, raw: `${valuePart}\n${blockLines.join("\n")}`.trimEnd() };
      i = j;
    } else {
      const parsed = parseScalar(valuePart);
      if (!parsed.ok) return { split, fields: [], error: parsed.error };
      value = parsed.value;
      i++;
    }

    if (seenKeys.has(key)) {
      const existing = fields.find(f => f.key === key);
      if (existing) existing.value = value;
    } else {
      seenKeys.add(key);
      fields.push({ key, value });
    }
  }

  return { split, fields, error: null };
}

function formatYamlKey(key: string): string {
  return SAFE_KEY_RE.test(key) && key !== "true" && key !== "false" && key !== "null" ? key : JSON.stringify(key);
}

function formatYamlString(val: string): string {
  if (
    val !== "" &&
    val.trim() === val &&
    SAFE_BARE_VALUE_RE.test(val) &&
    !/^(?:true|false|null|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/i.test(val)
  ) {
    return val;
  }
  return JSON.stringify(val);
}

/** Serializes structured frontmatter fields back into LF-normalized Markdown display text, preserving `body` verbatim. */
export function serializeWithFrontmatter(
  fields: readonly FrontmatterField[],
  body: string,
  closeDelimiter: "---" | "..." = "---",
): string {
  if (fields.length === 0) {
    return body;
  }
  const out: string[] = ["---"];
  for (const field of fields) {
    const k = formatYamlKey(field.key);
    const v = field.value;
    if (v === null) {
      out.push(`${k}: null`);
    } else if (typeof v === "boolean") {
      out.push(`${k}: ${v ? "true" : "false"}`);
    } else if (typeof v === "number") {
      const safe = Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : 0;
      out.push(`${k}: ${safe}`);
    } else if (typeof v === "string") {
      out.push(`${k}: ${formatYamlString(v)}`);
    } else if (Array.isArray(v)) {
      out.push(`${k}: [${v.map(formatYamlString).join(", ")}]`);
    } else {
      // Preserve complex nested YAML lines verbatim.
      if (v.raw.startsWith("{") || v.raw.startsWith("[") || v.raw.startsWith("|") || v.raw.startsWith(">")) {
        out.push(`${k}: ${v.raw}`);
      } else {
        out.push(`${k}:`);
        out.push(v.raw);
      }
    }
  }
  out.push(closeDelimiter);
  return body === "" ? `${out.join("\n")}\n` : `${out.join("\n")}\n${body}`;
}
