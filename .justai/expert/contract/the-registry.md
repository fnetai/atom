---
tags:
  - atom
  - contract
  - registry
  - packages
  - versions
  - flownet

summary: |
  The registry is where what Flownet builds is kept in Atom: flows, nodes, forms, packages and
  resources, each one entry under a scope, with versions. A version is published once, whole,
  in one request, under an exact number, and read by a number or a range; its files are one
  archive named by its digest. A kind of entry is a type, so a new kind is data and no code.
  Rules G1 to G20; designed, not built: step 4.

queries:
  # Questions
  - "Where does Atom keep packages, forms, flows and nodes?"
  - "How is a version published to Atom?"
  - "Can a published version be changed?"
  - "How does Atom pick a version from a range?"
  - "Who owns a scope in Atom?"
  - "Who may publish into a scope?"
  - "Where are the files of a version kept?"
  - "How do I add a new kind of thing to the registry?"
  - "Can a version be taken back?"
  - "Does the Flownet CLI publish to Atom?"
  - "Why tgz and not zip?"

  # Noun/keyword phrases
  - "registry"
  - "@scope/name"
  - "fnet.flow fnet.form fnet.node fnet.package fnet.resource"
  - "fnet.flow.version"
  - "registry.scope registry.entry registry.version"
  - "scope"
  - "publish"
  - "yank"
  - "sha256 digest archive tgz"
  - "PUT /api/v1/registry"
  - "version.exists"
  - "files.unknown files.invalid files.too_large"
  - "rules G1 to G20"

  # Imperative/task forms
  - "Publish a version of a flow to Atom"
  - "Read the highest version in a range"
  - "Understand the layout of the registry"
  - "Let a CI machine publish into one scope"
  - "Make a package public"

  # Symptoms
  - "version already exists"
  - "a version is refused because it is not exact"
  - "a range that is not a range matches everything"
  - "an archive is refused"
---

# The registry

Designed for step 4, not built: today there is no registry request. Its done-when is that the
Flownet CLI publishes into Atom.

Where what Flownet builds is kept: flows, nodes, forms, packages, resources, each with its
versions. It is not carried over. The old API split one publish over a password login, a
publish and an upload session, with one set of paths for each kind, and the CLI's old targets
for it are no longer what anything is published with. What is kept from it: a name is
`@scope/name`, a version is exact and published once, and whoever first makes a scope owns it.

```text
registry                    (registry)             urn registry
  @acme                     (registry.scope)
    login                   (fnet.flow)            a kind: a type that extends registry.entry
      1.2.3                 (fnet.flow.version)    extends registry.version; its files: sha256-…
      1.3.0-rc.1            (fnet.flow.version)
```

Three things make it what it is:

- **Everything is an atom.** A scope, an entry and a version are atoms, so who may publish and
  who may read is a grant (`permissions.md`), a program publishes with a token bound to its
  scope (A33), who published and when is what every atom says (R1), and a public package is a
  grant to `unauthenticated` (A2). The registry adds no permission system of its own.
- **A kind is a type.** What a flow is and what a node is are types (`the-types.md`): a new
  kind of thing to publish is two type atoms an administrator makes, and what a version of it
  has to say is what its type says. The registry's code knows no kind by name.
- **A version is whole or not there.** It is made in one request, with its files already in
  Atom, and never changed after. Its files are named by what they are, a SHA-256, so the same
  bytes are the same name everywhere and what was published can be checked by anyone.

## What a client does

```text
GET  /api/v1/me                                            whose token this is (W15)
PUT  /api/v1/registry/@acme/login/files/sha256-<hex>       the archive, as it is        → { digest, size }
PUT  /api/v1/registry/@acme/login/1.2.3                    { kind, doc, files }         → 201 { scope, entry, version }

GET  /api/v1/registry/@acme/login                          the entry and its versions
GET  /api/v1/registry/@acme/login/^1.2                     the highest version in a range
GET  /api/v1/registry/@acme/login/1.2.3/files              the archive
```

