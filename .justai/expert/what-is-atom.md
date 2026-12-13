---
tags:
  - atom
  - cms
  - concept

summary: |
  Atom is a small home cloud OS: on top of the system one already has, it keeps everything
  one owns as atoms in one tree, runs the flows that work on them, and serves one's sites;
  the apps that open atoms by their type come with its interface (step 7, designed). At its
  core it is a small content management system with one kind of record, the atom. Any atom can
  hold others, a type is an atom, and the one who uses it builds the structure, the way
  everyone builds folders on a disk. It says: say what you want to keep and where; the schema
  and the hierarchy are not your problem.

queries:
  # Questions
  - "What is Atom?"
  - "What is Atom CMS?"
  - "Is Atom an operating system?"
  - "What is a home cloud OS?"
  - "What is an atom in Atom CMS?"
  - "How is Atom different from a CMS with tables?"
  - "Do I have to design a schema to use Atom?"
  - "How do I add a new kind of thing to Atom?"

  # Noun/keyword phrases
  - "Atom CMS"
  - "micro CMS"
  - "home cloud OS"
  - "home cloud"
  - "overlay OS"
  - "everything is an atom"
  - "types are atoms"
  - "the file manager model"
  - "self-hosted CMS"

  # Imperative/task forms
  - "Explain Atom in a few sentences"
  - "Understand the idea behind Atom"
  - "Keep data without designing a schema"

  # Symptoms
  - "Every new kind of data needs a new table and a migration"
---

# What is Atom?

**Atom is a small home cloud OS.** It runs on top of the system one already has, keeps
everything one owns as atoms in one tree, runs the flows that work on them, and serves one's
sites, on one's own machine or wherever one puts it. An OS in the way a layer on top of
another is one (an overlay OS): its own files (atoms), its own programs (flows, and the apps
that open atoms by their type, `contract/the-shell-and-its-apps.md`, designed), its own
processes, which it starts and ends. Small, because it is one process on Bun, not a system one
installs a machine with. Its home first: on one's own machine, as one's own cloud; anywhere
else as well.

At its core it is a small content management system. It says one thing to whoever has
something to keep: **say what you want to keep, and where. The schema and the hierarchy are
not your problem.**

## One kind of record

Everything is an atom: an id, a parent, and a document (`doc`) that holds what it is,
with its name and its type in it.

- **Any atom can hold others.** A folder is one type among the rest. An atom of any type
  can have children, which is where Atom differs from a system of tables.
- **A type is an atom.** A new kind of thing is made by making a record. Nothing in the
  database changes and nothing is migrated.
- **The system is atoms too.** Users, groups, roles, permissions, and who may do what on
  which atom are records in the same tree.

## The model everyone knows

The model is the file manager. A person makes a folder without being taught, puts a file in
it, makes another folder inside. Two people who start with the same new computer have, four
years later, two disks that look nothing alike, and the operating system did not change for
either of them. It gave them a way to build a structure, not a structure.

Atom gives that to data: the one who uses it builds the hierarchy, and each thing carries
its own type.

## Where it runs

On one's own machine or under one's own address: one process, with its store inside it.
More than one Atom can run on one machine; each is a folder.

## Related

- `contract/the-shell-and-its-apps.md`: the shell, and apps that open atoms by their type
- `contract/the-record.md`, `contract/the-hierarchy.md`: the model as rules
- `how-is-atom-built.md`
