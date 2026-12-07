---
tags:
  - atom
  - cms
  - index

summary: |
  The index for Atom (`fnetai/atom`): a small content management system with one kind of
  record, written for Bun on its built-in modules. Each line below names one document and
  what it holds.

queries:
  # Questions
  - "What is the fnetai/atom repo?"
  - "Where do I start with Atom?"
  - "Which documents describe Atom CMS?"

  # Noun/keyword phrases
  - "fnetai/atom"
  - "Atom CMS documentation"
  - "Index of the Atom documents"

  # Imperative/task forms
  - "Start learning Atom"
  - "Find the document for a topic of Atom"
  - "List the documents of the Atom repo"
---

# Atom

`fnetai/atom` is the home of Atom, a small content management system: one kind of record,
a hierarchy the user builds, and types, permissions and the system itself kept as records.

## What Atom is

| Document | Holds |
| --- | --- |
| `what-is-atom.md` | the short definition, and the idea it is built on |
| `how-is-atom-built.md` | Bun on its built-in modules, one repository, one process; where Flownet meets Atom; the old repositories as the reference |
| `where-is-atom-today.md` | what exists, what does not, and the order it is built in |
| `how-is-the-kernel-made.md` | the kernel: synchronous operations, one table, a subtree as a range, permissions in a few searches, the measurements |

## The contract

What Atom does, as rules. Each rule has an id, one sentence, and a test with the same id.

| Document | Holds |
| --- | --- |
| `contract/the-contract-of-atom.md` | how the rules are kept and run; old and new; where the old Atom differs |
| `contract/the-record.md` | the atom: its fields, name and type in the doc, the urn (R1 to R10) |
| `contract/the-hierarchy.md` | parents, names, the path, move and remove (H1 to H13) |
| `contract/permissions.md` | users, groups, roles and grants as atoms; the nearest grant list decides (P1 to P9) |
| `contract/the-snapshot.md` | the file format of a set of atoms, references, the seed, loading (S1 to S4) |
| `contract/the-store-and-its-upgrades.md` | upgrades without a schema to think about (ST1 to ST9) |
| `contract/the-registry.md` | packages, forms, flows and nodes with their versions (G1 to G8) |
| `contract/failures.md` | the names of the failures |
| `contract/open-questions.md` | what is not decided |

## Working on Atom

| Document | Holds |
| --- | --- |
| `how-do-i-ask-the-old-atom-what-it-did.md` | the oracle: the old Atom's database in a container, and the contract run against it |
