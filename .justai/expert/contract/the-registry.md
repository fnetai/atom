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
  Rules G1 to G23; designed, not built: step 4.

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
  - "Can a published version be removed if it holds a secret?"
  - "Is publishing safe to repeat?"
  - "What does a version say of itself?"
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
  - "files.unknown files.invalid files.too_large files.too_many files.withdrawn"
  - "withdraw a version"
  - "npm pack package/ folder"
  - "ATOM_FILES ATOM_FILES_LIMIT"
  - "rules G1 to G23"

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
publish and an upload session, with one set of paths for each kind, and nothing is published
with the CLI's old targets for it any more. What is kept from it: a name is `@scope/name`, a
version is exact and published once, and whoever first makes a scope owns it.

```text
registry                    (registry)             urn registry
  @acme                     (registry.scope)
    login                   (fnet.flow)            a kind: a type that extends registry.entry
      1.2.3                 (fnet.flow.version)    extends registry.version; files: { build: sha256-… }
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
GET  /api/v1/registry/@acme/login/can                      { publish: true }: may it publish here
PUT  /api/v1/registry/@acme/login/files/sha256-<hex>       the archive, as it is        → { digest, size, count }
PUT  /api/v1/registry/@acme/login/1.2.3                    { kind, doc, files: { build: "sha256-<hex>" } }
                                                                                        → 201 { scope, entry, version }

GET  /api/v1/registry/@acme/login                          the entry and its versions, highest first
GET  /api/v1/registry/@acme/login/%5E1.2                   the highest version in a range (^1.2)
GET  /api/v1/registry/@acme/login/1.2.3/files/build        the archive
```

With `Authorization: Bearer atom_…` and nothing else: no login, no session to keep, no path
the client builds from an answer. Sent again after a lost answer, the same publish is answered
as the first was (G6).

## The rules

### Names and kinds

| Rule | |
| --- | --- |
| G1 | **A name is `@scope/name`, and names one entry.** Each of the two parts is 1 to 64 bytes of `a` to `z`, `0` to `9`, `-`, `.` and `_`, beginning with a letter or a digit. In an address each is one part of the path, read after its percent-encoding is taken off once; the scope's atom is named with its `@`. A name is one entry of one kind in the whole registry: a flow and a node do not share a name. Two scopes that are the same once `-`, `.` and `_` are left out are one scope: making the second is `409 atom.name_taken`. Anything else is `input.invalid`. |
| G2 | **A kind is a type.** A kind is a type that extends `registry.entry`, and its versions are of the type named `<kind>.version`, which extends `registry.version` (T2). The seed has `fnet.flow`, `fnet.node`, `fnet.form`, `fnet.package` and `fnet.resource`. Publishing asks of the version's doc what its type says, T1 and T3 to T5, though the registry and not a request about atoms writes it; where a version lies is the registry's to say (G4), not T6's. A kind that is no such type is `400 registry.kind_unknown`. A version is asked once, as it is published: what its type comes to say later is asked of the versions published after, and no version stops being read. |
| G3 | **A version is a semantic version, exact.** `x.y.z`, each a whole number of at most 15 digits without leading zeros, and an optional prerelease after a `-`: at most ten parts joined by dots, each of `a` to `z`, `0` to `9` and `-`, none empty, one of digits alone without leading zeros (`1.3.0-rc.1`). No build part (`+…`), no `v`, at most 64 bytes. The version's atom is named as it is written. Anything else is `input.invalid`. |

### Publishing

| Rule | |
| --- | --- |
| G4 | **Publishing is one request, and whole.** `PUT /api/v1/registry/@scope/name/<version>` with a JSON body of at most 2.5 MiB, `{ kind?, doc?, files? }`, makes the scope when it is not there, the entry when it is not there, and the version, in one transaction: refused, it leaves nothing. `doc` is an object, what the version says of itself; `files` is `{ build: "sha256-<hex>" }`, an archive sent before (G16). The version's atom is named by the version, of the type `<kind>.version`, and its doc is `doc` with `name`, `type`, `files` (G18), `yanked: false` and `withdrawn: false` that Atom sets: a `doc` that holds one of those, or `system`, is `input.invalid`. It answers `201` with `{ scope, entry, version }` (G12). A scope alone is made by `PUT /api/v1/registry/@scope`, answered `201 { scope }`, or `200` when it is there and may be got. |
| G5 | **An entry keeps its kind, and has at most ten thousand versions.** The first version says the kind and makes the entry of it: without `kind` it is `input.invalid`. A later one may leave `kind` out, and one that says another is `409 registry.kind_mismatch`. One version more than ten thousand is `atom.too_many`. |
| G6 | **A version is published once, and the same publish may be sent again.** Publishing a version that is there with the same kind, the same `doc` and the same `files` answers `200` with what the first answered, and changes nothing: a client that lost the answer asks again. Publishing it with anything else is `409 version.exists`. A version's doc, files, name and place never change after, but for being taken back (G14) or withdrawn (G15). |
| G7 | **What a registry request is, is asked first; what is there, last.** In W2's order: a name, a version, a range or a body that is not one (`input.invalid`), and a body or an archive too long (W9, G19), first; then what may be seen (`404`, W3), and the permissions (`403`, W4); then the kind (`registry.kind_unknown`, `registry.kind_mismatch`), the archive (`files.unknown`) and what the kind's type says (`type.refused`); and `version.exists` last, as `atom.name_taken` is. So nobody learns from a refusal that a version, or its kind, is there, who may not see it. |

