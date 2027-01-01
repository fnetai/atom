// The model of Atom, as an interface. The rules in ./rules are written against it, and
// anything that implements it can be put under them: the kernel of this repository, and
// the old Atom (../oracle), which is the reference for the rules marked "old".

export type Id = string;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface Atom {
  id: Id;
  parent_id: Id | null;
  /** The ids from the root down to the atom itself. */
  path: Id[];
  /** `doc.name`. */
  name: string;
  /** `doc.type`. */
  type: string;
  /** `doc.system === true`. */
  system: boolean;
  doc: JsonObject;
  config: JsonObject | null;
  urn: string | null;
  /** How many times the atom has been written: 1 when it is made, one more with every change. */
  revision: number;
  created_at: string;
  updated_at: string;
  /** R1, R10, AG12: the user who made it and who changed it last; of an agent's write, the user it acted for. */
  created_by: Id | null;
  updated_by: Id | null;
  /** AG12: the agent that made it, where an agent did; not there otherwise. */
  created_via?: Id;
  /** AG12: the agent that changed it last, where an agent did; not there otherwise. */
  updated_via?: Id;
}

/**
 * C3, AG12: who asked for an operation: a user, by its id; or an agent, with the user it acts
 * for (its owner) and, for a held call, the user who allowed it.
 */
export type Asked = Id | AgentAsked;

/** AG12: an agent that asked, the user it acted for, and who allowed it where its call was held. */
export interface AgentAsked {
  agent: Id;
  for: Id;
  allowed_by?: Id;
}

export interface NewAtom {
  parent_id: Id | null;
  doc: JsonObject;
  config?: JsonObject | null;
  urn?: string | null;
}

export interface AtomChange {
  doc?: JsonObject;
  config?: JsonObject | null;
  urn?: string | null;
  /**
   * The `revision` the atom had when it was read. When it is given and the atom has been
   * changed since, the update is refused with `atom.changed`.
   */
  expecting?: number;
}

/** Which part of a list is asked for. */
export interface PageRequest {
  /** The `next` of the page before. Without it, the list from its beginning. */
  after?: string;
  /** How many atoms at most. Without it, PAGE; never more than PAGE_LIMIT. */
  limit?: number;
}

export interface Page {
  atoms: Atom[];
  /**
   * The mark to ask `after` for what follows, or null when the list has ended. A mark is
   * made by Atom for one list and says nothing to anyone else. A page can be shorter than
   * was asked for, and a page of what a user may see even empty, and not be the end: only
   * null says so.
   */
  next: string | null;
}

/** The size of a page when none is asked for, and the largest that can be asked for. */
export const PAGE = 100;
export const PAGE_LIMIT = 1000;

/** How many levels an atom can be below nothing: a root is at level 1. */
export const DEPTH_LIMIT = 64;
/** The longest name, type and urn, in bytes of UTF-8. */
export const NAME_LIMIT = 255;
/** The largest doc and the largest config, in bytes of their JSON, and how deep they can be nested. */
export const DOC_LIMIT = 1024 * 1024;
export const DOC_DEPTH = 64;
/** How many bytes of docs and configs, as their JSON, one page holds at most; a page of large atoms is shorter. H19. */
export const PAGE_BYTES = 8 * 1024 * 1024;
/** How many grants to groups one grant list can hold. */
export const GROUP_GRANTS_LIMIT = 1000;
/** The largest doc of a grant, in bytes of its JSON: a grant says a name, a type and a role. */
export const GRANT_LIMIT = 1024;

/** How many changes the record keeps: the newest, and those before it. C6. */
export const CHANGES_KEPT = 100_000;

/** What the record says of one operation that held. C2. */
export interface Change {
  /** Its place in the record: the first change of a store is 1, each one more than the one before. C5. */
  number: number;
  kind: "created" | "updated" | "moved" | "removed";
  /** The atom as the change left it; as it last was, of one that was removed. */
  id: Id;
  parent_id: Id | null;
  path: Id[];
  name: string;
  type: string;
  revision: number;
  /** The atom's `updated_at` as the change left it; of a `removed`, the time it went: the clock's, and after the atom's last. It orders nothing. */
  at: string;
  /** Who asked: a user, or an agent; null where nobody did. C3, AG12. */
  by: Id | null;
  /** AG12: of a change an agent made, the user it acted for. */
  for?: Id;
  /** AG12: of a change an agent made by a held call, the user who allowed it. */
  allowed_by?: Id;
  /** Of a `moved`: where it lay before. */
  from?: { parent_id: Id | null; path: Id[] };
  /** Of an `updated` that left the atom with another name or another type: those it had. */
  was?: { name: string; type: string };
  /** Of a `removed`, or of a `created` from restore, undo, or copy: how many atoms went or came. */
  atoms?: number;
}

