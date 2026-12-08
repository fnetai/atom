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
  - "atom.urn_taken"
  - "atom.name_invalid"
  - "atom.type_invalid"
  - "atom.urn_invalid"
  - "atom.too_large"
  - "atom.too_deep"
  - "atom.too_many"
  - "atom.changed"
  - "grant.fixed"
  - "atom.kept"
  - "input.invalid"
  - "page.invalid"
  - "store.too_new"
  - "store.busy"
  - "store.closed"
  - "store.failed"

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
| `atom.urn_taken` | a urn that another atom has | R11 |
| `atom.name_required` | a doc without a name | R3 |
| `atom.type_required` | a doc without a type | R3 |
| `atom.name_invalid` | a name of more than 255 bytes, or that is not well-formed text | R13 |
| `atom.type_invalid` | a type of more than 255 bytes, or that is not well-formed text | R13 |
| `atom.urn_invalid` | a urn of more than 255 bytes, or that is not well-formed text | R13 |
| `atom.too_large` | a doc or a config of more than a mebibyte, or nested more than 64 levels; a grant of more than a kibibyte | R13, P15 |
| `atom.too_deep` | a create or a move that would put an atom below level 64 | H17 |
| `atom.too_many` | one more grant to a group in a grant list that holds a thousand | P13 |
| `atom.cycle` | a move under itself | H11 |
| `atom.kept` | the urn, name, type, system mark or place of `rbac`, `roles`, `groups`, `permissions` or the root `system` that holds them changed, or one of them moved or removed | P17 |
| `grant.fixed` | a grant list made elsewhere than under `rbac`, a grant made elsewhere than in a grant list, a grant list renamed, either moved, or an atom made one or unmade one by a change of its type | P16 |
| `atom.changed` | an update that expected a revision the atom does not have | R12 |
| `input.invalid` | something in a shape it cannot have, or that JSON could not hold as it is: a doc that is not an object, an id that is not text or is longer than a name can be, a date in a doc, a doc that is not what was written down of it when the two are compared; also a `wait` that is not a time, a store file that is not a path, options that are not an object or name a `durability` there is not, and closing an Atom in the middle of a transaction | R14, ST11, ST13, ST17 |
| `page.invalid` | a page size that is not a whole number from 1 to 1,000, or a mark that Atom did not give for that list | H15, H18 |
| `permission.unknown` | a permission that does not exist | P8 |
| `store.too_new` | a store written by a newer Atom, also when it became newer while this Atom had it open | ST4, ST12 |
| `store.busy` | another Atom is writing to the same store and did not finish in the time this one waits, or has the store for itself alone when it is opened | ST11, ST4 |
| `store.closed` | an operation on an Atom that was closed | ST13 |
| `store.failed` | the store, or the system about one of its files, could not do what it was asked: a file that is not a store, a folder that is not there, a full disk, an upgrade step that failed, a copy that could not be written, an older store that holds what this Atom does not allow, a path the system cannot take. What it said is in the failure | ST4, ST5, ST16, ST17 |

A read of something that is not there is `null`: that is an answer, not a failure.

A failure carries its name and what it was about: `atom.name_taken: notes`. When it came
from below the model, what the store said is kept with it as its cause.

What a failure is about is for the one who runs Atom: it can hold the path of the store
file or the name of an atom. What is shown to someone who asks from outside is the name of
the failure; what else is shown is decided where the request is answered.

The list grows (not permitted, a type that refuses its atom). A name, once given, is not reused for something else.
