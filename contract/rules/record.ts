import { expect } from "bun:test";
import { DOC_DEPTH, DOC_LIMIT, NAME_LIMIT } from "../model";
import { chapter, fails, unique, type Subject } from "../rule";

// .justai/expert/contract/the-record.md
export function recordRules(subject: Subject) {
  chapter(subject, "record", c => {
    c.rule("R1", "an atom has an id, a parent, a doc, a config, a urn, and when and by whom", "old", async m => {
      const root = await c.root();
      const by = root.id; // any atom id will do as the one who creates
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, config: { k: 1 }, urn: unique("urn") }, by);

      expect(atom.id).toBeString();
      expect(atom.parent_id).toBe(root.id);
      expect(atom.doc).toEqual({ name: "a", type: "atom" });
      expect(atom.config).toEqual({ k: 1 });
      expect(atom.urn).toStartWith("urn-");
      expect(atom.created_by).toBe(by);
      expect(atom.updated_by).toBe(by);
      expect(Date.parse(atom.created_at)).not.toBeNaN();
      expect(Date.parse(atom.updated_at)).not.toBeNaN();
      expect(await m.get(atom.id)).toEqual(atom);
    });

    c.rule("R2", "name and type are what the doc says, and follow the doc", "old", async m => {
      const root = await c.root();
      const atom = await m.create({ parent_id: root.id, doc: { name: "before", type: "atom" } });
      expect([atom.name, atom.type]).toEqual(["before", "atom"]);

      const renamed = await m.update(atom.id, { doc: { name: "after", type: "atom.folder" } });
      expect([renamed.name, renamed.type]).toEqual(["after", "atom.folder"]);
      expect(await m.child(root.id, "before")).toBeNull();
      expect((await m.child(root.id, "after"))?.id).toBe(atom.id);
    });

    c.rule("R3", "a doc without a name or without a type is refused", "new", async m => {
      const root = await c.root();
      await fails(m.create({ parent_id: root.id, doc: { type: "atom" } }), "atom.name_required");
      await fails(m.create({ parent_id: root.id, doc: { name: "", type: "atom" } }), "atom.name_required");
      await fails(m.create({ parent_id: root.id, doc: { name: "a" } }), "atom.type_required");
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      await fails(m.update(atom.id, { doc: { type: "atom" } }), "atom.name_required");
    });

    c.rule("R4", "the id is given by Atom, differs for every atom and never changes", "old", async m => {
      const root = await c.root();
      const a = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      const b = await m.create({ parent_id: root.id, doc: { name: "b", type: "atom" } });
      expect(a.id).not.toBe(b.id);

      const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
      expect((await m.update(a.id, { doc: { name: "a2", type: "atom" } })).id).toBe(a.id);
      expect((await m.move(a.id, folder.id)).id).toBe(a.id);
    });

    c.rule("R5", "the doc is kept as it was given", "old", async m => {
      const root = await c.root();
      const doc = { name: "a", type: "atom", text: "ç ğ ö", list: [1, "two", null, { three: 3 }], deep: { er: { value: false } } };
      const atom = await m.create({ parent_id: root.id, doc });
      expect((await m.get(atom.id))?.doc).toEqual(doc);
    });

    c.rule("R6", "an atom is a system atom when its doc says system: true", "old", async m => {
      const root = await c.root();
      const plain = await m.create({ parent_id: root.id, doc: { name: "plain", type: "atom" } });
      const system = await m.create({ parent_id: root.id, doc: { name: "system", type: "atom", system: true } });
      expect(plain.system).toBe(false);
      expect(system.system).toBe(true);
    });

    c.rule("R7", "an update replaces the doc, the config or the urn as a whole and leaves the parts it does not name", "old", async m => {
      const root = await c.root();
      const urn = unique("urn");
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom", keep: 1 }, config: { c: 1 }, urn });

      const docOnly = await m.update(atom.id, { doc: { name: "a", type: "atom", other: 2 } });
      expect(docOnly.doc).toEqual({ name: "a", type: "atom", other: 2 });
      expect(docOnly.config).toEqual({ c: 1 });
      expect(docOnly.urn).toBe(urn);

      const configOnly = await m.update(atom.id, { config: null });
      expect(configOnly.config).toBeNull();
      expect(configOnly.doc).toEqual({ name: "a", type: "atom", other: 2 });
    });

    c.rule("R8", "an atom is found by its urn", "old", async m => {
      const root = await c.root();
      const urn = unique("urn");
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn });
      expect((await m.byUrn(urn))?.id).toBe(atom.id);
      expect(await m.byUrn(unique("no-such"))).toBeNull();
    });

    c.rule("R11", "a urn names one atom: a second atom cannot take a urn that is in use", "new", async m => {
      const root = await c.root();
      const urn = unique("urn");
      const first = await m.create({ parent_id: root.id, doc: { name: "first", type: "atom" }, urn });
      await fails(m.create({ parent_id: root.id, doc: { name: "second", type: "atom" }, urn }), "atom.urn_taken");

      const other = await m.create({ parent_id: root.id, doc: { name: "other", type: "atom" } });
      await fails(m.update(other.id, { urn }), "atom.urn_taken");
      expect((await m.update(first.id, { urn })).urn).toBe(urn); // keeping its own is not taking it

      await m.remove(first.id);
      expect((await m.update(other.id, { urn })).urn).toBe(urn);
    });

    c.rule("R12", "an atom counts its changes, and an update that says which one it expects is refused when there has been another", "new", async m => {
      const root = await c.root();
      const read = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom", text: "as read" } });
      expect(read.revision).toBe(1);

      const mine = await m.update(read.id, { doc: { ...read.doc, text: "mine" }, expecting: read.revision });
      expect(mine.doc.text).toBe("mine");
      expect(mine.revision).toBe(2);
      // someone else read the atom when I did, and writes after me
      await fails(m.update(read.id, { doc: { ...read.doc, text: "theirs" }, expecting: read.revision }), "atom.changed");
      // a revision that is not the one the atom has is refused, whichever way it is off
      await fails(m.update(read.id, { doc: { ...read.doc, text: "ahead" }, expecting: mine.revision + 1 }), "atom.changed");
      expect((await m.get(read.id))?.doc.text).toBe("mine");
      expect((await m.get(read.id))?.revision).toBe(2);
      // without saying what is expected, the last one wins
      const last = await m.update(read.id, { doc: { ...read.doc, text: "last" } });
      expect([last.doc.text, last.revision]).toEqual(["last", 3]);

      // a move is a change of the atom that is moved, not of what is below it
      const folder = await m.create({ parent_id: root.id, doc: { name: "folder", type: "atom.folder" } });
      const below = await m.create({ parent_id: read.id, doc: { name: "below", type: "atom" } });
      expect((await m.move(read.id, folder.id)).revision).toBe(4);
      expect((await m.get(below.id))?.revision).toBe(1);
    });

    c.rule("R13", "a name, a type and a urn are well-formed text of at most 255 bytes; a doc or a config is at most a mebibyte, nested at most 64 levels", "new", async m => {
      const root = await c.root();
      const longest = "n".repeat(NAME_LIMIT);
      const tooLong = longest + "n";
      // 128 letters of two bytes each are 256 bytes, in 128 characters
      const tooManyBytes = "ü".repeat(128);
      // half of a pair of code units is not text
      const half = "half-\ud800";
      // CL2: raw NUL is forbidden in name, type, and urn (doc and config still round-trip JSON-escaped NUL)
      const withNul = "bad\u0000name";

      expect((await m.create({ parent_id: root.id, doc: { name: longest, type: longest }, urn: unique("u").padEnd(NAME_LIMIT, "u") })).name).toBe(longest);
      for (const bad of [tooLong, tooManyBytes, half, withNul]) {
        await fails(m.create({ parent_id: root.id, doc: { name: bad, type: "atom" } }), "atom.name_invalid");
        await fails(m.create({ parent_id: root.id, doc: { name: "a", type: bad } }), "atom.type_invalid");
        await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn: bad }), "atom.urn_invalid");
      }
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom", payload: "ok\u0000value" }, config: { payload: "cfg\u0000value" } });
      expect(atom.doc.payload).toBe("ok\u0000value");
      expect(atom.config?.payload).toBe("cfg\u0000value");
      for (const bad of [tooLong, withNul]) {
        await fails(m.update(atom.id, { doc: { name: bad, type: "atom" } }), "atom.name_invalid");
        await fails(m.update(atom.id, { doc: { name: "a", type: bad } }), "atom.type_invalid");
        await fails(m.update(atom.id, { urn: bad }), "atom.urn_invalid");
      }

      // the size is counted in bytes: this text is under the limit in characters and over it in bytes
      const inBytes = "ü".repeat(DOC_LIMIT / 2 + 8);
      const large = "x".repeat(DOC_LIMIT);
      for (const text of [large, inBytes]) {
        await fails(m.create({ parent_id: root.id, doc: { name: "large", type: "atom", text } }), "atom.too_large");
        await fails(m.create({ parent_id: root.id, doc: { name: "large", type: "atom" }, config: { text } }), "atom.too_large");
        await fails(m.update(atom.id, { doc: { name: "a", type: "atom", text } }), "atom.too_large");
        await fails(m.update(atom.id, { config: { text } }), "atom.too_large");
      }
      const fits = "x".repeat(DOC_LIMIT - 100);
      expect((await m.update(atom.id, { doc: { name: "a", type: "atom", text: fits } })).doc.text).toBe(fits);

      // a doc is the first level; what is in it can go down to the last
      const nested = (levels: number) => {
        let value: unknown = "bottom";
        for (let level = 1; level < levels; level++) value = [value];
        return value as never;
      };
      expect((await m.update(atom.id, { doc: { name: "a", type: "atom", deep: nested(DOC_DEPTH) } })).name).toBe("a");
      await fails(m.update(atom.id, { doc: { name: "a", type: "atom", deep: nested(DOC_DEPTH + 1) } }), "atom.too_large");
      // a config has the same room as a doc
      expect((await m.update(atom.id, { config: { deep: nested(DOC_DEPTH) } })).config).toEqual({ deep: nested(DOC_DEPTH) });
      await fails(m.update(atom.id, { config: { deep: nested(DOC_DEPTH + 1) } }), "atom.too_large");
    }, 60_000);

    c.rule("R14", "what is given in a shape it cannot have, or that JSON could not hold as it is, is refused by name", "new", async m => {
      const root = await c.root();
      const wrong = (value: unknown) => value as never;
      await fails(m.create({ parent_id: root.id, doc: wrong(null) }), "input.invalid");
      await fails(m.create({ parent_id: root.id, doc: wrong(["a", "list"]) }), "input.invalid");
      await fails(m.create({ parent_id: root.id, doc: wrong("text") }), "input.invalid");
      await fails(m.create({ parent_id: wrong(7), doc: { name: "a", type: "atom" } }), "input.invalid");
      await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, config: wrong([1]) }), "input.invalid");
      await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn: wrong(7) }), "input.invalid");
      await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, urn: "" }), "input.invalid");
      await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } }, wrong(7)), "input.invalid");
      await fails(m.get(wrong(7)), "input.invalid");
      await fails(m.update(root.id, wrong(null)), "input.invalid");
      await fails(m.update(root.id, { config: null, expecting: wrong("1") }), "input.invalid");
      await fails(m.update(root.id, { config: null, expecting: 1.5 }), "input.invalid");
      await fails(m.update(root.id, { config: null, expecting: 0 }), "input.invalid");
      await fails(m.move(root.id, wrong(7)), "input.invalid");
      await fails(m.remove(wrong(null)), "input.invalid");
      // every way of asking refuses what cannot name anything
      await fails(m.child(wrong(7), "a"), "input.invalid");
      await fails(m.child(root.id, wrong(7)), "input.invalid");
      await fails(m.children(wrong(7)), "input.invalid");
      await fails(m.subtree(wrong(7)), "input.invalid");
      await fails(m.byUrn(wrong(7)), "input.invalid");
      await fails(m.can(wrong(7), "atom.get", root.id), "input.invalid");
      await fails(m.can(root.id, wrong(7), root.id), "input.invalid");
      await fails(m.can(root.id, "atom.get", wrong(7)), "input.invalid");
      await fails(m.childrenAs(wrong(7), "atom.get", null), "input.invalid");
      await fails(m.childrenAs(root.id, wrong(7), null), "input.invalid");
      await fails(m.childrenAs(root.id, "atom.get", wrong(7)), "input.invalid");
      // and what is longer than anything is named by: nothing can be meant by it
      const long = "x".repeat(NAME_LIMIT + 1);
      await fails(m.get(long), "input.invalid");
      await fails(m.child(root.id, long), "input.invalid");
      await fails(m.children(long), "input.invalid");
      await fails(m.subtree(long), "input.invalid");
      await fails(m.byUrn(long), "input.invalid");
      await fails(m.create({ parent_id: long, doc: { name: "a", type: "atom" } }), "input.invalid");
      await fails(m.update(long, { config: null }), "input.invalid");
      await fails(m.move(root.id, long), "input.invalid");
      await fails(m.remove(long), "input.invalid");
      await fails(m.can("u".repeat(5000), "atom.get", root.id), "input.invalid");
      await fails(m.can(root.id, long, root.id), "input.invalid");
      await fails(m.childrenAs("u".repeat(5000), "atom.get", null), "input.invalid");
      await fails(m.childrenAs(root.id, "atom.get", long), "input.invalid");
      // the length is counted in bytes: 128 letters of two bytes each are one byte too many
      await fails(m.get("ü".repeat(128)), "input.invalid");
      await fails(m.child(root.id, "ü".repeat(128)), "input.invalid");
      // and what is not well-formed text names nothing either
      await fails(m.get("half-\ud800"), "input.invalid");
      await fails(m.child(root.id, "half-\ud800"), "input.invalid");
      await fails(m.byUrn("half-\ud800"), "input.invalid");

      // R5 says a doc is kept as it was given: what JSON would change or drop is not taken
      const doc = (extra: unknown) => ({ name: "a", type: "atom", extra }) as never;
      const kept = await m.create({ parent_id: root.id, doc: { name: "kept", type: "atom", n: 1 }, config: { k: 1 } });
      // a list that carries something beside its items, and a key that is not text
      const listWithMore: unknown[] & { more?: string } = [1, 2];
      listWithMore.more = "beside the items";
      const keyed = { [Symbol("key")]: 1 };
      // a field that is there and is not listed, in an object and in a list; a list that is more than a list
      const withUnlisted = Object.defineProperty({ seen: 1 }, "unseen", { value: 2, enumerable: false });
      const listWithUnlisted = Object.defineProperty([1, 2], "unseen", { value: 3, enumerable: false });
      class Special extends Array<number> {}
      const special = Special.from([1, 2]);
      const odd = [Number.NaN, Number.POSITIVE_INFINITY, -0, new Date(0), undefined, 10n, () => 1, new Map(), [1, undefined], listWithMore, keyed, withUnlisted, listWithUnlisted, special];
      for (const extra of odd) {
        await fails(m.create({ parent_id: root.id, doc: doc(extra) }), "input.invalid");
        await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom" }, config: { extra } as never }), "input.invalid");
        await fails(m.update(kept.id, { doc: doc(extra) }), "input.invalid");
        await fails(m.update(kept.id, { config: { extra } as never }), "input.invalid");
      }
      // what holds itself has no last level
      const loop: Record<string, unknown> = { name: "a", type: "atom" };
      loop.self = loop;
      await fails(m.create({ parent_id: root.id, doc: loop as never }), "atom.too_large");

      // A doc that is not the same at every look, or that writes itself down as another:
      // what would be stored is not what was given, and what its name and type are
      // depends on who looks. None of them is taken.
      let looks = 0;
      const changing = {
        get name() {
          return `name-${looks++}`;
        },
        type: "atom",
      };
      const disguised = { name: "a", type: "atom" };
      Object.defineProperty(disguised, "toJSON", { value: () => ({ name: "a", type: "atom.rbac.user", role_id: "any" }), enumerable: false });
      for (const odd of [changing, disguised]) {
        await fails(m.create({ parent_id: root.id, doc: odd as never }), "input.invalid");
        await fails(m.update(kept.id, { doc: odd as never }), "input.invalid");
        await fails(m.update(kept.id, { config: odd as never }), "input.invalid");
      }
      // one that is shallow at the first look and too deep at the next is measured as it would be stored
      let seen = 0;
      const deepening = {
        name: "a",
        type: "atom",
        get deep() {
          if (seen++ === 0) return "shallow";
          let value: unknown = "bottom";
          for (let level = 0; level < DOC_DEPTH + 1; level++) value = [value];
          return value;
        },
      };
      await fails(m.create({ parent_id: root.id, doc: deepening as never }), "atom.too_large");
      // and one that throws when it is looked at, at whichever look, cannot be held
      for (let fine = 0; fine < 4; fine++) {
        let asked = 0;
        const throwing = {
          name: "a",
          type: "atom",
          get field() {
            if (asked++ >= fine) throw new Error("not to be looked at");
            return "fine";
          },
        };
        let caught: unknown;
        try {
          await m.create({ parent_id: root.id, doc: throwing as never });
        } catch (error) {
          caught = error;
        }
        // refused by name, or taken when it never threw at a look Atom took
        if (caught !== undefined) await fails(Promise.reject(caught), "input.invalid");
        else await m.remove((await m.child(root.id, "a"))!.id);
      }
      await fails(m.create({ parent_id: root.id, doc: { name: "a", type: "atom", get field(): string { throw new Error("never"); } } as never }), "input.invalid");
      // R2 holds whatever a doc shows at which look: one that says one name for a while
      // and another from then on is refused, or is an atom whose name is the one its doc says.
      for (let steady = 1; steady <= 8; steady++) {
        let asked = 0;
        const turning = {
          get name() {
            return asked++ < steady ? `turning-${steady}` : `turned-${steady}`;
          },
          type: "atom",
        };
        let atom;
        try {
          atom = await m.create({ parent_id: root.id, doc: turning as never });
        } catch {
          continue;
        }
        expect(atom.name).toBe(atom.doc.name as string);
        expect((await m.child(root.id, atom.name))?.doc.name).toBe(atom.name);
        await m.remove(atom.id);
      }

      // nothing of all that came to be, and what was there is as it was
      expect((await m.children(root.id)).atoms.map(a => a.name)).toEqual(["kept"]);
      expect(await m.get(kept.id)).toEqual(kept);
    });

    c.rule("R9", "what is not there is null to a read and atom.not_found to a change", "new", async m => {
      const root = await c.root();
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      await m.remove(atom.id);

      expect(await m.get(atom.id)).toBeNull();
      await fails(m.update(atom.id, { config: null }), "atom.not_found");
      await fails(m.move(atom.id, null), "atom.not_found");
      await fails(m.remove(atom.id), "atom.not_found");
    });

    c.rule("R10", "an update moves updated_at forward and records who made it; a move records who made it too, of the atom moved alone", "new", async m => {
      const root = await c.root();
      const atom = await m.create({ parent_id: root.id, doc: { name: "a", type: "atom" } });
      await Bun.sleep(5);
      const updated = await m.update(atom.id, { doc: { name: "a", type: "atom", n: 1 } }, root.id);
      expect(Date.parse(updated.updated_at)).toBeGreaterThan(Date.parse(atom.updated_at));
      expect(updated.created_at).toBe(atom.created_at);
      expect(updated.updated_by).toBe(root.id);

      // A move: the mover is on the atom moved, and what lies below it keeps who wrote it.
      const below = await m.create({ parent_id: atom.id, doc: { name: "below", type: "atom" } }, root.id);
      const to = await m.create({ parent_id: root.id, doc: { name: "to", type: "atom" } });
      const mover = await m.create({ parent_id: root.id, doc: { name: "mover", type: "atom" } });
      const moved = await m.move(atom.id, to.id, mover.id);
      expect(moved.updated_by).toBe(mover.id);
      expect((await m.get(atom.id))!.updated_by).toBe(mover.id);
      expect((await m.get(below.id))!.updated_by).toBe(root.id);
    });
  });
}
