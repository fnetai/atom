---
tags:
  - atom
  - contract
  - seed
  - upgrades
  - store

summary: |
  How a store that was started with an older seed gains what a newer seed has (rules SU1 to SU9,
  built). The seed has revisions, and each of its atoms says the revision it came
  in and the last one that changed it. A store keeps the revision it has, inferred once for older
  stores from what no request removes. At start, once the key matches, a store behind the seed is
  brought to it in one transaction: a seed atom is found by its urn or place and must be of the
  seed's type; what is new to it is made, unless what it depends on is gone; Atom's own
  definitions the seed changed take its doc, never another name, type or system mark; nothing is
  added to a grant list or group people had; what people own or removed is never changed or made
  again; an upgrade never fails because people removed something. A later change to the seed is
  held to rules of its own by a test.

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
  - "rules SU1 to SU9"
  - "seed upgrade"

  # Imperative/task forms
  - "Bring an old store to the newer seed"
  - "Add an atom to the seed"
  - "Change a type in the seed"

  # Symptoms
  - "the seed: made, put back, given keys, not made again"
  - "the seed: not made … (name taken at place)"
  - "a permission missing on an old store"
---

# The seed's upgrades

The seed is loaded into a store once, when a server first starts on it (A52). Until now that was
all: a store kept the seed it was started with, and lacked what a later seed has. That covers the
registry, the folders of its archives, the gateway, the permissions `flow.run` and
`changes.read`, the triggers, the runs, the apps and the vault. Each said so in its own document.
How a newer seed reaches such a store was an open question (`open-questions.md`). This part
answers it.

## What is decided, and why

| | Why |
| --- | --- |
| **The seed is in two kinds: Atom's own definitions, and what people own.** | Of the seed's 192 atoms, 188 are system atoms, but they are not alike. Types, permissions, roles and the permissions of a role, applications and what lies in them (`app/atom`), folders and roots are Atom's definitions: they are to Atom what its code is, and a later seed that changes one means it. Users, directories, groups and their members, grant lists and grants, and the settings are what people own once a store has them. An administrator who took `user/root` out of the administrators, or gave `authenticated` another role on `registry`, meant it. An upgrade that put either back would give access the administrator had taken away. |
| **Definitions can be removed; types and the seed's folders cannot.** | The administrators hold `owner` on `system`, and `owner` holds `system.delete` (P18), so a request removes a permission, a role but `owner`, a role's permission or `app/atom`. What no request removes, renames, retypes or moves is a type of Atom's (T11) and a folder or root of the seed that W17 or P17 keeps. So an older store's revision is told by those alone (SU3), and an upgrade never makes again a definition people removed (SU5 b). |
| **Revisions, not a merge against what the seed was.** | A three-way merge needs the seed a store was made with, and no store kept it. Each atom saying the revision it came in (`since`), and the last one that changed it (`changed`), is enough to tell what is new to a store, what the seed changed since, and what people removed, without keeping old seeds. |
| **Found by urn and type, not by place and name alone.** | An administrator can make an atom of their own at the place and name of a later seed atom, retype a role to switch it off (P12), or put a directory away under another name (A49). Taking any of those as the seed's would make grants in someone's own list, turn a role back on, or fail at a urn already held. |
| **Nothing is added to what people shaped.** | A new grant in a grant list, a new member in a group, or a new grant list for an atom the store had, each changes who may do what, against the administrator's own choices. Such an atom is made only inside what the same upgrade makes (SU5 a). |
| **An upgrade never fails because of what people did.** | An upgrade that fails stops Atom from starting (SU6). Atoms people removed or put away are said and passed over, so that no store is left unable to start. |
| **No new format for a revision, unless an older Atom would misserve it.** | The revision is one more value in the store's table (beside `key_fingerprint`), which an older Atom ignores. A revision that adds what an older Atom would serve as plain atoms or let be removed (a secret folder, a kept folder) comes with a format of the store, as the vault came with format 7 (SU8). |

