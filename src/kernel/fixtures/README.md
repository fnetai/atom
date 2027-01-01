# Stores of the formats that were on main

ST7: every format that was on `main` stays openable. A store of each is kept here, written
by the Atom of that time, and `../store.test.ts` and `../kernel.test.ts` open a copy of each with the Atom of today, the latter putting it under the contract; `../find.test.ts` builds the index of names of the store of format 3.

| File | Format | Written by | Holds |
| --- | --- | --- | --- |
| `format-1.sqlite` | 1 | commit `1784132` | 121 atoms: the seed (116), and a root folder `notes` that holds the atoms `first` and `second` and the folder `inner` with the atom `leaf`. `first` and `second` both carry the urn `note/first`, which format 1 allowed |
| `format-2.sqlite` | 2 | commit `05f2aec` | 153 atoms: the seed (150), and a root folder `notes` that holds the atoms `first` (changed once, with the urn `note/first`) and `leaf` (moved there out of a folder `inner`, which was then removed). It has the fingerprint of a key that never was (`a-fingerprint-of-no-key`), and the key of its own marks, which seals nothing but the marks of this file's pages. It has no record of changes: that came with format 3 |
| `format-3.sqlite` | 3 | commit `9271151` | 165 atoms: the seed (159), and a root folder `notes` that holds `first` (changed once, with the urn `note/first`), `Quarterly Report`, `Ağaç çizimleri` and `leaf` (moved there out of `inner`, which was then removed); an atom `0123456789abcdef` in the secret folder `sessions`. The fingerprint of a key that never was, and its record of changes (170). It has no index of names: that came with format 4, and is built when it is opened, without the atom in `sessions` |
| `format-4.sqlite` | 4 | commit `f9e45dc` | the same atoms and record as the store of format 3, written by the kernel of format 4, with its index of names built for no folder kept out, the atom in `sessions` among what it holds, as the script opens the store without a list (its full-text table keeps a copy of the names, which format 5 does not) |
| `format-5.sqlite` | 5 | commit `56aaa25` | the same atoms and record, written by the kernel of format 5: its full-text table keeps no copy of the names, and its keys are folded as format 5 folded (no composing, I alone as i) |
| `format-6.sqlite` | 6 | commit `a0ed3e4` | the same script's atoms on the seed of that commit (167 atoms), written by the kernel of format 6: its keys folded with composing and Turkish's I, ı, İ and i as one; it has no `vault`, which came with format 7 |
| `format-7.sqlite` | 7 | commit `72972dd` | 178 atoms on the seed of format 7 (with `vault`): `notes` holds `first`, `Quarterly Report`, `Ağaç çizimleri`, `Café Résumé`, `leaf`, and `Field Notes` of a custom type `note` (`body` with `search: true` and `author` with `ref: true, search: true`, which format 7 takes and ignores); `sessions` holds `0123456789abcdef` |
| `format-8.sqlite` | 8 | commit `0c94067` | 178 atoms on seed revision 12 (`vault`, `run.secrets`, `run.secret`), written by the kernel of format 8 with accent-stripped trigram keys, deletion keys, and `atom_text` FTS5 word index; lacks `system/recoveries` (added at format 9 / seed revision 13) |
| `format-9.sqlite` | 9 | commit `eac199e` | 180 atoms on seed revision 13 (`system/recoveries`), the same script's atoms, with `seed_revision` 13 written; its atoms and changes say no agent, which came with format 10 (`created_via`, `updated_via`, `for_user`, `allowed_by`) and seed revision 14 (`agents`, `held`) |
| `format-10.sqlite` | 10 | commit `fc74108` | 189 atoms on seed revision 14 (`system/agents`, `system/held`), the same script's atoms plus one atom `by-agent` written by `fixture-agent` for `user/root` (exercising format 10's `created_via`/`for_user`), with `seed_revision` 14 written; lacks `agent_trail` and `agent_reads`, which came with format 11 (AG13) |
| `format-11.sqlite` | 11 | commit `e86ec4d` | 190 atoms on seed revision 15 (`type/user.prefs`), the same script's atoms plus one `agent_trail` row for `by-agent` (exercising format 11's AG13 tables), with `seed_revision` 15 written; lacks `type/atom.file*` (seed revision 16) and the closed 5-URN `atom_text` search allowlist, which came with format 12 (FL9, FL10) |
| `format-12.sqlite` | 12 | commit `83cba39` | 196 atoms on seed revision 16 (`type/atom.file*`), the same script's atoms plus one `agent_trail` row for `by-agent` and one searchable `atom.file.markdown` (`sample.md`), with `seed_revision` 16 written; lacks `registry/avioos` (seed revision 17) and its W17 `KEPT` reservation, which came with format 13 (FL10, FL14) |
| `format-13.sqlite` | 13 | commit `29c0f87` | 203 atoms on seed revision 17 (`registry/avioos`, `role/builtin-app-reader`), the same script's atoms plus one `agent_trail` row for `by-agent` and one searchable `atom.file.markdown` (`sample.md`), with `seed_revision` 17 written; lacks `draft`, `opened`, `bin`, `bin_atom`, and `bin_grant`, which came with format 14 (#297) |
| `format-14.sqlite` | 14 | commit `b0677a2` | 203 atoms on seed revision 17, the same script's atoms plus one `agent_trail` row for `by-agent`, one searchable `atom.file.markdown` (`sample.md`), one format-14 `draft` row (without `base`), and one `opened` row, with `seed_revision` 17 written; lacks `draft.base`, which came with format 15 (#297) |
| `format-15.sqlite` | 15 | commit `7c3bdeb` | 207 atoms on seed revision 17, the same script's atoms plus `file 2`, `file 10`, `drafts`, and `Work` under `notes`, one `agent_trail` row for `by-agent`, one searchable `atom.file.markdown` (`sample.md`), one format-15 `draft` row with `base`, and one `opened` row, with `seed_revision` 17 written; lacks `atom.sort_key`, `atom_ix_order`, and `store['sorting']`, which came with format 16 (#309) |
| `format-16.sqlite` | 16 | commit `2aaa9253` | 207 atoms on seed revision 17 (same script plus `Café Résumé`, type `note`, `Field Notes`, `file 2`, `file 10`, `drafts`, `Work`, one `agent_trail` row for `sample.md` by agent `fixture-agent`, one searchable `atom.file.markdown` `sample.md`, one `draft` row with `base`, one `opened` row, and one Bin entry `fixture-bin-16` with one `bin_atom` row `trashed.md`); lacks `atom.text_by`, `atom.text_via`, `bin_atom.text_by`, `bin_atom.text_via`, `atom_edge`, `atom_link_pending`, `link_wake`, `bin_link`, and their indexes, which come with format 17 |
| `format-17.sqlite` | 17 | commit `9d44acf7` | 207 atoms on seed revision 17, upgraded from `format-16.sqlite` with the format 17 kernel (adds `atom.text_by`, `atom.text_via`, `bin_atom.text_by`, `bin_atom.text_via`, empty `atom_edge`, `atom_link_pending`, `link_wake`, and `bin_link` tables, and their four indexes; same `fixture-bin-16` entry and `trashed.md` row) |
| `format-18.sqlite` | 18 | commit `c7cb19a3` | 207 atoms on seed revision 17, upgraded from `format-17.sqlite` with the format 18 kernel (`user_version = 18`; same schema and `fixture-bin-16` entry); lacks `atom_vec`, `vec_state`, `vec_queue`, and their four indexes, which come with format 19 |
| `format-19.sqlite` | 19 | commit `1b463eb7` | 207 atoms on seed revision 17, upgraded from `format-18.sqlite` with the format 19 kernel (`user_version = 19`; adds `atom_vec`, `vec_state`, `vec_queue`, and their four indexes; same `fixture-bin-16` entry and `trashed.md` row); lacks `atom_tag`, `atom_tag_ix_key`, `atom_edge_ix_quote_one`, and `atom_edge_ix_supersedes_one`, which come with format 20 |

