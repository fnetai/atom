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

/** Auto-generated file metadata fields tucked behind More for file atoms. */
export const FILE_META_KEYS = new Set(["sha256", "size", "encoding", "content_type", "line_endings", "bom", "frontmatter_error"]);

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
  if (a === "create") return t.parent ? `in “${heldAtomLabel(t.parent, d)}”` : `in ${U_PLACE}`;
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

/** AG14: primary action button wording naming the act ("Delete 4 Atoms", "Delete", "Move", etc.). */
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
      return "Create";
    case "update":
      return "Update";
    case "run":
      return "Run";
    case "message":
      return "Send Message";
  }
}
