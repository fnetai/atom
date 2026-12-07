---
tags:
  - atom
  - contract
  - store
  - upgrade
  - migration
  - schema

summary: |
  An upgrade of Atom never asks anyone to think about a database schema. The rules live in the
  kernel and not in the database, what is stored is one small table, what can be computed is
  rebuilt and not migrated, an upgrade is automatic, forward only and whole, a copy is made
  first, and every released format stays openable. Rules ST1 to ST9.

queries:
  # Questions
  - "How is the database schema of Atom upgraded?"
  - "Do I have to run migrations when I upgrade Atom?"
  - "What happens to my data when I install a newer Atom?"
  - "Can I go back after an upgrade of Atom?"
  - "Why are the rules of Atom not in the database?"
  - "How do I move Atom from one kind of store to another?"
  - "Can I get all my atoms out of Atom?"

  # Noun/keyword phrases
  - "schema upgrade"
  - "migration"
  - "store version"
  - "backup before upgrade"
  - "derived indexes"
  - "embedded store and PostgreSQL"
  - "export all atoms"
  - "rules ST1 to ST9"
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
---

# The store and its upgrades

Decided for the new Atom. ST3 to ST6 are tested in `src/kernel/store.test.ts`; ST7 starts
with the first release, ST8 with the export, ST9 with the second kind of store. The aim of this chapter is one
sentence: **an upgrade of Atom never asks anyone to think about a database schema.**

Atom already keeps that promise to the one who uses it: a new kind of thing is a new type
atom, and nothing in the database changes. This chapter keeps it for Atom's own upgrades.

| Rule | |
| --- | --- |
| ST1 | **The kernel defines every rule; the store may help to keep it.** Path, uniqueness, cascade and permissions are stated once, in the kernel and in the contract, and a change of a rule is a change of code. A rule about more than one row (a name among its siblings, the paths of a subtree in a move, a remove with everything below) has to hold when two requests arrive at once. An embedded store keeps it by running one operation as one transaction on one thread. A store that several kernels share has to back it with what it offers: a unique index, a lock, a serializable transaction. |
| ST2 | **What is stored is small and stays.** One table of atoms with the fields of the record. A field of a doc is never a column. |
| ST3 | **What can be computed is not an upgrade.** Indexes, search tables and whatever the kernel holds in memory are derived from the atoms. Atom can drop and rebuild them at any start; changing one is not a migration. |
| ST4 | **The store knows its version.** A store carries the number of its format. Atom refuses a store that is newer than itself, by name, and never opens it for writing. |
| ST5 | **An upgrade is automatic, forward only and whole.** Starting a newer Atom on an older store runs the steps between the two versions in one transaction. Either all of them hold or the store is as it was. |
| ST6 | **Before an upgrade there is a copy.** For a store in a file, Atom writes a copy next to it before the first step, and says where. Going back is putting the copy in place. |
| ST7 | **Every version that was released stays openable.** A store of each released format is kept in this repository, and a test opens each of them with the current Atom and puts it under the contract. |
| ST8 | **Everything can leave.** All atoms, not only the system atoms, can be written as a snapshot and loaded into an empty store, of the same or of another kind. This is also the way from one kind of store to another. |
| ST9 | **Every kind of store passes the same contract, also under load.** The rules run against each store Atom can use, and with them a test that sends the same create and the same move from two connections at once: one succeeds, the other fails by name, and the tree is whole. |

The system atoms have their own upgrade, and it is not about the schema: a newer Atom
loads its newer seed (S1 to S3). An atom of the seed that someone changed is a question
that is still open (see [Open](open-questions.md)).
