import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AtomError, type Atom, type ErrorCode, type Id, type Model, type Page, type PageRequest } from "./model";

/** Something the rules are run against. */
export interface Subject {
  name: string;
  open(): Promise<Model>;
  /**
   * True for the old Atom. It is the reference for the rules of kind "old" and is not
   * asked about the rules of kind "new", which the old Atom does not keep.
   */
  oracle: boolean;
  /**
   * True only for disposable per-chapter stores (in-memory or temp files unlinked after close)
   * where skipping per-atom `afterAll` removal is safe. Shared stores (oracle) and suites that
   * also exercise batched `afterAll` cleanup (PostgreSQL) leave this false/unset.
   */
  ephemeral?: boolean;
}

/**
 * old: the old Atom keeps this rule; it is taken from there.
 * new: decided for the new Atom; the old one does not keep it.
 */
export type Kind = "old" | "new";

export interface Chapter {
  model(): Model;
  /** `timeout`: for a rule whose test has much to make; in milliseconds. */
  rule(id: string, text: string, kind: Kind, body: (m: Model) => Promise<void>, timeout?: number): void;
  /** A root atom of its own for a rule to work under; removed when the chapter ends. */
  root(): Promise<Atom>;
  /** Remove this atom when the chapter ends. */
  discard(atom: Atom): void;
}

export function chapter(subject: Subject, title: string, define: (c: Chapter) => void, setup?: (m: Model) => Promise<void>) {
  describe(`${subject.name}: ${title}`, () => {
    let m: Model;
    const made: Id[] = [];

    beforeAll(async () => {
      m = await subject.open();
      if (setup) await setup(m);
    }, 60_000);

    afterAll(async () => {
      if (!subject.ephemeral && made.length > 0) {
        await batch(m, async b => {
          for (const id of made.reverse()) {
            try {
              await b.remove(id);
            } catch {
              // already gone with its parent
            }
          }
        });
      }
      await m.close();
      // What a chapter made can be tens of thousands of atoms; taking them away is not a rule's time.
    }, 120_000);

    define({
      model: () => m,
      rule(id, text, kind, body, timeout) {
        test.skipIf(subject.oracle && kind === "new")(`${id} ${text}`, () => body(m), timeout);
      },
      async root() {
        const atom = await m.create({ parent_id: null, doc: { name: unique("root"), type: "atom.folder" } });
        made.push(atom.id);
        return atom;
      },
      discard(atom) {
        made.push(atom.id);
      },
    });
  });
}

export function unique(prefix: string): string {
  return `${prefix}-${Bun.randomUUIDv7().slice(-12)}`;
}

export async function fails(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AtomError);
  expect((caught as AtomError).code).toBe(code);
}

export function names(atoms: Atom[]): string[] {
  return atoms.map(a => a.name).sort();
}

/** Every atom of a list, read page by page. */
export async function all(read: (page: PageRequest) => Promise<Page>, limit?: number): Promise<Atom[]> {
  const atoms: Atom[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await read({ after, limit });
    atoms.push(...page.atoms);
    if (page.next === null) return atoms;
    after = page.next;
  }
}

/** Runs setup/cleanup writes in one transaction when supported by the model; passthrough on oracle. */
export async function batch<T>(m: Model, work: (m: Model) => Promise<T>): Promise<T> {
  return m.batch ? m.batch(work) : work(m);
}

/** H19. What the atoms of a page weigh: the bytes of their docs and configs as JSON. */
export function bytesOf(atoms: Atom[]): number {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  return atoms.reduce((sum, atom) => sum + bytes(atom.doc) + (atom.config === null ? 0 : bytes(atom.config)), 0);
}