## The rules (SU1 to SU9, built)

| Rule | |
| --- | --- |
| SU1 | **The seed has revisions.** `seed/system.yaml` says its `revision`, a whole number from 1. Each of its atoms says `since`, the revision it came in, and, where a later revision changed its doc, config or urn, `changed`, the last such revision (`since` < `changed` ≤ `revision`). The first revisions are the states of the file on `main`'s first-parent history: revision 1 is the file at `3867bb7`, and each merge to `main` that changed it is the next (12 in all, the last the vault's, `64882a3`); a commit inside a merge is no revision of its own. The snapshot's loader (S1 to S5) reads neither field. |
| SU2 | **A store keeps the revision of the seed it has.** The store's table holds `seed_revision`, written in the transaction that brings the store there. A store no server has started (A52) loads the seed and is given its `revision`. A store without a fingerprint that holds a user other than `root` and the guest, or holds anything sealed (A45, A36), is not given the seed whole (A45 gave fingerprints late to stores made before it); its revision is inferred as SU3 says. A store without a fingerprint whose `seed_revision` is above the Atom's seed is left as it is. |
| SU3 | **A store started before this rule has its revision inferred, once.** A store with a fingerprint (A45) and no `seed_revision` was started by an Atom before SU2. Its revision is the highest one of which the store has, by its urn alone and of the seed's type (SU4 without its fallback to place and name), an atom that no request removes: a type of Atom's (T11) or a folder or root of the seed that W17 or P17 keeps — except `registry/avioos`, which a person could have made before revision 17 (`the-files.md`, FL10). Those are there exactly when the store had their revision. A revision that added only what a request can remove (on today's history, 6, `flow.run`, and 8, `changes.read`) cannot be told from the one before it: where people removed what it added, the store is taken to be at the revision before, and SU5 (a) makes it again, naming it (SU7). So can a type that a request removed before T11 (an Atom of 2026-12-08 to 2026-12-10). A store with none of them is at 0. The inference is part of the upgrade's transaction (SU6). |
| SU4 | **How a seed atom is found in a store.** A seed atom is found by its urn where it has one; where no atom holds that urn, its `since` is at or below the store's revision and its `changed` above it, or where it has none, by its place (its parent found as the seed's) and its name (S1), so that an atom a later revision gave a urn is found and given it (SU5 c). The atom found is the seed's only when it is of the seed's type — and, for `registry/avioos`, only when nobody made it (`created_by` null) and its name is `@avioos` (`the-files.md`, FL10); an atom found that is not is not the seed's: it is left as it is, nothing is made under it or in its grant list, SU3 does not count it, and it is named in what is said. |
| SU5 | **A store behind the seed is brought to it.** A store whose `seed_revision` is lower than the seed's `revision` (R the store's, N the seed's) is brought to N in one transaction (SU6): (a) an atom with `since` > R that the store does not have as the seed's (SU4) is made, its references resolved as the loader resolves them (S2, S5), unless an atom it depends on (its type, its parent, or one it refers to, deferred or not) is not there as the seed's and is not made by the same upgrade, or another atom is at its place by its name, or holds its urn; then neither it nor what is under it or refers to it is made, and each is said. An atom of people's kinds is made only where what it belongs to is made by the same upgrade: a grant list for an atom made by it, a grant in a grant list made by it, a member in a group made by it; one that would add to a grant list or a group the store had, or give a grant list to an atom the store had, is not made, and is said. A user, a group, a directory or settings that a later revision adds is made only under a parent made by the same upgrade; where it is not made, the code reads its absence as its strictest value; (b) an atom with `since` ≤ R that the store does not have was removed, and is not made again; (c) an atom of Atom's own kinds with `changed` > R that is the seed's (SU4) takes the seed's doc, config and urn, its references resolved as (a) resolves them, but never another name, type or system mark than it has; one whose new doc refers to an atom that is not there as the seed's is left, and said; each one whose doc, config or urn was not already the seed's is named in what is said; (d) the settings (`atom.settings`) with `changed` > R gain each key they lack, object by object, with the value the seed gives it (SU8: the value under which Atom does what it did without the key), keeping every value they hold, arrays included; (e) an atom of people's kinds is never changed by an upgrade once the store has it, but the settings as (d) says; (f) an atom the store has that the seed no longer has is left as it is; (g) `seed_revision` becomes N. The loader's second step, which makes every atom of the seed say what the seed says, is never run on a store that has a fingerprint. The upgrade resolves and writes inside the transaction, as the loader's first step would, not by the loader's own code. People's kinds are `atom.user`, `atom.user.directory`, `atom.group`, `atom.group.member`, `atom.rbac`, `atom.rbac.user`, `atom.rbac.group` and `atom.settings`; every other kind is Atom's own. |
| SU6 | **Once, forward, and with several Atoms.** At start, once the key is found and matches the store's fingerprint (A45), Atom reads the fingerprint and `seed_revision`, infers the revision where SU3 says, and brings the store to N, all in one transaction that takes the store's write lock as it begins (ST11). Of several Atoms starting at once, one brings the store to N and the others find nothing to do; a start that waits longer than ST11 lets fails with `store.busy`, and the next finds nothing to do. An Atom whose seed is older than the store's leaves the store as it is, says both revisions in the log, and starts. An upgrade that fails leaves the store as it was (`store.failed`) and stops Atom from starting; an upgrade never fails because people removed or put away an atom (SU5 a, c). What it writes is in the record of changes, by nobody (C3), as the seed's first load is. |
| SU7 | **What an upgrade says.** One line in the log: the revisions it went from and to, whether the first was inferred (SU3), and how many atoms were made, put back (SU5 c), given keys (SU5 d), not made again (SU5 b), and not made for what they belong to, depend on or would add to (SU5 a). Then one line for each definition put back, each permission added to a role the store had, each atom not made and why, and each atom found that is not the seed's (SU4), by the seed's place and the seed's name: nothing an administrator or a user named is said. Nothing is said when the store is at the seed's revision. |
| SU8 | **A later change to the seed is held to these rules.** A test of the seed, against `src/server/fixtures/seed-revision.json` (for each atom of the last revision, the digest of its doc, config and urn, written once per revision), refuses: an atom without `since`, or a `since` or `changed` out of range; an atom not in the fixture whose `since` is not `revision`, or one whose digest differs whose `changed` is not `revision`; a file that differs from the fixture without a higher `revision`; `changed` on an atom of people's kinds other than the settings; a revision that changes an atom's name, type or parent, or a urn it already had (that is the atom removed, SU5 f, and another added; giving a urn to an atom that had none is allowed, SU4); an atom whose type is in the seed and not in its `dependsOn`, except where that type is, or lies under, the atom itself (today `system`, `types` and `atom.type`), so that `dependsOn` stays without cycles for the loader's `order()` (the seed gains these when SU1 is built); a new atom without a urn whose parent is a place anyone but the administrators may write to; a user, a group, a directory or settings added under an older parent, unless a rule names it; a urn a request could give (W18); a key of `settings/sign-in` that a revision adds with a value under which anyone could sign in in another way, or try more often, than without it (A44: a way is on only when the settings say `true`); and an `atom.role.permission` whose role came in an earlier revision, unless it is listed in `seed/widenings.yaml` with the rule that wants it (those already in the history listed there by the build). A revision that adds what an older Atom would serve as plain atoms, let be removed, or let be written by the plain requests about atoms (a secret folder, W14; a folder kept, W17; a place only its own requests write, as G22's) comes with a format of the store (ST4), so that an older Atom refuses the store (`store.too_new`); the fixture records each revision's format, and the test refuses a new atom whose urn is in `SECRET_FOLDERS` or `KEPT` without a format above the last revision's. |
| SU9 | **What a store started before a part of Atom gains.** The registry (`the-registry.md`, a store started before), the gateway (`the-gateway.md`), `flow.run` (`the-flows-atom-runs.md`, a store started before this), the triggers (TR14), `changes.read` (C8), the runs (RN19), the apps (SH20), the asks' types (AS3), the vault (VT13) and the agents' folders and types (AG1, revision 14) are each in the seed from a revision. A store started before one gains it at the next start of an Atom whose seed has it, by SU5 (a) and, for a type the seed changed, (c), and their sentences that such a store "has none" change to say so. |

