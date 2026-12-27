// FL13, FL15, FL16, #297: lightweight I/O client and byte-exact text format helpers for `@avioos/editor`.
// Imported by the tiny entry bundle (`index.ts`) — zero CodeMirror, zero Markdown parser dependencies.

export type EditorFileKind = "markdown" | "json" | "yaml" | "text";

export interface EditorRunProps {
  atom: { id: string; type: string };
  mode?: "read" | "edit";
  /** UX12, SH11: optional initial caret placement (`"end"` when resuming a draft from Home Carry on). */
  initialCaret?: "end";
  /** FL19, SH11: optional host-controlled display preferences (built-in editor read mode only). */
  show?: { properties?: boolean };
  /** UX6, FL19: whether the signed-in viewer may edit this atom (shows edit guidance on property errors). */
  canEdit?: boolean;
  token: string;
  api: string;
}

export interface AtomRecord {
  id: string;
  name: string;
  type: string;
  revision: number;
  doc: Record<string, unknown>;
  config: Record<string, unknown> | null;
}

export interface DraftRecord {
  atom_id: string;
  app: string;
  revision: number;
  base: string | null;
  text: string;
  at: string;
}

export type LineEndingKind = "lf" | "crlf" | "mixed" | "none";

export interface TextFormat {
  hasBom: boolean;
  lineEnding: "\r\n" | "\n";
  lineEndings?: LineEndingKind;
}

export interface ParsedLoadedText {
  format: TextFormat;
  display: string;
  originalRaw: string;
}

const DERIVED_KEYS = new Set(["size", "sha256", "parse_error", "fields", "frontmatter_error"]);

/** Maps an atom type string to one of the four built-in editor kinds. */
export function fileKindForType(type: string): EditorFileKind {
  if (type === "atom.file.markdown") return "markdown";
  if (type === "atom.file.json") return "json";
  if (type === "atom.file.yaml") return "yaml";
  return "text";
}

/** Exact UTF-8 byte length of a JS string in browsers without Node `Buffer`. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Pure inspection of UTF-8 BOM and LF / CRLF / mixed line endings shared by editor and Info. */
export function inspectTextFormat(raw: string): { hasBom: boolean; lineEndings: LineEndingKind; lineEnding: "\r\n" | "\n" } {
  const hasBom = raw.startsWith("\uFEFF");
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const hasCrlf = withoutBom.includes("\r\n");
  const withoutCrlf = hasCrlf ? withoutBom.replace(/\r\n/g, "") : withoutBom;
  const hasLf = withoutCrlf.includes("\n");
  const lineEndings: LineEndingKind = hasCrlf && hasLf ? "mixed" : hasCrlf ? "crlf" : hasLf ? "lf" : "none";
  const lineEnding: "\r\n" | "\n" = hasCrlf ? "\r\n" : "\n";
  return { hasBom, lineEndings, lineEnding };
}

/** Detects leading UTF-8 BOM and CRLF/LF/mixed line endings while producing canonical LF text. */
export function detectTextFormat(raw: string): ParsedLoadedText {
  const { hasBom, lineEnding, lineEndings } = inspectTextFormat(raw);
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const display = withoutBom.replace(/\r\n/g, "\n");
  return { format: { hasBom, lineEnding, lineEndings }, display, originalRaw: raw };
}

/** Restores original BOM and line endings byte-exact unless the user explicitly changed them. */
export function restoreWireText(
  display: string,
  format: TextFormat,
  loaded: ParsedLoadedText,
): string {
  if (
    display === loaded.display &&
    format.hasBom === loaded.format.hasBom &&
    format.lineEnding === loaded.format.lineEnding
  ) {
    return loaded.originalRaw;
  }
  const normalized = format.lineEnding === "\r\n" ? display.replace(/\n/g, "\r\n") : display;
  return format.hasBom ? `\uFEFF${normalized}` : normalized;
}

/** Preserves all non-text `doc` fields while updating `text` and letting the server recompute derived fields. */
export function buildPatchedDoc(baseDoc: Record<string, unknown>, wireText: string): Record<string, unknown> {
  const next: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(baseDoc)) {
    if (DERIVED_KEYS.has(k) || k === "__proto__" || k === "constructor" || k === "prototype") continue;
    next[k] = v;
  }
  next.text = wireText;
  return next;
}

export type SaveOutcome =
  | { kind: "ok"; atom: AtomRecord }
  | { kind: "conflict" }
  | { kind: "schema_invalid"; path?: string; rule?: string }
  | { kind: "too_large" }
  | { kind: "denied" }
  | { kind: "error"; message: string };

export type DraftSaveOutcome =
  | { kind: "ok"; at: string }
  | { kind: "full"; in_bin: number; unreadable: number }
  | { kind: "too_large" }
  | { kind: "denied" }
  | { kind: "error"; status: number };

