// FL15, UX2, UX3, UX4, UX19: zero-dependency syntax highlighting (JSON & YAML) and collapsible
// read-only tree view with single-pane Edit/Tree switcher `< 43.75em` and split view `>= 43.75em`.
// Every DOM node is created with `createElement` + `textContent` (never `innerHTML`).

export type StructuredLanguage = "json" | "yaml";

interface Token {
  cls: string | null;
  text: string;
}

const MAX_HIGHLIGHT_CHARS = 256 * 1024;
const MAX_TREE_NODES = 1_000;
const MAX_TREE_DEPTH = 16;

const JSON_NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

// ---- JSON tokenizer ----

function tokenizeJson(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      let j = i + 1;
      while (j < n && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) j++;
      out.push({ cls: null, text: text.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      // Look ahead for `:` to distinguish object keys from string values.
      let k = j;
      while (k < n && (text[k] === " " || text[k] === "\t")) k++;
      const cls = text[k] === ":" ? "tok-key" : "tok-str";
      out.push({ cls, text: text.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      out.push({ cls: "tok-punct", text: ch });
      i++;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      JSON_NUM_RE.lastIndex = i;
      const m = JSON_NUM_RE.exec(text);
      if (m) {
        out.push({ cls: "tok-num", text: m[0] });
        i += m[0].length;
        continue;
      }
    }
    if (text.startsWith("true", i) && !isIdentChar(text[i + 4])) {
      out.push({ cls: "tok-bool", text: "true" });
      i += 4;
      continue;
    }
    if (text.startsWith("false", i) && !isIdentChar(text[i + 5])) {
      out.push({ cls: "tok-bool", text: "false" });
      i += 5;
      continue;
    }
    if (text.startsWith("null", i) && !isIdentChar(text[i + 4])) {
      out.push({ cls: "tok-null", text: "null" });
      i += 4;
      continue;
    }
    out.push({ cls: null, text: ch });
    i++;
  }
  return out;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

// ---- YAML tokenizer ----

function tokenizeYamlLine(line: string, out: Token[]): void {
  const lead = /^(\s*)/.exec(line)?.[1] ?? "";
  if (lead.length > 0) out.push({ cls: null, text: lead });
  let rest = line.slice(lead.length);
  if (rest.length === 0) return;

  if (rest.startsWith("#")) {
    out.push({ cls: "tok-comment", text: rest });
    return;
  }

  if (rest === "---" || rest === "...") {
    out.push({ cls: "tok-punct", text: rest });
    return;
  }

  if (rest.startsWith("- ") || rest === "-") {
    out.push({ cls: "tok-punct", text: "-" });
    rest = rest.slice(1);
    const sp = /^(\s+)/.exec(rest)?.[1] ?? "";
    if (sp.length > 0) {
      out.push({ cls: null, text: sp });
      rest = rest.slice(sp.length);
    }
  }

  const colonIdx = findYamlMappingColon(rest);
  if (colonIdx !== -1) {
    out.push({ cls: "tok-key", text: rest.slice(0, colonIdx) });
    out.push({ cls: "tok-punct", text: ":" });
    const after = rest.slice(colonIdx + 1);
    tokenizeYamlValue(after, out);
    return;
  }

  tokenizeYamlValue(rest, out);
}

function findYamlMappingColon(segment: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (i === 0) quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || segment[i - 1] === " " || segment[i - 1] === "\t")) return -1;
    if (ch === ":" && (i + 1 === segment.length || segment[i + 1] === " " || segment[i + 1] === "\t")) {
      return i > 0 ? i : -1;
    }
  }
  return -1;
}

function splitYamlComment(segment: string): [string, string] {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || segment[i - 1] === " " || segment[i - 1] === "\t")) {
      return [segment.slice(0, i), segment.slice(i)];
    }
  }
  return [segment, ""];
}

function tokenizeYamlValue(raw: string, out: Token[]): void {
  const [body, comment] = splitYamlComment(raw);
  const lead = /^(\s*)/.exec(body)?.[1] ?? "";
  const trail = /(\s*)$/.exec(body.slice(lead.length))?.[1] ?? "";
  const trimmed = body.slice(lead.length, body.length - trail.length);

  if (lead.length > 0) out.push({ cls: null, text: lead });
  if (trimmed.length > 0) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
      out.push({ cls: "tok-str", text: trimmed });
    } else if (/^(?:true|false|yes|no)$/i.test(trimmed)) {
      out.push({ cls: "tok-bool", text: trimmed });
    } else if (/^(?:null|~)$/i.test(trimmed)) {
      out.push({ cls: "tok-null", text: trimmed });
    } else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      out.push({ cls: "tok-num", text: trimmed });
    } else if (trimmed === "|" || trimmed === ">" || trimmed === "|-" || trimmed === ">-" || trimmed === "|+" || trimmed === ">+") {
      out.push({ cls: "tok-punct", text: trimmed });
    } else {
      out.push({ cls: "tok-str", text: trimmed });
    }
  }
  if (trail.length > 0) out.push({ cls: null, text: trail });
  if (comment.length > 0) out.push({ cls: "tok-comment", text: comment });
}