## What it is not

| | |
| --- | --- |
| Taking a store back to an older seed | An Atom never lowers `seed_revision`, and never removes what a later seed made (SU6, SU5 f). Going back to an older Atom keeps the newer atoms, which it reads as atoms, unless a format stops it (SU8). |
| A merge of a definition people changed | SU5 (c) puts the seed's doc back and says so, never another name, type or system mark. A definition is Atom's code; an administrator who wants another role makes one of their own, which no upgrade touches. |
| Upgrading what is not in the seed | Atoms people made, and the atoms Atom makes as it runs (runs, firings, sessions, versions of secrets), are not the seed's, and no upgrade reads them. |
| Removing a seed atom | Revisions 3 and 5 removed atoms (the `fnet.*` scopes and services, `atom.storage.provider`, the old gateway application): a store from before keeps them (SU5 f). A later seed that wants an atom gone says so in a rule of its own, with what happens to what lies under it. |

## What other rules say

| | What it says |
| --- | --- |
| A52 (`who-is-asking.md`) | a store no server has started gets the seed and its revision (SU2); a store with a fingerprint is brought to the seed's revision (SU5, SU6), never given the seed whole again; a store without a fingerprint that holds users or anything sealed is not given the seed whole, and its revision is inferred (SU2) |
| S1 to S5 (`the-snapshot.md`) | the seed says `revision`, and its atoms `since` and `changed`, which the loader does not read |
| ST2, ST11 (`the-store-and-its-upgrades.md`) | the store's table holds `seed_revision`; the section on the system atoms' own upgrade says SU1 to SU9, no longer that it is open |
| TR14, C8, RN19 (and AS3), SH20, VT13, and the sections of `the-registry.md`, `the-gateway.md`, `the-flows-atom-runs.md` | a store started before the part gains it (SU9) |
| `open-questions.md` | the row on a changed seed atom and a newer seed is answered here |

