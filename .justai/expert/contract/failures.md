---
tags:
  - atom
  - contract
  - errors
  - failures

summary: |
  Every failure of Atom has a name, such as atom.name_taken. Nothing fails by answering null,
  and a read of something that is not there is an answer, not a failure.

queries:
  # Questions
  - "Which errors does Atom have?"
  - "What does atom.name_taken mean?"
  - "What does atom.cycle mean?"
  - "Does Atom return null when something fails?"

  # Noun/keyword phrases
  - "AtomError"
  - "error code"
  - "atom.not_found"
  - "atom.parent_not_found"
  - "atom.name_taken"
  - "atom.name_required"
  - "atom.type_required"
  - "atom.cycle"
  - "permission.unknown"
  - "store.too_new"

  # Imperative/task forms
  - "Find the rule behind an error of Atom"
  - "Handle a failure of Atom by its name"

  # Symptoms
  - "atom.not_found"
  - "atom.parent_not_found"
  - "atom.name_taken"
  - "atom.cycle"
  - "permission.unknown"
---

# Failures

Every failure has a name. Nothing fails by answering `null`, and nothing fails without
saying which rule was broken.

| Name | When | Rule |
| --- | --- | --- |
| `atom.not_found` | a change to an atom that is not there | R9 |
| `atom.parent_not_found` | a parent that is not there | H1, H10 |
| `atom.name_taken` | a name that a sibling has | H2, H9, H13 |
| `atom.name_required` | a doc without a name | R3 |
| `atom.type_required` | a doc without a type | R3 |
| `atom.cycle` | a move under itself | H11 |
| `permission.unknown` | a permission that does not exist | P8 |
| `store.too_new` | a store written by a newer Atom | ST4 |

A read of something that is not there is `null`: that is an answer, not a failure.

A failure carries its name and what it was about: `atom.name_taken: notes`.

The list grows (not permitted, a type that refuses its atom). A name, once given, is not reused for something else.