A fixture is never written again. A new format gets a new file, made by the Atom that
writes that format, with a script like these (run in a checkout of that commit). The store of
format 1 was made by this one:

```ts
// Run with the kernel of the commit that wrote format 1 (1784132): it makes the fixture
// that the later Atoms have to be able to open.
import { Database } from "bun:sqlite";
import { loadSnapshot, readSnapshot } from "./contract/snapshot";
import { asModel, Kernel } from "./src/kernel/kernel";
const file = process.argv[2]!;
const kernel = Kernel.open(file);
await loadSnapshot(asModel(kernel), await readSnapshot("./seed/system.yaml"));
const root = kernel.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } }, kernel.byUrn("user/root")!.id);
const first = kernel.create({ parent_id: root.id, doc: { name: "first", type: "atom", text: "what an atom holds" }, urn: "note/first" });
const inner = kernel.create({ parent_id: root.id, doc: { name: "inner", type: "atom.folder" } });
kernel.create({ parent_id: inner.id, doc: { name: "leaf", type: "atom", list: [1, "two", null] }, config: { k: 1 } });
// format 1 let two atoms carry one urn; the one made first was the one found
kernel.create({ parent_id: root.id, doc: { name: "second", type: "atom" }, urn: "note/first" });
kernel.update(first.id, { doc: { name: "first", type: "atom", text: "changed once" } });
kernel.close();
const db = new Database(file);
db.run("PRAGMA wal_checkpoint(TRUNCATE)");
console.log(db.query("select count(*) n, (select count(*) from atom where urn = 'note/first') same_urn from atom").get(), db.query("PRAGMA user_version").get());
db.close(true);
```

The store of format 2 was made by this one, with the kernel of 05f2aec:

