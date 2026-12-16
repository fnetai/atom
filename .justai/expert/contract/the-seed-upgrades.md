---
tags:
  - atom
  - contract
  - seed
  - upgrades
  - store

summary: |
  How a store that was started with an older seed gains what a newer seed has (rules SU1 to SU7,
  designed, not built). The seed has revisions, and each of its atoms says the revision it came
  in and the last one that changed it. A store keeps the revision it has. At start, a store behind
  the seed is brought to it in one transaction: what is new to it is made, Atom's own definitions
  the seed changed take the seed's doc, settings gain the keys they lack, and what people own or
  removed is never changed or made again.

queries:
  # Questions
  - "How does an existing Atom get the registry, triggers or the vault?"
  - "Why does my old store have no vault?"
  - "What happens to a seed atom that someone changed, when a newer seed is loaded?"
  - "Does an upgrade put back a group membership I removed?"
  - "Does an upgrade change my sign-in settings?"
  - "Which seed revision does my store have?"
  - "Is the seed upgrade built yet?"

  # Noun/keyword phrases
  - "seed revision"
  - "seed_revision"
  - "since"
  - "changed"
  - "rules SU1 to SU7"
  - "seed upgrade"

  # Imperative/task forms
  - "Bring an old store to the newer seed"
  - "Add an atom to the seed"
  - "Change a type in the seed"

  # Symptoms
  - "the seed: made, put back, gained, not made again"
  - "a permission missing on an old store"
---

# The seed's upgrades

The seed is loaded into a store once, when a server first starts on it (A52). Until now that was
all: a store kept the seed it was started with, and lacked what a later seed has. That covers the
registry, the folders of its archives, the gateway, the permissions `flow.run` and
`changes.read`, the triggers, the runs, and the vault. Each said so in its own document. How a
newer seed reaches such a store was an open question (`open-questions.md`). This part answers it.

## What is decided, and why

| | Why |
| --- | --- |
| **The seed is in two kinds: Atom's own definitions, and what people own.** | Of the seed's 169 atoms, 166 are system atoms, but they are not alike. Types, permissions, roles and the permissions of a role, folders and roots are Atom's definitions: they are to Atom what its code is, and a later seed that changes one means it. Users, directories, groups and their members, grant lists and grants, and the settings are what people own once a store has them. An administrator who took `user/root` out of the administrators, or gave `authenticated` another role on `registry`, meant it. An upgrade that put either back would give access the administrator had taken away. |
| **Revisions, not a merge against what the seed was.** | A three-way merge needs the seed a store was made with, and no store kept it. Each atom saying the revision it came in (`since`), and the last one that changed it (`changed`), is enough to tell what is new to a store, what the seed changed since, and what people removed, without keeping old seeds. |
| **Never made again, never removed.** | An atom the store had and lost was removed by someone. An atom the seed no longer has may still hold what people put under it. An upgrade does neither; it says what it left. |
| **No new format of the store.** | The revision is one more value in the store's table (beside `key_fingerprint`). An older Atom ignores it, and never takes a store back (SU5). |

## The rules (designed, not built)