### Who may

| Rule | |
| --- | --- |
| G8 | **Who may publish is who may create there.** A new scope asks `atom.create` on `registry`; a new entry, on its scope; a new version, on its entry; each with `atom.get` there too (W3). `registry` is no system atom, and neither is what the registry makes, so these are asked as they are named (P18). The seed gives `registry` to the administrators alone: who else may make a scope is a grant on `registry`, which is data. Only one who is signed in, or a token, publishes or sends an archive: the guest does not, whatever it is granted. Who may make scopes learns, by trying, which scope names are taken, as names are not secrets (W6). |
| G9 | **Whoever makes a scope owns it.** The owner is the user who asks: the user of the session, or of the token. The scope gets a grant list with that user as owner, and the administrators as owners (W21), in the transaction that makes it. Its entries and versions are governed by that list (P21) until one is given a list of its own. A scope's grant list stays while the scope does: removing it is `grant.fixed`, so that a scope never falls back to what `registry` grants. |
| G10 | **A program publishes with a token bound to its scope.** A token bound to a scope, with `atom.create` and `atom.get`, publishes into that scope; outside it, it reaches nothing (`404 atom.not_found`, A33), and so makes no scope. A scope is made by a person, or by a token bound to `registry` or to nothing, which is as much as its user is there. |
| G11 | **Reading asks `atom.get`.** A version that may not be got is not there (`404 atom.not_found`, W3): no list holds it, no range gives it or counts it. A package is public when `unauthenticated` is granted on it (A2). `GET /api/v1/registry/@scope/name/can` answers `{ publish }`: whether the one who asks could publish a new version of that name now, the scope and the entry made on the way when they are not there; it says nothing of what is there. |

### Reading

