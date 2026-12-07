---
tags:
  - atom
  - contract
  - rules
  - tests
  - index

summary: |
  What Atom does is written as rules: each has an id such as H7, one sentence, and a test with
  the same id. A rule is old (the old Atom keeps it; checked against it) or new (decided for the
  new Atom). This document says how the rules are kept, how to run them, and where the old Atom
  differs.

queries:
  # Questions
  - "What is the contract of Atom?"
  - "How do I know what Atom is supposed to do?"
  - "What does old and new mean on a rule of Atom?"
  - "Where does the old Atom differ from the new one?"
  - "How do I run the contract tests of Atom?"

  # Noun/keyword phrases
  - "Atom contract"
  - "contract(subject)"
  - "Model interface"
  - "contract/rules"
  - "rule ids R H P S ST G"
  - "kind old, kind new"
  - "ATOM_ORACLE_URL"
  - "ATOM_ORACLE_ASK_NEW"

  # Imperative/task forms
  - "Run the contract of Atom"
  - "Put an implementation of Atom under the contract"
  - "Find the rule behind a failing contract test"
  - "Add a rule to the contract of Atom"

  # Symptoms
  - "A test named like H7 or P4 fails"
  - "moving an atom under itself never returns in the old Atom"
  - "the old Atom answers null with HTTP 200"
---

# The contract of Atom

What Atom does, written as rules. A rule has an id (`H7`), one sentence, and a test with
the same id in `contract/rules/`. The kernel of this repository (`src/kernel/`) passes them.

The rules are written against one interface, `Model` (`contract/model.ts`). Anything that
implements it can be put under them with `contract(subject)`.

## Old and new

Each rule is one of two kinds.

| Kind | Means | Checked against |
| --- | --- | --- |
| old | The old Atom keeps this rule; it is taken from there. | the old Atom (`oracle/`) and the new one |
| new | Decided for the new Atom. The old one does not keep it. | the new one |

The old Atom is the reference for its **model**: the record, the hierarchy, who may do
what, the snapshot. It is not the reference for its HTTP API, which is not carried over.

## Chapters

| Chapter | Rules | Tests |
| --- | --- | --- |
| [The record](the-record.md) | R1 to R10 | `contract/rules/record.ts` |
| [The hierarchy](the-hierarchy.md) | H1 to H13 | `contract/rules/hierarchy.ts` |
| [Permissions](permissions.md) | P1 to P9 | `contract/rules/permissions.ts` |
| [The snapshot](the-snapshot.md) | S1 to S4 | `contract/rules/snapshot.ts` |
| [The store and its upgrades](the-store-and-its-upgrades.md) | ST1 to ST9 | `src/kernel/store.test.ts` (ST3 to ST6) |
| [The registry](the-registry.md) | G1 to G8 | with the registry |
| [Failures](failures.md) | | |
| [Open](open-questions.md) | what is not decided | |

## Running them

```sh
bun test                      # the rules, against everything that is there
bun run oracle:up             # the old Atom's database, in a container (see `how-do-i-ask-the-old-atom-what-it-did.md`)
ATOM_ORACLE_URL=... bun test  # also against the old Atom
```

## Where the old Atom differs

Found by asking the old Atom about the rules of kind new (`ATOM_ORACLE_ASK_NEW=1`):

| Rule | The old Atom |
| --- | --- |
| R3 | stores an atom whose doc has no name or no type |
| R9, P8 | answers `null` (HTTP 200) where something is missing or not allowed |
| R10 | never changes `updated_at` |
| H11 | does not return: moving an atom under itself runs until the query is killed |
| H13 | lets two roots have the same name |
| P9 | leaves the grant list of a removed atom behind |