/** What a reader of the record is answered. C7. */
export interface Changes {
  changes: Change[];
  /** The number of the oldest change the record keeps; the number after `last` where it keeps none. Of the same state as the rest. */
  first: number;
  /** The number of the newest change of the store; 0 where it has none. */
  last: number;
  /** Whether the record cannot have given this reader all there was: `after` is less than `first` less one, or greater than `last`. No changes are answered then. */
  missed: boolean;
}

/** SR6: where a search looks: names, text, or both. */
export type SearchIn = "names" | "text" | "all";
/** SR6: how an atom was found by search. */
export type FoundHow = "name" | "text" | "near";
/** SR6: a `[start, end)` range in UTF-16 code units of the matched string. */
export type MatchRange = [number, number];

/** SC8, SR6: an atom a search found, with how it was found and the ranges that matched. */
export interface FoundAtom extends Atom {
  found: FoundHow;
  matched: MatchRange[];
}

/** SC8: the atoms a search found, best first, and whether there may be more. */
export interface Found {
  atoms: FoundAtom[];
  more: boolean;
  /** SR6, SC7: present and `true` only where the places searched are read directly (SR11), no atom the user may see was found by SR6's three groups, and three or more different words were typed (small words not counted). */
  partial?: true;
}

/** A page of what a user may see. */
export interface PageAs extends Page {
  /** When a second permission was asked: for each atom of the page, whether the user holds that too. */
  held?: boolean[];
}

export interface Model {
  create(atom: NewAtom, by?: Asked): Promise<Atom>;
  get(id: Id): Promise<Atom | null>;
  /** The child of `parent_id` with this name. */
  child(parent_id: Id | null, name: string): Promise<Atom | null>;
  /** The children of `parent_id`, in natural, case- and accent-folded name order (H14), breaking ties by raw name in UTF-8 byte order. */
  children(parent_id: Id | null, page?: PageRequest): Promise<Page>;
  /** The atom and everything below it, each atom after the one it is in. */
  subtree(id: Id, page?: PageRequest): Promise<Page>;
  /** The atom that carries the urn. */
  byUrn(urn: string): Promise<Atom | null>;
  /** A part that is given replaces the stored one as a whole. */
  update(id: Id, change: AtomChange, by?: Asked): Promise<Atom>;
  move(id: Id, parent_id: Id | null, by?: Asked): Promise<Atom>;
  /** Removes the atom and everything below it. Returns how many atoms went. */
  remove(id: Id, by?: Asked): Promise<number>;
  /**
   * C7: the changes whose number is greater than `after` (0 when not given), in their order,
   * at most `limit` (1 to 1,000; 100 when not given).
   */
  changes(after?: number, limit?: number): Promise<Changes>;

  /** Whether the user holds the permission (by name, such as `atom.get`) on the atom. */
  can(user_id: Id, permission: string, atom_id: Id): Promise<boolean>;
  /** The atom whose grant list decides for this one: itself, an atom above it, or nothing. */
  governing(atom_id: Id): Promise<Id | null>;
  /** The atoms at or below this one that have a grant list of their own: at most `limit`. */
  listedBelow(atom_id: Id, limit: number): Promise<Id[]>;
  /** T14: whether the store holds at least `n` atoms of this type (`n` from 1 to 100,000). */
  ofTypeAtLeast(type: string, n: number): Promise<boolean>;
  /** T14: whether the parent (null: the roots) holds at least `n` children of this type (`n` from 1 to 100,000). */
  childrenOfTypeAtLeast(parent_id: Id | null, type: string, n: number): Promise<boolean>;
  /** T14: the types of the parent's children (null: the roots), each once, in the order of the bytes of their text, at most `limit` (1 to 1,000). */
  typesOfChildren(parent_id: Id | null, limit: number): Promise<string[]>;
  /**
   * H20: the names of the parent's children (null: the roots) alone, in UTF-8 byte order (not
   * H14's order), those after `after` when it is given (text a name could be; it need not be a
   * child's), as many as `limit` (1 to 1,000) while there are so many. Fewer, or none, is the end.
   */
  namesOfChildren(parent_id: Id | null, limit: number, after?: string): Promise<string[]>;
  /**
   * The children of `parent_id` on which the user holds the permission, in H14's order; with
   * `also`, whether the user holds that permission too, on each of them.
   */
  childrenAs(user_id: Id, permission: string, parent_id: Id | null, page?: PageRequest, also?: string): Promise<PageAs>;
  /**
   * The atom and what is below it on which the user holds the permission, each after the one
   * it is in; an atom that is not shown hides what is below it. With `also` as in `childrenAs`.
   * The atoms in `closing` are shown, when they may be, and nothing below them is (P23).
   */
  subtreeAs(user_id: Id, permission: string, id: Id, page?: PageRequest, also?: string, closing?: Id[]): Promise<PageAs>;
  /**
   * SC8 to SC11, SR1 to SR3, SR6, SR7, SR11: the atoms found by their names and/or text, on which
   * the user holds the permission and on every atom above them, outside the folders kept out of the
   * index; best first, at most `limit` (1 to 50, 20 when not said), and whether there may be more.
   * Follows SR11's bounds. `from`, the user's own directory where the caller found one
   * (UX9, SR3): for an atom in it, what is above it is not asked, and it comes first within each
   * tier. `within`: `"names"`, `"text"`, or `"all"` (default `"all"`). The kernel's alone: the old
   * Atom has no search.
   */
  findAs(user_id: Id, permission: string, text: string, limit?: number, from?: Id, within?: SearchIn): Promise<Found>;
  /**
   * Optional setup/cleanup batching hook for contract suites (omitted by the oracle).
   * SQLite and PostgreSQL kernels execute `work` inside a single `transaction()` so large
   * test setups keep the exact same observable state without per-atom transaction overhead.
   * Contract assertions must never run inside `batch`.
   */
  batch?<T>(work: (m: Model) => Promise<T>): Promise<T>;

