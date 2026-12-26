---
tags:
  - atom
  - contract
  - hierarchy
  - tree
  - path
  - move

summary: |
  Atoms form trees that the user builds. Any atom can hold others, names are unique among the
  children of one parent, the path of an atom is the ids from its root down to itself, a move
  carries everything below with it, and a remove takes everything below with it. Rules H1 to H20.

queries:
  # Questions
  - "Can any atom have children?"
  - "What is the path of an atom?"
  - "What happens to the children when an atom is moved?"
  - "What happens to the children when an atom is removed?"
  - "Can two atoms have the same name?"
  - "Can an atom be moved under itself?"
  - "In what order are the children of an atom listed?"
  - "Why does file 10 come after file 2?"
  - "natural order of names"
  - "Are names sorted without regard to case and accents?"
  - "sort_key"
  - "In what order does Atom list names?"
  - "alphabetical order"
  - "How do I read a long list of atoms?"
  - "How many atoms does a list return?"
  - "How deep can atoms be nested?"
  - "Can I keep the next of a page and use it later?"

  # Noun/keyword phrases
  - "atom hierarchy"
  - "parent_id"
  - "path"
  - "children"
  - "subtree"
  - "move"
  - "root atom"
  - "Page and PageRequest"
  - "next and after of a list of atoms"
  - "limit of a page of atoms"
  - "PAGE and PAGE_LIMIT"
  - "DEPTH_LIMIT"
  - "mark of a page"
  - "PAGE_BYTES"
  - "rules H1 to H20"
  - "namesOfChildren"
  - "How do I read only the names of the children of an atom?"

  # Imperative/task forms
  - "Move an atom to another parent"
  - "Remove an atom and everything below it"
  - "List the children of an atom"
  - "Understand how Atom keeps a tree"

  # Symptoms
  - "atom.name_taken"
  - "atom.parent_not_found"
  - "atom.cycle"
  - "two roots with the same name"
  - "page.invalid"
  - "atom.too_deep"
  - "an atom came twice while I was reading a list in pages"
  - "a page has fewer atoms than I asked for"
  - "page.invalid after I moved a folder"
  - "a folder with very many atoms takes long to list"
---

# The hierarchy

Atoms form trees. The one who uses Atom builds them; Atom gives the way to build, not the
structure. Any atom can hold others: a folder is only one type among the rest.

