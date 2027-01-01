---
tags:
  - atom
  - kernel
  - sqlite
  - bun
  - performance

summary: |
  The kernel of Atom is an asynchronous contract (`KernelReader`, `ReadTx`, `KernelWriter`,
  `WriteTx`, `Kernel`) currently implemented over a SQLite store inside the process
  (`bun:sqlite`, CL1). Internal SQLite statement helpers stay synchronous while `reading` and
  `transaction`/`tryTransaction` manage explicit SQLite transactions and savepoints under an
  in-process mutex and per-file write lock so nothing comes between what it checks and what it
  does, also when another Atom has the same store open (ST1). A path is the ids joined by a
  slash, a subtree is a range of paths, a permission is answered in a few index searches
  written in code, and a page mark is sealed.

queries:
  # Questions
  - "How is the kernel of Atom made?"
  - "How fast is a range read in the registry?"
  - "How fast are the names of an atom's children read?"
  - "How does Atom store an atom?"
  - "Which tables does Atom have?"
  - "How does the kernel write the record of changes?"
  - "What does a write cost with the record of changes?"
  - "Why are the operations of the kernel asynchronous?"
  - "How does Atom find everything below an atom?"
  - "How does Atom move a subtree?"
  - "How is a permission checked in the kernel?"
  - "Why does the kernel use bun:sqlite and not Bun.SQL?"
  - "How fast is the kernel of Atom?"
  - "How do I run several operations of Atom as one?"
  - "What does kernel.transaction throw when my own code throws inside it?"
  - "How does an error of SQLite become a failure of Atom?"
  - "How is the mark of a page made?"
  - "Which version of SQLite does Atom need?"
  - "How do I change the format of the store?"
  - "How does Atom look at a store before it opens it?"
  - "How much work does one answer of the kernel do at most?"
  - "How does the kernel list a subtree as a user?"
  - "subtreeAs"
  - "Where is the search code of the kernel?"

  # Noun/keyword phrases
  - "src/kernel/search/"
  - "findAsSqlite"
  - "findAsPg"
  - "Kernel"
  - "Kernel.open"
  - "asModel"
  - "kernel.transaction"
  - "kernel.reading"
  - "subtreeAs closing"
  - "CLOSING_AT_MOST"
  - "input.invalid inside kernel.reading"
  - "kernel.close"
  - "src/kernel/kernel.ts"
  - "src/kernel/search/sqlite.ts"
  - "src/kernel/search/postgres.ts"
  - "src/kernel/store.ts"
  - "src/kernel/mark.ts"
  - "src/kernel/failures.ts"
  - "STATEMENTS"
  - "FORMAT STEPS DERIVED RETIRED PLAN"
  - "atom table"
  - "store table mark_key"
  - "change table number kind from_path was_name atoms"
  - "kernel.changes"
  - "kernel.transaction(work, by)"
  - "key_fingerprint keyFingerprint setKeyFingerprint"
  - "governing listedBelow"
  - "atom_ix_sibling atom_ix_path atom_ix_urn_one atom_ix_kind atom_ix_type_id atom_ix_order"
  - "How do I change the order names are listed in?"
  - "sortKey sort_key SORTING SORTING_VERSION"
  - "src/shared/sort-key.ts"
  - "src/kernel/testing/contend.ts"
  - "bench/targets.ts"
  - "bench/creates.ts"
  - "durability full normal"
  - "wait option"
  - "explain query plan"
  - "LOOK_AT_MOST LIST_LOOK_AT_MOST ASK_AT_MOST"
  - "the first page of the store file, user_version"

  # Imperative/task forms
  - "Open a store of Atom from code"
  - "Add an operation to the kernel"
  - "Add a statement to the kernel"
  - "Measure the kernel against its targets"
  - "Add a format to the store"
  - "Test what two Atoms do at the same moment"

  # Symptoms
  - "no statement of the kernel reads the whole table"
  - "a permission check takes milliseconds"
  - "a query of the kernel gets slower as the store grows"
  - "an operation fails with store.closed"
---

# How is the kernel made?

```ts
import { Kernel } from "./src/kernel/kernel";

const atom = await Kernel.open("atom.sqlite");    // or await Kernel.open() for a store in memory
const folder = await atom.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } });
await atom.create({ parent_id: folder.id, doc: { name: "first", type: "atom", text: "..." } });
(await atom.children(folder.id)).atoms;           // a page: { atoms, next }
await atom.close();
```

`await Kernel.open(file, { durability, wait })` takes two choices: how a write is put on the disk
(below), and how long an operation waits, in milliseconds, for another Atom that is writing
to the same store (5,000 unless said; `Infinity` for as long as it takes).

## Asynchronous, and whole

Every operation of `Kernel` returns a `Promise` matching `Model` (`contract/model.ts`), shared
between SQLite (`bun:sqlite`) and PostgreSQL 16+ (`Bun.SQL`, `CL1`–`CL5` in
`contract/the-cloud.md`). On SQLite, internal statement helpers stay synchronous with an
uncontended fast path (zero extra mutex promises or `AsyncLocalStorage` scopes for single
operations), while explicit `BEGIN DEFERRED`/`BEGIN IMMEDIATE`/`SAVEPOINT`/`RELEASE`/`ROLLBACK`
statements run under a per-connection async mutex and a per-canonical-file in-process write
lock (preventing same-process multi-`Kernel` deadlocks inside SQLite's synchronous C
`busy_timeout`).