| Rule | |
| --- | --- |
| G12 | **What is answered of a scope, an entry and a version.** A scope is `{ id, name }`; an entry `{ id, name, kind }`; a version `{ id, version, doc, files, yanked, withdrawn, published_at, published_by }`: `doc` as it was published, `files` as `{ build: { digest, size, count } }` or `{}`, when it was made and the id of who made it. Of a scope or an entry that the one who asks may not get, its `name` and nothing else. |
| G13 | **An entry answers its versions, highest first.** `GET /api/v1/registry/@scope/name` answers `{ scope, entry, versions, next }`: its versions in the order of precedence of semantic versions, the highest first, each as G12 says. `?limit=` is 1 to 100, 20 unless said; a page holds at most what a page of atoms does (H19); `?after=<version>` begins below that version, and `next` is the version to ask after, or null. |
| G14 | **A range gives the highest version that satisfies it.** `GET /api/v1/registry/@scope/name/<what>` answers `{ scope, entry, version }`. `<what>` is one part of the path, percent-encoded (`%3E%3D1.2.0%20%3C2.0.0` for `>=1.2.0 <2.0.0`); it is never `files` or `can`, which are requests of their own. A `<what>` that is a version (G3) reads that version, taken back or withdrawn or not. Any other is a range, of at most 256 bytes: at most 16 sets joined by `\|\|`; a set is one or more comparisons joined by spaces; a comparison is a version, whole or partial (`1.2.3`, `1.2`, `1`, with `x` or `*` for a part left open), after nothing or one of `=`, `<`, `<=`, `>`, `>=`, `^`, `~`, read as npm reads them. No `v`, no build part, no `-` between two versions, no `~>`. A prerelease is given only by a range that names a prerelease of the same `x.y.z`. A range gives no version that is taken back or withdrawn. Text that is neither a version nor such a range is `input.invalid`: Atom reads and judges a range itself, as the platform's reader takes what it cannot read for a range that everything satisfies. No version that satisfies: `404 atom.not_found`. |
| G15 | **A version is taken back, or withdrawn; never removed.** `PUT /api/v1/registry/@scope/name/<version>/yanked` with `{ yanked: true }` or `false`, asking `atom.edit` on the version, changes `yanked` alone and answers the version; said again, it changes nothing. A version taken back is still read by its number, so what was built with it still builds. `PUT …/<version>/withdrawn` with `{ withdrawn: true }`, asking `atom.delete` on `registry` (the administrators'), is for what should never have been published: the version stays, `withdrawn`, its archives go for good, reading its files is `410 files.withdrawn`, and its number is never published again. It is not undone. |

### Files

| Rule | |
| --- | --- |
| G16 | **The files of a version are an archive, named by its digest, sent before it.** `PUT /api/v1/registry/@scope/name/files/sha256-<64 hex, lower case>`, the body the bytes as they are, of any `Content-Type`. Who may is asked before the body is read (G8). The bytes are written to a file as they come, never held whole, and their SHA-256 taken on the way; an archive that is not the digest it was sent under is `files.invalid`. It is read as G18 says when it is sent, before anything is kept. It answers `{ digest, size, count }`: `201`, or `200` when it was already waiting for that name and that user, whose hour then begins again. |
| G17 | **A digest never stands for bytes the publisher did not send.** Publishing with `files` names an archive that the same user sent for the same name within the hour; any other digest, one that another version holds too, is `400 files.unknown`. It may be named by more than one version of that name within its hour. Atom keeps equal bytes once, and that is its own business: what it keeps is not what a request may claim. A user has at most eight archives waiting: a ninth takes the place of the one that waited longest. An upload that has not ended after ten minutes is closed. |
| G18 | **An archive is read as it comes, and what it may hold is little.** One gzip stream holding one tar (ustar or pax), with nothing after its end but zeros. An entry is a file or a folder, or a pax header of at most 64 KiB that names the path of the next; anything else (a link, a device, a pipe, any other kind) is `files.invalid`. A path is UTF-8 in NFC, at most 1,024 bytes and 32 folders deep, each part 1 to 255 bytes and none `.` or `..`; it does not begin with `/` and has no `\`, `:` or control character; no two paths are the same when letters are folded, and no file is a folder of another path. Files and bytes are counted as they are read, and the reading stops at once past ten thousand entries (`400 files.too_many`) or 128 MiB unpacked (`413 files.too_large`, the start settings may say otherwise). A file in an archive is bytes: an archive inside one is never unpacked. Modes, owners and times are not kept. `count` is how many files it holds. When every path lies in one first folder, as the `package/` of `npm pack`, the paths the registry speaks of are those inside it. |
| G19 | **An archive is at most 10 MiB, unless the start settings say otherwise.** More is `413 files.too_large`, answered as soon as it is known, and the connection closed without reading the rest. The longest body the server takes at all (W9) is the larger of this and what W9 says; every other request still cuts its own body at its own limit. |
| G20 | **The files are read as the archive, and as nothing a browser shows.** `GET /api/v1/registry/@scope/name/<version>/files/build` answers the bytes that were sent, to who may get the version: `application/gzip`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-cache`, and the digest as its `ETag` (`"sha256-<hex>"`); a request whose `If-None-Match` is that is answered `304`, after it is asked who may. A version without files is `404`; a withdrawn one, `410 files.withdrawn`. One file out of an archive is the gateway's to serve (step 5), never from an address that is sent Atom's cookie; what is unpacked for that is derived, and made again from the archive when it is missing. |
| G21 | **Archives are kept beside the store, by their digest.** In a folder the start settings name (`ATOM_FILES`), by default the store file's name with `.files`, the store's own to read (ST14); a store in memory keeps them in memory. An archive is written under a name of its own in that folder, synced, given its digest's name, and the folder synced, before the version that names it is made; and it goes only when no version and no waiting upload names it, decided in the transaction that would remove it. Who sent which archive for which name, and when, is kept in the store, so that two Atoms on one store agree. Archives are not sealed: who reads the folder reads them. |

### What it is

| Rule | |
| --- | --- |
| G22 | **The registry's atoms are read as any atoms, and changed only by the registry.** A scope, an entry and a version are read by the requests about atoms, listed and shared as any atom is, a grant list for one made as W16 says. A request about atoms that would make, change or remove an atom at or below `registry`, or move one from there or to there, is `409 atom.kept`: what is there is what was published. |
| G23 | **The registry's types are Atom's own.** `registry`, `registry.scope`, `registry.entry`, `registry.version`, and the seed's kinds with their version types, have urns of `type/` and are kept as T11 says. A kind whose type stops extending `registry.entry` is no kind any more (G2): nothing new is published of it, and what was published is still read. |

## The failures it adds

They go into `failures.md` when they are built, as every name does.

| Name | When | Status |
| --- | --- | --- |
| `version.exists` | publishing a version that is there with another kind, doc or files (G6) | 409 |
| `registry.kind_unknown` | a kind that is no kind (G2) | 400 |
| `registry.kind_mismatch` | another kind than the entry is of (G5) | 409 |
| `files.unknown` | a digest the same user did not send for the same name within the hour (G17) | 400 |
| `files.invalid` | an archive that is not its digest, not one gzip of one tar, or holds what G18 does not allow | 400 |
| `files.too_many` | an archive of more than ten thousand entries (G18) | 400 |
| `files.too_large` | an archive longer than G19 allows, or larger unpacked than G18 allows | 413 |
| `files.withdrawn` | the files of a withdrawn version (G15) | 410 |

And of the names there are: `input.invalid` (G1, G3, G4, G5, G14), `atom.not_found` (G10, G11,
G14), `atom.name_taken` (G1), `atom.too_many` (G5), `atom.kept` (G22), `grant.fixed` (G9),
`permission.denied` (G8), `type.unknown` and `type.refused` (G2).

## What a version says of itself

A version's `doc` is free, but for what its kind's type asks, and the seed's kinds ask nothing
at first. What the Flownet CLI sends, so that the types can come to ask it:

| Field | Of | Holds |
| --- | --- | --- |
| `flownet` | every kind | `{ cli }`: the version of the CLI that built it |
| `runtime` | every kind | `bun`, `node` or `python` |
| `entries` | every kind | where things are in the archive, those that were built: `library: { esm, cjs?, types? }`, `cli?`, `app?`, each a path. What built it (bun, rollup) shows here and nowhere else: Atom assumes no build system |
| `description`, `repository` | every kind | from the project, when it has them |
| `input`, `output` | `fnet.node` | the JSON schemas of what it takes and gives, so that it can be called without being fetched |
| `flows` | `fnet.flow` | its flows by name, and what each is published as |

The archive named `build` is what runs: the built files, in the layout of `npm pack`, so that
the bytes sent to npm and to Atom can be the same bytes. The source of a version has other
readers and often another permission; it can come as a second archive (`files: { source }`),
which is why `files` is an object.

## What other rules gain, when this is built

- W1, W9, W22: every body and every answer is JSON, but for the archives of the registry
  (G16, G20); the longest body the server takes is G19's.
- W2: where the registry's failures come in its order (G7); what Atom keeps gains G22.
- W18: the urns that are Atom's gain `registry` and `registry/`, by which a scope is found
  without its `-`, `.` and `_` (G1).
- T15: the registry's publish asks the types of a version's doc (G2).
- A47: the start settings gain `ATOM_FILES`, `ATOM_FILES_LIMIT`, and the most an archive
  unpacks to.
- ST8: a snapshot of atoms holds the versions without their archives; the folder goes with
  the store.

## What the seed gains, when this is built

- A root `registry` (urn `registry`, type `registry`, one in the store by T7, no system atom),
  with a grant list that the administrators own.
- The types `registry`, `registry.scope` (holds `registry.entry`), `registry.entry` (holds
  `registry.version`, lies under `registry.scope`) and `registry.version`.
- The five kinds and their version types, as they are named today, extending those, and
  saying nothing of their own of where they lie.
- The old layout goes from the seed: one service and one scope type for each kind under
  `services` (`fnet.flow.service`, `fnet.flow.scope` and their like), and the storage
  provider type, are of the old API, and are in the seed only because it was taken from the
  old Atom. A store made before keeps them; nothing reads them.

## What is not here

| | Why not now |
| --- | --- |
| Names for a version that move (`latest`, `stable`) | A range already gives the highest. A channel can be an atom under the entry that refers to a version (T5), when something needs one. |
| Removing a version, an entry or a scope | A version taken back still builds what was built with it, and one withdrawn keeps its number from being used again (G15). Removing an entry or a scope whole needs a rule for what its name leaves behind. |
| Scope names that are kept for Atom | At the start only the administrators make scopes (G8). A list of names nobody may take comes before making scopes is granted to everyone. |
| How much a scope may keep | The start settings bound one archive (G19) and what waits (G17). A bound on all a scope has published comes with the first installation that needs one. |
| What a version needs of other versions | A flow that calls a node names it and a range in its doc; reading them is the client's. Atom can check them when the gateway resolves them (step 5). |
| A version whose files are served from elsewhere | The old package publish recorded a public address in place of files. A version's doc can say so; nothing reads it yet. |
| Signing what is published | The digest says the bytes are the bytes; who published is the atom's maker. A signature of the publisher comes when something outside Atom has to trust a version. |
| zip | One format: the one `npm pack` gives, which Atom reads itself as it comes (G18). The platform's own reader of archives unpacks whole into memory, drops links without a word and takes a zip for a tar when told not to, so it is not what checks an archive. |
| Searching the registry | With search (`open-questions.md`). |

## Related

- `the-types.md`: a kind is a type (T2), and what a version says is asked by its type
- `permissions.md`: who may publish and read is a grant
- `who-is-asking.md`: a token for a program (A31 to A34)
- `the-api.md`: how a request and a failure look
- `failures.md`: the names of the failures