With `Authorization: Bearer atom_…` and nothing else: no login, no session to keep, no path
the client builds from an answer.

## The rules

### Names and kinds

| Rule | |
| --- | --- |
| G1 | **A name is `@scope/name`, and names one entry.** Each of the two parts is 1 to 64 bytes of lower-case letters, digits, `-`, `.` and `_`, beginning with a letter or a digit. A name is one entry of one kind in the whole registry: a flow and a node do not share a name. Anything else is `input.invalid`. |
| G2 | **A kind is a type.** A kind is a type that extends `registry.entry`, and its versions are of the type named `<kind>.version`, which extends `registry.version` (T2). The seed has `fnet.flow`, `fnet.node`, `fnet.form`, `fnet.package` and `fnet.resource`. What a version's doc has to hold is what its type says (T3 to T5), asked when it is published. A kind that is no such type is `registry.kind_unknown`. |
| G3 | **A version is a semantic version, exact.** `x.y.z`, each a whole number without leading zeros, and an optional prerelease (`1.3.0-rc.1`); no build part (`+…`), no `v`, at most 64 bytes. The version is named as it is written. Anything else is `input.invalid`. |

### Publishing

| Rule | |
| --- | --- |
| G4 | **Publishing is one request, and whole.** `PUT /api/v1/registry/@scope/name/<version>` with `{ kind, doc?, files? }` makes the scope when it is not there, the entry when it is not there, and the version, in one transaction: refused, it leaves nothing. `doc` is what the version says of itself, as its kind's type asks; `files` is the digest of an archive sent before (G14). It answers `201` with `{ scope, entry, version }`. |
| G5 | **A version is published once.** Publishing a version that is there is `409 version.exists`, whatever it brings. A version's doc, files, name and place never change after; the one thing that does is whether it is taken back (G13). |
| G6 | **An entry keeps its kind.** The first version says the kind and makes the entry of it; a later one may leave `kind` out, and one that says another is `409 registry.kind_mismatch`. |

### Who may

| Rule | |
| --- | --- |
| G7 | **Who may publish is who may create there.** A new scope asks `atom.create` on `registry`; a new entry, on its scope; a new version, on its entry. The seed gives `registry` to the administrators alone: who else may make a scope is a grant on `registry`, which is data. Sending an archive (G14) asks what publishing a version of that name would ask. |
| G8 | **Whoever makes a scope owns it.** The scope gets a grant list with that user as owner, and the administrators as owners (W21), in the transaction that makes it. Its entries and versions are governed by that list (P21) until one is given a list of its own. |
| G9 | **A program publishes with a token.** A token bound to a scope, with `atom.create` and `atom.get`, publishes into that scope and nowhere else (A33); a build machine holds no more than that. |
| G10 | **Reading asks `atom.get`.** Reading a version answers the scope, the entry and the version; for each of the three that the one who asks may not get, its name and nothing else. A version that may not be got is not there (`404 atom.not_found`, W3). A package is public when `unauthenticated` is granted on it (A2). |

### Reading

| Rule | |
| --- | --- |
| G11 | **An entry answers its versions, highest first.** `GET /api/v1/registry/@scope/name` answers `{ scope, entry, versions: [{ version, yanked }], next }`: the entry with its kind, and its versions in the order of precedence of semantic versions, the highest first, in pages. |
| G12 | **A range gives the highest version that satisfies it.** `GET /api/v1/registry/@scope/name/<range>` answers `{ scope, entry, version }`. A range is as npm reads one: an exact version, `^`, `~`, comparisons, `x` and `*`, and `\|\|` between them. A prerelease is given only for its exact number, or for a range that names a prerelease of the same `x.y.z`. Text that is no range is `input.invalid`, and never read as any version: Atom reads a range itself before it asks the platform, which takes what it cannot read for a range that everything satisfies. No version that satisfies: `404 atom.not_found`. |
| G13 | **A version is taken back, not removed.** `PUT /api/v1/registry/@scope/name/<version>/yanked` with `{ yanked: true }` or `false`, asking `atom.edit` on the version. A yanked version is still read by its exact number, so what was built with it still builds, and no range gives it. |