- **An operation that writes is one transaction.** Nothing comes between what it checks (is
  the name free, is the parent there, is this a cycle, is it too deep) and what it writes.
- **Whatever is asked is answered from one state of the store.** Every read runs in one
  read transaction, and the first thing it reads there is the format of the store (ST12).
  `can`, `childrenAs`, `subtreeAs` and `subtree` each run several statements; without the transaction, a
  second Atom writing to the same file could change the store between two of them, and the
  answer would be one that was true in no state of the store. And a read of a single atom
  could be a read of a store that another Atom had just brought to a format this one does
  not know.

That is how the kernel keeps its rules by code alone, also with several Atoms on one file
(ST1). `await kernel.reading(async tx => { ... })` answers several reads from one state of
the store through a `ReadTx` handle, without holding another Atom from writing: the server
reads what a request asks and whether the user may, in one. It is for reads only: a write
inside it is refused with `input.invalid` (ST18). `await kernel.transaction(async tx => { ... })`
runs several operations as one through a `WriteTx` handle; one inside another is whole in
itself (with O(1) savepoint undo logs for deferred FTS5 updates and commit notifications), so
when it fails and the outer one goes on, nothing of it stays. `tryTransaction` fails
immediately with `store.busy` when contended (VT7). Callers inside `reading`/`transaction`
must use `tx` (which omits `close()` and refuses stale use after the reading or transaction
ends), never the outer
`kernel` handle. Given a user (`kernel.transaction(work, by)`), the operations in it that say
no user are by that one, and none in it can say that it is by nobody, in the atom and in the
record of changes (C3 in `contract/the-record-of-changes.md`): that is how the server writes
all that a request asked for in the name of the one who asks. Who asked is a user's id, or an
agent with the user it acts for (`{ agent, for, allowed_by? }`, AG12 in
`contract/the-agents.md`): the atom names the user in `created_by`/`updated_by` and the agent in
`created_via`/`updated_via`, and the change says the agent as `by` and the user as `for`.
`await kernel.close()` lets go of the store: whatever is asked of that kernel afterwards fails
with `store.closed`, and calling `close()` while any `reading` or `transaction` is active is
refused with `input.invalid` (`ST13`, `CL1`). `R13` (`fits()` in `src/kernel/rules.ts`) also
forbids raw NUL (`\u0000`) in `name`,
`type`, and `urn` (while `doc` and `config` JSON still hold JSON-escaped `\u0000`, CL2).

Every failure leaves the kernel with a name (`contract/failures.md`). The rules the kernel
checks throw their names themselves; what the store refuses (SQLite's own errors) is given
a name in `src/kernel/failures.ts`, and what the system refuses about a file while a store
is opened is `store.failed`. What the work given to `kernel.transaction` throws itself is
the caller's: it undoes the transaction and leaves as it came, whatever it is.

`asModel(kernel)` gives the same kernel the exact `Model` surface the contract is written against.

## The tables

`atom` holds the atoms:

| Column | |
| --- | --- |
| `id`, `parent_id`, `doc`, `config`, `urn`, `revision`, `created_at`, `updated_at`, `created_by`, `updated_by` | the record |
| `created_via`, `updated_via` | the agent that made it and changed it last, where one did (format 10, AG12); empty otherwise |
| `path` | the ids from the root to the atom, joined by `/` |
| `name`, `type`, `system` | what the doc says, repeated so that it can be found and ordered without reading the doc; the kernel writes them with every doc |
| `sort_key` | the name as it is ordered (H14, format 16), computed from it by `sortKey`; never answered |

`store` holds the little the store has to know about itself: the key the marks of pages
are sealed with (`mark_key`), the fingerprint of the key of the installation once a server
has given it one (`key_fingerprint`, A45; `keyFingerprint` and `setKeyFingerprint`), the
revision of the seed the store has (`seed_revision`, SU2 in `contract/the-seed-upgrades.md`;
`seedRevision` and `setSeedRevision`), and the fingerprint of the rules the sort keys were made with (`sorting`, ST19).
An upgrade copy keeps the fingerprint and `seed_revision`, and not the mark key (ST15), so
that a store put back from a copy still knows which key and seed revision are its own.

`change` holds the record of what changed (`contract/the-record-of-changes.md`), since
format 3: one row for each operation that held, written in the transaction of the
operation.

| Column | |
| --- | --- |
| `number` | the key of the table: the first change of a store is 1, each one more than the one before. It is the store's own order of the rows, which a pack of the store (`VACUUM`) keeps |
| `kind` | `created`, `updated`, `moved` or `removed` |
| `id`, `parent_id`, `path`, `name`, `type`, `revision` | the atom as the change left it; as it last was, of one that was removed |
| `at`, `by` | the atom's `updated_at` as the change left it (of one that was removed, the time it went, which is after its last as any change's is), and the user the operation was by, or nothing |
| `from_parent`, `from_path` | of a `moved`: where it lay before |
| `was_name`, `was_type` | of an `updated` that left another name or another type: those it had |
| `atoms` | of a `removed`: how many atoms went |
| `for_user`, `allowed_by` | of an agent's change (format 10, AG12): the user it acted for (`by` is then the agent), and who allowed it where it was held |

