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
  be. A request about atoms that would break it is refused. Rules T1 to T12; designed, not
  built: step 3.

queries:
  # Questions
  - "What does a type make its atoms keep?"
  - "Can the type of an atom change?"
  - "Does Atom check an atom against its type?"
  - "Why was my atom refused by its type?"
  - "Can I add a field a type does not name?"
  - "Can I make a new type?"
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
  - "type.unknown"
  - "type.refused"
  - "rules T1 to T12"
  - "type system"

  # Imperative/task forms
  - "Make a type for my atoms"
  - "Say which children an atom may have"
  - "Say that a field holds the id of another atom"

  # Symptoms
  - "an atom is refused because of its type"
  - "a type does not stop an atom that breaks its rules"
  - "a type is not found"
---

# The types

A type is an atom, and so is everything it says. The old Atom kept what a type says as data
(`doc.paths`, `config.validations`, `extends`) and checked none of it; only its snapshot tool
read the references in `paths`. These rules are new: designed for step 3, not carried over.
They are the server's, for the requests about atoms. The kernel does not ask them, so that the
contract runs on a store without a seed, the seed can be loaded in the order of its places,
and an atom's type stays data (R2).

```text
types                       (atom.type.folder)
  atom.rbac.user            (atom.type)   paths: name → atom.user, role_id → atom.role
  fnet.flow.service         (atom.type)   extends: atom.service
                                          validations: holds fnet.flow.scope, lies under atom.service.folder
  atom.system.folder        (atom.type)   validations: one in the store
```

## What a type says

- `doc.paths`: a list of what the type says of a field. Each is `{ name, type }`, with
  `ref: true` when the field holds the id of another atom, `optional: true` when it need not
  be there, and `deferred: true` when, in a snapshot, the atom it names may come later
  (`the-snapshot.md`). `name` is a path into the doc, its parts joined by dots
  (`legacy.schema_id`). `type` is a kind (`string`, `bool`, `number`, `object`, `list`), or,
  for a reference, the name of a type.
- `doc.extends`: the name of one other type, whose atoms these are too.
- `config.validations`: a list of `{ type: "type", childs: [{ name }], parents: [{ name }] }`,
  which types an atom of it may hold and under which it may lie, and of
  `{ type: "count", count, scope: "global" }`, how many atoms of it there may be.
- An atom says the same for itself, in its own `config.paths` and `config.validations`: what
  it says adds to what its type says (an `atom.folder` that holds only gateway paths).

## The rules

| Rule | |
| --- | --- |
| T1 | **An atom's type is one there is.** A type is an atom of type `atom.type` right under `types`, named by the type it is. A request about atoms that makes an atom, or changes the type of one, to a type there is not, is refused: `type.unknown`. |
| T2 | **A type may extend one other.** Every type is an `atom`, as if it extended it, so that a reference to an `atom` names any atom (a grant list is named by the atom it is for). An atom of a type that extends another is of that one too, and of what that one extends, for what a parent may hold, what a child may lie under and what a reference may name (T5, T6). The paths of what a type extends are its own too. A chain of types ends: a type that would extend itself through others, or a type there is not, is refused when it is written. |
| T3 | **A field a type names, and does not call optional, is there.** An atom without it is refused: `type.refused`. A field a type does not name is free: a type closes nothing it does not say, so that a doc keeps what it holds (the settings of sign-in, a user's `off`, the legacy fields of the seed). |
| T4 | **A field of a kind holds a value of that kind.** `string` a text, `bool` true or false, `number` a number, `object` a JSON object, `list` a JSON array. A field that is there and of another kind is refused: `type.refused`. |
| T5 | **A reference holds the id of an atom there is, of the type it names.** Or of a type that extends it (T2). A deferred reference is asked the same by a request; only a snapshot being loaded may name an atom that comes after it. |
| T6 | **An atom lies only where its type and its parent's let it.** When a type says `parents`, an atom of it lies under an atom of one of those types, and is not a root. When a type, or an atom for itself, says `childs`, what it holds is of one of those types. Asked when an atom is made, moved, or its type changed, against its parent and against its own children. |
| T7 | **A type that says a count has no more atoms than that.** Making one more, or changing an atom's type into it, is refused: `type.refused`. A count is over the whole store. |
| T8 | **A change is asked what it changes.** Making an atom asks T1 and T3 to T7; changing its doc asks T3 to T5, and, when its type changes, T1, T6 and T7 too; moving it asks T6. An atom already there is not refused for a rule made after it until a change asks that rule of it, so that changing a type does not change what is in the store. |
| T9 | **The type of an atom may change.** As R2 says, by a request that changes `doc.type`, to a type there is (T1); the atom is then asked as if it were made, and its children against what the new type holds (T6). What other rules keep from changing type (P16, A48, W16, W17, W21) still is. |
| T10 | **A type is checked when it is written.** A request that makes or changes a type atom has its `paths` entries well formed, of kinds Atom knows or of types there are, its `extends` a type there is, and its `validations` of the shapes above; else `type.refused`. A type that atoms are of is not renamed or removed: `type.refused`, so that no atom's type stops being one. |
| T11 | **A refusal says what refused.** `type.unknown` and `type.refused` answer `400`, with the type, the field or the place that refused, and never the doc. |
| T12 | **Only the requests about atoms are asked.** The kernel, the seed and a snapshot being loaded are not, and neither is what the server writes of its own (sign-in, sessions, tokens): those write their own types, and their tests are where that is kept. |

## What is not here

| | Why not now |
| --- | --- |
| What happens to the places that name an atom when it is removed | A type says which places hold an id (T5), so it is where that will be answered (`open-questions.md`). |
| A schema language, with enums, lengths, patterns | The kinds of T4 are what the seed says and what a reference needs. More can come as more kinds, when something needs them. |
| Checking the atoms already in a store against the types | T8 asks a rule of what a change touches. Asking the whole store is a command of its own, when there is one. |
| The registry's layout as validations | The seed says only part of it (`the-registry.md`); the registry fills in the rest when it is built (step 4). |

## Related

- `the-record.md`: R2, the type is a field of the doc
- `the-snapshot.md`: the references a type names, and the deferred ones
- `the-api.md`: the requests these rules are asked of
- `failures.md`: `type.unknown`, `type.refused`
