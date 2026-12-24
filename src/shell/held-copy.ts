// AG14: concise, Atom-authored sentences for waiting agent requests (pure, zero DOM imports).
// NEVER reads or includes `item.reason`.

export type HeldCallAction = "create" | "update" | "move" | "delete" | "run" | "message";

export interface HeldTouchAtom {
  id: string;
  name: string;
  type: string;
}

export interface HeldTouchPair {
  key: string;
  value: string;
}

export interface HeldTouchDiff {
  key: string;
  changed: "added" | "changed" | "removed";
  before?: string;
  after?: string;
}

export interface HeldTouch {
  parent?: HeldTouchAtom;
  atom?: HeldTouchAtom;
  from?: HeldTouchAtom;
  to?: HeldTouchAtom;
  name?: string;
  type?: string;
  has_config?: boolean;
  urn?: string;
  fields?: HeldTouchPair[] | HeldTouchDiff[];
  fields_more?: boolean;
  items?: HeldTouchAtom[];
  descendants?: number;
  descendants_more?: boolean;
  flow?: string;
  version?: string;
  entry?: string;
  params?: HeldTouchPair[];
  params_more?: boolean;
  run_id?: string;
  data?: HeldTouchPair[];
  data_more?: boolean;
  data_text?: string;
}

export interface HeldCallItem {
  kind: "held_call";
  id: string;
  action: HeldCallAction;
  agent: { id: string; name: string };
  held_at: string;
  until: string;
  needs_proof: boolean;
  reason?: string;
  touch: HeldTouch;
}

export interface HeldSentenceParts {
  who: string;
  verb: string;
  target?: string;
  fallback?: string;
}

const U_ATOM = "an atom you can’t see";
const U_PLACE = "a place you can’t see";

/** UX9/AG14: friendly name for an atom in a held call (own user directory -> "My Atoms"). */
export function heldAtomLabel(a: HeldTouchAtom, d?: string | null): string {
  return d && a.id === d ? "My Atoms" : a.type === "atom.user.directory" ? "Someone else" : a.name;
}

export function heldCallSentenceParts(i: HeldCallItem, d?: string | null): HeldSentenceParts {
  const who = i.agent.name;
  const t = i.touch;
  const a = i.action;
  const verb = `wants to ${a}`;
  if (a === "create") return t.name ? { who, verb, target: t.name } : { who, verb, fallback: "a new atom" };
  if (a === "run" || a === "message") return t.flow ? { who, verb, target: t.flow } : { who, verb, fallback: a === "run" ? "a flow" : "a run" };
  return t.atom ? { who, verb, target: heldAtomLabel(t.atom, d) } : { who, verb, fallback: U_ATOM };
}

/** AG14: Atom's own sentence for a waiting agent request (naming an atom only when W3-readable). */
export function heldCallSentence(i: HeldCallItem, d?: string | null): string {
  const p = heldCallSentenceParts(i, d);
  return p.target !== undefined ? `${p.who} ${p.verb} “${p.target}”` : `${p.who} ${p.verb} ${p.fallback}`;
}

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
    const n = t.fields?.length ?? 0;
    return !n ? "" : n === 1 && !t.fields_more ? "1 field changed" : `${n}${t.fields_more ? "+" : ""} fields changed`;
  }
  if (a === "run") return [t.entry, t.version ? `v${t.version}` : ""].filter(Boolean).join(" ");
  return [t.name ? `“${t.name}”` : "", t.entry].filter(Boolean).join(" · ");
}

/** AG14: plain-text title for `document.title` and pane labels (never contains agent `reason`). */
export function waitingTitle(i: HeldCallItem | { kind?: "ask"; say: string }, d?: string | null): string {
  return i.kind === "held_call" ? heldCallSentence(i, d) : i.say;
}

/** AG14: secondary button wording shared by Waiting and Home held-call rows. */
export const HELD_DONT_ALLOW = "Don’t Allow";

/** AG14: permanent delete consequence sentence shared by Waiting and Home delete rows. */
export const HELD_DELETE_CONSEQUENCE = "Deleted atoms can’t be brought back.";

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