Each operation writes its row with one statement, and with one more takes away the row
that it puts out of the last hundred thousand (`CHANGES_KEPT`): the record is bounded, and
so is what a write does for it. It has no index but its key (`kernel.changes(after, limit)`
reads the rows after a number in their order, and the numbers of the oldest row kept and
of the newest (`first`, `last`), each a search in the key). `changes` is one of the reads of a `kernel.reading`, and is refused inside
`kernel.transaction` (`input.invalid`): there it would give numbers that are not there when
the transaction is undone.

From format 11 (`contract/the-agents.md`, AG13), two operational non-atom tables sit beside
the atoms on both SQLite (`STEPS[11]`) and PostgreSQL (`PG_STEPS[11]`, `PG_CORE_DDL`, `PG_INDEX_DDL`):
`agent_trail` (keyed by monotonic `seq`, recording each agent's 30-day writes with the replaced
`was_doc`, `was_config`, and `was_urn` for put-back, bounded at 10,000 entries and 256 MiB per owner
via `agent_trail_ix_owner_at` on `(owner_id, at_ms)`, paginated newest-first via
`agent_trail_ix_agent_seq` on `(agent_id, seq desc)`, and checked for R12 put-back via covering
`agent_trail_ix_agent_atom_rev` on `(agent_id, atom_id, revision)`) and `agent_reads` (primary key
`(agent_id, day)` plus `agent_reads_ix_owner_day` on `(owner_id, day)`, holding approximate daily
UTC read counts flushed additively without emitting `C1` changes, and on PostgreSQL outside
`STORE_WRITE_LOCK`). Both tables are excluded from `ST8` export/import (`CL6`).

`name_key`, `name_del`, `name_text`, `name_row`, `atom_text`, `atom_text_row`, and `type_search` are the search tables (SC12 in
`contract/the-shell-screens.md`, SR1 to SR10 in `contract/the-search.md`), introduced in format 4 (format 5 made `name_text` contentless) and extended to format 8. `name_key` is one tree, without rowid,
keyed by `(word, key, id)`: each name folded whole (`word` 0), folded from each word start (`word` 1), accent-stripped whole (`word` 2), and accent-stripped from each word start (`word` 3), as `fold.ts` folds and strips it: composed (NFC), then SQLite's simple case folding with Turkish's I, ı, İ and i as one, plus Latin/Greek/Cyrillic accent stripping for `word` 2/3 (SR1). `name_del` (`(key, id)`, without rowid) holds one-deletion keys of each name's accent-stripped words of 4+ code points for exact one-edit near matching (SR2). `name_text` is SQLite's FTS5 table (`trigram`, columns `name` and `plain`, no content of its own, `contentless_delete=1`), for names holding three characters or more anywhere; `name_row` maps atom ids to `name_text` rowids (`atom_ix_name_row`). `atom_text` is SQLite's FTS5 word table (`unicode61 remove_diacritics 0 categories 'L* N* Co M*'`, `prefix='3'`, `content=''`, `contentless_delete=1`), holding the joined, accent-stripped text of each atom's type's `search: true` paths as extracted by `src/kernel/text.ts` (capped at 64 KiB, SR4, SR5); `atom_text_row` maps atom ids to `atom_text` rowids (`atom_ix_text_row`), and `type_search` tracks each type's search-path fingerprint so type edits trigger background re-indexing (`src/server/search/sweep.ts`, SR5).
The kernel writes `name_key` and `name_del` in the operation that writes the name, and marks the atom; at
the end of the outermost transaction it writes the marked atoms' rows of `name_text` and `atom_text` as the
store has them then (SQLite's full-text tables write what they hold at every savepoint, which
each operation is). The folders whose atoms are kept out are the server's secret folders,
by their urns, read from `store` (`name_index`) at each write; `name_index` also keeps a fingerprint of the folding the keys were made with (`FOLDING`), and an Atom whose folding is another builds the indexes anew. A move writes nothing to the name indexes.

Nine indexes, all derived (ST3): one name among the children of one parent
(`atom_ix_sibling`, which also gives their names alone in UTF-8 byte order without reading a doc, H20, where the SQLite reads an index on an expression
whole, as 3.54 does; older 3.43 reads each row it finds), natural name order under one parent
(`atom_ix_order` on `(coalesce(parent_id, ''), sort_key, name)`, H14), the path
(`atom_ix_path`), one atom to a urn (`atom_ix_urn_one`), the children of one parent that
are of one type (`atom_ix_kind`, for the grants to groups of a grant list, and the types of
a parent's children, T14), the atoms of one type ordered by `id` (`atom_ix_type_id`,
for the counts of the types, T7, T14, and bounded visible-note counting in `Related`, GR8), the atoms of one type ordered by `(updated_at, id)` (`atom_ix_type_at`, for bounded type-change sweeps, SR5), and the reverse id maps for the FTS5 tables (`atom_ix_name_row` on `name_row`, and `atom_ix_text_row` on `atom_text_row`). The kernel
checks the rules itself, inside the transaction that writes; the unique indexes stand
behind those checks.

