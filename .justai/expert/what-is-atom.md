---
tags:
  - atom
  - cms
  - concept

summary: |
  Atom is a small home cloud OS: on top of the system one already has, it keeps everything
  one owns as atoms in one tree, runs the flows that work on them, and serves one's sites;
  the apps that open atoms by their type come with its interface (step 7, built). At its
  core it is a small content management system with one kind of record, the atom. Any atom can
  hold others, a type is an atom, and the one who uses it builds the structure, the way
  everyone builds folders on a disk. It says: say what you want to keep and where; the schema
  and the hierarchy are not your problem.

queries:
  # Questions
  - "What is Atom?"
  - "What is Atom CMS?"
  - "Is Atom an operating system?"
  - "What are the layers of avioos?"
  - "Where do apps, services and packages sit in avioos?"
  - "Is a device adapter part of the kernel?"
  - "Where does Flownet stop and Atom start?"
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
  - "avioos layers"
  - "avioos architecture"
  - "doors, adapters, packages, services"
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
that open atoms by their type, `contract/the-shell-and-its-apps.md`, built), its own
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

## The layers of avioos

avioos is the product, and Atom is its kernel. Read as an operating system, it has these
layers, from the machine up:

```text
DOORS      the shell (web, avioos.app, later the iPhone) · the `avioos` CLI · the REST API ·
           MCP · later a mounted file system (FSKit on macOS 26, FUSE on Linux)
APPS       lenses assigned to atom types: an atom opens in the app of its type
PACKAGES   the unit of install: the types, apps, flows, addresses, triggers and services
           one thing brings, with the secrets and permissions it needs
ADAPTERS   drivers in user space: to devices, to models, to other Atoms, each with a scoped token
SERVICES   Vault · Waiting · Activity · Sites · Search · Updates · later Notifications,
           Backup and Peers
FLOWS      Flownet's runs: by an address, a time or a change; runs that wait
──────── the line: identity, permissions (P1 to P23), and the Model interface ────────
KERNEL     the atom tree · types · permissions · the record of changes · identity · events
RUNTIME    one compiled Bun program · its SQLite store · the system's keychain
HOST       macOS 26 or later on Apple silicon (launchd) · Linux (systemd) · a container
```

- **Nothing above the line reaches the store but through it.** A person in the shell, an AI
  agent over MCP, a device behind an adapter, a flow: each comes in as someone, and is let
  do what the permissions say, through the Model interface (the kernel's system calls).
  Devices, models and other Atoms are therefore adapters above the kernel, not drivers
  below it.
- **What sits above the kernel is atoms too.** An app, a package, a trigger, a secret, a
  run: each is an atom, under the same permissions and the same record of changes.
- **The way a file system is to Unix, the atom tree is to avioos.** A process is a run, a
  daemon is a service, a package manager installs packages, the keychain is the Vault, the
  permission dialog is Waiting, and Activity Monitor is Activity.

What is built today, layer by layer:

| Layer | Built | Not yet |
| --- | --- | --- |
| Doors | the shell, `avioos.app`, the CLI, the REST API, MCP (`contract/the-mcp-server.md`) | the iPhone, a mounted file system |
| Apps | apps let open atoms of their types (`contract/the-shell-and-its-apps.md`) | |
| Packages | the pieces: the registry, letting a version run, triggers, addresses, apps' types | one package installed at once, with one consent, and taken away at once |
| Adapters | | all of them |
| Services | Vault, Waiting, Activity, Sites, Search, Updates | Notifications outside an open shell, Backup (ST8), Peers (step 8) |
| Flows | runs by an address, a time and a change; runs that wait | services that keep running |
| Kernel, runtime, host | all of them | the PostgreSQL store (ST9), a sandbox for code one did not write |

### Where Flownet stops and Atom starts

Flownet is the language and the tools: a flow or an app is written and built with Flownet,
and it runs on any host. Atom is the place: the tree, who may do what, the Vault, Waiting,
Activity, Search, the doors, and installing. Flownet sits beside avioos the way a language
and its tools sit beside an operating system. They meet in two places only:

- **what a build gives:** the archive of a version and what it declares (`doc.app`, its
  flows, later a package's manifest);
- **what a run is given:** what Atom hands a flow or an app while it runs (`context.secret`,
  `context.wait({ ask })`, an app's token for the atom it opened).

So a flow is not tied to Atom, and Atom is its best host.

## Where it runs

On one's own machine or under one's own address: one process, with its store inside it.
More than one Atom can run on one machine; each is a folder.

## Related

- `contract/the-shell-and-its-apps.md`: the shell, and apps that open atoms by their type
- `contract/the-record.md`, `contract/the-hierarchy.md`: the model as rules
- `how-is-atom-built.md`
