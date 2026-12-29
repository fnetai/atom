// AG14: lightweight held-call title/sentence core kept tiny for `address.ts` (SH4).
// Full subline, delete consequence, and button labels stay in lazy `held-copy.ts`.

import { nameOrUntitled } from "../shared/shown";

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
  before_type?: string;
  after_type?: string;
}

export interface HeldRequest {
  action: HeldCallAction;
  door: string;
  args: Record<string, unknown>;
}

export interface HeldTouch {
  copy?: boolean;
  parent?: HeldTouchAtom;
  source?: HeldTouchAtom;
  atom?: HeldTouchAtom;
  from?: HeldTouchAtom;
  to?: HeldTouchAtom;
  path?: HeldTouchAtom[];
  path_more?: boolean;
  source_path?: HeldTouchAtom[];
  source_path_more?: boolean;
  from_path?: HeldTouchAtom[];
  from_path_more?: boolean;
  to_path?: HeldTouchAtom[];
  to_path_more?: boolean;
  name?: string;
  type?: string;
  has_config?: boolean;
  urn?: string;
  fields?: HeldTouchPair[] | HeldTouchDiff[];
  fields_more?: boolean;
  args_unreadable?: boolean;
  items?: HeldTouchAtom[];
  descendants?: number;
  descendants_more?: boolean;
  descendants_hidden?: boolean;
  descendants_uncounted?: boolean;
  flow?: string;
  version?: string;
  entry?: string;
  request_method?: string;
  request_host?: string;
  request_pathname?: string;
  query?: HeldTouchPair[];
  query_more?: boolean;
  params?: HeldTouchPair[];
  params_more?: boolean;
  params_text?: string;
  run_id?: string;
  data?: HeldTouchPair[];
  data_more?: boolean;
  data_text?: string;
  request?: HeldRequest;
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
  suffix?: string;
  fallback?: string;
}

/** UX9/AG14: friendly name for an atom in a held call (own user directory -> "My Atoms"). */
export function heldAtomLabel(a: HeldTouchAtom, d?: string | null): string {
  return d && a.id === d ? "My Atoms" : a.type === "atom.user.directory" ? "Someone else" : nameOrUntitled(a.name);
}

function insideSuffix(t: HeldTouch): string | undefined {
  const n = t.descendants ?? 0;
  if (t.descendants_more) return `and more than ${(n >= 10_000 ? 10_000 : n).toLocaleString("en")} atoms inside it`;
  return n === 1 ? "and 1 atom inside it" : n > 1 ? `and ${n.toLocaleString("en")} atoms inside it` : undefined;
}

export function heldCallSentenceParts(i: HeldCallItem, d?: string | null): HeldSentenceParts {
  const who = i.agent.name;
  const t = i.touch;
  const a = i.action;
  if (a === "create" && t.copy) {
    const verb = "wants to copy";
    if (!t.source) return { who, verb, fallback: "an atom you can’t see" };
    const suffix = insideSuffix(t);
    return { who, verb, target: heldAtomLabel(t.source, d), ...(suffix ? { suffix } : {}) };
  }
  const verb = `wants to ${a}`;
  if (a === "create") return t.name ? { who, verb, target: t.name } : { who, verb, fallback: "a new atom" };
  if (a === "run" || a === "message") return t.flow ? { who, verb, target: t.flow } : { who, verb, fallback: a === "run" ? "a flow" : "a run" };
  if (a === "move" && t.atom) {
    const suffix = insideSuffix(t);
    return { who, verb, target: heldAtomLabel(t.atom, d), ...(suffix ? { suffix } : {}) };
  }
  return t.atom ? { who, verb, target: heldAtomLabel(t.atom, d) } : { who, verb, fallback: "an atom you can’t see" };
}

/** AG14: Atom's own sentence for a waiting agent request (naming an atom only when W3-readable). */
export function heldCallSentence(i: HeldCallItem, d?: string | null): string {
  const p = heldCallSentenceParts(i, d);
  const tail = p.suffix ? ` ${p.suffix}` : "";
  return p.target !== undefined ? `${p.who} ${p.verb} “${p.target}”${tail}` : `${p.who} ${p.verb} ${p.fallback}${tail}`;
}

/** AG14: plain-text title for `document.title` and pane labels (never contains agent `reason`). */
export function waitingTitle(i: HeldCallItem | { kind?: "ask"; say: string }, d?: string | null): string {
  return i.kind === "held_call" ? heldCallSentence(i, d) : i.say;
}
