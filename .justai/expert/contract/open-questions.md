---
tags:
  - atom
  - contract
  - open
  - design

summary: |
  What is not decided about Atom yet: what a type makes its atoms keep, whether a type can
  change, the shape of an id, a changed seed atom, who made the seed atoms, a record of
  changes, what happens to what names a removed atom, search, and what Atom asks of a flow
  it runs.

queries:
  # Questions
  - "What is not decided about Atom yet?"
  - "Does Atom check an atom against its type?"
  - "What do doc.paths and config.validations of a type do?"
  - "Does Atom keep a history of an atom?"
  - "How does Atom search?"
  - "What happens to the grants of a user that is removed?"

  # Noun/keyword phrases
  - "open questions"
  - "type system"
  - "doc.paths"
  - "config.validations"
  - "extends"
  - "id format"
  - "history"
  - "search"
  - "dangling references"
  - "record of changes"

  # Imperative/task forms
  - "See what is still to be designed in Atom"
  - "Decide a design question of Atom"

  # Symptoms
  - "a type does not stop an atom that breaks its rules"
---

# Open

Not decided. Each is settled in this folder, as rules, before code is written for it.

| Question | Known so far |
| --- | --- |
| What does a type make its atoms keep? | The seed says it as data: `doc.paths` (fields and references), `config.validations` (which types may be a child or a parent, how many there may be), `extends`. The old Atom never checks any of it; only its snapshot tool reads `paths`. This is designed, not carried over. |
| Can the type of an atom change? | The old Atom lets `doc.type` change like any field. |
| What does an id look like? | The old ids are 8 characters, made from a counter and a secret. The kernel gives 12 random characters of digits and letters, so that two stores never give the same id. R4 says only what an id has to do; the shape is not part of the contract yet. |
| What happens to a seed atom that someone changed, when a newer seed is loaded? | The old tool overwrites it. |
| Is there a history of an atom, and a record of what changed? | The old schema had a history table and removed it. Today an atom says who made it, who changed it last and how many times it changed (R12); nothing says what happened in what order. Several Atoms on one store, a flow that waits, and anyone asking "who changed this" will each want an ordered record of changes. It can come with a later format of the store. |
| What happens to what names an atom, when the atom is removed? | A grant names a user or a group, a membership names a user, a role's permission names a permission: each by the id in its name. Removing the atom leaves them behind, pointing at nothing. P9 removes the grant list of what is removed, and no more; for a removed user, its grant in the list of its directory goes (A50), and its other grants and memberships stay. This belongs with the types: a type says which of its places hold the id of another atom. |
| Search | The old API has a where-language over name, type, id and path. Nothing over the content of a doc. |
| Who is the creator of the seed atoms? | The old tool sets `created_by` to root after loading. |
| What does Atom ask of a flow it runs? | How it is started, how it says it is alive, how it is called inside the host, as a worker, as a process. With the Flownet side. |