## How it is done

`seed/system.yaml` carries `revision: 17`, `since` and `changed` per atom derived from `main`'s first-parent states (revision 13 adds `type/atom.recovery` and `system/recoveries` with format 9 for `the-owner.md`, OW9; revision 14 adds the secret folders `system/agents` and `system/held` and the types `agents`, `agent.owner`, `atom.agent`, `held`, `held.owner` and `atom.held_call` with format 10 for `the-agents.md`, AG1; revision 15 adds `type/user.prefs` with no format bump for `the-files.md`, FL2/FL10; revision 16 adds the five `type/atom.file*` types with format 12 for `the-files.md`, FL5/FL9/FL10; revision 17 adds `role/builtin-app-reader` and `registry/avioos` with `rbac/registry/avioos` and `W17` `KEPT` reservation with format 13 for `the-files.md`, FL10/FL14, excluding `registry/avioos` from `SU3` `inferRevision` and requiring `created_by === null && name === "@avioos"` in `SU4` so pre-upgrade user-squatted scopes fail closed), and each atom's type in `dependsOn` (except `system`, `types`, and `atom.type`); `seed/widenings.yaml` records historical role widenings (`role/owner` + `permission/address.open`, revision 5, `GW7`/`W16`); `src/server/fixtures/seed-revision.json` stores per-atom canonical digests, formats per revision, and `settings/sign-in` for `SU8`. `src/kernel/kernel.ts` adds `seedRevision()` and `setSeedRevision()` on the `store` table (no new format). `src/server/seed/upgrade.ts` implements synchronous transactional fresh seed loading (`loadSeedFresh`), `SU3` inference (`inferRevision`), and `SU4`–`SU7` upgrades (`upgradeSeed`), wired in `src/server/start.ts` around `keyOfStore`. `src/server/seed/check.ts` implements the `SU1`/`SU8` validator (`validateSeed`). If an upgrading store already held a user-made role named `builtin-app-reader`, `SU5(a)` logs `not made system/roles/builtin-app-reader (name taken at place)` and skips the `group/authenticated` grant while advancing to revision 17 (`SU5(g)`), failing closed without adopting the user's role; `syncBuiltinApps` logs a metadata-only startup warning (`group/authenticated lacks atom.get and atom.list on registry/avioos`) until an administrator repairs it via the API by creating or choosing a role holding `atom.get` and `atom.list` and granting it to `group/authenticated` in `rbac/registry/avioos` (or, if `role/builtin-app-reader` was later removed, updating the existing grant's `role_id` to such a role).