  close(): Promise<void>;
}

export type ErrorCode =
  | "atom.not_found"
  | "atom.parent_not_found"
  | "atom.name_taken"
  | "atom.urn_taken"
  | "atom.name_required"
  | "atom.type_required"
  | "atom.name_invalid"
  | "atom.type_invalid"
  | "atom.urn_invalid"
  | "atom.too_large"
  | "atom.too_deep"
  | "atom.too_many"
  | "atom.cycle"
  | "atom.changed"
  | "grant.fixed"
  | "atom.kept"
  | "input.invalid"
  | "page.invalid"
  | "permission.unknown"
  | "store.too_new"
  | "store.unsupported"
  | "system.unsupported"
  | "store.busy"
  | "store.closed"
  | "store.failed"
  // The server's: Atom does not start with these two (A45, A47) ...
  | "store.key"
  | "settings.invalid"
  // ... and answers these (A41, W5).
  | "request.misdirected"
  | "path.unknown"
  | "method.unknown"
  | "permission.denied"
  | "request.too_large"
  // Of signing in (who-is-asking.md).
  | "session.ended"
  | "session.unknown"
  | "token.ended"
  | "token.unknown"
  | "token.too_many"
  // Of agents (the-agents.md).
  | "agent.exists"
  | "agent.too_many"
  | "agent.stopped"
  | "agent.too_fast"
  | "agent.trail_full"
  | "held_call.full"
  | "held_call.too_fast"
  | "held_call.stale"
  | "held_call.ended"
  | "sign_in.refused"
  | "sign_in.again"
  | "sign_in.step_required"
  | "sign_in.too_many"
  | "sign_in.way_off"
  | "approval.wrong_code"
  | "approval.denied"
  | "approval.ended"
  | "approval.slow_down"
  | "provider.unreachable"
  | "type.unknown"
  | "type.refused"
  // Of the registry (the-registry.md).
  | "version.exists"
  | "registry.kind_unknown"
  | "registry.kind_mismatch"
  | "registry.runtime_unsupported"
  | "files.unknown"
  | "files.invalid"
  | "files.too_many"
  | "files.too_large"
  | "files.withdrawn"
  | "files.busy"
  | "files.no_space"
  // Of atom.file* content atoms (the-files.md).
  | "file.too_large"
  | "file.blob_unsupported"
  | "file.schema_invalid"
  // Of the Bin, drafts, and copy (#297).
  | "bin.full"
  | "bin.too_large"
  | "bin.not_allowed"
  | "bin.id_taken"
  | "bin.undo_over"
  | "bin.place_gone"
  | "draft.full"
  | "copy.too_large"
  | "copy.busy"
  | "address.refused"
  | "address.unknown"
  | "range.unsatisfiable"
  | "trigger.refused"
  | "flow.unfit"
  | "flow.unloadable"
  | "flow.failed"
  | "flow.timeout"
  | "flow.busy"
  | "run.not_waiting"
  | "run.over"
  | "run.too_many"
  | "process.over"
  | "ask.invalid"
  | "app.refused"
  | "app.unconsented"
  | "watch.too_many"
  | "search.too_many"
  | "vault.full"
  | "vault.bound"
  | "vault.gone"
  | "vault.too_many"
  | "mcp.session_unknown"
  | "mcp.too_many"
  | "update.homebrew"
  | "update.managed"
  | "update.remote"
  | "update.reinstall"
  | "meaning.locked"
  | "meaning.needs_consent"
  | "meaning.busy"
  | "meaning.unavailable"
  | "password.invalid"
  | "setup.refused"
  | "request.forged"
  | "request.forwarded"
  | "server.failed";

/** Every failure of the model has a name. Nothing fails by returning null. */
export class AtomError extends Error {
  constructor(
    readonly code: ErrorCode,
    /** What it was about: the id, the name, the place. */
    readonly about?: string,
    /** What was underneath, when the failure came from below the model. */
    cause?: unknown,
  ) {
    super(about ? `${code}: ${about}` : code, cause === undefined ? undefined : { cause });
    this.name = "AtomError";
  }
}
