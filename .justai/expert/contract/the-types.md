---
tags:
  - atom
  - contract
  - types
  - paths
  - validations

summary: |
  A type is an atom under `types`, and it makes the atoms of it keep what it says: which of
  their fields have to be there and of what kind, which hold the id of another atom of which
  type, under which types they may lie and which they may hold, and how many of them there may
  be. A request about atoms that would break it is refused. Rules T1 to T15, built in step 3:
  the checks in `src/server/types/`, the kernel's reads in `src/kernel/`.

queries:
  # Questions
  - "What does a type make its atoms keep?"
  - "Can the type of an atom change?"
  - "Does Atom check an atom against its type?"
  - "Why was my atom refused by its type?"
  - "Can I add a field a type does not name?"
  - "Who may make a new type, and how?"
  - "Does Atom validate a doc against a schema?"
  - "Can a type allow only one atom of it?"
  - "Can a field of a type be optional?"
  - "Can Atom check the atoms already in a store against their types?"
  - "Can a type say an enum or a pattern?"
  - "Which atoms may an atom hold?"
  - "What do doc.paths and config.validations of a type do?"

  # Noun/keyword phrases
  - "type atom"
  - "atom.type"
  - "doc.paths"
  - "config.validations"
  - "extends"
  - "childs parents"
  - "ref: true"
  - "search: true"
  - "type.unknown"
  - "type.refused"
  - "rules T1 to T15"
  - "type system"
  - "src/server/types"
  - "schema validation"
  - "count validation"
  - "optional: true"
  - "kinds of a field: string bool number object list"

  # Imperative/task forms
  - "Make a type for my atoms"
  - "Say which children an atom may have"
  - "Say that a field holds the id of another atom"

  # Symptoms
  - "an atom is refused because of its type"
  - "a type does not stop an atom that breaks its rules"
  - "a type is not found"
  - "a move is refused with type.refused"
  - "type.unknown for a type I made"
---

# The types

Built in step 3 (`src/server/types/`, and the kernel's reads of T14). These rules are new, not
carried over: the old Atom kept what a type says as data (`doc.paths`,
`config.validations`, `extends`) and checked none of it; only its snapshot tool read the
references in `paths`.

A type is an atom, and everything it says is kept in that atom. The rules are the server's,
for the requests about atoms. The kernel does not ask them, so that the contract runs on a
store without a seed, the seed can be loaded in the order of its places (twenty of its atoms
come before their own type), and an atom's type stays data (R2).

```text
types                       (atom.type.folder)
  atom.rbac.user            (atom.type)   paths: name → atom.user, role_id → atom.role
  registry.entry            (atom.type)   validations: holds registry.version, lies under registry.scope
  fnet.flow                 (atom.type)   extends: registry.entry
  atom.system.folder        (atom.type)   validations: one in the store
```

## What a type says

- `doc.paths`: a list of what the type says of a field. Each is `{ name, type }`, with
  `ref: true` when the field holds the id of another atom, `optional: true` when it need not
  be there, `deferred: true` when, in a snapshot, the atom it names may come later
  (`the-snapshot.md`), and, on a `string` or `list` path without `ref` of a non-`type/` type
  (or, once Part 3 of `the-files.md` is built, the closed 5-URN `type/atom.file*` allowlist of `FL9`),
  `search: true` to index the field's text for search (`the-search.md`, SR4). `name` is a path into the doc, its parts joined by dots (as in
  `app/atom`'s own `config.paths`, `legacy.schema_id`). Without `ref`, `type` is a kind:
  `string`, `bool`, `number`, `object` or `list`; with `ref: true`, it is the name of a type.
- `doc.extends`: the name of one other type, whose atoms these are too.
- `config.validations`: a list of `{ type: "type", childs: [{ name }], parents: [{ name }] }`,
  which types an atom of it may hold and under which it may lie (either list may be left out;
  an empty one allows none), and of `{ type: "count", count, scope: "global" }`, how many
  atoms of it there may be. A type atom's `config.validations` are about the atoms of that
  type, not about the type atom itself.
- An atom that is not a type may say, in its own `config.paths`, more fields of its doc (at
  most a hundred), asked with its type's; and, in its own `config.validations`, `childs` only, which narrows: what it
  holds is of a type both its type's `childs` (when it says any) and its own allow (an
  `atom.folder` that holds only pictures says so for itself; no atom of the seed does).

Who may make a type is who may create under `types`: `system.create` on it, which the seed
gives the administrators. A type is made, changed and removed by the requests about atoms
(`the-api.md`), and is asked T10 and T11 as it is. For example, a note that has a title and lies
in a folder of notes:

```text
POST /api/v1/atoms
{ "parent_id": "<the id of types>",
  "doc": { "name": "note", "type": "atom.type", "paths": [{ "name": "title", "type": "string" }] },
  "config": { "validations": [{ "type": "type", "parents": [{ "name": "atom.folder" }] }] } }

POST /api/v1/atoms   { "parent_id": "<a folder>", "doc": { "name": "first", "type": "note" } }
→ 400 { "error": "type.refused", "rule": "T3", "field": "title" }
```