## Where it is tested

`src/server/seed-upgrades.test.ts`:
- **SU1, SU8:** the seed's revisions in range, and against `seed-revision.json`, an atom added or changed without its marks or without a higher `revision` refused; `changed` on people's kinds refused; a renamed, retyped or moved atom refused; a urn a request could give refused; a new sign-in key that is on refused; a role permission for an earlier role not in `widenings.yaml` refused; a changed urn refused; a seed atom whose type is not in its `dependsOn` refused; a new secret or kept folder without a higher format refused.
- **SU2:** a new store at the seed's revision; a store without a fingerprint that holds users, or only root with a password sealed, inferred, not given the seed; one whose `seed_revision` is above the seed left.
- **SU3:** the format-6 fixture of `src/kernel/fixtures/` inferred at 11, format 3 at 10, format 2 at 7; a store at 8 whose `changes.read` an administrator removed inferred at 7, and the permission made again and named; a person's own type or folder at the name of a later seed atom not raising the revision; a store of revision 2 whose `fnet.resource` has no urn found by place, given `type/fnet.resource`, its doc put back.
- **SU4:** a role retyped by an administrator not taken as the seed's, and not retyped back; root's directory put away found by its urn.
- **SU5:**
  - (a) the vault made on an older store; a new atom whose parent or reference people removed not made, and said, and the upgrade still holding; a clash at its place or urn not made, and said; a person's type at the name of a new seed type: neither the type nor the atoms of it made, and said; no grant made in a grant list the store had, no member in a group it had;
  - (b) a membership of `user/root` in the administrators, removed, not made again; a grant's role changed by an administrator kept; a role permission removed not made again;
  - (c) a type the seed changed put back and named, its type and system mark unchanged;
  - (d) the sign-in settings keeping an administrator's values and gaining a new key, off;
  - (f) an atom people made under a seed folder left.
- **SU6:**
  - two Atoms starting at once on a store behind the seed: one upgrade, one record of changes, by `null`;
  - an older Atom on a newer store changing nothing;
  - an upgrade made to fail leaving the store as it was and Atom not started;
  - a store whose key does not match not upgraded.
- **SU7:** the lines said, with no name an administrator or user gave.
- **SU9:** after an upgrade, the vault's requests answer on a store started before it.

## Related

- `the-snapshot.md`: the seed and its loading (S1 to S5)
- `who-is-asking.md`: A44 (ways of signing in), A45 (the fingerprint), A49 (a directory put away), A52 (the seed at start)
- `permissions.md`: P12, P17, P18; `the-api.md`: W14, W17, W18; `the-types.md`: T11 (what a request cannot remove)
- `the-store-and-its-upgrades.md`: the store's own upgrades (ST1 to ST18; ST4, ST5, ST11)
- `the-files.md`: FL10 (`user.prefs` built at revision 15; `atom.file*` built at revision 16 / format 12; `registry/avioos` built at revision 17 / format 13, `SU3`/`SU4`/`SU8`)
- `open-questions.md`: what this answers