## A subtree is a range

Everything below an atom has a path that starts with the atom's path and a slash. In the
order of the index those paths lie together, so "the atom and everything below it" is one
equality and one range. A move rewrites the front of each path in that range in one
statement; a remove deletes the range. A page of a subtree is a walk along that range from
the mark of the page before, so the size of the subtree does not matter to it.

## A permission is a few searches, in code

1. The grant lists of the atoms on the path, in one search; the deepest one governs.
2. The grant that list has for the user, in one search by type and name (`atom_ix_kind`):
   only a grant is read, and a grant is small (P15).
3. The names of the grants to groups of that list, at most a thousand (P13), read from the
   index alone; for each, whether the user is in the `members` child of the group.
4. Is the role of the grant a role, and does it have a child of the type for that, named by
   the permission.

Nothing is searched by the name of the user outside the list: what someone can make
elsewhere (atoms that look like grants or memberships) is never looked at.

A permission named `atom.*` is asked of a system atom as `system.*` (P18). The one named is
looked up when the question begins (an unknown one is refused, P8); the `system.*` beside
it when it is first needed, and where there is none, nothing is asked of a system atom.

Listing as a user does step 1 once for the parent, then looks at the children a portion at
a time in the order of their names, without their docs, finds which of them have a list of
their own in one more search, and asks each list once. It stops when the page is full,
after looking at 2,000 children (`LIST_LOOK_AT_MOST`, P11), or when the next list would take
it over 10,000 grants to groups asked (`ASK_AT_MOST`, P14: a list is asked whole or not at
all), and says where to go on: one answer does a bounded amount of work, whatever the
folder holds. What it reads of grants is bounded too: a grant is at most a kibibyte (P15). What is shown is read whole at the end, sixteen atoms at a
time, and an atom that would take the page over its eight mebibytes is left for the next
(H19).

A subtree as a user (P20) walks the range of paths below the atom in the same way, a
portion at a time and without docs. Each atom inherits what governs the atom it is in,
remembered for the atoms already shown; an atom that is not shown makes the next look begin
after everything below it, so a large part that is hidden is not looked into again. What a
look has already read of it is passed over, and counts against the two thousand: with large
pages, a subtree with much that is hidden can take a few more answers. The bounds are those
of listing children. With a second permission (P19), each
list is asked that too, once, from the same count.

An atom can be asked to be closed (P23): it is shown as it would be, and nothing below it is
read at all. Each look stops at the next closed atom (its path is the last it may read) and
the next look begins after everything below it; a page that ends with it has its mark at
the end of its range. So neither the length of a page nor the time it takes depends on what
is in a closed atom. The server closes the folders of signing in, and those where the registry keeps what it knows of uploads and archives, in every subtree.

These are steps in code on purpose. Written as one statement with joins, the store planned
the same rule as a read of the whole index, and a question took longer the larger the store
was. As steps it does not. The statements of the operations are in one list, `STATEMENTS`
in `kernel.ts`, and a test asks the store for its plan of each and fails when one of them
reads the whole table. (Opening and upgrading a store has statements of its own, in
`store.ts`.) The statements of a search are built in `src/kernel/search/`, five modules for each
store: `sqlite.ts` and `postgres.ts` run a search (`findAsSqlite`, `findAsPg`), `*-index.ts` is
the road over the index, `*-places.ts` the road over the asker's places, `*-partial.ts` the answer
when no atom holds every word, and `*-words.ts` writes, rebuilds and sweeps the search tables.
What both stores share is in `src/kernel/search-rank.ts`. Tests ask for the plans of these too
(`sqliteSearchSql`, `pgSearchSql`). No statement reads into a doc: what a grant says is read in code, so a doc
that the store's own reader of JSON would refuse cannot stop a question.

## A mark is sealed

The mark of a page says where the next one begins: a name, or a path. It can be the name
of a child that the one who carries the mark may not see. So a mark is sealed
(`src/kernel/mark.ts`): AES-256-GCM with a key of the list it is for, made from the key of
the store and the name of the list (which parent, which user, which permission; for a
subtree, where it lies and which atoms it closes). Only an Atom on the same store can read it, and only for that
list. What it holds is filled up to a whole number of blocks of 320 bytes first: a name is
at most 255 bytes, so every mark of a list of children is 464 characters long, whatever
the name it stands for. The mark of a subtree holds a path and is one, two or three blocks
long with the depth of the atom it stands for, which whoever reads the subtree is shown
anyway. Anything longer than a mark of three blocks is refused before any of it is read.

The key of the store is made by the system's generator when a store is first opened, and
is kept in the `store` table (the row `mark_key`). It keeps the marks from the people who
are handed them; whoever holds the store file holds the atoms anyway. The copy that an
upgrade makes is without the key (ST15): it is taken out, and written over, before the
copy gets its name.