export interface EditorClient {
  fetchAtom(): Promise<AtomRecord>;
  checkCanEdit(): Promise<boolean>;
  save(baseDoc: Record<string, unknown>, wireText: string, revision: number): Promise<SaveOutcome>;
  getDraft(): Promise<DraftRecord | null>;
  putDraft(
    payload: { text: string; revision: number; base: string | null },
    opts?: { keepalive?: boolean },
  ): Promise<DraftSaveOutcome>;
  deleteDraft(opts?: { keepalive?: boolean }): Promise<boolean>;
}

export function createEditorClient(props: EditorRunProps): EditorClient {
  const baseUrl = props.api.replace(/\/$/, "");
  const atomUrl = `${baseUrl}/api/v1/atoms/${encodeURIComponent(props.atom.id)}`;
  const draftUrl = `${atomUrl}/draft`;
  const authHeader = { Authorization: `Bearer ${props.token}` };

  async function fetchAtom(): Promise<AtomRecord> {
    const res = await fetch(atomUrl, { headers: authHeader });
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error("Your session expired. Close and reopen this file.");
      }
      if (res.status === 403) {
        throw new Error("You don't have permission to open this file.");
      }
      throw new Error(res.status === 404 ? "This file is no longer available." : "Could not load this file. Try again.");
    }
    return (await res.json()) as AtomRecord;
  }

  async function checkCanEdit(): Promise<boolean> {
    const res = await fetch(`${atomUrl}/can/atom.edit`, { headers: authHeader }).catch(() => null);
    if (res === null || !res.ok) return false;
    const body = (await res.json().catch(() => null)) as { held?: unknown } | null;
    return body?.held === true;
  }

  async function save(baseDoc: Record<string, unknown>, wireText: string, revision: number): Promise<SaveOutcome> {
    const doc = buildPatchedDoc(baseDoc, wireText);
    const res = await fetch(atomUrl, {
      method: "PATCH",
      headers: {
        ...authHeader,
        "Content-Type": "application/json",
        "If-Match": `"${revision}"`,
      },
      body: JSON.stringify({ doc }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && body !== null) {
      return { kind: "ok", atom: body as unknown as AtomRecord };
    }
    const errCode = typeof body?.error === "string" ? body.error : "";
    if (res.status === 412 || errCode === "atom.changed") {
      return { kind: "conflict" };
    }
    if (res.status === 413 || errCode === "file.too_large" || errCode === "atom.too_large") {
      return { kind: "too_large" };
    }
    if (errCode === "file.schema_invalid") {
      const path = typeof body?.path === "string" ? body.path : undefined;
      const rule = typeof body?.rule === "string" ? body.rule : undefined;
      return { kind: "schema_invalid", path, rule };
    }
    if (res.status === 401) {
      return { kind: "error", message: "Your session expired. Close and reopen this file." };
    }
    if (res.status === 403 || errCode === "permission.denied") {
      return { kind: "denied" };
    }
    return { kind: "error", message: "Could not save your changes. Try again." };
  }

  async function getDraft(): Promise<DraftRecord | null> {
    let res: Response;
    try {
      res = await fetch(draftUrl, { headers: authHeader });
    } catch {
      throw new Error("Could not load your draft. Try again.");
    }
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error("Your session expired. Close and reopen this file.");
      }
      throw new Error("Could not load your draft. Try again.");
    }
    const body = (await res.json().catch(() => null)) as { draft?: unknown } | null;
    if (body === null || typeof body !== "object" || !("draft" in body)) {
      throw new Error("Could not load your draft. Try again.");
    }
    if (body.draft === null) return null;
    const d = body.draft as Partial<DraftRecord>;
    if (typeof d !== "object" || d === null || typeof d.text !== "string" || typeof d.revision !== "number") {
      throw new Error("Could not load your draft. Try again.");
    }
    return d as DraftRecord;
  }

  async function putDraft(
    payload: { text: string; revision: number; base: string | null },
    opts?: { keepalive?: boolean },
  ): Promise<DraftSaveOutcome> {
    try {
      const res = await fetch(draftUrl, {
        method: "PUT",
        headers: {
          ...authHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        ...(opts?.keepalive === true ? { keepalive: true } : {}),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.ok) {
        return { kind: "ok", at: typeof body?.at === "string" ? body.at : "" };
      }
      const errCode = typeof body?.error === "string" ? body.error : "";
      if (res.status === 409 && errCode === "draft.full") {
        return {
          kind: "full",
          in_bin: typeof body?.in_bin === "number" ? body.in_bin : 0,
          unreadable: typeof body?.unreadable === "number" ? body.unreadable : 0,
        };
      }
      if (res.status === 413 || errCode === "file.too_large") {
        return { kind: "too_large" };
      }
      if (res.status === 403 || res.status === 401) {
        return { kind: "denied" };
      }
      return { kind: "error", status: res.status };
    } catch {
      return { kind: "error", status: 0 };
    }
  }

  async function deleteDraft(opts?: { keepalive?: boolean }): Promise<boolean> {
    try {
      const res = await fetch(draftUrl, {
        method: "DELETE",
        headers: authHeader,
        ...(opts?.keepalive === true ? { keepalive: true } : {}),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  return { fetchAtom, checkCanEdit, save, getDraft, putDraft, deleteDraft };
}