## The rules

| Rule | |
| --- | --- |
| T1 | **An atom's type is one there is.** A type is an atom of type `atom.type` right under `types`, named by the type it is, and well formed (T10), which is asked of it alone: its own entries, and each name it uses found once, not whether those are well formed in turn; what it would add past a chain that loops or runs long is not asked (T2). A request about atoms that makes an atom, or changes the doc or the config of one, of a type there is not, is refused: `type.unknown`. A type in the store that is not well formed, as one written by what T15 does not ask could be, is no type. |
| T2 | **A type may extend one other.** Every type is an `atom`, as if it extended it, so that a reference to an `atom` names any atom (a grant list is named by the atom it is for). An atom of a type that extends another is of that one too, and of what that one extends. The paths and the validations of what a type extends are its own too, and both a type's and the extended one's are asked; a count counts the atoms of the types that extend it. A chain has at most eight `extends`, `atom` not counted, and ends: one that would extend itself through others, or a type there is not, is refused when it is written (`type.refused`, by T2 or, for a type there is not, by T10). What a type that is no type (T1) would add through `extends` is not asked. |
| T3 | **A field a type names, and does not call optional, is there.** An atom without it is refused: `type.refused`. A field a type does not name is free: a type closes nothing it does not say, so that a doc keeps what it holds (the settings of sign-in, a user's `off`, the legacy fields of the seed). |
| T4 | **A field of a kind holds a value of that kind.** `string` a text, `bool` true or false, `number` a number, `object` a JSON object, `list` a JSON array; else `type.refused`. A field is found by the parts of its `name`, each a key of a JSON object, not empty, looked for among that object's own keys; a path does not go into a list, and one that meets anything but an object, or ends at `null`, finds nothing: the field is not there. |
| T5 | **A reference holds the id of an atom there is, of the type it names.** Or of a type that extends it (T2); else `type.refused`. It is asked whether or not the one who asks may see the atom it names: who may make such an atom learns whether an id is an atom of that type, as names are not secrets (W6), and the answer does not say whether the atom is missing or of another type; as an atom may say references for itself (its own `config.paths`), whoever may make an atom anywhere may ask this of any id it knows. A deferred reference is asked the same by a request; only a snapshot being loaded may name an atom that comes after it. When the administrators rename a user's directory (A49), its `name` is not asked T5. |
| T6 | **An atom lies only where its type and its parent let it.** When its type says `parents`, an atom of it lies under an atom of one of those types, and is not a root. When its parent's type says `childs`, or its parent says them for itself, the atom is of a type that each of them allows. Else `type.refused`. An atom made or moved is asked against its new parent; an atom whose type changes, against its parent, and each type of its children against what the new type holds and what the children's types say of their parents. At most a hundred types of children are asked: an atom whose children are of more types does not change its type. A type change is asked against the parent and every child, seen or not, so that the types hold: whoever may change an atom's type learns, from a refusal, something of the types of its parent and its children. |
| T7 | **A type that says a count has no more atoms than that.** Making one more, or changing the type of an atom not counted there already into it (one of a type that extends it is counted already), is refused: `type.refused`. A count is a whole number from 1 to 1,000, over the whole store, and two requests at once do not together pass it. |
| T8 | **A change is asked what it changes, against the types as they were before it.** Making an atom asks T1 and T3 to T7. Changing its doc or its config asks T1 and T3 to T5 of the whole doc it then has, the fields it leaves as they were too; when its type changes, T6 and T7 as well. Moving it asks T6. An atom already there is not refused for a rule made after it until a change asks that rule of it, so that changing a type does not change what is in the store; and a change of an atom's own `config.validations` does not ask its children again. |
| T9 | **The type of an atom may change.** As R2 says, by a request that changes `doc.type`, to a type there is (T1); the atom is then asked as T8 says. What other rules keep from changing type (P16, A48, A49, W16, W17, W21, T10, T11) still is. |
| T10 | **A type is asked when it is written.** A request that makes or changes a type atom, or makes an atom one by moving it into `types` or changing its type to `atom.type`, has: `paths` a list of at most a hundred entries, each with a `name` as T4 says and, without `ref`, a kind, or, with `ref: true`, a type there is, and optional `search` (boolean, only on a `string` or `list` path without `ref`, never `true` on Atom's own `type/` types except the closed 5-URN allowlist `type/atom.file`, `type/atom.file.markdown`, `type/atom.file.text`, `type/atom.file.json`, `type/atom.file.yaml` once built per `FL9` in `the-files.md`, with zero `extends` leakage to other `type/` types, SR4); `extends` a type there is, the chain as T2 says; `validations` of the two shapes above, at most ten entries, each list of `childs` or `parents` of at most a hundred, every type they name there, a count as T7 says; and its doc and config each at most 64 KiB. Every type that extends it, at any depth, still has a chain as T2 says: a change that would make any type's chain longer than that is refused. At most a thousand types are under `types`; that cap refuses a new type, and does not make the types there not well formed. An atom's own `config.paths` and `config.validations` are asked the same when they are written: its paths as above (without `search`, SR4), `childs` only, each a type there is. Else `type.refused`. A type that atoms are of, or that another type names (in `extends`, `paths`, `childs` or `parents`), is not renamed, moved out of `types`, given another type, or removed: `type.refused`. What an atom says for itself does not keep a type: a type an atom's own `childs` names that is gone allows nothing. |
| T11 | **Atom's own types are kept.** A type atom with a urn of `type/` is Atom's: the server writes its own atoms of these (users, sessions, tokens, the ways to sign in, providers, the settings). A request does not rename it, move it, change its type, or remove it: `atom.kept` (as W17). Every type of the seed has such a urn: the registry's types are Atom's own (G23), and the gateway's (GW16). The types `atom` and `atom.type`, which every type rests on, are not changed by a request at all: `atom.kept`. What Atom's own types say may change, as any type's: a field one of them comes to require is asked of the requests about its atoms too (an administrator switching a user off), until the type says otherwise. The types of the runs that wait are Atom's own too (`runs`, `run.source`, `run`, `run.entry`, `run.roles`: `the-runs-that-wait.md`, RN19; `the-asks.md`, AS3). And the types of apps, Atom's own, in the seed: `app.choice`, `app.consent`, `atom.user.frame` (SH19 of `the-shell-and-its-apps.md`). And the types of the vault, Atom's own, in the seed: `vault`, `vault.secret`, `vault.version`, `run.secrets`, `run.secret` (VT13 of `the-vault.md`). Built in `the-files.md` (Part 1, `FL2`, `FL10`, seed revision 15): `user.prefs` is Atom's own type in the seed; designed for Part 3 (`FL5`, `FL10`): the built-in file content types `atom.file`, `atom.file.markdown`, `atom.file.text`, `atom.file.json`, and `atom.file.yaml` will join Atom's own types in the seed. |
| T12 | **What a type says is asked after what the request may do.** In W2's order, the types come after the permissions (W4) and after R3, R13 and R14, in the transaction that writes the change: a doc without a name stays `atom.name_required`, and what the one who asks may not do stays `permission.denied`, whatever its type. |
| T13 | **A refusal says what refused, and nothing more.** `400 { "error": "type.refused", "rule": "T6", "field": "<a path of the doc the request sent, or config.paths, config.validations>", "type": "<a type>" }`, `field` and `type` when they are what refused: the type of the atom the request writes, or, for a count (T7), the type whose count it would pass, or, for a type atom (T2, T10), the type written; `type.unknown` with the type the atom would be of. A refusal tells what the types say of the atom it writes (a field's path, the type a count is of, and so what its type extends), and, on a type change, of its parent and children (T6); nothing else of an atom the request did not name, and never the doc. |
| T14 | **The kernel reads what the types ask, each in a few searches of an index.** It answers whether there are at least so many atoms of a type, by an index on the type (derived, ST3, not a step of the format), whether an atom has at least so many children of a type (as it already finds the nth of a kind), and the types of an atom's children, each once, in the order of the bytes of their text, one search for each; no atom stands for the roots. How many is asked is a whole number, else `input.invalid`: from 1 to 100,000 of the two counts (as many runs that wait as an Atom keeps at most, RN14 of `the-runs-that-wait.md`), from 1 to 1,000 of the types of an atom's children; the server asks these, and finds a type atom by its name under `types` and a referenced atom by its id, each in one search. These reads are in the model, so the oracle answers them too. |
| T15 | **Only the requests about atoms are asked.** The kernel, the seed and a snapshot being loaded are not, and neither is what the server writes of its own (sign-in, sessions, tokens): those write the types T11 keeps, and their tests are where that is kept. What the registry publishes is asked by its own rule: T1 and T3 to T5 of a version's doc (G2). |

## What is not here

| | Why not now |
| --- | --- |
| What happens to the places that name an atom when it is removed | A type says which places hold an id (T5), so it is where that will be answered (`open-questions.md`). Finding who names an atom needs a table of references the kernel does not keep yet. |
| A schema language, with enums, lengths, patterns | `string` and `bool` are what the seed uses; `number`, `object` and `list` are JSON's other kinds. More can come as more kinds, when something needs them. |
| Checking the atoms already in a store against the types | T8 asks a rule of what a change touches. Asking the whole store is a command of its own, when there is one. |

## Related

- `the-record.md`: R2, the type is a field of the doc
- `the-hierarchy.md`: H5, any atom can hold others in the kernel; a type may narrow which (T6)
- `the-snapshot.md`: the references a type names, the deferred ones, and those it has by `extends`
- `the-api.md`: the requests these rules are asked of, and W2's order
- `failures.md`: `type.unknown`, `type.refused`
- `the-search.md`: SR4, `search: true` on string and list paths without `ref`
- `the-files.md`: FL5 to FL10 (designed in Part 0), `atom.file` and built-in content types