## The format, and how it changes

`src/kernel/store.ts` has all of it: `FORMAT` (the number this Atom writes), `STEPS` (the
statements from each format to the next), `DERIVED` (the indexes), `RETIRED` (the names of
indexes of earlier Atoms, to drop), `PLAN` (format, steps, and `after`, steps in code such as `after: { 16: backfillSortKeysSqlite }` in `src/kernel/store.ts`; on PostgreSQL that step runs in the opening loop at `if (step === 16)` in `src/kernel/postgres.ts`; and for the tests alone how many changes the record keeps, `kept`, a whole number of 1 or more; a test replaces with one that is a format ahead).

To change what is stored: add an entry to `STEPS` and raise `FORMAT`. (A format that changes the order of a list gives the list a new name in its marks, such as `children:2`; one that changes what a mark holds also gives the store a new `mark_key` in its steps.) Never edit a step
that is on `main`; a test keeps the fingerprint of each. Then write a store with the Atom
of the format before, put it in `src/kernel/fixtures/`, and add the format to the lists in
`store.test.ts` and `kernel.test.ts`. The formats so far: 1 the table of atoms; 2 the count
of an atom's changes, one atom to a urn, and the table `store`; 3 the table `change`; 4 the index of names (`name_key`, `name_text`, `name_row`, and `name_index` in `store`); 5 the full-text table without a copy of the names; 6 the folding that composes first and knows Turkish's i (a change of the folding is a format); 7 `vault` excluded from the name index (VT13 in `contract/the-vault.md`, fixture `format-6.sqlite`); 8 accent-stripped name keys and trigrams, deletion keys (`name_del`), the word index of atoms' text (`atom_text`, `atom_text_row`), and per-type search-path fingerprints (`type_search`) (SR1 to SR12 in `contract/the-search.md`, fixture `format-7.sqlite`, derived indexes `atom_ix_text_row` and `atom_ix_type_at`); 9 `system/recoveries` kept seed folder for `atom.recovery` marks (OW9 in `contract/the-owner.md`, `W17`, `SU8`, empty SQL step, fixture `format-8.sqlite`); 10 who an agent wrote for (AG12 in `contract/the-agents.md`): `atom.created_via`, `atom.updated_via`, `change.for_user` and `change.allowed_by`, columns only (fixture `format-9.sqlite`); 11 operational `agent_trail` and `agent_reads` tables with their four indexes for 30-day per-agent write history, put-back snapshots, and approximate daily read counts (AG13 in `contract/the-agents.md`, fixture `format-10.sqlite`); 12 the closed 5-URN `type/atom.file*` allowlist for `atom_text` search indexing so Format-11 Atoms refuse Format-12 stores (FL9 in `contract/the-files.md`, empty SQL step, fixture `format-11.sqlite`); 13 `registry/avioos` kept in `W17` `KEPT` so Format-12 Atoms refuse Format-13 stores (FL10/FL14 in `contract/the-files.md`, empty SQL step, fixture `format-12.sqlite`); 14 operational tables `draft`, `opened`, `bin`, `bin_atom`, and `bin_grant` (non-atoms, excluded from `ST8` exports); 15 nullable `draft.base` column (`doc.sha256` of the file text the draft began on, FL15); 16 `atom.sort_key` (H14, ST19), `atom_ix_order`, `store['sorting']`, and fixture `format-15.sqlite` (`PLAN.after[16]` runs `backfillSortKeysSqlite`); 17 internal nullable `atom.text_by`, `atom.text_via`, `bin_atom.text_by`, and `bin_atom.text_via`, `WITHOUT ROWID` tables `atom_edge`, `atom_link_pending`, `link_wake`, and `bin_link` with indexes `atom_edge_ix_to`, `atom_edge_ix_link_one`, `atom_link_pending_ix_key`, and `link_wake_ix_atom`, and fixture `format-16.sqlite` (no table backfill during upgrade; the tables stay empty until format 18); 18 write-time `'link'`, `'ref'`, and `'trigger'` edge sync, Bin link anchors (waiting links kept with `to_id = ''`), and delete/kept-out incoming `'link'` demotion to `atom_link_pending` (empty SQL step on SQLite and PostgreSQL, fixture `format-17.sqlite`); 19 derived vector storage (`atom_vec` normal `ROWID` `STRICT`, `WITHOUT ROWID` `vec_state` and `vec_queue`, indexes `atom_vec_ix_gen`, unique `atom_vec_ix_input`, unique `vec_state_ix_seq`, and `vec_queue_ix_order`, excluded from `ST8` exports, write-tx queue hooks, and fixture `format-18.sqlite`; helpers split into `src/kernel/vec-store.ts`, `src/kernel/vec/store-sqlite.ts`, and `src/kernel/vec/store-postgres.ts`; event-driven hooks `onVecQueued` and `vecDiskBytes`, background `VecFiller` (`src/kernel/vec/filler.ts`) and `VecSync` (`src/kernel/vec/sync.ts`), and server `VecRuntime` (`src/server/vec/runtime.ts`)); 20 derived tag storage (`atom_tag` `WITHOUT ROWID` `STRICT` with PK `(atom_id, tag_key, source)` and index `atom_tag_ix_key`, excluded from `ST8` exports, same-tx tag sync and bounded backfill, plus `atom_edge_ix_quote_one` and `atom_edge_ix_supersedes_one`, and fixture `format-19.sqlite`; pure helpers in `src/kernel/tags.ts`). On PostgreSQL formats 10 and 11 are `PG_STEPS[10]` (plain `ALTER TABLE … ADD COLUMN`, so that a store with a stray column fails at the upgrade) and `PG_STEPS[11]` (`CREATE TABLE agent_trail` / `agent_reads`, followed by `PG_INDEX_DDL`), formats 12 and 13 are empty `PG_STEPS[12]` / `PG_STEPS[13]`, formats 14 and 15 add the operational tables and `draft.base`, format 16 adds `atom.sort_key` with `if (step === 16)` in `src/kernel/postgres.ts` backfilling keys in the opening loop, format 17 (`PG_STEPS[17]`, followed by `PG_INDEX_DDL`) adds `text_by`, `text_via`, and the four link tables, format 18 is an empty `PG_STEPS[18]`, format 19 (`PG_STEPS[19]`, followed by `PG_INDEX_DDL`) adds `atom_vec`, `vec_state`, and `vec_queue`, and format 20 (`PG_STEPS[20]`, followed by `PG_INDEX_DDL` and `if (step === 20)` running `backfillTagsPg`) adds `atom_tag`, `atom_tag_ix_key`, `atom_edge_ix_quote_one`, and `atom_edge_ix_supersedes_one`, run on the upgrade `AVIOOS_UPGRADE_COPY` lets; it waits for the readings of other replicas no longer than `AVIOOS_UPGRADE_SECONDS` (`lock_timeout`), past which the upgrade fails `store.busy` and leaves the store at its format for the next start, and a new store has the columns and tables in `PG_CORE_DDL`; both kernels read who asked with `makerOf` (`src/kernel/rules.ts`). To change an index: put it in `DERIVED` under a new
name and its old name in `RETIRED`; that is not a format.