function tokenizeYaml(text: string): Token[] {
  const out: Token[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    tokenizeYamlLine(lines[i]!, out);
    if (i + 1 < lines.length) out.push({ cls: null, text: "\n" });
  }
  return out;
}

export function renderHighlight(pre: HTMLElement, text: string, lang: StructuredLanguage): void {
  const doc = pre.ownerDocument;
  pre.textContent = "";
  if (text.length > MAX_HIGHLIGHT_CHARS) {
    pre.textContent = text + "\n";
    return;
  }
  const tokens = lang === "json" ? tokenizeJson(text) : tokenizeYaml(text);
  const frag = doc.createDocumentFragment();
  for (const tok of tokens) {
    if (tok.cls === null) {
      frag.append(doc.createTextNode(tok.text));
    } else {
      const span = doc.createElement("span");
      span.className = tok.cls;
      span.textContent = tok.text;
      frag.append(span);
    }
  }
  // Trailing newline keeps `<pre>` scroll height aligned with `<textarea>`.
  frag.append(doc.createTextNode("\n"));
  pre.append(frag);
}

// ---- Lightweight bounded YAML tree parser (client-side read-only outline) ----

type TreeValue = null | boolean | number | string | TreeValue[] | { [key: string]: TreeValue };

interface ParseBudget {
  nodes: number;
}

function parseYamlScalar(raw: string, depth = 0, budget: ParseBudget = { nodes: 0 }): TreeValue {
  const t = raw.trim();
  if (t === "" || t === "null" || t === "~" || t === "NULL" || t === "Null") return null;
  if (t === "true" || t === "True" || t === "TRUE") return true;
  if (t === "false" || t === "False" || t === "FALSE") return false;
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(t)) {
    const n = Number(t);
    if (Number.isFinite(n)) return Object.is(n, -0) ? 0 : n;
  }
  if ((t.startsWith("[") && t.endsWith("]")) || (t.startsWith("{") && t.endsWith("}"))) {
    if (depth >= MAX_TREE_DEPTH || budget.nodes >= MAX_TREE_NODES) return "…";
    try {
      return JSON.parse(t) as TreeValue;
    } catch {
      return parseSimpleFlow(t, depth + 1, budget);
    }
  }
  return t;
}

