---
tags:
  - atom
  - contract
  - store
  - upgrade
  - migration
  - schema

summary: |
  An upgrade of Atom never asks anyone to think about a database schema. The kernel defines
  every rule and the store may help to keep it, what is stored is small and stays, what can
  be computed is rebuilt and not migrated, an upgrade is automatic, forward only and whole, a
  copy is made first, and every format that was on main stays openable. A store and its copies
  are for their owner alone. Rules ST1 to ST19. The store is at format 20: format 3 added the
  record of what changed (`the-record-of-changes.md`), format 4 the index of names (SC12 in
  `the-shell-screens.md`), format 5 its full-text table without a copy of the names, format 6
  the folding of names that composes first and knows Turkish's i, format 7 the vault secret
  folder rebuilt out of the index of names (`the-vault.md`, VT13), format 8 accent-stripped
  name keys and trigrams, deletion keys (`name_del`), the word index of atoms' text (`atom_text`,
  `atom_text_row`), and per-type search-path fingerprints (`type_search`) (`the-search.md`, SR10),
  and format 9 the kept seed folder `system/recoveries` and `atom.recovery` (`the-owner.md`, OW9, W17, SU8),
  and format 10 who an agent wrote for: `created_via` and `updated_via` beside an atom's
  `created_by` and `updated_by`, and `for_user` and `allowed_by` in a change (`the-agents.md`,
  AG12, C2, C3), format 11 the operational `agent_trail` (30-day per-agent write trail with
  replaced doc/config/urn for put-back, capped at 10,000 changes and 256 MiB per owner) and
  `agent_reads` (approximate daily UTC read counts per agent) tables (`the-agents.md`, AG13),
  format 12 the closed 5-URN `type/atom.file*` allowlist for `atom_text` search indexing so
  Format-11 Atoms refuse Format-12 stores instead of wiping file text indexes (`the-files.md`, FL9),
  format 13 the reserved built-in app scope `registry/avioos` in `W17` `KEPT` so Format-12
  Atoms refuse Format-13 stores instead of allowing HTTP mutations under `@avioos` (`the-files.md`, FL10, FL14),
  format 14 the operational non-atom tables `draft` (per-user unsaved drafts, <= 1 MiB each,
  <= 50/user), `opened` (per-user last 50 recently opened atoms), and `bin`/`bin_atom`/`bin_grant`
  (30-day Bin for eligible deletes up to 5,000 atoms / 32 MiB and 10,000 entries / 256 MiB per owner),
  and format 15 the nullable `base` text-hash column on `draft` (`doc.sha256` for files, or `null`
  when unknown / for types without one) so renames, moves, and config edits do not falsely trigger
  a text conflict, and format 16 the `atom.sort_key` column, derived `atom_ix_order` index, and
  `store['sorting']` mark for natural, case- and accent-folded name ordering (`H14`, `ST19`),
  and format 17 internal nullable `atom.text_by`, `atom.text_via`, `bin_atom.text_by`, and
  `bin_atom.text_via` beside the empty link tables `atom_edge`, `atom_link_pending`, `link_wake`,
  and `bin_link` with their four indexes (`the-meaning-and-relations.md`, `GR1` to `GR3`), and
  format 18 write-time `'link'`, `'ref'`, and `'trigger'` edge sync, Bin link anchors (with
  waiting links kept as `to_id = ''`), and delete/kept-out incoming `'link'` demotion to
  `atom_link_pending` (empty SQL step on SQLite and PostgreSQL so Format-17 Atoms stop, `ST12`),
  and format 19 derived vector storage (`atom_vec`, `vec_state`, `vec_queue` with their four
  indexes, excluded from `ST8` exports; `the-meaning-and-relations.md`, `SM6`–`SM10`, `SM12`),
  and format 20 derived tag storage (`atom_tag` and `atom_tag_ix_key`, excluded from `ST8` exports)
  plus partial unique indexes `atom_edge_ix_quote_one` and `atom_edge_ix_supersedes_one`
  (`the-meaning-and-relations.md`, `GR8`).