Opening a store goes in this order:

1. A store that is not there yet is made as an empty file that only its owner can read and
   write (ST14).
2. One that is there is looked at without the right to write (ST4). A store of Atom is in
   write-ahead mode from its first page, so when it has no log beside it, or an empty one,
   its first page says all there is to say: the format is read from the bytes of the file (`user_version`,
   at byte 60), nothing is opened, and nothing is made beside it. That is also how a store
   that was copied alone is read, which Apple's SQLite does not open read-only. When there
   is a log, the store is asked read-only, waiting for another Atom as a statement does. A
   store that is too new, or whose format cannot be found out, is refused here.
3. Then the store is opened to be written, and its format is read again.
4. For an older store, the Atom takes the store for itself, reads the format once more,
   removes what an Atom that died while it wrote a copy left behind, asks whether the
   store holds anything this Atom does not allow (ST16), writes the copy
   through a second connection (which sees the store as it was, because the first has not
   written yet) inside a folder only its owner can enter, takes the key of the marks out
   of the copy, gives it the mode of the store and then its name, and runs the steps.
   Several Atoms that open an older store at the same moment wait for the first, and find
   nothing left to do.
5. What is derived and missing is made (ST3), and when `store['sorting']` differs, sort keys are made anew (`#settleSorting`), and then the indexes of names and text.

**The order of names, and how it changes.** `sortKey` in `src/shared/sort-key.ts` makes the key, for the kernel, the server and the shell alike: the name folded and without accents (`src/shared/fold.ts`), each run of the digits 0 to 9 ordered as a number, zeros in front ignored. To change its rules: change `sortKey` and raise `SORTING_VERSION` in `src/kernel/fold.ts`. That is not a format: each Atom makes the keys anew when it next opens the store (ST19). A change of the folding changes `FOLDING`, and so the keys and the index of names. Never write `sort_key` elsewhere than in `#writeAtomRow` and `#writeAtomPg`.

## Two things at once

What two Atoms do to one store at the same moment is tested with two processes, not argued.
`src/kernel/testing/contend.ts` is a second Atom as a process of its own, with a few things
it can do (make the same names, move a subtree back and forth, hold the store until told to
let go, change who may do what, ask whether a user may, read a subtree or an atom again and
again), and it can stand for an Atom of a later format that died with its last writes in
the log. `store.test.ts` starts one or more of them with `Bun.spawn` and looks at what they
saw and at what is in the store afterwards. Those that are to meet begin at one moment and
say when they began and ended, and the test fails when they did not meet; where one has to
wait for another, the order of what happened is checked, not how long it took. Those that
write again and again rest a millisecond after each write: the store does not hand itself
on in turns, and on a slow machine an Atom that never rests can keep the others out. What
such a test asks is that each of them had its turns, ten at least, not how many more, and
that each had them while all the others were still going: one that a pause of the machine
kept from its turns (a busy runner, a slow disk at its first write) goes on past its time,
and the others with it, until all have had theirs, for at most ten seconds more.

