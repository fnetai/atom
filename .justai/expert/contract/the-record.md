---
tags:
  - atom
  - contract
  - record
  - doc
  - model

summary: |
  Atom has one kind of record, the atom: an id, a parent, a doc (a JSON object whose name and
  type are the atom's name and type), a config, a urn, and when and by whom. Rules R1 to R14.

queries:
  # Questions
  - "What is an atom?"
  - "Which fields does an atom have?"
  - "Where are the name and the type of an atom kept?"
  - "How do I rename an atom?"
  - "What is the urn of an atom?"
  - "What is the difference between doc and config?"
  - "What happens when two people edit the same atom?"
  - "Can two atoms have the same urn?"
  - "How long can the name of an atom be?"
  - "How large can a doc be?"
  - "Can a doc hold a date or undefined?"
  - "How deep can a doc be nested?"

  # Noun/keyword phrases
  - "atom record"
  - "doc.name"
  - "doc.type"
  - "doc.system"
  - "urn"
  - "config"
  - "created_by updated_by"
  - "revision"
  - "expecting"
  - "optimistic concurrency"
  - "rules R1 to R14"
  - "NAME_LIMIT"
  - "DOC_LIMIT"
  - "DOC_DEPTH"
  - "limits of an atom"

  # Imperative/task forms
  - "Understand the record model of Atom"
  - "Rename an atom"
  - "Find an atom by its urn"
  - "Update the doc of an atom"

  # Symptoms
  - "atom.name_required"
  - "atom.type_required"
  - "atom.not_found"
  - "updated_at does not change after an update"
  - "atom.urn_taken"
  - "atom.changed"
  - "my change was overwritten by someone else"
  - "atom.name_invalid"
  - "atom.type_invalid"
  - "atom.urn_invalid"
  - "atom.too_large"
  - "input.invalid"
  - "a date in a doc is refused"
  - "NaN in a doc is refused"
---

# The record

There is one kind of record, the atom.

| Field | |
| --- | --- |
| `id` | given by Atom |
| `parent_id` | the atom it is in, or none |
| `doc` | what the atom is: a JSON object. `doc.name` and `doc.type` are its name and type |
| `config` | how the atom is to be treated: a JSON object, or none |
| `urn` | a fixed address for an atom that code has to find, such as `types` or `role/owner`, or none. A urn names one atom |
| `revision` | how many times the atom has been written: 1 when it is made, one more with every change |
| `created_at`, `updated_at`, `created_by`, `updated_by` | when and by whom |

`name`, `type`, `system` and `path` say nothing new: they are read from the doc and from
where the atom is. Nobody sets them: renaming an atom is changing `doc.name`. (A store may keep them beside the doc so that it can
find and order atoms without reading docs; `how-is-the-kernel-made.md`.)

| Rule | | Kind |
| --- | --- | --- |
| R1 | An atom has an id, a parent, a doc, a config, a urn, and when and by whom. | old |
| R2 | Name and type are what the doc says, and follow the doc. | old |
| R3 | A doc without a name or without a type is refused. | new |
| R4 | The id is given by Atom, differs for every atom and never changes. | old |
| R5 | The doc is kept as it was given. | old |
| R6 | An atom is a system atom when its doc says `system: true`. | old |
| R7 | An update replaces the doc, the config or the urn as a whole and leaves the parts it does not name. | old |
| R8 | An atom is found by its urn. | old |
| R9 | What is not there is `null` to a read and `atom.not_found` to a change. | new |
| R10 | An update moves `updated_at` forward and records who made it; a move records who made it too, of the atom moved alone. | new |
| R11 | A urn names one atom: a second atom cannot take a urn that is in use. | new |
| R12 | An atom counts its changes, and an update that says which one it expects is refused when there has been another. | new |
| R13 | A name, a type and a urn are well-formed text of at most 255 bytes with no NUL (`\u0000`) byte; a doc or a config is at most a mebibyte, nested at most 64 levels. | new |
| R14 | What is given in a shape it cannot have, or that JSON could not hold as it is, is refused by name. | new |

## Two people, one atom

Someone reads an atom at revision 4 and edits it. Meanwhile someone else saves, and the atom
is at revision 5. The first one's update says `expecting: 4` and is refused with
`atom.changed`, instead of silently undoing the other's work. An update that does not say
what it expects is not checked: the last one wins. The count is kept by the store, not read
from a clock, so it means the same when several Atoms share one store. A move counts for the
atom that is moved, not for what is below it.

## Limits

| | At most |
| --- | --- |
| a name, a type, a urn | 255 bytes of UTF-8, well-formed, and without NUL (`\u0000`): half of a pair of code units is not text (`CL2`; JSON string values in `doc` and `config` still hold JSON-escaped `\u0000`) |
| a doc, a config | 1,048,576 bytes as JSON, and 64 levels of lists and objects inside each other |

## What a doc can hold

A doc is kept as it was given (R5), so it can hold only what comes back the same: text,
numbers that are finite, true and false, null, lists and plain objects of these. What JSON
would change or drop is refused, not stored otherwise: a number that is not a number, a
zero with a minus sign, a date, a field with no value, a key that is not text, a field
that is there and not listed, a list that carries something beside its items or is of a
kind of its own, anything that is not plain data. A doc that holds itself has no last
level and is refused as nested too deep.

Atom does not take a doc at its word. It takes three looks: one to see that everything in
it is something a doc can hold, one to write it down as JSON, and one to compare what was
written down, read back, with the doc. The name, the type and the size are taken from what
was written down. So what is stored is always what the name and the type of the atom were
read from, whatever the value does.

A value from code in the same process can show something else at each look. It is refused
when it throws at any of them; when the first look shows something a doc cannot hold;
when it cannot be written down, or
what is written down is too large or nested too deep; or when the comparison finds what
was written down different from the doc. Otherwise what was written down is stored. The
same holds for a config.

A doc is an object, a config an object or nothing, an id text. What comes in another shape
(a doc that is a list, a parent that is a number, an expected revision that is text) is
`input.invalid`, not a crash, whichever operation it is given to. So is an id, a name or a
permission of more than 255 bytes: nothing in a store is named by more.

