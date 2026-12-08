---
tags:
  - atom
  - kernel
  - sqlite
  - bun
  - performance

summary: |
  The kernel of Atom is one class, Kernel, over one table in a SQLite store inside the process
  (bun:sqlite). Its operations are synchronous. One that writes is one transaction, and one
  that asks several things reads them from one state, so nothing comes between what it checks
  and what it does. A path is the ids joined by a slash, a subtree is a range of paths, a
  permission is answered in a few index searches written in code, and a page mark is sealed.

queries:
  # Questions
  - "How is the kernel of Atom made?"
  - "How does Atom store an atom?"
  - "Which tables does Atom have?"
  - "Why are the operations of the kernel synchronous?"
  - "How does Atom find everything below an atom?"
  - "How does Atom move a subtree?"
  - "How is a permission checked in the kernel?"
  - "Why does the kernel use bun:sqlite and not Bun.SQL?"
  - "How fast is the kernel of Atom?"
  - "How do I run several operations of Atom as one?"
  - "How is the mark of a page made?"
  - "Which version of SQLite does Atom need?"
  - "How do I change the format of the store?"

  # Noun/keyword phrases
  - "Kernel"
  - "Kernel.open"
  - "asModel"
  - "kernel.transaction"
  - "kernel.close"
  - "src/kernel/kernel.ts"
  - "src/kernel/store.ts"
  - "src/kernel/mark.ts"
  - "src/kernel/failures.ts"
  - "STATEMENTS"
  - "FORMAT STEPS DERIVED PLAN"
  - "atom table"
  - "store table mark_key"
  - "atom_ix_sibling atom_ix_path atom_ix_urn_one atom_ix_member"
  - "bench/targets.ts"
  - "durability full normal"
  - "wait option"
  - "explain query plan"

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