queries:
  # Questions
  - "How is the database schema of Atom upgraded?"
  - "Do I have to run migrations when I upgrade Atom?"
  - "What happens to my data when I install a newer Atom?"
  - "Can I go back after an upgrade of Atom?"
  - "Why are the rules of Atom not in the database?"
  - "How do I move Atom from one kind of store to another?"
  - "Can I get all my atoms out of Atom?"
  - "Which databases does Atom support?"
  - "Does Atom run on PostgreSQL?"
  - "Can two Atoms use the same store?"
  - "Which format is the store of Atom at?"
  - "What did format 3 of the store add?"
  - "What did format 4 of the store add?"
  - "What did format 5 of the store add?"
  - "What did format 6 of the store add?"
  - "What did format 7 of the store add?"
  - "What did format 8 of the store add?"
  - "What did format 9 of the store add?"
  - "What did format 10 of the store add?"
  - "What did format 11 of the store add?"
  - "What did format 12 of the store add?"
  - "What did format 13 of the store add?"
  - "What did format 14 of the store add?"
  - "What did format 15 of the store add?"
  - "What did format 16 of the store add?"
  - "What did format 17 of the store add?"
  - "What did format 18 of the store add?"
  - "What did format 19 of the store add?"
  - "What did format 20 of the store add?"
  - "Can a write be lost when the power goes?"
  - "How long does Atom wait for a store that is locked?"
  - "What happens to an Atom that is running when the store is upgraded?"
  - "What happens when two Atoms upgrade the same store at once?"
  - "How do I go back to the store before an upgrade?"
  - "What are the -wal and -shm files beside the store?"
  - "Can I delete the .copy file beside the store?"
  - "Who can read the store file of Atom?"
  - "Why does Atom refuse to upgrade my store?"
  - "Is a page mark still good after an upgrade?"
  - "Do I have to stop Atom before I upgrade it?"
  - "Can I copy the store file to another machine?"

  # Noun/keyword phrases
  - "schema upgrade"
  - "migration"
  - "store version"
  - "backup before upgrade"
  - "derived indexes"
  - "embedded store and PostgreSQL"
  - "export all atoms"
  - "rules ST1 to ST19"
  - "kernel.reading"
  - "input.invalid inside kernel.reading"
  - "-wal and -shm files beside the store"
  - "format-1.copy"
  - ".part file beside the store"
  - "busy_timeout"
  - "file mode 0600 of the store"
  - "mark_key"
  - "wait option of Kernel.open"
  - "src/kernel/fixtures"
  - "format of the store"
  - "format 18"
  - "format 19"
  - "format 20"
  - "durability"
  - "SQLite and PostgreSQL"
  - "two requests at once"
  - "unique index, lock, serializable transaction"

  # Imperative/task forms
  - "Upgrade Atom to a newer version"
  - "Go back to the store before an upgrade"
  - "Decide whether a change needs a migration"
  - "Add a field without a schema change"

  # Symptoms
  - "the store is newer than this Atom"
  - "an upgrade stopped half way"
  - "two atoms with the same name under one parent after concurrent requests"
  - "a schema change broke an installation"
  - "store.busy"
  - "store.failed"
  - "database is locked"
  - "store.too_new on an Atom that was running fine"
  - "the store is broken after I put the copy back"
  - "store.closed"
  - "the store cannot be brought to format"
  - "input.invalid when opening a store"
  - "a -shm file appeared beside a store that was refused"
---

# The store and its upgrades

Decided for the new Atom. They are tested in `src/kernel/store.test.ts`, ST8 in
`src/cli/export.test.ts` (`avioos export` / `avioos import`, `CL6` & `CL7` in `the-cloud.md`),
and ST9's PostgreSQL store in `src/kernel/postgres.test.ts` (run locally via `bun run test:cluster`,
or `bun test` with `AVIOOS_TEST_POSTGRES` set), except the words "on the disk" in ST6 and ST10, which no
test can show without cutting the power, and the word "before" in ST15, which only an Atom that
died at that moment would show.

