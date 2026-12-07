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
  created_at: string;
  updated_at: string;
  created_by: Id | null;
  updated_by: Id | null;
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
}

export interface Model {
  create(atom: NewAtom, by?: Id): Promise<Atom>;
  get(id: Id): Promise<Atom | null>;
  /** The child of `parent_id` with this name. */
  child(parent_id: Id | null, name: string): Promise<Atom | null>;
  children(parent_id: Id | null): Promise<Atom[]>;
  /** The atom and everything below it. */
  subtree(id: Id): Promise<Atom[]>;
  byUrn(urn: string): Promise<Atom | null>;
  /** A part that is given replaces the stored one as a whole. */
  update(id: Id, change: AtomChange, by?: Id): Promise<Atom>;
  move(id: Id, parent_id: Id | null, by?: Id): Promise<Atom>;
  /** Removes the atom and everything below it. Returns how many atoms went. */
  remove(id: Id): Promise<number>;

  /** Whether the user holds the permission (by name, such as `atom.get`) on the atom. */
  can(user_id: Id, permission: string, atom_id: Id): Promise<boolean>;
  /** The children of `parent_id` on which the user holds the permission. */
  childrenAs(user_id: Id, permission: string, parent_id: Id | null): Promise<Atom[]>;

  close(): Promise<void>;
}

export type ErrorCode =
  | "atom.not_found"
  | "atom.parent_not_found"
  | "atom.name_taken"
  | "atom.name_required"
  | "atom.type_required"
  | "atom.cycle"
  | "permission.unknown"
  | "store.too_new";

/** Every failure of the model has a name. Nothing fails by returning null. */
export class AtomError extends Error {
  constructor(
    readonly code: ErrorCode,
    /** What it was about: the id, the name, the place. */
    readonly about?: string,
  ) {
    super(about ? `${code}: ${about}` : code);
    this.name = "AtomError";
  }
}
