// FL7, FL8, FL18: verified Bun 1.5.0 fail-closed YAML/JSON pre-scanner and iterative
// post-parse sanitizer. Prevents pre-walk Bun.YAML OOM bombs (anchors `&`, aliases `*`,
// merge keys `<<` including quoted/escaped/block-scalar forms, complex aliased keys,
// custom tags `!`, multi-doc streams, and deep flow/block nesting RangeErrors), rejects
// cyclic objects, non-finite numbers, and dangerous prototype keys, and normalizes `-0` -> `0`.

import type { Json, JsonObject } from "../../../contract/model";

export const FRONTMATTER_MAX_BYTES = 64 * 1024;
export const FRONTMATTER_MAX_DEPTH = 16;
export const FRONTMATTER_MAX_NODES = 1_000;

export const YAML_PARSE_MAX_BYTES = 256 * 1024;
export const STRUCTURED_MAX_DEPTH = 32;
export const STRUCTURED_MAX_NODES = 10_000;

export const FILE_ERROR_MAX_CHARS = 256;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Plain-text error sanitizer: single line, no stack trace, <= 256 chars. */
export function safeParseError(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0] ?? message;
  const collapsed = firstLine.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "Invalid syntax";
  if (collapsed.length <= FILE_ERROR_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, FILE_ERROR_MAX_CHARS - 1).trimEnd()}…`;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && typeof error.message === "string" && error.message.trim() !== "") {
    return safeParseError(error.message);
  }
  return safeParseError(String(error));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export interface SanitizeOptions {
  maxDepth: number;
  maxNodes: number;
  requireObjectRoot: boolean;
  maxJsonBytes?: number;
}

export type ParseResult<T = Json> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Iterative (non-recursive) post-parse sanitizer for JSON and YAML values.
 * Enforces object-root requirement (when requested), ancestor-set cycle detection,
 * depth <= maxDepth, total visited nodes <= maxNodes, finite JSON numbers only
 * (normalizing JS `-0` -> `0` so R14 never rejects `-0`), zero dangerous keys
 * (`__proto__`, `constructor`, `prototype`), and optional serialized JSON byte cap.
 */
export function sanitizeParsedValue(raw: unknown, opts: SanitizeOptions): ParseResult<Json> {
  if (raw === undefined) {
    if (opts.requireObjectRoot) return { ok: false, error: "Frontmatter must be a YAML mapping" };
    return { ok: true, value: null };
  }
  if (opts.requireObjectRoot && !isPlainObject(raw)) {
    return { ok: false, error: "Frontmatter must be a YAML mapping" };
  }

  let nodes = 0;
  const ancestors = new Set<object>();

  const checkPrimitive = (val: unknown): ParseResult<Json> => {
    if (val === null || typeof val === "boolean" || typeof val === "string") {
      if (typeof val === "string" && !val.isWellFormed()) {
        return { ok: false, error: "Text contains an unpaired UTF-16 surrogate" };
      }
      return { ok: true, value: val };
    }
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return { ok: false, error: "Non-finite numbers are not allowed" };
      return { ok: true, value: Object.is(val, -0) ? 0 : val };
    }
    return { ok: false, error: "Unsupported value type" };
  };

  if (typeof raw !== "object" || raw === null) {
    const prim = checkPrimitive(raw);
    if (!prim.ok) return prim;
    if (opts.maxJsonBytes !== undefined && Buffer.byteLength(JSON.stringify(prim.value), "utf8") > opts.maxJsonBytes) {
      return { ok: false, error: `Parsed value exceeds ${opts.maxJsonBytes} bytes` };
    }
    return prim;
  }

  type Frame =
    | { kind: "array"; src: unknown[]; dst: Json[]; index: number; depth: number }
    | { kind: "object"; src: Record<string, unknown>; dst: JsonObject; keys: string[]; index: number; depth: number };

  const makeContainer = (val: unknown, depth: number): { ok: true; container: Json[] | JsonObject; frame: Frame } | { ok: false; error: string } => {
    if (depth > opts.maxDepth) {
      return { ok: false, error: `Nesting exceeds maximum depth of ${opts.maxDepth}` };
    }
    if (Array.isArray(val)) {
      if (ancestors.has(val)) return { ok: false, error: "Cyclic structure is not allowed" };
      ancestors.add(val);
      const dst: Json[] = [];
      return { ok: true, container: dst, frame: { kind: "array", src: val, dst, index: 0, depth } };
    }
    if (isPlainObject(val)) {
      if (ancestors.has(val)) return { ok: false, error: "Cyclic structure is not allowed" };
      const keys = Object.getOwnPropertyNames(val);
      for (const key of keys) {
        if (DANGEROUS_KEYS.has(key)) return { ok: false, error: `Forbidden key "${key}"` };
        if (!key.isWellFormed()) return { ok: false, error: "Key contains an unpaired UTF-16 surrogate" };
      }
      ancestors.add(val);
      const dst: JsonObject = {};
      return { ok: true, container: dst, frame: { kind: "object", src: val, dst, keys, index: 0, depth } };
    }
    return { ok: false, error: "Unsupported value type" };
  };

  nodes = 1;
  const rootInit = makeContainer(raw, 0);
  if (!rootInit.ok) return rootInit;
  const rootResult: Json = rootInit.container;
  const stack: Frame[] = [rootInit.frame];

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.kind === "array") {
      if (top.index >= top.src.length) {
        ancestors.delete(top.src);
        stack.pop();
        continue;
      }
      const child = top.src[top.index++];
      nodes += 1;
      if (nodes > opts.maxNodes) return { ok: false, error: `Structure exceeds maximum of ${opts.maxNodes} nodes` };
      if (child === undefined) {
        top.dst.push(null);
      } else if (typeof child !== "object" || child === null) {
        const prim = checkPrimitive(child);
        if (!prim.ok) return prim;
        top.dst.push(prim.value);
      } else {
        const next = makeContainer(child, top.depth + 1);
        if (!next.ok) return next;
        top.dst.push(next.container);
        stack.push(next.frame);
      }
    } else {
      if (top.index >= top.keys.length) {
        ancestors.delete(top.src);
        stack.pop();
        continue;
      }
      const key = top.keys[top.index++]!;
      const child = top.src[key];
      nodes += 1;
      if (nodes > opts.maxNodes) return { ok: false, error: `Structure exceeds maximum of ${opts.maxNodes} nodes` };
      if (child === undefined) {
        Object.defineProperty(top.dst, key, { value: null, enumerable: true, writable: true, configurable: true });
      } else if (typeof child !== "object" || child === null) {
        const prim = checkPrimitive(child);
        if (!prim.ok) return prim;
        Object.defineProperty(top.dst, key, { value: prim.value, enumerable: true, writable: true, configurable: true });
      } else {
        const next = makeContainer(child, top.depth + 1);
        if (!next.ok) return next;
        Object.defineProperty(top.dst, key, { value: next.container, enumerable: true, writable: true, configurable: true });
        stack.push(next.frame);
      }
    }
  }

  if (opts.maxJsonBytes !== undefined) {
    const jsonBytes = Buffer.byteLength(JSON.stringify(rootResult), "utf8");
    if (jsonBytes > opts.maxJsonBytes) {
      return { ok: false, error: `Parsed value exceeds ${opts.maxJsonBytes} bytes` };
    }
  }
  return { ok: true, value: rootResult };
}

/**
 * Decodes a YAML double-quoted escape starting at `pos` (pointing at `\`) into up to one string
 * piece and the next character index. Only needs accurate decoding for short keys like `<<`.
 */
function decodeYamlEscape(line: string, pos: number): { ch: string; next: number } {
  const esc = line[pos + 1];
  if (esc === undefined) return { ch: "", next: pos + 1 };
  switch (esc) {
    case "\\":
      return { ch: "\\", next: pos + 2 };
    case '"':
      return { ch: '"', next: pos + 2 };
    case "/":
      return { ch: "/", next: pos + 2 };
    case "n":
      return { ch: "\n", next: pos + 2 };
    case "r":
      return { ch: "\r", next: pos + 2 };
    case "t":
      return { ch: "\t", next: pos + 2 };
    case "0":
      return { ch: "\0", next: pos + 2 };
    case "x": {
      const hex = line.slice(pos + 2, pos + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) return { ch: String.fromCodePoint(parseInt(hex, 16)), next: pos + 4 };
      return { ch: esc, next: pos + 2 };
    }
    case "u": {
      const hex = line.slice(pos + 2, pos + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { ch: String.fromCodePoint(parseInt(hex, 16)), next: pos + 6 };
      return { ch: esc, next: pos + 2 };
    }
    case "U": {
      const hex = line.slice(pos + 2, pos + 10);
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: pos + 10 };
      }
      return { ch: esc, next: pos + 2 };
    }
    default:
      return { ch: esc, next: pos + 2 };
  }
}

const isSpaceOrEnd = (ch: string | undefined): boolean => ch === undefined || ch === " " || ch === "\t";
const isFlowEnd = (ch: string | undefined): boolean => ch === undefined || ch === " " || ch === "\t" || ch === "," || ch === "]" || ch === "}";

/**
 * Lexical-aware YAML pre-scanner (FL7, FL8, FL18) blocking every verified Bun 1.5.0 pre-walk
 * parser OOM and stack-overflow vector BEFORE `Bun.YAML.parse` is called:
 * - multi-document markers (`---`, `...`)
 * - YAML anchors (`&`), aliases (`*`), custom tags (`!`) at node-start positions
 * - merge keys (`<<`), including unquoted, single-quoted, double-quoted/escaped (`"\u003c\u003c"`),
 *   and block-scalar (`? |-\n  <<`) keys
 * - flow-bracket (`[`/`{`) and block-structure (`- `, `? `, `: `, indentation) nesting > `maxDepth`
 * while allowing benign strings (`title: "R&D! *draft*"`, `title: Research & Development`,
 * `url: https://example.com?a=1&b=2`, `op: "<<"`) and comments (`# ...`).
 */
export function preScanYaml(input: string, maxDepth: number): string | null {
  // YAML 1.2 §5.4 and Bun 1.5.0 treat standalone `\r` (CR) as a line break alongside `\r\n` and `\n`.
  const lines = input.split(/\r\n|\r|\n/);
  let flowDepth = 0;
  const indentStack: number[] = [];

  // Multiline quoted-scalar state (tracks whether the scalar is at key position and decodes up to 8 chars for `<<`).
  let quoteMode: null | '"' | "'" = null;
  let quoteAtKeyPos = false;
  let quoteBuf = "";
  let quoteOverflow = false;
  let quoteEscapedNewline = false;
  let pendingMergeKey = false;

  // Block-scalar state (`|` / `>`). Always tracks short content so any multiline `?` + block-scalar `<<`
  // followed by `:` is caught fail-closed even when `?` appeared on an earlier line.
  let blockScalar: {
    parentIndent: number;
    contentIndent: number | null;
    explicitKey: boolean;
    contentBuf: string;
    contentOverflow: boolean;
  } | null = null;

  const appendQuote = (s: string) => {
    if (quoteOverflow) return;
    quoteBuf += s;
    if (quoteBuf.length > 8) quoteOverflow = true;
  };

  const finishBlockScalar = (): string | null => {
    if (blockScalar === null) return null;
    const finished = blockScalar;
    blockScalar = null;
    if (!finished.contentOverflow && finished.contentBuf.trim() === "<<") {
      if (finished.explicitKey) return "YAML merge keys are not supported";
      pendingMergeKey = true;
    }
    return null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx]!;

    // Continue an active block scalar.
    if (blockScalar !== null) {
      let sp = 0;
      while (sp < rawLine.length && rawLine[sp] === " ") sp++;
      if (sp === rawLine.length) {
        if (!blockScalar.contentOverflow) blockScalar.contentBuf += "\n";
        continue;
      }
      if (blockScalar.contentIndent === null) {
        if (sp <= blockScalar.parentIndent) {
          const err = finishBlockScalar();
          if (err !== null) return err;
          // Fall through to scan this line normally.
        } else {
          blockScalar.contentIndent = sp;
          if (!blockScalar.contentOverflow) {
            blockScalar.contentBuf += rawLine.slice(sp);
            if (blockScalar.contentBuf.length > 16) blockScalar.contentOverflow = true;
          }
          continue;
        }
      } else if (sp < blockScalar.contentIndent) {
        const err = finishBlockScalar();
        if (err !== null) return err;
        // Fall through to scan this line normally.
      } else {
        if (!blockScalar.contentOverflow) {
          blockScalar.contentBuf += `\n${rawLine.slice(blockScalar.contentIndent)}`;
          if (blockScalar.contentBuf.length > 16) blockScalar.contentOverflow = true;
        }
        continue;
      }
    }

    // Multi-document markers at column 0 outside quotes and block scalars.
    if (quoteMode === null && flowDepth === 0) {
      if (rawLine === "---" || /^---[ \t]/.test(rawLine) || rawLine === "..." || /^\.\.\.[ \t]/.test(rawLine)) {
        return "Multi-document YAML is not supported";
      }
    }

    let i = 0;
    let indent = 0;
    if (quoteMode !== null && quoteEscapedNewline) {
      while (i < rawLine.length && (rawLine[i] === " " || rawLine[i] === "\t")) i++;
      quoteEscapedNewline = false;
    } else if (quoteMode === null) {
      while (i < rawLine.length && rawLine[i] === " ") i++;
      indent = i;
      if (i === rawLine.length || rawLine[i] === "#") continue;
      if (flowDepth === 0) {
        while (indentStack.length > 0 && indentStack[indentStack.length - 1]! > indent) {
          indentStack.pop();
        }
        if (indentStack.length === 0 || indentStack[indentStack.length - 1]! < indent) {
          indentStack.push(indent);
        }
        if (indentStack.length > maxDepth) {
          return `YAML nesting exceeds maximum depth of ${maxDepth}`;
        }
      }
    }

    let inlineBlockDepth = 0;
    let blockParentCol = indent;
    let nodeStartCol = indent;
    let atNodeStart = quoteMode === null;
    let atKeyPosition = quoteMode === null;
    let sawExplicitKey = false;
    let prevWasSpace = true;

    while (i < rawLine.length) {
      // Continue inside a quoted scalar.
      if (quoteMode === '"') {
        const ch = rawLine[i]!;
        if (ch === "\\") {
          if (i + 1 >= rawLine.length) {
            quoteEscapedNewline = true;
            i++;
            continue;
          }
          const dec = decodeYamlEscape(rawLine, i);
          appendQuote(dec.ch);
          i = dec.next;
          continue;
        }
        if (ch === '"') {
          quoteMode = null;
          i++;
          if (quoteAtKeyPos && !quoteOverflow && quoteBuf === "<<") {
            pendingMergeKey = true;
          }
          atNodeStart = false;
          prevWasSpace = false;
          continue;
        }
        appendQuote(ch);
        i++;
        continue;
      }
      if (quoteMode === "'") {
        const ch = rawLine[i]!;
        if (ch === "'") {
          if (rawLine[i + 1] === "'") {
            appendQuote("'");
            i += 2;
            continue;
          }
          quoteMode = null;
          i++;
          if (quoteAtKeyPos && !quoteOverflow && quoteBuf === "<<") {
            pendingMergeKey = true;
          }
          atNodeStart = false;
          prevWasSpace = false;
          continue;
        }
        appendQuote(ch);
        i++;
        continue;
      }

      const ch = rawLine[i]!;
      if (ch === " " || ch === "\t") {
        prevWasSpace = true;
        i++;
        continue;
      }
      if (ch === "#" && prevWasSpace) {
        break;
      }

      // If a prior quoted, unquoted, or block-scalar token resolved to `<<` at key position, check if `:` follows.
      if (pendingMergeKey) {
        if (ch === ":" && (flowDepth > 0 || isSpaceOrEnd(rawLine[i + 1]))) {
          return "YAML merge keys are not supported";
        }
        pendingMergeKey = false;
      }

      // Opening quoted scalar.
      if (ch === '"' || ch === "'") {
        if (atNodeStart) {
          if (flowDepth === 0) nodeStartCol = i;
          quoteMode = ch;
          quoteAtKeyPos = atKeyPosition || sawExplicitKey;
          quoteBuf = "";
          quoteOverflow = false;
          i++;
          continue;
        }
        atNodeStart = false;
        prevWasSpace = false;
        i++;
        continue;
      }

      // Flow containers. Both `{` and `[` can start a key (YAML 1.2 §7.4.1 single-pair flow mappings in sequences).
      if (ch === "[" || ch === "{") {
        if (flowDepth === 0 && atNodeStart) nodeStartCol = i;
        flowDepth += 1;
        if (indentStack.length + inlineBlockDepth + flowDepth > maxDepth) {
          return `YAML nesting exceeds maximum depth of ${maxDepth}`;
        }
        atNodeStart = true;
        atKeyPosition = true;
        sawExplicitKey = false;
        prevWasSpace = true;
        i++;
        continue;
      }
      if (ch === "]" || ch === "}") {
        flowDepth = Math.max(0, flowDepth - 1);
        atNodeStart = false;
        atKeyPosition = false;
        prevWasSpace = false;
        i++;
        continue;
      }
      if (ch === "," && flowDepth > 0) {
        atNodeStart = true;
        atKeyPosition = true;
        sawExplicitKey = false;
        prevWasSpace = true;
        i++;
        continue;
      }

      // Block sequence (`- `) and explicit key (`? `) indicators at node start.
      if (flowDepth === 0 && atNodeStart && (ch === "-" || ch === "?") && isSpaceOrEnd(rawLine[i + 1])) {
        inlineBlockDepth += 1;
        blockParentCol = i;
        if (indentStack.length + inlineBlockDepth > maxDepth) {
          return `YAML nesting exceeds maximum depth of ${maxDepth}`;
        }
        if (ch === "?") sawExplicitKey = true;
        atNodeStart = true;
        atKeyPosition = true;
        prevWasSpace = true;
        i++;
        continue;
      }

      // Explicit key `?` inside flow collections (e.g. `{? *a : 1}`).
      if (flowDepth > 0 && atNodeStart && ch === "?" && isFlowEnd(rawLine[i + 1])) {
        sawExplicitKey = true;
        atNodeStart = true;
        atKeyPosition = true;
        prevWasSpace = true;
        i++;
        continue;
      }

      // Block scalar header (`|` or `>`) at node start in block context.
      if (flowDepth === 0 && atNodeStart && (ch === "|" || ch === ">")) {
        const rest = rawLine.slice(i);
        const headerMatch = /^[|>](?:([+-])?([1-9])?|([1-9])?([+-])?)(?:[ \t]*(?:#.*)?)?$/.exec(rest);
        if (headerMatch !== null) {
          const digitStr = headerMatch[2] ?? headerMatch[3];
          const explicitIndent = digitStr !== undefined ? blockParentCol + Number(digitStr) : null;
          blockScalar = {
            parentIndent: blockParentCol,
            contentIndent: explicitIndent,
            explicitKey: sawExplicitKey,
            contentBuf: "",
            contentOverflow: false,
          };
          break;
        }
      }

      // Banned YAML features at node-start positions: anchors `&`, aliases `*`, tags `!`.
      if (atNodeStart && ch === "&" && !isFlowEnd(rawLine[i + 1])) {
        return "YAML anchors are not supported";
      }
      if (atNodeStart && ch === "*" && !isFlowEnd(rawLine[i + 1])) {
        return "YAML aliases are not supported";
      }
      if (atNodeStart && ch === "!") {
        return "YAML tags are not supported";
      }

      // Unquoted merge key `<<` at key position.
      if (atNodeStart && (atKeyPosition || sawExplicitKey) && ch === "<" && rawLine[i + 1] === "<") {
        let j = i + 2;
        while (j < rawLine.length && (rawLine[j] === " " || rawLine[j] === "\t")) j++;
        const atCommentOrEnd = j === rawLine.length || (j > i + 2 && rawLine[j] === "#");
        if (
          (rawLine[j] === ":" && (flowDepth > 0 || isSpaceOrEnd(rawLine[j + 1]))) ||
          (sawExplicitKey && atCommentOrEnd)
        ) {
          return "YAML merge keys are not supported";
        }
        if (atCommentOrEnd) {
          pendingMergeKey = true;
          break;
        }
      }

      // Mapping value separator `:`.
      if (ch === ":" && (flowDepth > 0 || isSpaceOrEnd(rawLine[i + 1]))) {
        if (flowDepth === 0) {
          if (atNodeStart) {
            inlineBlockDepth += 1;
            blockParentCol = i;
            if (indentStack.length + inlineBlockDepth > maxDepth) {
              return `YAML nesting exceeds maximum depth of ${maxDepth}`;
            }
          } else {
            blockParentCol = nodeStartCol;
          }
        }
        atNodeStart = true;
        atKeyPosition = false;
        sawExplicitKey = false;
        prevWasSpace = true;
        i++;
        continue;
      }

      if (flowDepth === 0 && atNodeStart) nodeStartCol = i;
      atNodeStart = false;
      prevWasSpace = false;
      i++;
    }
  }

  const tailErr = finishBlockScalar();
  if (tailErr !== null) return tailErr;
  return null;
}

/**
 * FL7: parses optional YAML frontmatter from `doc.text` (never mutating `doc.text`).
 * Frontmatter is detected only when line 1 (after optional UTF-8 BOM stripped for parsing only)
 * is `---` followed by `\n` or `\r\n`, and a subsequent line is `---` or `...` (at EOF or
 * followed by `\n`/`\r\n`).
 */
export function parseMarkdownFrontmatter(text: string): { fields: JsonObject | null; frontmatter_error: string | null } {
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let openLen = 0;
  if (src.startsWith("---\n")) openLen = 4;
  else if (src.startsWith("---\r\n")) openLen = 5;
  else return { fields: null, frontmatter_error: null };

  // Find the first closing `---` or `...` line.
  let pos = openLen;
  let closeStart = -1;
  while (pos <= src.length) {
    const nl = src.indexOf("\n", pos);
    const lineEnd = nl === -1 ? src.length : nl;
    const rawLine = lineEnd > pos && src[lineEnd - 1] === "\r" ? src.slice(pos, lineEnd - 1) : src.slice(pos, lineEnd);
    if (rawLine === "---" || rawLine === "...") {
      closeStart = pos;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (closeStart === -1) return { fields: null, frontmatter_error: null };

  const block = src.slice(openLen, closeStart);
  if (Buffer.byteLength(block, "utf8") > FRONTMATTER_MAX_BYTES) {
    return { fields: null, frontmatter_error: "Frontmatter exceeds 64 KiB limit" };
  }

  const preErr = preScanYaml(block, FRONTMATTER_MAX_DEPTH);
  if (preErr !== null) return { fields: null, frontmatter_error: safeParseError(preErr) };

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(block);
  } catch (error) {
    return { fields: null, frontmatter_error: errorMessageOf(error) };
  }

  const sanitized = sanitizeParsedValue(parsed, {
    maxDepth: FRONTMATTER_MAX_DEPTH,
    maxNodes: FRONTMATTER_MAX_NODES,
    requireObjectRoot: true,
    maxJsonBytes: FRONTMATTER_MAX_BYTES,
  });
  if (!sanitized.ok) return { fields: null, frontmatter_error: safeParseError(sanitized.error) };
  return { fields: sanitized.value as JsonObject, frontmatter_error: null };
}

/**
 * FL8: bounded JSON parsing for `atom.file.json`. Rejects a leading UTF-8 BOM per RFC 8259 §8.1
 * as a `parse_error` while keeping `doc.text` verbatim.
 */
export function parseJsonFile(text: string): ParseResult<Json> {
  if (text.startsWith("\uFEFF")) {
    return { ok: false, error: "JSON must not start with a UTF-8 BOM" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: errorMessageOf(error) };
  }
  const sanitized = sanitizeParsedValue(parsed, {
    maxDepth: STRUCTURED_MAX_DEPTH,
    maxNodes: STRUCTURED_MAX_NODES,
    requireObjectRoot: false,
  });
  if (!sanitized.ok) return { ok: false, error: safeParseError(sanitized.error) };
  return sanitized;
}

/**
 * FL8: bounded YAML parsing for `atom.file.yaml` (`<= 256 KiB` UTF-8, optional leading BOM stripped
 * only for parsing, anchors/aliases/merge/tags/multi-doc rejected fail-closed, depth <= 32, nodes <= 10,000).
 */
export function parseYamlFile(text: string): ParseResult<Json> {
  if (Buffer.byteLength(text, "utf8") > YAML_PARSE_MAX_BYTES) {
    return { ok: false, error: "Automatic YAML parsing skipped: file exceeds 256 KiB" };
  }
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const preErr = preScanYaml(src, STRUCTURED_MAX_DEPTH);
  if (preErr !== null) return { ok: false, error: safeParseError(preErr) };

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(src);
  } catch (error) {
    return { ok: false, error: errorMessageOf(error) };
  }
  const sanitized = sanitizeParsedValue(parsed, {
    maxDepth: STRUCTURED_MAX_DEPTH,
    maxNodes: STRUCTURED_MAX_NODES,
    requireObjectRoot: false,
  });
  if (!sanitized.ok) return { ok: false, error: safeParseError(sanitized.error) };
  return sanitized;
}