| Rule | |
| --- | --- |
| ST1 | **The kernel defines every rule; the store may help to keep it.** Path, uniqueness, cascade and permissions are stated once, in the kernel and in the contract, and a change of a rule is a change of code. A rule about more than one row (a name among its siblings, the paths of a subtree in a move, a remove with everything below) has to hold when two requests arrive at once, and whatever is asked of the store (an atom, may this user, what may this user see, what is below this atom) is answered from one state of it. An embedded store does both with transactions: one for each operation that writes, one for each question. A store that several kernels share over a network has to back the rules with what it offers: a unique index, a lock, a serializable transaction. |
| ST2 | **What is stored is small and stays.** The atoms are in one table, with the fields of the record. A field of a doc is never a column of its own; the name, the type, the system mark and the path are kept beside the doc only as repeats of what the doc and the place of the atom say, written by the kernel and by nobody else. Beside the atoms the store keeps the little it has to know about itself: its format, the key of its marks, the fingerprint of the key of the installation, when a server has given it one (A45), and `seed_revision`, the revision of the seed the store has (`the-seed-upgrades.md`, SU2). And, from format 3 on, the record of what changed: the last hundred thousand changes of its atoms, each a row that says which atom, what happened and who asked, and nothing of what an atom holds (`the-record-of-changes.md`); it cannot be computed from the atoms, and it is bounded. From format 4, also the index of names (SC12): the folded name and its words, a full-text index of the name (from format 5 without a copy of it), and the row of each; and, in its table of what it knows of itself, for which folders that index was built and with which folding of names (`name_index`). From format 8 (`the-search.md`, SR10), also accent-stripped name keys and trigrams (SR1), deletion keys (`name_del`, SR2), the contentless word index of atoms' text (`atom_text`) and its row map (`atom_text_row`, SR5), and per-type search-path fingerprints (`type_search`, SR5). From format 10 (`the-agents.md`, AG12), `atom` keeps `created_via`/`updated_via` and `change` keeps `for_user`/`allowed_by`; from format 11 (`the-agents.md`, AG13), operational non-atom tables `agent_trail` (30-day bounded write history for put-back) and `agent_reads` (approximate daily UTC read counts) sit beside the atoms; from format 14 (`the-api.md`, `the-cloud.md`), operational non-atom tables `draft`, `opened`, `bin`, `bin_atom`, and `bin_grant` sit beside the atoms (excluded from `ST8` exports, preserved in upgrade copies, and removed with expired Bin purges or permanent deletes); and from format 15, `draft` adds nullable `base` (`doc.sha256` of the text the draft began on for files, or `null` when unknown / for types without one — a `null` base is treated as unknown so a differing revision triggers the FL15 conflict rather than overwriting silently); and from format 16 (`#309`, `H14`, `ST19`), `atom` keeps `sort_key` beside `name` (a computed repeat, written by the kernel's single atom writer and never answered) with `atom_ix_order` on `(coalesce(parent_id, ''), sort_key, name)` and `store['sorting']` holding the `SORTING` fingerprint; and from format 17 (`the-meaning-and-relations.md`, `GR1` to `GR3`), internal nullable `atom.text_by`, `atom.text_via`, `bin_atom.text_by`, and `bin_atom.text_via` sit beside the empty link tables `atom_edge`, `atom_link_pending`, `link_wake`, and `bin_link` and their four indexes (`atom_edge_ix_to`, `atom_edge_ix_link_one`, `atom_link_pending_ix_key`, and `link_wake_ix_atom`). The derived index `atom_ix_bin_link_from_key` on `bin_link` came later, without a format (ST3). Format 20 (`GR8`, `GR9`, `GR10`) adds `atom_tag` (PK `(atom_id, tag_key, source)`) with `atom_tag_ix_key`, excluded from `ST8` exports, plus `atom_edge_ix_quote_one` and `atom_edge_ix_supersedes_one` (on delete/Bin/kept-out, `cleanGoingLinks` demotes incoming `'link'` and `'supersedes'` rows to `atom_link_pending` while `bin_link` stays `'link'`-only). |
| ST3 | **What can be computed is not an upgrade.** Indexes, search tables and whatever the kernel holds in memory are derived from the atoms. Atom makes what is missing when it opens a store, and drops what an earlier Atom made and it has no use for; changing one is not a migration. An index that an Atom does not know is left alone: it is of an Atom that may have the store open. The index of names (SC12) and the word table of text (SR5, SR10) are derived too, but are formats: the kernel writes them with every write, from a folding of its own, and an Atom that did not know them would write atoms without them; so they came with formats 4 to 8, and an older Atom stops (ST12). They are built anew, holding the store, where never built, or built for other folders or with another folding/accent-stripping fingerprint (SC12, SC13, SR10), or where `store['sorting']` is missing or different (ST19). So is `sort_key` (format 16, ST19). Format **12** (`FL9` in `the-files.md`, empty SQL step on SQLite + PostgreSQL) adds the closed 5-URN `type/atom.file*` `atom_text` allowlist so Format-11 Atoms refuse to open Format-12 stores (`ST12`) instead of wiping file text indexes. Format **13** (`FL10`/`FL14` in `the-files.md`, empty SQL step on SQLite + PostgreSQL) adds `registry/avioos` to `W17`'s `KEPT` set per `SU8` so Format-12 Atoms refuse to open Format-13 stores instead of allowing writes under `@avioos`. Format **18** (`GR1`–`GR3` in `the-meaning-and-relations.md`, empty SQL step on SQLite + PostgreSQL) writes `'link'`, `'ref'`, and `'trigger'` edges on save, Bin, delete, kept-out, and Copy so Format-17 Atoms refuse to open Format-18 stores (`ST12`). Format **19** (`SM6`–`SM10` in `the-meaning-and-relations.md`) adds the derived tables `atom_vec`, `vec_state`, and `vec_queue` (`vec_queue` enqueues and delete/Bin/kept-out cleanup run in the same transaction as the atom; `VecFiller` populates `atom_vec`/`vec_state` asynchronously), so Format-18 Atoms refuse to open Format-19 stores (`ST12`). Format **20** (`GR8`, `GR9`, `GR10` in `the-meaning-and-relations.md`) adds derived `atom_tag` and `atom_tag_ix_key` (maintained in the same write transaction and rebuilt on `ST8` import/index rebuild, backfilled in bounded batches on upgrade) alongside `atom_edge_ix_quote_one` and `atom_edge_ix_supersedes_one`, so Format-19 Atoms refuse to open Format-20 stores (`ST12`). |
| ST4 | **The store knows its version.** A store carries the number of its format. Atom refuses a store that is newer than itself with `store.too_new`, and does not write to it: its file and its log are the same to the byte afterwards. A store whose format cannot be looked at (another has it for itself alone: `store.busy`; it is not a store: `store.failed`) is refused too, and is not opened another way to find out. A SQLite without the FTS5 full-text indexes (`trigram` and `unicode61` with `prefix='3'`, SQLite 3.43 or later, `contentless_delete=1`) opens no store, and makes none: `store.unsupported` (SC13, SR10). |
| ST5 | **An upgrade is automatic, forward only and whole.** Starting a newer Atom on an older store runs the steps between the two versions in one transaction. Either all of them hold or the store is as it was: an upgrade that could not be done fails with `store.failed`, and can be tried again. Several Atoms that open an older store at the same moment upgrade it once. An older Atom that is writing to the store does not have to be stopped first: the newer one waits for its turn as any Atom that writes does (ST11), and the older one stops when the store is newer than it (ST12). |
| ST6 | **Before an upgrade there is a copy.** For a store in a file, Atom writes a copy next to it before the first step (`<file>.format-<n>.copy`), asks the system to put it on the disk, and says where: the kernel to who opened it, and a server in its log when it starts. The copy is the store as it was at the upgrade: Atom holds the store while it writes it. A copy from an earlier attempt is replaced by the newer one, which holds what was written since. |
| ST7 | **Every format that was on `main` stays openable.** A store of each format is kept in this repository, written by the Atom of that time (`src/kernel/fixtures/`), and the tests open each of them with the current Atom, look at what is in it, and put it under the contract — in CI's full tier, and in the fast tier where RT2 widens it. A step of a format is never edited once it is on `main`: a test keeps the fingerprint of the steps of each. |
| ST8 | **Everything can leave.** All atoms, not only the system atoms, can be written as a snapshot and loaded into an empty store, of the same or of another kind. This is also the way from one kind of store to another. |
| ST9 | **Every kind of store passes the same contract, also under load.** The rules run against each store Atom can use, and with them tests in which several Atoms, as processes of their own, make the same atoms at the same moment (each is made once), move one subtree while atoms are made in it (the tree stays whole), and change who may do what, or where an atom lies, while the question is asked (the answer is never one that was true in no state). Each of these tests checks that the Atoms were at it at the same time. |
| ST10 | **What an operation has answered is on the disk.** A store is opened so that a commit is synced before the operation returns, also against a loss of power. A store can be opened to be faster (`durability: "normal"`): then the last operations before a loss of power can be lost, and the store stays whole. That is a choice someone makes, not the default. The archives of the registry, which lie beside the store, are synced before the version that names them is made; on macOS only as far as the system's own sync goes (G21). |
| ST11 | **An Atom waits for another that is writing.** More than one Atom can have one store open. One that wants to write while another does waits: five seconds unless it was opened with another `wait` (milliseconds; `Infinity` for as long as it takes; anything that is not a time is refused with `input.invalid`), and fails with `store.busy` when that is not enough. A read does not wait for a writer. |
| ST12 | **An Atom that is open stops when the store becomes newer than it.** From format 2 on: when another Atom has brought the store to a newer format, the one that was open refuses whatever it is asked next, a read as well as a write, with `store.too_new`. It never reads or writes a format it does not know: the format is read from the same state of the store as the answer. The Atom of format 1 did not do this (see below). |
| ST13 | **An Atom that was closed stays closed.** Closing lets go of the store. Whatever is asked of it afterwards is refused with `store.closed`. Closing in the middle of a transaction is refused with `input.invalid`. |
| ST14 | **A store is its owner's.** The file of a store that Atom makes, what the store keeps beside it, and every copy of it can be read and written by their owner and by nobody else (mode 0600). A store that was there keeps the mode it has, and its copy takes the same. The folder of the registry's archives is made for its owner alone to open (0700), and each archive in it is its owner's alone to read (G21). |
| ST15 | **A copy does not hold the key of the store's marks.** The key is taken out of a copy, and written over, before the copy gets its name, whether the upgrade it was made for then holds or not. The store keeps its key: a mark given before an upgrade can still be read after it (what a new order does to it is said below). The fingerprint of the key of the installation, which is no secret, stays in the copy. |
| ST16 | **An upgrade asks first whether the store can be what the newer Atom needs.** The Atom of format 1 kept fewer limits. A store that holds what this Atom does not allow (an id longer than Atom gives or with a slash in it, an atom whose path is not its parent's path and its own id, a name, a type or a urn over 255 bytes, a urn that is empty, a doc or a config that this Atom would not take, an atom below level 64, a name, a type or a system mark that is not what the doc says, a grant list with more than a thousand grants to groups, a grant over a kibibyte) is not upgraded: `store.failed` says what is in the way and which atom, and the store is as it was. |
| ST17 | **What is given to open a store is a path, and its options an object.** Or nothing, for a store in memory and for the options. Anything else, a `durability` that is neither `full` nor `normal` included, is refused with `input.invalid`; a path that the system cannot take is `store.failed`. |
| ST18 | **A reading is for reads.** Several reads asked as one reading are answered from one state of the store, and hold no other Atom from writing. A write inside a reading, also a transaction inside it, is refused with `input.invalid`: there it could neither wait for another Atom (ST11) nor see what was written since the reading began. |
| ST19 | **The sort key knows its version of Unicode.** `store['sorting']` holds a fingerprint (`SORTING`) derived from `FOLDING`, a rule version, the runtime Unicode and ICU versions (plus `os.release()` on macOS, where Bun uses system ICU), and digit/astral samples, kept separately from `name_index` and preserved in upgrade copies. At open, before anything is answered, an Atom whose `SORTING` differs recomputes every `atom.sort_key` in bounded batches inside one transaction, writing only rows whose key changed, and updates `store['sorting']`. An Atom that finds it missing or different also marks, in the same transaction, the indexes of names and text (SC12) to be built anew before anything is answered, as an Atom with another folding may have written names since. A new version of macOS does this too. Any write transaction that writes an atom's name (on both SQLite with several Atoms on one file and PostgreSQL) checks `store['sorting']` once and deletes it in the same transaction when it differs from its own `SORTING`, so the next open rebuilds; no write is refused. A row written by another version may stand out of place until the next open; pages show every row once, unless that very row is removed or renamed, or the keys are made anew, between two pages. |

## Two kinds of store

| Store | For | State |
| --- | --- | --- |
| SQLite, in the process | one machine: local and self-hosted. The default | exists |
| PostgreSQL | several Atoms as a cluster in a cloud | exists (`the-cloud.md`, CL1 to CL5) |

They are two kernels under one contract, each written in the terms of its store, and what
the contract says is what makes them one product: the order of a list is natural, case- and
accent-folded name order with raw name in UTF-8 byte order breaking ties (H14), a change is counted by the store and not read from a clock (R12), and a rule
about more than one row holds under load (ST9). The way from one to the other is ST8: all
atoms out of one store and into the other.

More than one Atom can open the same SQLite file, for example a command beside a running
server (ST11). The store does not hand itself on in turns. One that waits looks again
after a while, and an Atom that writes again and again without rest can take the store
back each time before the other has looked: the one that waits is promised nothing before
its `wait` is over, and then gets `store.busy`. A tool that writes in a loop beside a
server should rest between its writes, or do its work in few transactions. `wait` is what
SQLite calls `busy_timeout`.

## The files beside the store

| File | |
| --- | --- |
| `<file>` | the store |
| `<file>-wal`, `<file>-shm` | the store's log of its last writes and the index of that log. They belong to the store while an Atom has it open. On some systems (macOS) they stay after the last Atom has closed it: the log empty, its index 32 KiB |
| `<file>.format-<n>.copy` | the store as it was before it was brought from format n to a newer one (ST6) |
| `<file>.format-<n>.copy.<id>.part` | a folder in which a copy is being written. One that an Atom left behind when it died is removed at the next upgrade |

After the last Atom has closed it, the store file alone is the store: it can be copied or
moved without the two files beside it, and opens where it is put. After an Atom has died
(the process was killed, the power went), its last writes are in the log: copy all three
files, or open the store once and close it before copying the file alone.

A store that Atom refused was not written to (ST4). When that store had a log, looking at
it can leave a `-shm` file beside it, which any reader of such a store makes; the store
file and its log are as they were.

## Who can read a store

Whoever can read the store file can read every atom in it, and the key its marks are
sealed with. So Atom makes a store, and every copy of one, for its owner alone (ST14), and
writes a copy inside a folder that only the owner can enter until it is whole. An Atom
that dies while it writes a copy leaves that folder behind, with a part in it that can
still hold the key; the next Atom that upgrades the store, or tries to, removes it. It
removes exactly the names its own copies are written under, and nothing else that lies
beside the store. A file named like a copy is a copy: do not use one as a store where it
lies, put it back under the name of the store first (below).

A copy (`<file>.format-<n>.copy`) is not read by Atom again. It holds every atom as of the
upgrade: keep it as carefully as the store, and remove it when nobody will go back to it.
It does not hold the key of the store's marks (the row `mark_key` of the table `store`):
that is taken out of it, and written over, before the copy gets its name (ST15). Whoever
comes to hold a copy cannot read the marks that the store gives out. A copy that is put
back as the store is given a key of its own when it is opened.

The store keeps its key across an upgrade, so a list being read a page at a time goes on after it, unless the format changed the order of that list. Format 16 did (H14): a mark for the children of an atom, or for the roots, given before it begins the list again at its first page, so atoms already read come once more. The marks of a key limited to places and of Activity › Triggers are refused with `page.invalid`. A format that changes the order of a list gives the list a new name in its marks (`children:2`); one that changes what a mark holds gives the store a new key.

## Upgrading an Atom that is running

From format 2 on, nothing has to be stopped by hand: start the newer Atom, and every older
Atom that has the store open is told `store.too_new` at its next operation and does
nothing more (ST12).

The Atom of format 1 did not have that rule. It does not look at the format again once the
store is open, and would go on writing rows of its own format into the newer store. **Stop
every Atom of format 1 before its store is opened by a newer one.**

## What an upgrade asks of a store

Before anything is written, an upgrade asks the store whether it holds something the newer
Atom does not allow (ST16). The Atom of format 1 had no limit on names, docs, depth or
grants, and this Atom relies on those limits: it would answer wrongly, or not at all, for
what breaks them. Such a store is refused with `store.failed`. The failure says
"the store cannot be brought to format 20: it holds ..." (the format of the Atom that asks), with what is in the way and one atom that is. Nothing
is changed and no copy is made. The atom is put right with the Atom of the older format,
and the upgrade is tried again. No Atom of format 1 was ever released, and a store written
through the Atom of this format cannot come to hold any of it.

The ids, the sizes, the levels and the size of a grant are each asked in one read of the
table; whether each atom lies under its parent, in one read with a look at the parent of
each; how many grants to groups a list has, in one read of the grants with a look at the
list of each. The docs
are then read once, each the way the kernel reads a doc when it is given one (R2, R3, R13,
R14), and not by the store's own reader of JSON, which does not read every doc as the
kernel does. Only a store of format 1 is asked: from format 2 on, nothing that breaks
these limits can be written.

What is asked is what the kernel relies on to answer rightly: the limits, the path, and
what is kept beside a doc as a repeat of it. What it does not rely on is not asked: a date
that is not a date is answered as it is stored.

## Going back

To put a store back as it was before an upgrade:

1. Stop every Atom that has the store open.
2. Remove `<file>-wal` and `<file>-shm`. They are of the newer store; left in place, the
   store's log would be read into the copy and break it.
3. Put the copy in place of the store: rename `<file>.format-<n>.copy` to `<file>`.
4. Start the Atom of the older format.

There is one copy for each format a store was brought from. A second upgrade from the same
format (after going back) writes over it. A copy that is to be kept is moved away first.

The system atoms have their own upgrade, and it is not about the schema: bringing a store's
seed forward to a newer `seed/system.yaml` revision (`the-seed-upgrades.md`, SU1 to SU9). A
store keeps `seed_revision` in its `store` table (inferred once for stores started before SU2),
and at start, once the key matches, a newer Atom brings the store forward in one immediate
transaction — adding new seed atoms, updating changed definitions of Atom's own kinds, adding
missing keys to settings, and leaving what people own or removed untouched.