function parseSimpleFlow(raw: string, depth: number, budget: ParseBudget): TreeValue {
  if (depth > MAX_TREE_DEPTH || ++budget.nodes > MAX_TREE_NODES) return "…";
  const inner = raw.slice(1, -1).trim();
  if (inner === "") return raw.startsWith("[") ? [] : (Object.create(null) as Record<string, TreeValue>);
  const parts = splitTopLevelCommas(inner);
  if (raw.startsWith("[")) {
    const out: TreeValue[] = [];
    for (const p of parts) {
      if (++budget.nodes > MAX_TREE_NODES) {
        out.push("…");
        break;
      }
      out.push(parseYamlScalar(p, depth + 1, budget));
    }
    return out;
  }
  const obj: Record<string, TreeValue> = Object.create(null) as Record<string, TreeValue>;
  for (const part of parts) {
    if (++budget.nodes > MAX_TREE_NODES) break;
    const c = findYamlMappingColon(part.trim());
    if (c === -1) return raw;
    const k = String(parseYamlScalar(part.trim().slice(0, c), depth + 1, budget));
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    obj[k] = parseYamlScalar(part.trim().slice(c + 1), depth + 1, budget);
  }
  return obj;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

interface YamlLine {
  indent: number;
  content: string;
}

function parseYamlForTree(text: string): { ok: true; value: TreeValue } | { ok: false; error: string } {
  const rawLines = text.split("\n");
  const lines: YamlLine[] = [];
  for (const raw of rawLines) {
    const [noComment] = splitYamlComment(raw);
    if (noComment.trim() === "") continue;
    const indent = /^ */.exec(noComment)?.[0].length ?? 0;
    const content = noComment.slice(indent);
    if (content === "---" || content === "...") continue;
    lines.push({ indent, content });
  }
  if (lines.length === 0) return { ok: true, value: null };

  let idx = 0;
  const budget: ParseBudget = { nodes: 0 };

  function parseBlock(minIndent: number, depth: number): TreeValue {
    if (depth > MAX_TREE_DEPTH || ++budget.nodes > MAX_TREE_NODES) return "…";
    if (idx >= lines.length) return null;
    const first = lines[idx]!;
    if (first.indent < minIndent) return null;
    const baseIndent = first.indent;

    if (first.content === "-" || first.content.startsWith("- ")) {
      const arr: TreeValue[] = [];
      while (idx < lines.length && lines[idx]!.indent === baseIndent) {
        const cur = lines[idx]!;
        if (cur.content !== "-" && !cur.content.startsWith("- ")) break;
        const afterDash = cur.content.slice(1).trim();
        idx++;
        if (afterDash === "") {
          arr.push(parseBlock(baseIndent + 1, depth + 1));
        } else {
          const colon = findYamlMappingColon(afterDash);
          if (colon !== -1) {
            const obj: Record<string, TreeValue> = Object.create(null) as Record<string, TreeValue>;
            const k = String(parseYamlScalar(afterDash.slice(0, colon), depth + 1, budget));
            const vStr = afterDash.slice(colon + 1).trim();
            if (k !== "__proto__" && k !== "constructor" && k !== "prototype") {
              obj[k] = vStr === "" ? parseBlock(baseIndent + 2, depth + 1) : parseYamlScalar(vStr, depth + 1, budget);
            }
            while (idx < lines.length && lines[idx]!.indent > baseIndent) {
              const sub = lines[idx]!;
              const subColon = findYamlMappingColon(sub.content);
              if (subColon === -1) break;
              const sk = String(parseYamlScalar(sub.content.slice(0, subColon), depth + 1, budget));
              const sv = sub.content.slice(subColon + 1).trim();
              idx++;
              if (sk !== "__proto__" && sk !== "constructor" && sk !== "prototype") {
                obj[sk] = sv === "" ? parseBlock(sub.indent + 1, depth + 1) : parseYamlScalar(sv, depth + 1, budget);
              }
            }
            arr.push(obj);
          } else {
            arr.push(parseYamlScalar(afterDash, depth + 1, budget));
          }
        }
        if (++budget.nodes > MAX_TREE_NODES) break;
      }
      return arr;
    }

    const colon0 = findYamlMappingColon(first.content);
    if (colon0 !== -1) {
      const obj: Record<string, TreeValue> = Object.create(null) as Record<string, TreeValue>;
      while (idx < lines.length && lines[idx]!.indent === baseIndent) {
        const cur = lines[idx]!;
        const colon = findYamlMappingColon(cur.content);
        if (colon === -1) break;
        const k = String(parseYamlScalar(cur.content.slice(0, colon), depth + 1, budget));
        const valText = cur.content.slice(colon + 1).trim();
        idx++;
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (valText === "" || valText === "|" || valText === ">" || valText === "|-" || valText === ">-") {
          if (valText.startsWith("|") || valText.startsWith(">")) {
            const scalarLines: string[] = [];
            while (idx < lines.length && lines[idx]!.indent > baseIndent) {
              scalarLines.push(lines[idx]!.content);
              idx++;
            }
            obj[k] = scalarLines.join(valText.startsWith(">") ? " " : "\n");
          } else {
            obj[k] = parseBlock(baseIndent + 1, depth + 1);
          }
        } else {
          obj[k] = parseYamlScalar(valText, depth + 1, budget);
        }
        if (++budget.nodes > MAX_TREE_NODES) break;
      }
      return obj;
    }

    idx++;
    return parseYamlScalar(first.content, depth + 1, budget);
  }

  try {
    return { ok: true, value: parseBlock(0, 0) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not parse YAML." };
  }
}

function parseForTree(text: string, lang: StructuredLanguage): { ok: true; value: TreeValue } | { ok: false; error: string } {
  if (text.trim() === "") return { ok: true, value: null };
  if (lang === "json") {
    try {
      return { ok: true, value: JSON.parse(text) as TreeValue };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid JSON." };
    }
  }
  return parseYamlForTree(text);
}

// ---- Collapsible read-only Tree renderer ----

export function renderTree(host: HTMLElement, text: string, lang: StructuredLanguage): void {
  const doc = host.ownerDocument;
  host.textContent = "";

  const parsed = parseForTree(text, lang);
  if (!parsed.ok) {
    const p = doc.createElement("p");
    p.className = "tree-empty";
    p.textContent = `Tree preview unavailable: ${parsed.error}`;
    host.append(p);
    return;
  }

  if (text.trim() === "") {
    const p = doc.createElement("p");
    p.className = "tree-empty";
    p.textContent = "Empty file.";
    host.append(p);
    return;
  }

  const rootUl = doc.createElement("ul");
  rootUl.className = "tree-list";
  rootUl.setAttribute("role", "tree");
  rootUl.setAttribute("aria-label", `${lang.toUpperCase()} structure tree`);

  let rendered = 0;

  function makeValueSpan(val: TreeValue): HTMLSpanElement {
    const span = doc.createElement("span");
    if (val === null) {
      span.className = "tok-null";
      span.textContent = "null";
    } else if (typeof val === "boolean") {
      span.className = "tok-bool";
      span.textContent = String(val);
    } else if (typeof val === "number") {
      span.className = "tok-num";
      span.textContent = String(val);
    } else if (typeof val === "string") {
      span.className = "tok-str";
      span.textContent = JSON.stringify(val);
    }
    return span;
  }

  function appendNode(parentUl: HTMLUListElement, label: string | null, value: TreeValue, depth: number): void {
    if (++rendered > MAX_TREE_NODES) return;
    const li = doc.createElement("li");
    li.setAttribute("role", "treeitem");

    const isContainer = value !== null && typeof value === "object";
    if (!isContainer || depth >= MAX_TREE_DEPTH) {
      const row = doc.createElement("div");
      row.className = "tree-row";
      const pad = doc.createElement("span");
      pad.className = "tree-leaf-pad";
      pad.setAttribute("aria-hidden", "true");
      row.append(pad);
      if (label !== null) {
        const keyEl = doc.createElement("span");
        keyEl.className = "tok-key";
        keyEl.textContent = label;
        const colonEl = doc.createElement("span");
        colonEl.className = "tok-punct";
        colonEl.textContent = ":";
        row.append(keyEl, colonEl);
      }
      row.append(makeValueSpan(isContainer ? "…" : value));
      li.append(row);
      parentUl.append(li);
      return;
    }

    const isArr = Array.isArray(value);
    const entries: Array<[string, TreeValue]> = isArr
      ? value.map((v, i) => [`[${i}]`, v])
      : Object.entries(value);

    const expandedByDefault = depth < 2;
    li.setAttribute("aria-expanded", expandedByDefault ? "true" : "false");

    const row = doc.createElement("div");
    row.className = "tree-row";

    const toggle = doc.createElement("button");
    toggle.type = "button";
    toggle.className = "tree-toggle";
    toggle.setAttribute("aria-expanded", expandedByDefault ? "true" : "false");
    toggle.setAttribute("aria-label", `${expandedByDefault ? "Collapse" : "Expand"} ${label ?? "root"}`);
    toggle.textContent = expandedByDefault ? "▾" : "▸";

    row.append(toggle);
    if (label !== null) {
      const keyEl = doc.createElement("span");
      keyEl.className = "tok-key";
      keyEl.textContent = label;
      row.append(keyEl);
    }

    const summary = doc.createElement("span");
    summary.className = "tree-summary";
    summary.textContent = isArr
      ? `[${entries.length} ${entries.length === 1 ? "item" : "items"}]`
      : `{${entries.length} ${entries.length === 1 ? "key" : "keys"}}`;
    row.append(summary);

    const childUl = doc.createElement("ul");
    childUl.className = "tree-list";
    childUl.setAttribute("role", "group");
    childUl.hidden = !expandedByDefault;

    for (const [k, v] of entries) {
      if (rendered >= MAX_TREE_NODES) {
        const more = doc.createElement("li");
        const moreRow = doc.createElement("div");
        moreRow.className = "tree-row tree-summary";
        moreRow.textContent = "… more items";
        more.append(moreRow);
        childUl.append(more);
        break;
      }
      appendNode(childUl, k, v, depth + 1);
    }

    toggle.addEventListener("click", () => {
      const next = childUl.hidden;
      childUl.hidden = !next;
      toggle.setAttribute("aria-expanded", next ? "true" : "false");
      toggle.setAttribute("aria-label", `${next ? "Collapse" : "Expand"} ${label ?? "root"}`);
      toggle.textContent = next ? "▾" : "▸";
      li.setAttribute("aria-expanded", next ? "true" : "false");
    });

    li.append(row, childUl);
    parentUl.append(li);
  }

  appendNode(rootUl, null, parsed.value, 0);
  host.append(rootUl);
}

// ---- Structured workspace builder (Edit + Tree responsive layout) ----

export function createStructuredWorkspace(lang: StructuredLanguage) {
  return (opts: {
    workspace: HTMLElement;
    modeTabsHost: HTMLElement;
    onTextChange: (nextDisplay: string) => void;
    onSaveShortcut: () => void;
  }) => {
    const { workspace, modeTabsHost, onTextChange } = opts;
    const doc = workspace.ownerDocument;
    workspace.classList.add("workspace-split");

    // Phone single-pane switcher (`< 43.75em`), hidden via CSS at `>= 43.75em`.
    const tabs = doc.createElement("div");
    tabs.className = "mode-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "View mode");

    const editTabId = `avioos-tab-edit-${lang}`;
    const treeTabId = `avioos-tab-tree-${lang}`;
    const editPaneId = `avioos-pane-edit-${lang}`;
    const treePaneId = `avioos-pane-tree-${lang}`;

    const editTab = doc.createElement("button");
    editTab.type = "button";
    editTab.id = editTabId;
    editTab.className = "mode-tab";
    editTab.dataset.role = "tab-edit";
    editTab.setAttribute("role", "tab");
    editTab.setAttribute("aria-selected", "true");
    editTab.setAttribute("aria-controls", editPaneId);
    editTab.tabIndex = 0;
    editTab.textContent = "Edit";

    const treeTab = doc.createElement("button");
    treeTab.type = "button";
    treeTab.id = treeTabId;
    treeTab.className = "mode-tab";
    treeTab.dataset.role = "tab-tree";
    treeTab.setAttribute("role", "tab");
    treeTab.setAttribute("aria-selected", "false");
    treeTab.setAttribute("aria-controls", treePaneId);
    treeTab.tabIndex = -1;
    treeTab.textContent = "Tree";

    tabs.append(editTab, treeTab);
    modeTabsHost.append(tabs);

    // Edit pane with syntax-highlighted underlay + native accessible textarea
    const editPane = doc.createElement("section");
    editPane.id = editPaneId;
    editPane.className = "pane pane-edit";
    editPane.dataset.role = "pane-edit";
    editPane.setAttribute("role", "tabpanel");
    editPane.setAttribute("aria-labelledby", editTabId);

    const stack = doc.createElement("div");
    stack.className = "editor-stack";

    const pre = doc.createElement("pre");
    pre.className = "editor-highlight";
    pre.setAttribute("aria-hidden", "true");

    const textarea = doc.createElement("textarea");
    textarea.className = "editor-overlay";
    textarea.setAttribute("aria-label", `${lang.toUpperCase()} editor`);
    textarea.spellcheck = false;

    stack.append(pre, textarea);
    editPane.append(stack);

    // Collapsible read-only tree pane
    const treePane = doc.createElement("section");
    treePane.id = treePaneId;
    treePane.className = "pane pane-tree tree-pane pane-inactive";
    treePane.dataset.role = "pane-tree";
    treePane.setAttribute("role", "tabpanel");
    treePane.setAttribute("aria-labelledby", treeTabId);

    workspace.append(editPane, treePane);

    function setMode(mode: "edit" | "tree"): void {
      const isEdit = mode === "edit";
      editTab.setAttribute("aria-selected", isEdit ? "true" : "false");
      treeTab.setAttribute("aria-selected", isEdit ? "false" : "true");
      editTab.tabIndex = isEdit ? 0 : -1;
      treeTab.tabIndex = isEdit ? -1 : 0;
      editPane.classList.toggle("pane-inactive", !isEdit);
      treePane.classList.toggle("pane-inactive", isEdit);
    }

    editTab.addEventListener("click", () => setMode("edit"));
    treeTab.addEventListener("click", () => setMode("tree"));
    tabs.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const nextMode =
          event.key === "Home"
            ? "edit"
            : event.key === "End"
              ? "tree"
              : editTab.getAttribute("aria-selected") === "true"
                ? "tree"
                : "edit";
        setMode(nextMode);
        (nextMode === "edit" ? editTab : treeTab).focus();
      }
    });

    textarea.addEventListener("scroll", () => {
      pre.scrollTop = textarea.scrollTop;
      pre.scrollLeft = textarea.scrollLeft;
    });

    function refresh(text: string): void {
      renderHighlight(pre, text, lang);
      renderTree(treePane, text, lang);
    }

    textarea.addEventListener("input", () => {
      const value = textarea.value;
      refresh(value);
      onTextChange(value);
    });

    return {
      setText(display: string) {
        textarea.value = display;
        refresh(display);
      },
      getText() {
        return textarea.value;
      },
      setReadOnly(ro: boolean) {
        textarea.readOnly = ro;
      },
      focus() {
        textarea.focus();
      },
    };
  };
}