| Rule | | Kind |
| --- | --- | --- |
| H1 | An atom without a parent is a root; a parent that is given has to exist. | old |
| H2 | Two children of one parent cannot have the same name, whatever their types. | old |
| H3 | The same name under two parents is two atoms. | old |
| H4 | The path of an atom is the ids from its root down to itself. | old |
| H5 | An atom of any type can have children. Over the API, a type may narrow which (T6 in `the-types.md`). | old |
| H6 | `children` lists the atoms directly below, and `subtree` the atom with everything below it. | old |
| H7 | A move changes the parent, and the path of the atom and of everything below it follows. | old |
| H8 | A move to no parent makes the atom a root. | old |
| H9 | A move into a parent that has a child of that name is refused. | old |
| H10 | A move to a parent that does not exist is refused. | old |
| H11 | An atom cannot be moved under itself or under anything below it. | new |
| H12 | Removing an atom removes everything below it. | old |
| H13 | Two roots cannot have the same name either. | new |
| H14 | Children come in natural, case- and accent-folded name order (`file 2` before `file 10`, `drafts` before `Work`, `café` beside `cafe`), breaking ties by raw name in UTF-8 byte order, a page at a time, and a page says where the next begins. | new |
| H15 | No list comes whole: a page has 100 atoms unless a size is asked for, and never more than 1,000; a size that is not a whole number from 1 to 1,000 is refused with `page.invalid`. | new |
| H16 | A subtree comes with each atom after the one it is in, a page at a time. | new |
| H17 | An atom is at most 64 levels deep; a create or a move that would go deeper is refused. | new |
| H18 | A mark is good for the list it was given for and for no other. | new |
| H19 | A page holds at most eight mebibytes of docs and configs: a page of large atoms is shorter, and says where the next begins. | new |
| H20 | The names of the children of an atom, or of the roots, are read alone: by the bytes of their names (not H14's order), those after a name when one is given, as many as are asked while there are so many, and never more than 1,000; how many that is not a whole number from 1 to 1,000, or a name to go on after that no name could be, is refused with `input.invalid`. | new |

## Lists come in pages

No list of Atom comes whole. `children`, `subtree` and listing as a user answer with a page
(`Page`): some atoms and `next`, the mark to give as `after` (in a `PageRequest`) for the
atoms that follow. A `next` of null says the list has ended. A page has 100 atoms when no
`limit` is given and 1,000 at most, and at most eight mebibytes (8,388,608 bytes) of docs
and configs, counted as the bytes of their JSON: a page of large atoms is shorter than was
asked for, and its `next` says where to go on. One atom is never too much for a page: it
holds two mebibytes at most. This is so for every list, listing as a user included (its
test is with P10).

The order of children (`H14`) is natural, case- and accent-folded (`drafts` before `Work`, `file 2` before `file 10`, `café` beside `cafe`), breaking ties by raw name in UTF-8 byte order. The kernel computes `sort_key` for every atom and orders `(sort_key, name)` using `COLLATE "C"` / SQLite `BINARY`, so every store lists the same way regardless of database locale.

What is not listed for a person keeps a plain order: `namesOfChildren` (H20), which triggers are the first 1,000 (TR11) and the grants of a list go by the bytes of the name; a subtree, and `grep`, by path (H16).

The names of the children of an atom, or of the roots, can be read without the atoms (H20):
`namesOfChildren` gives as many as are asked, up to a thousand, by the bytes of their names (not H14's order), from the
index of names alone, so a folder of large atoms costs what its names cost. It is no page:
it has no size of its own, no mark and no bound in bytes (a thousand names are a quarter of
a mebibyte at most), and what it refuses it refuses with `input.invalid`. The last name it
gave is where the next reading begins, given as it is; fewer names than were asked for, or
none, is the end. A name to go on after is text a name could be (R13): not empty, well
formed, at most 255 bytes; it need not be the name of a child. An atom without children, and
one that is not there, have no names. It asks no permission, as nothing of the kernel's own
reads does; what a request may see of them is the server's to ask. The types of an atom's
children (T14) are read the same way.

A mark is made by Atom and means something to Atom only. It is good for the list it was
given for (the children of that parent, as that user, with that permission; the subtree of
that atom where it lay, with the atoms it closes, P23) and is refused for any other with `page.invalid`. A mark for the children of an atom, or for the roots, given before format 16 begins the list again (`the-store-and-its-upgrades.md`). When a subtree
is moved, the marks of its pages are good for nothing: the list is begun again. So is a
mark of an atom that has been removed, and anything longer than a mark can be. Do not keep
marks for long: they are for going on, not for coming back.

A list read in pages is not a picture of one moment. What is made, moved or removed between
two pages can make an atom come twice or not at all. A page itself is read from one state.

## How deep

An atom is at most 64 levels deep, a root being at level 1. A move counts the deepest atom
of what is moved. Without a limit, the path of an atom, which the store keeps, grows with
every level, and a chain of a few thousand atoms would cost what millions cost side by side.

## Related (One tree and Files, `the-files.md`)

- `the-files.md` (`FL1`–`FL16` built for `#193` and `#195`): keeps one tree where system roots are hidden by default (`FL2`) and protected `W14` folders (`vault`, `agents`, `held`) are shown locked via one narrow session-only listing rather than empty (`FL3`, `FL4`); MCP path-based file tools (`FL11`) normalize POSIX-style atom paths and enforce H17's 64-level depth limit and `W3`/`W14` on every segment.

