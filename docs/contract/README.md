# The contract of Atom

What Atom does, written as rules. A rule has an id (`H7`), one sentence, and a test with
the same id in `contract/rules/`. The kernel of this repository is whatever passes them.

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
| [The record](record.md) | R1 to R10 | `contract/rules/record.ts` |
| [The hierarchy](hierarchy.md) | H1 to H13 | `contract/rules/hierarchy.ts` |
| [Permissions](permissions.md) | P1 to P9 | `contract/rules/permissions.ts` |
| [The snapshot](snapshot.md) | S1 to S4 | `contract/rules/snapshot.ts` |
| [The store and its upgrades](store.md) | ST1 to ST8 | with the kernel |
| [The registry](registry.md) | G1 to G8 | with the registry |
| [Failures](errors.md) | | |
| [Open](open.md) | what is not decided | |

## Running them

```sh
bun test                      # the rules, against everything that is there
bun run oracle:up             # the old Atom's database, in a container (see oracle/README.md)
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