| Rule | |
| --- | --- |
| SU1 | **The seed has revisions.** `seed/system.yaml` says its `revision`, a whole number from 1. Each of its atoms says `since`, the revision it came in, and, where a later revision changed its doc, config or urn, `changed`, the last such revision (`since` < `changed` ≤ `revision`). The first revisions are read from the history of the file: each change to the seed that reached `main` is one revision. Every later change to the seed raises `revision` by one and marks the atoms it adds or changes. The snapshot's loader (S1 to S5) reads neither field. A test of the seed refuses an atom without `since`, a `since` or `changed` out of range, and `changed` on an atom of people's kinds other than the settings (SU4). |
| SU2 | **A store keeps the revision of the seed it has.** The store's table holds `seed_revision`, written in the transaction that brings the store there. A store no server has started (A52) loads the seed and is given its `revision`. |
| SU3 | **A store started before this rule has its revision inferred, once.** A store with a fingerprint (A45) and no `seed_revision` was started by an Atom before SU2. Its revision is the highest one of which the store has an atom of Atom's own kinds, matched by its place and its name as the loader matches it (S1). An Atom's definitions cannot be removed by a request (P18), so a revision's definitions are there exactly when the store had that revision. The inferred revision is said in the log and written as SU2 says, before SU4 is applied. |
| SU4 | **A store behind the seed is brought to it.** At start, before the key is read (as A52), a store whose `seed_revision` is lower than the seed's `revision` (R the store's, N the seed's) is brought to N in one transaction: (a) an atom with `since` > R that the store does not have is made, as the loader makes it (S1, S2, S5), unless its parent is not there (removed by people); then neither it nor what is under it is made, and that is said; (b) an atom with `since` ≤ R that the store does not have was removed, and is not made again; (c) an atom of Atom's own kinds with `changed` > R takes the seed's doc, config and urn, and each one whose doc was not already the seed's is named in what is said; (d) the settings (`atom.settings`) with `changed` > R gain each key they lack, object by object, keeping every value they hold, arrays included; (e) an atom of people's kinds is never changed by an upgrade once the store has it; (f) an atom the store has that the seed no longer has is left as it is; (g) `seed_revision` becomes N. People's kinds are `atom.user`, `atom.user.directory`, `atom.group`, `atom.group.member`, `atom.rbac`, `atom.rbac.user`, `atom.rbac.group` and `atom.settings`. Every other kind is Atom's own. |
| SU5 | **Once, forward, and with several Atoms.** The upgrade reads `seed_revision` inside its transaction, which is immediate (ST5), so of several Atoms starting at once, one brings the store to N and the others find nothing to do. An Atom whose seed is older than the store's leaves the store as it is and starts. An upgrade that fails leaves the store as it was (`store.failed`), and the next start tries it again. What it writes is in the record of changes, by nobody (C3), as the seed's first load is. |
| SU6 | **What an upgrade says.** One line in the log: the revisions it went from and to, and how many atoms were made, put back (SU4 c), given keys (SU4 d), not made again (SU4 b) and not made under a removed parent (SU4 a). Then one line for each definition put back, and each atom not made under a removed parent, by its place and name, never more than its name. Nothing is said when the store is at the seed's revision. |
| SU7 | **What a store started before a part of Atom gains.** The registry (G1), the gateway (GW1), `flow.run` (F2), the triggers (TR1), `changes.read` (C8), the runs (RN19), the asks' types (AS3) and the vault (VT13) are each in the seed from a revision. A store started before one gains it at the next start of an Atom whose seed has it, by SU4 (a), and their sentences that such a store "has none" change to say so. |

## What it is not

| | |
| --- | --- |
| Taking a store back to an older seed | An Atom never lowers `seed_revision`, and never removes what a later seed made (SU5, SU4 f). Going back to an older Atom keeps the newer atoms, which it reads as atoms. |
| A merge of a definition people changed | SU4 (c) puts the seed's doc back and says so. A definition is Atom's code. An administrator who wants another role makes one of their own, which no upgrade touches. |
| Upgrading what is not in the seed | Atoms people made, and the atoms Atom makes as it runs (runs, firings, sessions, versions of secrets), are not the seed's, and no upgrade reads them. |
| Removing a seed atom | A later seed that wants an atom gone says so in a rule of its own, with what happens to what lies under it. |

## What other rules will say

| | What it says |
| --- | --- |
| A52 (`who-is-asking.md`) | a store no server has started gets the seed and its revision (SU2); a store with a fingerprint is brought to the seed's revision (SU4), never given the seed whole again |
| S1 to S5 (`the-snapshot.md`) | the seed says `revision`, and its atoms `since` and `changed`, which the loader does not read |
| ST2 (`the-store-and-its-upgrades.md`) | the store's table holds `seed_revision`; the section on the system atoms' own upgrade says SU1 to SU7, no longer that it is open |
| G1, GW1, F2, TR1, C8, RN19, AS3, VT13 | a store started before the part gains it by SU4 (SU7) |
| `open-questions.md` | the rows on a newer seed and a changed seed atom are answered here |

## Where it is to be tested

`src/server/seed-upgrades.test.ts`:
- **SU1:** the seed's revisions in range, and `changed` only on Atom's own kinds and the settings.
- **SU2:** a new store at the seed's revision.
- **SU3:** a store of an earlier revision without `seed_revision` (the format-6 fixture of `src/kernel/fixtures/`, and stores made with the seed cut to a revision) inferred right.
- **SU4:**
  - (a) the vault and its types and permissions made on such a store; a new atom under a parent people removed not made, and said;
  - (b) a membership of `user/root` in the administrators, removed, not made again; a grant's role changed by an administrator kept;
  - (c) a type the seed changed put back and named;
  - (d) the sign-in settings keeping an administrator's values and gaining a new key;
  - (f) an atom people made under a seed folder left.
- **SU5:**
  - two Atoms starting at once on a store behind the seed: one upgrade, one record of changes;
  - an older Atom on a newer store changing nothing;
  - an upgrade made to fail leaving the store as it was.
- **SU6:** the lines said.
- **SU7:** after an upgrade, the vault's requests answer on a store started before it.

## Related

- `the-snapshot.md`: the seed and its loading (S1 to S5)
- `who-is-asking.md`: A52 (the seed loaded once), P18 (system atoms)
- `the-store-and-its-upgrades.md`: the store's own upgrades (ST1 to ST12)
- `open-questions.md`: what this answers
