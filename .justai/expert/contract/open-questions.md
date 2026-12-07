---
tags:
  - atom
  - contract
  - open
  - design

summary: |
  What is not decided about Atom yet: what a type makes its atoms keep, whether a type can
  change, whether a urn is unique, order and paging of lists, the shape of an id, a changed seed
  atom, history, search, and what Atom asks of a flow it runs.

queries:
  # Questions
  - "What is not decided about Atom yet?"
  - "Does Atom check an atom against its type?"
  - "What do doc.paths and config.validations of a type do?"
  - "Does Atom keep a history of an atom?"
  - "How does Atom search?"
  - "In what order does Atom list atoms?"

  # Noun/keyword phrases
  - "open questions"
  - "type system"
  - "doc.paths"
  - "config.validations"
  - "extends"
  - "id format"
  - "history"
  - "search"
  - "paging"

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
| Is a urn unique? | In the seed every urn is. The old schema had a unique index on it and dropped it. |
| In what order does a list come, and in what portions? | The old API has no order and no limit. The kernel lists children in the order of their names; portions are not there yet. |
| What does an id look like? | The old ids are 8 characters, made from a counter and a secret. The kernel gives 12 random characters of digits and letters, so that two stores never give the same id. R4 says only what an id has to do; the shape is not part of the contract yet. |
| What happens to a seed atom that someone changed, when a newer seed is loaded? | The old tool overwrites it. |
| Is there a history of an atom? | The old schema had a history table and removed it. |
| Search | The old API has a where-language over name, type, id and path. Nothing over the content of a doc. |
| Who is the creator of the seed atoms? | The old tool sets `created_by` to root after loading. |
| What does Atom ask of a flow it runs? | How it is started, how it says it is alive, how it is called inside the host, as a worker, as a process. With the Flownet side. |
