---
tags:
  - atom
  - kernel
  - sqlite
  - bun
  - performance

summary: |
  The kernel of Atom is one class, Kernel, over one table in a SQLite store inside the process
  (bun:sqlite). Its operations are synchronous, and each is one transaction, so nothing comes
  between what it checks and what it writes. A path is the ids joined by a slash, a subtree is
  a range of paths, and a permission is answered in a few index searches written in code.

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

  # Noun/keyword phrases
  - "Kernel"
  - "Kernel.open"
  - "asModel"
  - "kernel.transaction"
  - "src/kernel/kernel.ts"
  - "src/kernel/store.ts"
  - "STATEMENTS"
  - "atom table"
  - "atom_ix_sibling atom_ix_path atom_ix_urn"
  - "bench/targets.ts"
  - "explain query plan"

  # Imperative/task forms
  - "Open a store of Atom from code"
  - "Add an operation to the kernel"
  - "Add a statement to the kernel"
  - "Measure the kernel against its targets"
  - "Change the format of the store"

  # Symptoms
  - "no statement of the kernel reads the whole table"
  - "a permission check takes milliseconds"
  - "a query of the kernel gets slower as the store grows"
---

# How is the kernel made?

```ts
import { Kernel } from "./src/kernel/kernel";

const atom = Kernel.open("atom.sqlite");          // or Kernel.open() for a store in memory
const folder = atom.create({ parent_id: null, doc: { name: "notes", type: "atom.folder" } });
atom.create({ parent_id: folder.id, doc: { name: "first", type: "atom", text: "..." } });
atom.children(folder.id);
```

## Synchronous, and one operation is one transaction

The store is in the process, so nothing is waited for. Every operation of `Kernel` returns
its result, not a promise, and runs as one transaction on one thread: nothing comes between
what it checks (is the name free, is the parent there, is this a cycle) and what it writes.
That is how the kernel keeps the rules that are about more than one row by code alone (ST1).

`kernel.transaction(() => { ... })` runs several operations as one.

`asModel(kernel)` gives the same kernel the promise shape of `Model`, which the contract is
written against and which a store that is not in the process will need.

## One table

| Column | |
| --- | --- |
| `id`, `parent_id`, `doc`, `config`, `urn`, `created_at`, `updated_at`, `created_by`, `updated_by` | the record |
| `path` | the ids from the root to the atom, joined by `/` |
| `name`, `type`, `system` | what the doc says, repeated so that it can be found and ordered without reading the doc; the kernel writes them with every doc |

Three indexes, all derived (ST3): one name among the children of one parent
(`atom_ix_sibling`, which also lists children in the order of their names), the path
(`atom_ix_path`), the urn (`atom_ix_urn`).

## A subtree is a range

Everything below an atom has a path that starts with the atom's path and a slash. In the
order of the index those paths lie together, so "the atom and everything below it" is one
equality and one range. A move rewrites the front of each path in that range in one
statement; a remove deletes the range.

## A permission is a few searches, in code

1. The grant lists of the atoms on the path, in one search; the deepest one governs.
2. The grants of that list.
3. For a grant to a group: is the user a child of the group's member folder.
4. Does the role of the grant have a child named by the permission.

Listing as a user does step 1 once for the parent, finds the children that have a list of
their own in one more search, and asks each list once.

These are steps in code on purpose. Written as one statement with joins, the store planned
the same rule as a read of the whole index: 1.6 ms a question at 100,000 atoms, and growing
with the store. As steps it is 36 µs and does not grow. Every statement of the kernel is in
one list, `STATEMENTS`, and a test asks the store for its plan of each and fails when one of
them reads the whole table.

## Why bun:sqlite

Measured on the same operations, `bun:sqlite` is about 2.3 times as fast as `Bun.SQL` with
its SQLite adapter for inserts and for reads by id. More than the speed: it is synchronous,
which is what makes one operation one uninterrupted transaction. `Bun.SQL` is where a store
shared by several kernels (PostgreSQL) will come from, behind the same contract (ST9).

On macOS Bun uses Apple's SQLite, elsewhere its own. The kernel uses nothing that belongs to
one version: tables, indexes on an expression, `json_extract`, `json_each`.

## How fast

`bun bench/targets.ts`, on a store in a file with 1,010,101 atoms (Bun 1.4.5, macOS, Apple silicon):

| Operation | Target | Mean | Worst |
| --- | --- | --- | --- |
| read an atom by id | under 1 ms | 7 µs | 0.6 ms |
| may the user read it, four levels down | | 40 µs | 0.4 ms |
| list 100 children | | 64 µs | 0.3 ms |
| list 100 children with the permission check | under 5 ms | 159 µs | 0.4 ms |
| create an atom, as a transaction of its own | | 123 µs | 18 ms |
| move a subtree of 10,214 atoms | under 100 ms | 39 ms | |
| remove a subtree of 10,208 atoms | | 125 ms | |

Creating the million atoms took 12.6 s (80,000 a second, 10,000 to a transaction). The store
is 352 MB; the process used 42 MB.

Not measured yet: Linux, where Bun brings its own SQLite, and many requests at once.

## Related

- `contract/the-store-and-its-upgrades.md`: the format of the store and how it changes
- `how-is-atom-built.md`: the decisions and the targets