## What is on the disk

A store is opened so that what an operation has answered is on the disk (ST10): SQLite syncs
at every commit, and on macOS the system is asked not to keep the write back.
`Kernel.open(file, { durability: "normal" })` syncs less often and writes two to three
times as fast (the table below); the last operations before a loss of power can then be
lost. The copy that an upgrade makes is synced before it gets its name.

## Why bun:sqlite

Its statement calls are synchronous, which lets the SQLite kernel keep its internal multi-step
operations (`can`, `childrenAs`, `subtree`, `move`, `remove`) uninterrupted inside explicit
transactions with zero per-statement promise overhead, even behind the async `Kernel` contract
(`CL1`). `Bun.SQL` backs the PostgreSQL 16+ kernel (`src/kernel/postgres.ts`) for clusters
sharing one store over a network, behind the same async contract (`ST9`, `CL1`–`CL5`).

On macOS Bun uses Apple's SQLite, elsewhere its own. The kernel needs SQLite 3.43 or newer:
`strict` tables (3.37), the JSON function `json_each` built in (3.38), `VACUUM INTO` (3.27),
indexes on an expression and partial indexes (older), and the full-text index FTS5 with its
`trigram` tokenizer (3.34) and a table that deletes without its content (`contentless_delete`,
3.43), without which no store is opened (`store.unsupported`, SC13). Atom runs on macOS 26
(Tahoe, SQLite 3.51+) or later on Apple silicon and on Linux, and refuses to start elsewhere (A56, `src/server/system.ts`). The tests pass on Apple's 3.54 and on
the 3.54 Bun brings.

## How fast

`bun bench/targets.ts 100 normal` and `bun bench/targets.ts`, on a store in a file with
1,010,101 atoms (Bun 1.4.5, macOS, Apple silicon, the machine otherwise quiet). The targets
are for the 99th of a hundred answers.

| Operation | Target | Mean | 99th | Worst |
| --- | --- | --- | --- | --- |
| read an atom by id | under 1 ms | 6 µs | 9 µs | 0.4 ms |
| may the user read it, four levels down | | 38 to 46 µs | 47 to 74 µs | 0.4 ms |
| list 100 children | | 71 µs | 0.16 ms | 0.4 ms |
| list 100 children with the permission check | under 5 ms | 340 µs | 0.6 ms | 1.0 ms |
| create an atom, as a transaction of its own (durability normal) | | 143 µs | 0.7 ms | 19 ms |
| create an atom, as a transaction of its own (durability full) | | 0.3 to 0.5 ms | 1.4 to 3 ms | 20 ms |
| move a subtree of about 10,200 atoms | under 100 ms | 43 to 53 ms | | |
| remove a subtree of about 10,200 atoms | | 125 to 150 ms | | |

What the index of names (formats 4 and 5) costs, measured on 2026-12-13 with a probe outside the
repository on a store of 100,000 atoms (Bun 1.4.5, macOS, durability normal), against the
kernel of format 3 on the same machine: a create in a transaction of 10,000 takes 22 µs (10
without), one alone 81 µs at the median (44), and a remove of 10,001 atoms 279 ms (44), 197 ms with format 5's table that
deletes without reading the name back. A search on a million atoms took 0.1 to 11 ms. The table
above is of format 3; `bench/targets.ts` is to be run again on format 5.

Creating the million atoms took 12.5 s (about 80,000 a second, 10,000 to a transaction).
The store is 392 MB; the process used 41 MB. Reads do not depend on the durability. Where
the table gives two numbers, they are of different runs: a write that waits for the disk
(durability full) takes what the disk takes at that moment, and has been measured between
0.29 and 0.46 ms on this machine. The worst of a hundred thousand answers moves from run
to run, and so does everything when the machine is busy with something else.

At the end of step 2 (2026-12-10, `bun bench/targets.ts 100 normal`, the same machine) the
targets still hold: read an atom by id 6 µs mean and 11 µs at the 99th; list 100 children
with the permission check 396 µs and 0.68 ms; move a subtree of 10,222 atoms 39 ms; remove
one of 10,197 atoms 147 ms; the million made in 13.2 s.

At the end of step 4 (2026-12-12, the same command, the same machine, busy with other work)
they hold too: read an atom by id 8 µs mean and 15 µs at the 99th; list 100 children with
the permission check 462 µs and 0.79 ms; move a subtree of 10,205 atoms 50 ms; remove one
of 10,214 atoms 211 ms; the million made in 16.0 s.

With the record of changes written (2026-12-13, format 3, the same command, the same
machine, busy with other work) they hold: read an atom by id 6 µs mean and 12 µs at the
99th; list 100 children with the permission check 395 µs and 0.69 ms; move a subtree of
10,193 atoms 38 ms (one change, whatever the subtree holds); remove one of 10,199 atoms
143 ms (one change); the million made in 16.7 s, each with its change and, past the first
hundred thousand, the taking away of an older one. Creating an atom as a transaction of its
own took 182 µs in the mean (durability normal; 143 µs in the table above, without the
record, on a quiet machine). The store is 420 MB, 28 MB more than it was without the
record; what the hundred thousand changes it keeps take of that was not measured.