### Files

| Rule | |
| --- | --- |
| G14 | **The files of a version are one archive, named by its digest.** A tar archive compressed with gzip, sent before the version is published: `PUT /api/v1/registry/@scope/name/files/sha256-<64 hex>`, the body the bytes as they are. Atom takes the SHA-256 as the bytes come, and an archive that is not the digest it was sent under is `files.invalid`. It answers `{ digest, size }`: `201`, or `200` when it was already there for that name and that user. It waits an hour to be published, and then goes. |
| G15 | **A digest never stands for bytes the publisher did not send.** Publishing with `files` names an archive that the same user sent for the same name within the hour; any other digest, one that another version holds too, is `files.unknown`. Atom keeps equal bytes once, and that is its own business: what it keeps is not what a request may claim. |
| G16 | **An archive is read before the version is made.** It is tar and gzip, of at most 10,000 files and 256 MiB when it is unpacked; every path in it is relative and stays inside (no `..`, no path from the root), and it holds files and folders and nothing else (no links, no devices). Else `files.invalid`, and no version. The version says `files: { digest, size, count }`. |
| G17 | **An archive is at most 64 MiB, unless the start settings say otherwise.** More is `413 files.too_large`, answered as soon as it is known, without reading the rest. |
| G18 | **The files are read as the archive.** `GET /api/v1/registry/@scope/name/<version>/files` answers the bytes that were sent, as `application/gzip`, with the digest as its `ETag`, to who may get the version. One file out of an archive is the gateway's to serve (step 5); what Atom unpacks for that is derived, and made again from the archive when it is missing. |
| G19 | **Archives are kept beside the store, by their digest.** In a folder the start settings name, by default beside the store file; a store in memory keeps them in memory. An installation is its store, its key and that folder. Keeping them elsewhere (a bucket) is another keeper of the same digests, when one is needed. |

### What it is

| Rule | |
| --- | --- |
| G20 | **The registry's atoms are read as any atoms, and changed only by the registry.** A scope, an entry and a version are read by the requests about atoms, listed and shared as any atom is, a grant list for one made as W16 says. A request about atoms that would make, change, move or remove an atom at or below `registry` is `409 atom.kept`: what is there is what was published. |

## What the seed gains, when this is built

- A root `registry` (urn `registry`, type `registry`, one in the store by T7), with a grant
  list that the administrators own.
- The types `registry`, `registry.scope` (holds `registry.entry`), `registry.entry` (holds
  `registry.version`, lies under `registry.scope`) and `registry.version`.
- The five kinds and their version types, as they are named today, extending those.
- The old layout goes: one service and one scope type for each kind under `services`
  (`fnet.flow.service`, `fnet.flow.scope` and their like) are of the old API, and are in the
  seed only because it was taken from the old Atom.

## What is not here

| | Why not now |
| --- | --- |
| Names for a version that move (`latest`, `stable`) | A range already gives the highest. A channel can be an atom under the entry that refers to a version (T5), when something needs one. |
| Removing a version, an entry or a scope | Taking back (G13) keeps what was built with a version building. Removing needs a rule for what the number leaves behind, so that it is never published again with other bytes. |
| What a version needs of other versions | A flow that calls a node names it and a range in its doc; reading them is the client's. Atom can check them when the gateway resolves them (step 5). |
| A version whose files are served from elsewhere | The old package publish recorded a public address in place of files. A version's doc can say so; nothing reads it yet. |
| Signing what is published | The digest says the bytes are the bytes; who published is the atom's maker. A signature of the publisher comes when something outside Atom has to trust a version. |
| Searching the registry | With search (`open-questions.md`). |

## Related

- `the-types.md`: a kind is a type (T2), and what a version says is asked by its type
- `permissions.md`: who may publish and read is a grant
- `who-is-asking.md`: a token for a program (A31 to A34)
- `the-api.md`: how a request and a failure look
- `failures.md`: the names of the failures