const atom = Kernel.open("atom.sqlite");          // or Kernel.open() for a store in memory
const folder = atom.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } });
atom.create({ parent_id: folder.id, doc: { name: "first", type: "atom", text: "..." } });
atom.children(folder.id).atoms;                   // a page: { atoms, next }
atom.close();
```

`Kernel.open(file, { durability, wait })` takes two choices: how a write is put on the disk
(below), and how long an operation waits, in milliseconds, for another Atom that is writing
to the same store (5,000 unless said; `Infinity` for as long as it takes).

## Synchronous, and whole

The store is in the process, so nothing is waited for. Every operation of `Kernel` returns
its result, not a promise.

- **An operation that writes is one transaction.** Nothing comes between what it checks (is
  the name free, is the parent there, is this a cycle, is it too deep) and what it writes.
- **An operation that asks several things reads them from one state.** `can`, `childrenAs`
  and `subtree` each run several statements; they run in one read transaction. Without it,
  a second Atom writing to the same file could change the store between two of those
  statements, and the answer would be one that was true in no state of the store.

That is how the kernel keeps its rules by code alone, also with several Atoms on one file
(ST1). `kernel.transaction(() => { ... })` runs several operations as one.

`asModel(kernel)` gives the same kernel the promise shape of `Model`, which the contract is
written against and which a store that is not in the process will need.

## Two tables

`atom` holds the atoms:

| Column | |
| --- | --- |
| `id`, `parent_id`, `doc`, `config`, `urn`, `revision`, `created_at`, `updated_at`, `created_by`, `updated_by` | the record |
| `path` | the ids from the root to the atom, joined by `/` |
| `name`, `type`, `system` | what the doc says, repeated so that it can be found and ordered without reading the doc; the kernel writes them with every doc |

`store` holds the little the store has to know about itself: today one row, the key the
marks of pages are sealed with.

Four indexes, all derived (ST3): one name among the children of one parent
(`atom_ix_sibling`, which also lists children in the order of their names), the path
(`atom_ix_path`), one atom to a urn (`atom_ix_urn_one`), and the memberships of a user
(`atom_ix_member`). The kernel checks the rules itself, inside the transaction that writes;
the unique indexes stand behind those checks.

## A subtree is a range

Everything below an atom has a path that starts with the atom's path and a slash. In the
order of the index those paths lie together, so "the atom and everything below it" is one
equality and one range. A move rewrites the front of each path in that range in one
statement; a remove deletes the range. A page of a subtree is a walk along that range from
the mark of the page before, so the size of the subtree does not matter to it.

## A permission is a few searches, in code

1. The grant lists of the atoms on the path, in one search; the deepest one governs.
2. The grant that list has for the user, in one search.
3. The memberships of the user, and for each group the grant the list has for it.
4. Is the role of the grant a role, and does it have a child named by the permission.

The work grows with the groups of one user, not with the length of a grant list.

Listing as a user does step 1 once for the parent, then looks at the children a portion at
a time in the order of their names, without their docs, finds which of them have a list of
their own in one more search, and asks each list once. It stops when the page is full, or
after looking at 10,000 children, and says where to go on. What is shown is read whole at
the end, in one search.

These are steps in code on purpose. Written as one statement with joins, the store planned
the same rule as a read of the whole index: 1.6 ms a question at 100,000 atoms, and growing
with the store. As steps it stays flat. Every statement of the kernel is in one list,
`STATEMENTS`, and a test asks the store for its plan of each and fails when one of them
reads the whole table.

## A mark is sealed

The mark of a page says where the next one begins: a name, or a path. It can be the name
of a child that the one who carries the mark may not see. So a mark is sealed
(`src/kernel/mark.ts`, AES-256-GCM with the key in the `store` table) together with the
list it is for: which parent, which user, which permission. Only an Atom on the same store
can read it, and only for that list.

## The format, and how it changes

`src/kernel/store.ts` has all of it: `FORMAT` (the number this Atom writes), `STEPS` (the
statements from each format to the next), `DERIVED` (the indexes), `PLAN` (the two
together, which a test replaces with one that is a format ahead).

To change what is stored: add an entry to `STEPS` and raise `FORMAT`. Never edit a step
that is on `main`. Then write a store with the Atom of the format before, put it in
`src/kernel/fixtures/`, and let `store.test.ts` open it. To change an index: change
`DERIVED`, under a new name; that is not a format.

Opening a store reads its format before it sets anything, takes the store for itself,
reads the format again, and only then upgrades: several Atoms that open an older store at
the same moment upgrade it once.

## What is on the disk

A store is opened so that what an operation has answered is on the disk (ST10): SQLite syncs
at every commit, and on macOS the system is asked not to keep the write back.
`Kernel.open(file, { durability: "normal" })` syncs less often and writes about two and a
half times as fast; the last operations before a loss of power can then be lost.

## Why bun:sqlite

Measured on the same operations, `bun:sqlite` was about 2.3 times as fast as `Bun.SQL` with
its SQLite adapter for inserts and for reads by id. More than the speed: it is synchronous,
which is what lets one operation be one uninterrupted transaction. `Bun.SQL` is where a
store shared by several kernels over a network (PostgreSQL) will come from, behind the same
contract (ST9).

On macOS Bun uses Apple's SQLite, elsewhere its own. The kernel needs SQLite 3.38 or newer:
`strict` tables (3.37), the JSON functions `json_each` and `json_extract` built in (3.38),
`VACUUM INTO` (3.27), indexes on an expression and partial indexes (older). The tests pass
on Apple's 3.54 and on the 3.54 Bun brings.

## How fast

`bun bench/targets.ts 100 normal` and `bun bench/targets.ts`, on a store in a file with
1,010,101 atoms (Bun 1.4.5, macOS, Apple silicon). The targets are for the 99th of a
hundred answers.

| Operation | Target | Mean | 99th | Worst |
| --- | --- | --- | --- | --- |
| read an atom by id | under 1 ms | 6 µs | 10 µs | 0.3 ms |
| may the user read it, four levels down | | 34 µs | 46 µs | 0.5 ms |
| list 100 children | | 71 µs | 0.2 ms | 0.9 ms |
| list 100 children with the permission check | under 5 ms | 306 µs | 0.5 ms | 1.2 ms |
| create an atom, as a transaction of its own (durability normal) | | 126 µs | 0.5 ms | 31 ms |
| create an atom, as a transaction of its own (durability full) | | 299 µs | 2.0 ms | 18 ms |
| move a subtree of about 10,200 atoms | under 100 ms | 42 ms | | |
| remove a subtree of about 10,200 atoms | | 128 ms | | |

Creating the million atoms took 11 s (about 90,000 a second, 10,000 to a transaction). The
store is 352 MB; the process used 47 MB. Reads do not depend on the durability. The worst
of a hundred thousand answers moves from run to run; the 99th does not.

The test workflow runs the same measurement, small, on Linux and on macOS with every pull
request. Not measured yet: many requests at once.

## Related

- `contract/the-store-and-its-upgrades.md`: the format of the store and how it changes
- `how-is-atom-built.md`: the decisions and the targets
- `how-is-a-change-made.md`: who reads a change to the kernel