With the async kernel refactor on format 9 (2026-12-18, `CL1`, same machine, Bun 1.4.5,
darwin arm64, 1,010,101 atoms with all format 8/9 search tables, measured before and after
`bun bench/targets.ts 100 normal` and `bun bench/targets.ts 100 full`), every target holds
with negligible async overhead (and bulk creation sped up in both modes via O(1) savepoint
undo logs — `100 normal` 169.3 s → 168.7 s, `100 full` 175.7 s → 157.6 s):

- `100 normal`: `get` 8.3 µs mean / 15.5 µs p99 (before: 6.9 / 13.1 µs); `can` 56.1 µs mean / 96.2 µs p99 (before: 46.1 / 58.3 µs); `childrenAs` 514.4 µs mean / 0.91 ms p99 (before: 394.1 µs / 0.65 ms); `create` 1.34 ms mean / 15.6 ms p99 (before: 0.98 / 11.5 ms); `move` ~10,174 atoms 59.0 ms (before: 40.2 ms); `remove` ~10,186 atoms 1,503 ms (before: 1,144 ms); 1,010,101 atoms created in 168.7 s (before: 169.3 s); store 796 MB, RSS 102 MB.
- `100 full`: `get` 7.6 µs mean / 14.2 µs p99 (before: 8.0 / 14.5 µs); `can` 51.7 µs mean / 69.7 µs p99 (before: 50.9 / 68.4 µs); `childrenAs` 450.5 µs mean / 0.81 ms p99 (before: 424.4 µs / 0.68 ms); `create` 1.70 ms mean / 12.6 ms p99 (before: 1.43 / 10.7 ms); `move` ~10,192 atoms 40.2 ms (before: 43.1 ms); `remove` ~10,201 atoms 1,178 ms (before: 1,141 ms); 1,010,101 atoms created in 157.6 s (before: 175.7 s); store 795 MB, RSS 99 MB.

With format 10 (agents, 2026-12-19; its four columns and no index), measured on the same
machine while it was busy with other work, so that one run differs from the next more than
`main` differs from this format: `bun bench/targets.ts 20 normal` (202,021 atoms) alternated
three times with `main` at `eac199e`, and `bun bench/creates.ts` (150,000 creates in
transactions of 10,000 on a store without the seed), twice each. Every target holds. In what they measure, the runs of the two
overlap; no difference could be told from the noise:

- the build: 22.7, 42.3 and 25.1 s (`main`: 29.5, 41.8 and 38.9 s);
- `get` 6.8 to 10.4 µs mean (`main`: 7.3 to 13.6 µs); `childrenAs` 417 to 673 µs mean (`main`: 494 to 735 µs); `create` alone 1.08 to 1.73 ms mean (`main`: 1.12 to 1.63 ms);
- `move` of ~10,590 atoms 44 to 87 ms (`main`: 49 to 88 ms); `remove` of ~10,590 atoms 514 to 1,037 ms (`main`: 567 to 877 ms); the store 188 to 189 MB (`main`: 188 MB);
- `bench/creates.ts`: 124.6 and 121.6 µs each (`main`: 150.0 and 119.7 µs).

An earlier measurement of format 10 with an index on `change (by, number desc)` found that
index to cost about 5 to 6% of a write; it was taken out of the format, and AG13 instead
uses the dedicated `agent_trail` table added in format 11 (keeping `change` unindexed and
zero-overhead for non-agent writes).

With format 16 (`atom.sort_key` and `atom_ix_order`, H14, ST19), measured on 2026-12-26 with probes outside the repository (Bun 1.5.0, the same machine), against format 15 at `7c3bdeb`: upgrading a SQLite store of 1,000,207 atoms took 5.7 s, and the store grew from 644 to 775 MB (20 %). The upgrade keeps a copy of the store beside it and writes through the log, so about twice the size of the store must be free while it runs. Upgrading PostgreSQL 17 (a container on the same machine) with 200,000 atoms took 3.1 s; what another replica reads waits that long. A create was 4 to 6 % slower, a rename 3 to 4 %, and a move of one atom about 308 µs, before about 250. `bun bench/targets.ts 10 normal` still meets its targets: moving about 11,000 atoms took 65.7 ms, before 54.0 (target 100).

What the registry asks of the kernel is not in that command. It was measured once each, when
it was made (2026-12-12, the same machine): the names of ten thousand children whose docs
are 20 KB each are read in about a millisecond (H20), where reading the atoms took 53 ms;
and a request for a range was answered in 3 to 5 ms by an entry with 9,999 versions taken
back above the one it gives (G14).

The test workflow runs the same measurement, small, on Linux and on macOS with every pull
request. Not measured yet: many requests at once.

## Related

- `contract/the-store-and-its-upgrades.md`: the format of the store and how it changes
- `how-is-atom-built.md`: the decisions and the targets
- `how-is-a-change-made.md`: who reads a change to the kernel
