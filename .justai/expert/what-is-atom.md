---
tags:
  - atom
  - avioos
  - cms
  - concept

summary: |
  Atom is a small home cloud OS: on top of the system one already has, it keeps everything
  one owns as atoms in one tree, runs the flows that work on them, and serves one's sites;
  the apps that open atoms by their type come with its interface (step 7, built). At its
  core it is a small content management system with one kind of record, the atom. Any atom can
  hold others, a type is an atom, and the one who uses it builds the structure, the way
  everyone builds folders on a disk. It says: say what you want to keep and where; the schema
  and the hierarchy are not your problem. avioos is the name a person reads; read as an
  operating system it has layers (doors, apps, packages, adapters; then, behind the line
  where the server asks who may do what, services, flows, the kernel, the runtime and the
  host), and Flownet sits beside it as the language and its tools.

queries:
  # Questions
  - "What is Atom?"
  - "What is Atom CMS?"
  - "Is Atom an operating system?"
  - "What is avioos?"
  - "What is the difference between avioos and Atom?"
  - "What are the layers of avioos?"
  - "Can a Flownet flow run without Atom?"
  - "Does Atom have drivers?"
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

avioos is the name a person reads (OW12). Atom is the engine in this repository: every layer
below the doors. Its kernel (`src/kernel`) is one of those layers. Read as an operating
system, avioos has these layers, from the outside in:

```text
DOORS      the shell (in a browser; avioos.app opens it there) · the `avioos` CLI ·
           the API (/api/v1) · MCP · later the iPhone and a mounted file system
           (FSKit on macOS 26, FUSE on Linux)
APPS       an atom opens in the app of its type; the app holds a token for that atom
PACKAGES   later: the unit of install, what one thing brings and what it needs
ADAPTERS   later: connections to devices, models and other Atoms, each with a token of its own
──── the line: the server asks who asks (A1), what a token may (A33) and the secret
     folders (W14), and asks the kernel what they may (P1 to P23), before it changes
     or shows anything ────
SERVICES   Vault · Waiting · Activity · Sites · Search · Updates · later Notifications,
           Backup and Peers
FLOWS      Flownet's runs: by an address, a time or a change; runs that wait
KERNEL     the atom tree · types · permissions · the record of changes · events
RUNTIME    one compiled Bun program · its SQLite or PostgreSQL 16+ store · the installation's key
           (the macOS keychain, or a file only its account reads)
HOST       macOS 26 or later on Apple silicon (launchd) · Linux (systemd) · a container
```

- **Above the line, everything is a request.** A person in the shell, a program with a
  token, an AI agent over MCP, an app with the token of the atom it opened: each comes in as
  someone; the server asks who it is, and asks the kernel what they may do, before it
  changes or shows anything. A device or another Atom is meant to come in the same way, as
  an adapter with a token of its own, not as a driver below the line (proposed, see "The
  next chapters" in `where-is-atom-today.md`).
- **Below the line is code Atom trusts.** The services are the server's own code, and what
  they write of their own is written as Atom (C3, T15). On a single machine a flow's code runs
  as the account Atom runs as, with no wall around it, so it could read the store and every
  secret (F5, A37); in a cluster, `avioos runner` puts a credential and process-space wall
  around flows (`contract/the-cloud.md`, CL11 to CL13) with no database, installation-key, or
  storage credentials in its process or container (network sandboxing remains the cluster
  operator's job, so a version still runs only when an administrator said so). Updates and
  `avioos rollback --store` work on the store's file itself (ST5, ST6, SU5, DI10).
- **What the layers hold is kept in one tree.** An app, a trigger, a secret and a run that
  waited are atoms, in the same tree as everything one keeps. The secret folders (among
  them `vault`, `runs` and those of sign-in; W14 names them all) are reached only by their own requests (W14), and what the
  record of changes gives a reader leaves them out (C8).
- **The atom tree is to avioos what the file system is to Unix.** A run is a process, a
  service is a daemon, the Vault is the keychain, Activity is Activity Monitor, and Waiting
  is where a run asks a person something (AS1).

A package here would be the unit of install of avioos (proposed, like the adapters). It
is not the registry's `fnet.package` kind, which is one of the kinds of entry Flownet publishes (`contract/the-registry.md`).

What is built today, layer by layer:

| Layer | Built | Not yet |
| --- | --- | --- |
| Doors | the shell; `avioos.app`, which opens it in the browser and has no window of its own; the CLI; the API; MCP (`contract/the-mcp-server.md`) | the iPhone, a mounted file system |
| Apps | apps that say which types they open, and are let open them (SH5, SH6; `contract/the-shell-and-its-apps.md`) | |
| Packages | the pieces: the registry, letting a version run, triggers, addresses, apps that say which types they open | one package installed at once, with one consent, and taken away at once |
| Adapters | | all of them |
| Services | Vault, Waiting, Activity, Sites, Search, Updates, streaming store export/import (`ST8`, `CL6`, `CL7` in `contract/the-cloud.md`) | Notifications outside an open shell; a sealed backup (chapter 3); Peers (step 8) |
| Flows | runs by an address, a time and a change; runs that wait; optional isolated `avioos runner` credential and process-space wall (`contract/the-cloud.md`, CL11 to CL13) | network sandboxing; services that keep running |
| Kernel, runtime, host | SQLite and PostgreSQL 16+ stores (`contract/the-cloud.md`, CL1 to CL5), runtime, host | |

### Where Flownet stops and Atom starts

Flownet is the language and the tools: a flow or an app is written and built with Flownet.
Atom is the place: the tree, who may do what, the Vault, Waiting, Activity, Search, the
doors, and installing. Flownet sits beside avioos the way a language and its tools sit
beside an operating system. They meet in two places only:

- **what a build gives:** the archive of a version and what it declares (`doc.app`, its
  flows, later a package's manifest);
- **what a run is given:** what Atom hands a flow or an app while it runs (`context.secret`,
  `context.wait({ ask })`, an app's token for the atom it opened).

So a flow that neither waits nor asks is not tied to Atom and runs on any host. One that
waits needs what only Atom's caller makes (`contract/the-runs-that-wait.md`). Atom is the
best host for both.

## Where it runs

On one's own machine or under one's own address: one process, with its store inside it.
More than one Atom can run on one machine; each is a folder.

## Related

- `contract/the-shell-and-its-apps.md`: the shell, and apps that open atoms by their type
- `contract/the-record.md`, `contract/the-hierarchy.md`: the model as rules
- `how-is-atom-built.md`