```ts
import { Database } from "bun:sqlite";
import { loadSnapshot, readSnapshot } from "./contract/snapshot";
import { asModel, Kernel } from "./src/kernel/kernel";
const file = process.argv[2]!;
const kernel = Kernel.open(file);
await loadSnapshot(asModel(kernel), await readSnapshot("./seed/system.yaml"));
const root = kernel.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } }, kernel.byUrn("user/root")!.id);
const first = kernel.create({ parent_id: root.id, doc: { name: "first", type: "atom", text: "what an atom holds" }, urn: "note/first" });
const inner = kernel.create({ parent_id: root.id, doc: { name: "inner", type: "atom.folder" } });
const leaf = kernel.create({ parent_id: inner.id, doc: { name: "leaf", type: "atom", list: [1, "two", null] }, config: { k: 1 } });
kernel.update(first.id, { doc: { name: "first", type: "atom", text: "changed once" } });
kernel.move(leaf.id, root.id);
kernel.remove(inner.id);
kernel.setKeyFingerprint("a-fingerprint-of-no-key");
kernel.close();
const db = new Database(file);
db.run("PRAGMA wal_checkpoint(TRUNCATE)");
db.close(true);
```

The store of format 3 was made by this one, with the kernel of 9271151:

```ts
import { Database } from "bun:sqlite";
import { loadSnapshot, readSnapshot } from "./contract/snapshot";
import { asModel, Kernel } from "./src/kernel/kernel";
const file = process.argv[2]!;
const kernel = Kernel.open(file);
await loadSnapshot(asModel(kernel), await readSnapshot("./seed/system.yaml"));
const root = kernel.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } }, kernel.byUrn("user/root")!.id);
const first = kernel.create({ parent_id: root.id, doc: { name: "first", type: "atom", text: "what an atom holds" }, urn: "note/first" });
kernel.create({ parent_id: root.id, doc: { name: "Quarterly Report", type: "atom" } });
kernel.create({ parent_id: root.id, doc: { name: "Ağaç çizimleri", type: "atom" } });
const inner = kernel.create({ parent_id: root.id, doc: { name: "inner", type: "atom.folder" } });
const leaf = kernel.create({ parent_id: inner.id, doc: { name: "leaf", type: "atom", list: [1, "two", null] }, config: { k: 1 } });
kernel.update(first.id, { doc: { name: "first", type: "atom", text: "changed once" } });
kernel.move(leaf.id, root.id);
kernel.remove(inner.id);
kernel.create({ parent_id: kernel.byUrn("sessions")!.id, doc: { name: "0123456789abcdef", type: "atom" } });
kernel.setKeyFingerprint("a-fingerprint-of-no-key");
kernel.close();
const db = new Database(file);
db.run("PRAGMA wal_checkpoint(TRUNCATE)");
db.close(true);
```

The store of format 4 was made by the same script, with the kernel of f9e45dc.
The store of format 5 was made by the same script, with the kernel of 56aaa25.
The store of format 6 was made by the same script, with the kernel of a0ed3e4.
The store of format 7 was made with the kernel of 72972dd, adding `Café Résumé`, a type `note` with `body` (`string`, `search: true`) and `author` (`atom`, `ref: true`, `search: true`), and `Field Notes` of type `note`.

The store of format 8 was made with the same script on the kernel and revision-12 seed of 0c94067.
The store of format 9 was made with the same script on the asynchronous kernel and revision-13 seed of eac199e (each operation awaited), with `await kernel.setSeedRevision(13)` after the fingerprint.
The store of format 10 was made with the same script on the kernel and revision-14 seed of fc74108, adding one atom `by-agent` created by `{ agent: "fixture-agent", for: rootUser }` and `await kernel.setSeedRevision(14)`.
The store of format 11 was made with the same script on the kernel and revision-15 seed of e86ec4d, adding one `agent_trail` entry for `by-agent` and `await kernel.setSeedRevision(15)`.
The store of format 12 was made with the same script on the kernel and revision-16 seed of 83cba39, adding one `agent_trail` entry for `by-agent`, one `atom.file.markdown` (`sample.md`), and `await kernel.setSeedRevision(16)`.
The store of format 13 was made with the same script on the kernel and revision-17 seed of 29c0f87, adding one `agent_trail` entry for `by-agent`, one `atom.file.markdown` (`sample.md`), and `await kernel.setSeedRevision(17)`.
The store of format 14 was made with the same script on the kernel and revision-17 seed of b0677a2, adding one format-14 `draft` row (without `base`) and one `opened` row for `sample.md`.
The store of format 15 was made with the same script on the kernel and revision-17 seed of 7c3bdeb, adding `file 2`, `file 10`, `drafts`, and `Work` under `notes`, one format-15 `draft` row with `base: "sha256-format15-base"`, and one `opened` row for `sample.md`.
The store of format 16 was made with the same script on the kernel and revision-17 seed of 2aaa9253 (same Format 16 schema as `a0df697f`), adding one Bin entry `fixture-bin-16` (`bin_atom` row `trashed.md`).
