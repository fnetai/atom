// AG14: concise, Atom-authored sentences, sublines, and action labels for waiting agent requests.
// NEVER reads or includes `item.reason`. Kept in lazy chunks (SH4).

import { heldAtomLabel, type HeldCallItem } from "./held-title";
export {
  heldAtomLabel,
  heldCallSentence,
  heldCallSentenceParts,
  waitingTitle,
  type HeldCallAction,
  type HeldCallItem,
  type HeldRequest,
  type HeldSentenceParts,
  type HeldTouch,
  type HeldTouchAtom,
  type HeldTouchDiff,
  type HeldTouchPair,
} from "./held-title";

/** Server-computed file metadata fields tucked behind Details for file atoms. */
export const FILE_META_KEYS = new Set(["sha256", "size", "frontmatter_error", "encoding"]);

const DEFAULT_CONTENT_TYPES: Record<string, readonly string[]> = {
  "atom.file": ["text/plain"],
  "atom.file.text": ["text/plain"],
  "atom.file.markdown": ["text/markdown"],
  "atom.file.json": ["application/json"],
  "atom.file.yaml": ["application/yaml", "text/yaml"],
};

/** True when a caller-chosen file field on create matches the type's normal default. */
export function isDefaultCreateFileField(type: string | undefined, key: string, value: string): boolean {
  if (key === "line_endings") return value === "lf";
  if (key === "bom") return value === "false";
  if (key === "content_type") {
    const allowed = type ? DEFAULT_CONTENT_TYPES[type] : undefined;
    return allowed !== undefined && allowed.includes(value);
  }
  return false;
}

/** True only when Home's row words already say everything the request changes. */
export function heldCallCanAllowOnHome(item: HeldCallItem): boolean {
  if (item.action === "delete" || item.action === "move") return true;
  if (item.action === "create") {
    const t = item.touch;
    return !t.copy && t.type === "atom.folder" && !(t.fields?.length) && !t.fields_more && !t.has_config && !t.urn;
  }
  return false;
}

const U_PLACE = "a place you can’t see";

/** AG14: secondary row phrase ("what follows") for a waiting agent request; never includes `reason`. */
export function heldCallSubline(i: HeldCallItem, d?: string | null): string {
  const t = i.touch;
  const a = i.action;
  if (a === "delete") {
    const n = t.descendants ?? 0;
    if (t.descendants_more) return `and more than ${(n >= 10_000 ? 10_000 : n).toLocaleString("en")} atoms inside it`;
    return n === 1 ? "and 1 atom inside it" : n > 1 ? `and ${n.toLocaleString("en")} atoms inside it` : "";
  }
  if (a === "move") return t.to ? `to “${heldAtomLabel(t.to, d)}”` : `to ${U_PLACE}`;
  if (a === "create") {
    if (t.copy) return t.parent ? `to “${heldAtomLabel(t.parent, d)}”` : `to ${U_PLACE}`;
    return t.parent ? `in “${heldAtomLabel(t.parent, d)}”` : `in ${U_PLACE}`;
  }
  if (a === "update") {
    const fields = t.fields ?? [];
    if (!fields.length) return "";
    const isFile = t.atom?.type?.startsWith("atom.file") ?? false;
    const visible = isFile ? fields.filter(f => !FILE_META_KEYS.has(f.key)) : fields;
    if (isFile && !t.fields_more && visible.length === 1 && visible[0]!.key === "text") {
      return "changes the text";
    }
    const n = visible.length > 0 ? visible.length : fields.length;
    return n === 1 && !t.fields_more ? "1 field changed" : `${n}${t.fields_more ? "+" : ""} fields changed`;
  }
  if (a === "run") return [t.entry, t.version ? `v${t.version}` : ""].filter(Boolean).join(" ");
  return [t.name ? `“${t.name}”` : "", t.entry].filter(Boolean).join(" · ");
}

/** AG14: secondary button wording shared by Waiting and Home held-call rows. */
export const HELD_DONT_ALLOW = "Don’t Allow";

/** AG14: truthful Bin consequence sentence for agent deletes (agent deletes always require the 30-day Bin). */
export function heldDeleteConsequence(item: HeldCallItem): string {
  const desc = item.touch.descendants ?? 0;
  return item.touch.descendants_more || desc > 0 ? "They go to the Bin for 30 days." : "It goes to the Bin for 30 days.";
}

/** AG14: primary action button wording naming the act ("Delete 4 Atoms", "Copy", "Move", etc.). */
export function heldCallPrimaryLabel(item: HeldCallItem): string {
  switch (item.action) {
    case "delete": {
      const desc = item.touch.descendants ?? 0;
      if (item.touch.descendants_more) return "Delete Atoms";
      const total = 1 + desc;
      return total === 1 ? "Delete" : `Delete ${total.toLocaleString("en")} Atoms`;
    }
    case "move":
      return "Move";
    case "create":
      return item.touch.copy ? "Copy" : "Create";
    case "update":
      return "Update";
    case "run":
      return "Run";
    case "message":
      return "Send Message";
  }
}
