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
  Rules G1 to G23, step 4, done: scopes, publishing, reading, ranges, taking back and
  withdrawing, and the archives of a version, sent, read as they come, kept and read back.
  The Flownet CLI publishes into it (`type: atom`, from CLI 1.37.0 on).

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
  - "Who may withdraw a version?"
  - "What happens when the disk of the archives is full?"
  - "What does a version say of itself?"
  - "Is the registry built?"
  - "What did the Flownet CLI publish into Atom?"
  - "fnet deploy type: atom"
  - "fnode deploy"
  - "@fnet/atom-registry"
  - "Why does my second deploy say version.exists?"
  - "Can I publish to Atom yet?"
  - "Can a version have files yet?"
  - "How do I send the files of a version?"
  - "How do I download the files of a version?"
  - "Where are uploads kept before a version names them?"
  - "When is an archive removed?"
  - "What may an archive (a tgz) hold?"
  - "Which pax keys does Atom take?"
  - "Is a GNU tar taken?"
  - "413 files.too_large"
  - "507 files.no_space"
  - "Can I download one file of a version?"
  - "store.failed: the store has no uploads"
  - "GNU.sparse.name"
  - "Why is my registry request a 500?"
  - "store.failed: the store has no registry"
  - "What is role/publisher?"
  - "How do I let someone else make scopes?"
  - "Why tgz and not zip?"
  - "Which runtimes can be published to the registry?"
  - "Can I publish a Node.js package to Atom?"
  - "Can I publish under @avioos?"
  - "Which scope names are reserved?"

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
  - "registry.runtime_unsupported"
  - "422 registry.runtime_unsupported"
  - "files.unknown files.invalid files.too_large files.too_many files.withdrawn"
  - "files.busy files.no_space"
  - "withdraw a version"
  - "npm pack package/ folder"
  - "AVIOOS_FILES AVIOOS_FILES_LIMIT AVIOOS_FILES_UNPACKED_LIMIT AVIOOS_FILES_FREE"
  - "role/publisher"
  - "pax header tar gzip"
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
  - "Only bun and rust runtimes are supported"
---

# The registry

Step 4, done (`src/server/registry/`). A scope is made, a version is published and read by
its number or a range, taken back and withdrawn, and `can` says who could publish and let run (G1 to
G15, G22, G23); the files of a version are an archive that is sent before it, read as it
comes, kept beside the store and read back as it was sent (G16 to G21). The step was done
when the Flownet CLI published into Atom, which it did on 2026-12-12 ("Tried with the
Flownet CLI", below).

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
      yanked:1.2.3          (registry.mark)        1.2.3 was taken back: said beside it, the version as it was
```

Three things make it what it is:

- **Everything is an atom.** A scope, an entry and a version are atoms, so who may publish and
  who may read is a grant (`permissions.md`), a program publishes with a token bound to its
  scope (A33), who published and when is what every atom says (R1), and a public package is a
  grant to `unauthenticated` (A2). The registry adds no permission system of its own; two
  things alone are the administrators' whatever is granted: withdrawing a version (G15) and
  the grant of the user who made a scope (G9).
- **A kind is a type.** What a flow is and what a node is are types (`the-types.md`): a new
  kind of thing to publish is two type atoms an administrator makes, and what a version of it
  has to say is what its type says. The registry's code knows no kind by name.
- **A version is whole or not there.** It is made in one request, with its files already in
  Atom, and never changed after: that it was taken back is a mark beside it. Its files are named by what they are, a SHA-256, so the same
  bytes are the same name everywhere and what was published can be checked by anyone.

## What a client does

```text
GET  /api/v1/me                                            whose token this is (W15)
GET  /api/v1/registry/@acme/login/can                      { publish: true, runs: false }: may it publish here, let it run
PUT  /api/v1/registry/@acme/login/files/sha256-<hex>       the archive, as it is        → { digest, size, count }
PUT  /api/v1/registry/@acme/login/1.2.3                    { kind, doc, files: { build: "sha256-<hex>" } }
                                                                                        → 201 { scope, entry, version }

GET  /api/v1/registry/@acme/login                          the entry and its versions, highest first
GET  /api/v1/registry/@acme/login/%5E1.2                   the highest version in a range (^1.2)
GET  /api/v1/registry/@acme/login/1.2.3/files/build        the archive
```

With `Authorization: Bearer atom_…` and nothing else: no login, no session to keep, no path
the client builds from an answer. Sent again after a lost answer, the same publish is answered
with the version that is there (G6).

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
| G4 | **Publishing is one request, and whole.** `PUT /api/v1/registry/@scope/name/<version>` with a JSON body of at most 2.5 MiB, `{ kind?, doc?, files? }` and nothing else, makes the scope when it is not there, the entry when it is not there, and the version, in one transaction: refused, it leaves nothing. `doc` is an object, what the version says of itself; `files` is `{ build: "sha256-<hex>" }`, an archive sent before (G16). The version's atom is named by the version, of the type `<kind>.version`, and its doc is `doc` with `name`, `type` and `files` (G12) that Atom sets; it is never changed after (G15). A `doc` that holds one of those, or `yanked`, `withdrawn`, `runs` or `system`, is `input.invalid`. When `doc` says `runtime`, it must be `"bun"` or `"rust"`; an omitted `runtime` means `"bun"`, and any other value (including `"node"`) is refused `422 registry.runtime_unsupported` with a fixed `hint` to rebuild on Bun. It answers `201` with `{ scope, entry, version }` (G12). A scope alone is made by `PUT /api/v1/registry/@scope`, which has no body (one that is sent is not read), answered `201 { scope }`, or `200` when it is there and may be got. |
| G5 | **An entry keeps its kind, and has at most ten thousand versions.** The first version says the kind and makes the entry of it: without `kind` it is `input.invalid`. A later one may leave `kind` out, and one that says another is `409 registry.kind_mismatch`. One version more than ten thousand is `atom.too_many`. |
| G6 | **A version is published once, and the same publish may be sent again.** Publishing a version that is there with the same kind or none, a `doc` equal as JSON values (the keys of an object in any order, a list in its order) and the same `files`, answers `200` with `{ scope, entry, version }` as they are now, and changes nothing: a client that lost the answer asks again, an hour later too, as the archives a version holds need not be waiting (G17). This is asked after who may and before anything else of what is there (G7). Publishing it with anything else is `409 version.exists`, in its place in G7's order: what comes before it there is answered first, so another kind is `registry.kind_mismatch` and files that are not waiting `files.unknown`. A version's atom, its doc, files, name and place, never changes after: that it was taken back or withdrawn is said beside it (G15). |
| G7 | **What a registry request is, is asked first; what is there, last.** In W2's order: a name, a version, a range, a digest or a body that is not one (`input.invalid`), an unsupported `doc.runtime` (`422 registry.runtime_unsupported`, G4), and a body too long (W9), first; then what may be seen (`404`, W3), and the permissions (`403`, W4); then, of an upload, whether it may come now (`files.busy`, `files.no_space`) and whether it is as long as an archive may be (`files.too_large`, G19), which is asked only of who may send one, so that nobody else has Atom read a body, and then what it is as it is read (`files.invalid`, `files.too_many`, `files.too_large`); then the same publish sent again (G6); then the kind (`registry.kind_unknown`, `registry.kind_mismatch`, and a first version that says none: `input.invalid` here and not first, as whether a name is there is not said to who may not see it), the archive (`files.unknown`), and what the kind's type says (`type.refused`) with what a doc of an atom may be (R13: `atom.too_large` for one of more than a mebibyte or nested too deep); and what is there last: a scope or an entry of that name that the one who asks may not get, and a scope that is another's look-alike (`atom.name_taken`, G1), a version that is there (`version.exists`), an entry that is full (`atom.too_many`, G5). A scope or an entry that is there and may not be got is asked as one that is not there: what may be seen and the permissions are asked of the atom above it, as of a new name, so one who may not create there is answered what a new name would answer, and only who may is told, last, that the name is taken, as W6 accepts of names. So no refusal tells one who may not see an entry that it, its kind or a version of it is there. |

### Who may

| Rule | |
| --- | --- |
| G8 | **Who may publish is who may create there.** A new scope asks `atom.create` on `registry`; a new entry, on its scope; a new version, on its entry; each with `atom.get` there too (W3), and of that one atom alone: what lies above it need not be seen, so one granted on an entry publishes into it. `registry` is no system atom, and neither is what the registry makes, so these are asked as they are named (P18). The seed gives `registry` to the administrators alone, and has a role that holds `atom.create` and `atom.get` and nothing else (`role/publisher`): who else may make a scope is a grant of that role on `registry`, which is data, and gives neither sharing `registry` nor anything in a scope another made. Only one who is signed in, or a token, publishes or sends an archive: the guest does not, whatever it is granted. Who may make scopes learns, by trying, which scope names are taken, as names are not secrets (W6). |
| G9 | **Whoever makes a scope owns it.** The owner is the user who asks: the user of the session, or of the token. The scope gets a grant list with that user as owner, and the administrators as owners (W21), in the transaction that makes it. Its entries and their versions are governed by that list (P21) until an entry is given a list of its own. A version has none of its own, and neither has a mark beside it (G15): making one is `grant.fixed`. So who may get an entry may get its versions, all of them, and what an entry holds is known from the entry alone. A scope's grant list stays while the scope does: removing it is `grant.fixed`, so that a scope never falls back to what `registry` grants. The grant of the user who made the scope, in the scope's list, is changed or removed only by a member of the administrators (`grant.fixed` to anyone else): whom an owner lets share a scope does not take the owner's grant out of the scope's list. A list made for an entry below it decides for that entry alone (P4), and need not name the owner. |
| G10 | **A program publishes with a token bound to its scope.** A token bound to a scope, with `atom.create` and `atom.get`, publishes into that scope; outside it, it reaches nothing (`404 atom.not_found`, A33), and so makes no scope. A scope is made by a person, or by a token bound to `registry` or to nothing, which is as much as its user is there. |
| G11 | **Reading asks `atom.get` on the entry.** An entry that may not be got is not there, and neither is any version of it (`404 atom.not_found`, W3), answered at the cost of one that is not there, however many versions it has. A package is public when `unauthenticated` is granted on it (A2). `GET /api/v1/registry/@scope/name/can` answers `{ publish, runs }`: whether the one who asks could publish a new version of that name now, the scope and the entry made on the way when they are not there. It asks no permission, and is refused neither as unseen (W3) nor as not allowed (W4): the guest is answered `{ publish: false, runs: false }`. Of publishing it tells what trying to publish would tell (G7, G8), and nothing more. `runs` is whether it could let a version of that name run (F2 in `the-flows-atom-runs.md`), there now or published later: it is a member of the administrators, and with a token one that names `flow.run` and `atom.get` and reaches where the version lies or would (the entry, or the scope or the registry it would be made in, as it may get them). It is asked so that a deploy learns before it publishes that its token could not finish what it began. Under `@avioos` and its look-alikes (`G22`, `the-files.md`, `FL14`), `can` answers `{ publish: false, runs: false }` for everyone, administrators included. |

### Reading

| Rule | |
| --- | --- |
| G12 | **What is answered of a scope, an entry and a version.** A scope is `{ id, name }`; an entry `{ id, name, kind }`; a version `{ id, version, doc, files, yanked, withdrawn, runs, published_at, published_by }`: `doc` as it was published, `files` as `{ build: { digest, size, count } }` or `{}`, `runs` as `{ file, flows }` when an administrator let it run (plus `roles` and `direct` when configured, shown only to an administrator session or an administrator token naming `flow.run` reaching the entry, AS3 in `the-asks.md`, and `secrets` when bound, shown only to an administrator session or an unbound administrator token naming `vault.read`, VT5 in `the-vault.md`) and `false` when not, said to whoever reads the version, as its mark is read as any atom (G22; F2 in `the-flows-atom-runs.md`: what the mark says, whether or not it still counts where an address runs), when it was made and the id of who made it. Who published is shown to whoever may read the version, the guest too when the package is public, as an atom says who made it (R1). Of a scope that the one who asks may not get (an entry is got by a grant list of its own), its `name` and nothing else. |
| G13 | **An entry answers its versions, highest first.** `GET /api/v1/registry/@scope/name` answers `{ scope, entry, versions, next }`: its versions in the order of precedence of semantic versions, the highest first, each as G12 says. It asks `atom.get` on the entry. `?limit=` is 1 to 100, 20 unless said, and anything else `input.invalid`; a page holds at most what a page of atoms does (H19), and only the versions of the page are read, with the one that did not fit it when it ends for its size; `?after=<version>` begins below that version, whether or not it is there, and one that is no version (G3) is `input.invalid`; `next` is the last version given when more follow, or null. |
| G14 | **A range gives the highest version that satisfies it.** `GET /api/v1/registry/@scope/name/<what>` answers `{ scope, entry, version }`. `<what>` is one part of the path, percent-encoded (`%3E%3D1.2.0%20%3C2.0.0` for `>=1.2.0 <2.0.0`); it is never `files` or `can`, which are requests of their own. A `<what>` that is a version (G3) reads that version, taken back or withdrawn or not. Any other is a range, of at most 256 bytes: at most 16 sets joined by `\|\|`, which may have one space on each side; a set is one or more comparisons with one space between two; a comparison is a version, whole or partial (`1.2.3`, `1.2`, `1`, with `x` or `*` for a part left open), after nothing or one of `=`, `<`, `<=`, `>`, `>=`, `^`, `~`, with no space between them, read as npm reads them, but for two things: a range of several sets is what its sets give together, also when one of them is `*` (npm reads the whole as `*` then, and gives fewer prereleases than its sets do), and the numbers of a prerelease are ordered exactly however long (npm takes two past 2^53 for equal). No other space, no `v`, no build part, no `-` between two versions, no `~>`. A prerelease is given only by a range that names a prerelease of the same `x.y.z`. A range gives no version that is taken back or withdrawn. Text that is neither a version nor such a range is `input.invalid`: Atom reads and judges a range itself, as the platform's reader takes what it cannot read for a range that everything satisfies. No version that satisfies: `404 atom.not_found`. Which versions there are, and which are taken back or withdrawn, is read from the names of the entry's children alone (H20, G15): a range read reads one version, the one it answers, however many the entry has. |
| G15 | **A version is taken back, or withdrawn; never removed, and never changed.** Each is a mark beside the version: an atom of the type `registry.mark` under the entry, named `yanked:<version>` or `withdrawn:<version>`, made by who did it; the version's own atom stays as it was published. A mark says who made it and when, as every atom does (R1), to who may list the entry's children; of these two the registry's own answers say only `yanked` and `withdrawn`. There is a third mark, `runs:<version>`, which alone has a doc of its own (`file`, `flows`), is said by a request of its own, and is answered as `runs` (G12): F2 in `the-flows-atom-runs.md`. `PUT /api/v1/registry/@scope/name/<version>/yanked` with `{ yanked: true }` or `false`, asking `atom.edit` on the version, of one who is not the guest (G8), makes the mark or removes it and answers `{ scope, entry, version }`; said again, it changes nothing. A version taken back is still read by its number, so what was built with it still builds. `PUT …/<version>/withdrawn` with `{ withdrawn: true }` is for what should never have been published. It is asked of a member of the administrators and of nobody else, whatever is granted: in a session, or by a token of such a member that names `atom.delete` and reaches the entry (A33): a token bound to the version alone reaches no request of the registry, which all ask the entry (G11). Anyone else who may get the entry is `403 permission.denied`. The version stays, and still says what it held; its archives are its no more, and go as G21 says: bytes that another version names too stay for that version, until it is withdrawn too. Reading its files is `410 files.withdrawn`, and its number is never published again. It answers `{ scope, entry, version }`, and is not undone: its mark is never removed, and `{ withdrawn: false }` is `input.invalid`; said again, it changes nothing and answers the same. A version taken back or withdrawn is no app, and every user's choices of it and consents to it go (`the-shell-and-its-apps.md`, SH16); withdrawing a version also removes its vault secret bindings in the same transaction (`the-vault.md`, VT5). |

### Files

| Rule | |
| --- | --- |
| G16 | **The files of a version are an archive, named by its digest, sent before it.** `PUT /api/v1/registry/@scope/name/files/sha256-<64 hex, lower case>`, the body the bytes as they are, of any `Content-Type`. Who may send one is who may create where a publish of that name would make its first atom (G8), asked before the body is read and again when it is kept; what a publish finds last (a name that is taken, an entry that is full, G7) is found by the publish. The bytes are written to a file as they come, never held whole (the platform makes a new piece of memory for each piece it reads, and gives it back when it next tidies its memory: an upload costs about twice its length until then), and their SHA-256 taken on the way; an archive that is not the digest it was sent under is `files.invalid`. It is read as G18 says when it is sent, before anything is kept. It answers `{ digest, size, count }`: `201`, or `200` when it was already waiting for that name and that user, whose hour then begins again; sent again, it is read again, as who sends a digest has to have its bytes. |
| G17 | **A digest never stands for bytes the publisher did not send.** Publishing a new version with `files` names an archive that the same user sent for the same name within the hour; any other digest, one that another version holds too, is `400 files.unknown`. It may be named by more than one version of that name within its hour. Atom keeps equal bytes once, and that is its own business: what it keeps is not what a request may claim. A user has at most eight archives waiting: a ninth takes the place of the one that waited longest. And at most eight on their way at once, counted by each Atom for itself: one more is `429 files.busy` with `Retry-After: 1` and `{ error, wait: 1 }`, before it is read. An upload that has not ended after ten minutes is closed, as `400 files.invalid`; one that sends nothing for ten seconds is closed before that, without an answer, as the platform closes any connection that is silent so long. An archive that waits no more is forgotten when its user next sends one, or when Atom starts. |
| G18 | **An archive is read as it comes, and what it may hold is little.** What is sent is gzip to its last byte (what follows a gzip stream and is no gzip is `files.invalid`, zeros too), and what it unpacks to is one tar with nothing after the tar's end but zeros: the tar of POSIX (ustar, with pax headers), each header saying `ustar`, a NUL and the version `00`, and no other, as in GNU tar's own header the field before a name is a part of its path for one reader and a time for another. A tar ends with two blocks of zeros; the size and the checksum of a header are octal numbers, and one written another way is refused (Atom reads no other number of a header: modes, owners and times are not kept). Atom reads what unpacks to its very end: a second gzip stream after the first, which the reader joins to it, is held to the same. An entry is a file or a folder. Before one may stand a pax header (`x`) of at most 64 KiB: its `path` names the entry; a `size` in it is taken when it is the size the entry's own header says, as `npm pack` writes it, and is `files.invalid` when it is another; a `linkpath` is `files.invalid`; and of its other keys those that say when, whose and in which letters are passed over (`mtime`, `atime`, `ctime`, `uid`, `gid`, `uname`, `gname`, `comment`, `charset`, `hdrcharset`), and any other key is `files.invalid`: some readers take an entry's name, or what it is, from keys of their own (`GNU.sparse.name`, `SCHILY.xattr.*`), and what is checked here has to be what is unpacked. A global pax header (`g`), as `git archive` writes, is held to the same size and the same keys and passed over, and one that holds `path`, `size` or `linkpath` is `files.invalid`: what it says would be said of every entry. Anything else (a link, a device, a pipe, a long name as GNU tar writes it, any other kind) is `files.invalid`. A path is UTF-8 in NFC, at most 1,024 bytes and 32 folders deep; a folder's may end with one `/`. Each part is 1 to 255 bytes, none `.` or `..`, none ending in a space or a `.`, and none a device name of Windows (`con`, `prn`, `aux`, `nul`, `com1` to `com9`, `lpt1` to `lpt9`, `conin$`, `conout$`, with an extension or without, as the part reads in NFKC, so `com¹` too). A path does not begin with `/` and has no `\`, `:` or control character, and no character that is written and not seen (a zero-width joiner, a soft hyphen, a mark of byte order); no two paths are the same once each is put in NFKC, made upper case, then lower case (by Unicode's own mappings, of no language), and put in NFKC again, so that what a file system that folds letters takes for one path (`s` and `ſ`, `ss` and `ß`) is one here too, and a little more is; and no file is a folder of another path. Entries and bytes are counted as they are read, headers among the entries and all that unpacks among the bytes (headers and what fills a block too), and the reading stops at once past ten thousand entries (`400 files.too_many`) or 128 MiB unpacked (`413 files.too_large`; the start settings may say otherwise, `AVIOOS_FILES_UNPACKED_LIMIT`). The paths are kept while it is read, to hold the next ones against, with the folders they lie in: more than 4 MiB of them together is `files.too_many` too, however small the archive is as it is sent. A file in an archive is bytes: an archive inside one is never unpacked. Modes, owners and times are not kept. `count` is how many files it holds. An archive whose paths all lie in one first folder, as the `package/` of `npm pack`, is taken as it is: by which paths its files are served is the gateway's to say (GW10 in `the-gateway.md`: the `folder` of an address). |
| G19 | **An archive is at most 10 MiB, unless the start settings say otherwise** (`AVIOOS_FILES_LIMIT`). More is `413 files.too_large`, answered as soon as it is known. The longest body the server takes at all (W9) is four times this, or what W9 says where that is more, so that the limit is Atom's to answer: an archive longer than that is refused by Bun itself, `413` with nothing in it, as W9 says of any body. Every other request still cuts its own body at its own limit. An answer to an upload that is given before its body was read to the end (too long, who may not send, one more than eight, G17's ten minutes, G21's room, a token that is unknown or ended) closes the connection, so that the rest is not read (a client that is still sending may then see the connection closed before it has read the answer); a session that ended or is unknown is answered as for any request, where its cookie is cleared (A8). The start settings take an archive of 1 to 1,024 MiB. |
| G20 | **The files are read as the archive, and as nothing a browser shows.** `GET /api/v1/registry/@scope/name/<version>/files/build` answers the bytes that were sent, to who may get the version: `application/gzip`, no `Content-Encoding`, `Content-Disposition: attachment` with a name made of the entry's, the version and the file (`login-1.2.3-build.tgz`), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-cache`, and the digest as its `ETag` (`"sha256-<hex>"`); a request whose `If-None-Match` is that is answered `304`, without a body or a type, after it is asked who may. The file is `build`: another is `input.invalid`. A version without files is `404`; a withdrawn one, `410 files.withdrawn`. A part of it is answered when a part is asked for (`206`) from a store on disk, and the whole from a store in memory: a part is not promised. A version whose archive is not in the folder though it names it (G21) is a fault of Atom's own: `500 server.failed`, and logged, never a `404`. One file out of an archive is the gateway's to serve (GW10 to GW12 in `the-gateway.md`), never from an address that is sent Atom's cookie; what is unpacked for that is derived, and made again from the archive when it is missing. |
| G21 | **Archives are kept beside the store, by their digest.** In a folder the start settings name (`AVIOOS_FILES`), by default the store file's name with `.files`, the store's own to read (ST14), which Atom makes when it starts if it is not there, for its owner alone to open; on what is no folder, on one that others can open or write, or that is another user's (which no test asks: it takes two users), Atom does not start (`settings.invalid`): who can write there can put a link in an archive's place. What stands under a digest's name and is no file of its own, a link among them, is no archive (G20). A store in memory keeps them in memory. An archive is written under a name of its own in that folder, synced, given its digest's name, and the folder synced, before the version that names it is made; and it goes only when no version that is not withdrawn and no waiting upload names it. It is given its name inside the transaction that records it, and its bytes are removed after the transaction that let it go has held, in one of its own that removes them only if nothing names them then: so two Atoms on one store do one after the other, and no bytes go by a transaction that is undone. Who sent which archive for which name, and until when it waits, is kept in the store under `uploads`, and which archives are kept, with how many uploads and versions name each, under `archives`: Atom's own, which no request about atoms reaches (W14). When Atom starts, an archive in the folder that the store does not name goes, and what an upload left behind that was last written to longer ago than twice what an upload may take: one written to since may be on its way to another Atom on the same store. Anything else that lies there is left; the folder `unpacked` there is the gateway's, which says what it keeps in it and what goes from it when Atom starts (GW12 in `the-gateway.md`). An upload is refused before it is read when the folder's disk has less room left than the start settings say (`507 files.no_space`; `AVIOOS_FILES_FREE`, 1 GiB unless said), so that archives do not fill the disk the store writes to; it is an answer, and not logged, and so is a disk that fills while an archive is written. Any other fault of the disk then is Atom's own (`500 store.failed`, logged), never the archive's. A store in memory has no disk to ask. On macOS an archive is synced as far as the system's own sync goes, which is not past the drive's cache as the store's is (ST10): after a loss of power there, a version just published may name an archive that is gone (G20). Archives are not sealed: who reads the folder reads them. Two folders in it are the gateway's own and no archive: `unpacked` (GW12) and `running`, where the processes of flows have their folders (F5 in `the-flows-atom-runs.md`). For multi-replica and cloud deployments (`the-cloud.md`, `CL8`), `AVIOOS_FILES` also supports a shared POSIX volume, `s3://...` (`Bun.S3Client`), or workload-identity `https://...` with pod-local `AVIOOS_CACHE` (`incoming`, `unpacked`, `running`), upload-before-lock, and 20-minute grace garbage collection. |

### What it is

| Rule | |
| --- | --- |
| G22 | **The registry's atoms are read as any atoms, and changed only by the registry.** A scope, an entry, a version and a mark are read by the requests about atoms and listed as any atom is; a scope and an entry are shared as any atom is, a grant list for one made as W16 says (a version and a mark are got with their entry, G9). A request about atoms that would make, change or remove an atom at or below `registry`, or move one from there or to there, is `409 atom.kept`: what is there is what was published. Scope `@avioos` (`urn: registry/avioos` and every look-alike whose `alikeUrn` equals `registry/avioos`) is reserved as Atom's built-in app scope in `W17` `KEPT` (store format 13, `the-files.md`, `FL10`/`FL14`), refusing all HTTP registry create/publish/upload/yank/withdraw/runs requests with `409 atom.kept`. |
| G23 | **The registry's types are Atom's own.** `registry`, `registry.scope`, `registry.entry`, `registry.version`, `registry.mark`, and the seed's kinds with their version types, have urns of `type/` and are kept as T11 says. A kind whose type stops extending `registry.entry` is no kind any more (G2): nothing new is published of it, and what was published is still read. |

## The failures it adds

They are in `failures.md`, as every name is.

| Name | When | Status |
| --- | --- | --- |
| `version.exists` | publishing a version that is there, when it is not the same publish and nothing before it in G7's order refuses: with another doc, or with other files that are waiting (G6). Another kind is `registry.kind_mismatch`, and files that are not waiting `files.unknown`, which come before it | 409 |
| `registry.kind_unknown` | a kind that is no kind (G2) | 400 |
| `registry.kind_mismatch` | another kind than the entry is of (G5) | 409 |
| `registry.runtime_unsupported` | publishing a version whose `doc.runtime` is present and neither `"bun"` nor `"rust"` (including `"node"`, G4), answered with a fixed `hint` to rebuild on Bun | 422 |
| `files.unknown` | a new version naming a digest the same user did not send for the same name within the hour (G17) | 400 |
| `files.invalid` | an archive that is not its digest (G16), not gzip of one tar of POSIX, or holds what G18 does not allow; an upload that did not end in time (G17) | 400 |
| `files.too_many` | an archive of more than ten thousand entries, or whose paths are more than 4 MiB together (G18) | 400 |
| `files.too_large` | an archive longer than G19 allows, or larger unpacked than G18 allows | 413 |
| `files.withdrawn` | the files of a withdrawn version (G15) | 410 |
| `files.busy` | one more upload while eight of the same user are on their way to the same Atom (G17); under a host of the gateway, a file of an archive that cannot be unpacked now (GW12), with `Retry-After` and `{ error, wait }` in seconds | 429 |
| `files.no_space` | an upload when the disk of the archives has less room left than the start settings say (G21); under a host of the gateway, a file of an archive that would have to be unpacked then (GW12) | 507 |

And of the names there are: `input.invalid` (G1, G3, G4, G5, G13, G14, G15), `atom.not_found` (G10, G11,
G14), `atom.name_taken` (G1, G7), `atom.too_many` (G5), `atom.kept` (G22), `grant.fixed` (G9),
`permission.denied` (G8, G15), `server.failed` (G20), `type.unknown` and `type.refused` (G2),
`atom.too_large` (G4, G7) and `store.failed` (a store without `registry`, below).

## What a version says of itself

A version's `doc` is free, but for what its kind's type asks, and the seed's kinds ask nothing
at first. What the Flownet CLI sends, so that the types can come to ask it:

| Field | Of | Holds |
| --- | --- | --- |
| `flownet` | every kind | `{ cli }`: the version of the CLI that built it |
| `runtime` | every kind | `bun` or `rust` (omitted means `bun`; any other value, including `node`, is refused `422 registry.runtime_unsupported`, G4) |
| `entries` | every kind | where things are in the archive, those that were built: `library: { esm, cjs?, types? }`, `cli?`, `app?`, each a path. What built it (bun, rollup) shows here and nowhere else: Atom assumes no build system |
| `description`, `repository` | every kind | from the project, when it has them |
| `input`, `output` | `fnet.node` | the JSON schemas of what it takes and gives, so that it can be called without being fetched |
| `flows` | `fnet.flow` | its flows by name, and what each is published as |

The archive named `build` is what runs: the built files, in the layout of `npm pack`, so that
the bytes sent to npm and to Atom can be the same bytes. The source of a version has other
readers and often another permission; it can come as a second archive (`files: { source }`),
which is why `files` is an object.

## Tried with the Flownet CLI

On 2026-12-12 the Flownet CLI 1.37.0 published into an Atom on the same machine, started
with `try/local.ts` on this repository's main, and read back what it published. Its deploy
target is `type: atom` (fnetai/cli#151); the requests are made by the flow project
`@fnet/atom-registry` (the repository fnetai/atom-registry; 0.1.1 on npm). It was run and
reported from the CLI's side, and not repeated here. How a target is set up, the address
and the token it takes, is in the CLI's own document (`publish-a-project-into-an-atom.md`
in fnetai/cli).

| | A flow project (`fnet deploy`) | A node project (`fnode deploy`) |
| --- | --- | --- |
| Name | `@fnet/atom-registry`, the client itself, as it was built then | `@probe/hello`, made with `fnode create` |
| Kind | `fnet.flow` | `fnet.node` |
| Version | 0.1.3 | 0.1.5 |
| Archive, packed with `bun pm pack` | 104,481 bytes, 33 files | 4,040 bytes, 8 files |
| `doc` fields | `flownet`, `runtime`, `entries`, `description`, `repository`, `flows` | `flownet`, `runtime`, `entries`, `input` |

A deploy takes the address and a token from its environment or a config file, asks `can`
before it packs anything, sends the archive under its digest, publishes the version naming
it, and writes the new version back beside the target. Also tried: a dry run, a token Atom
does not know (`token.unknown`), a kind said by the target (`fnet.form`), and a number that
is taken.

With the CLI 1.37.0 the build of a flow project was not the same bytes twice (each build
wrote new ids of its own), so a deploy that lost its answer and built again sent another
archive and got `409 version.exists`, as G6 says of another publish under one number; the
CLI then reads the version and says when and by whom it was published. From the CLI 1.38.0
on the same flows build to the same bytes (fnetai/cli#154): the CLI's side reports that such
a deploy, sent again, is answered `200`, as G6 says of the same publish, and that one changed
word is `version.exists`; this was not repeated here. The same archive with the same doc
under that number is answered `200`. The CLI refuses a python node, and no kind of project
is published as `fnet.package` or `fnet.resource` unless its target says that kind.

## What other rules gain

In their own chapters:

- W1: a request is also one of the registry's, answered as its chapter says.
- W2: where the registry's failures come in its order (G7); what Atom keeps gains G9 and G22;
  `can` asks nothing of who asks (G11).
- W16: removing a scope's grant list, and changing or removing the grant of the user who
  made the scope, are `grant.fixed` (G9).
- W17: `registry` is one of the atoms of the seed that stay, with the grant list the seed
  gives it.
- W18: the urns that are Atom's gain `registry` and `registry/`, by which a scope is found
  without its `-`, `.` and `_` (G1).
- T15: the registry's publish asks the types of a version's doc (G2).
- T11: the registry's types have urns of `type/` (G23).
- W1, W9: every body and every answer is JSON, but for the archives of the registry (G16,
  G20); the longest body the server takes is G19's.
- W7, W14, W17: `uploads` and `archives` are out of reach of the requests about atoms, closed in every subtree, and stay.
- W22: an archive is answered with G20's headers, `private, no-cache` and not `no-store`,
  and a `304` has no body and no type.
- A47: the start settings gain `AVIOOS_FILES` (the folder), `AVIOOS_FILES_LIMIT` (the longest
  archive), `AVIOOS_FILES_UNPACKED_LIMIT` (the most one unpacks to) and `AVIOOS_FILES_FREE` (the
  room that has to be left), the three sizes in whole mebibytes.
- ST10, ST14: what an operation answered is on the disk; on macOS an archive is so only as
  far as the system's sync goes (G21). The folder of archives is the store's owner's alone.

With `ST8` (`the-cloud.md`, `CL6`–`CL8`), `avioos export --archives` and `avioos import --archives` transfer verified non-withdrawn version archives alongside the store snapshot across both local POSIX folders and S3/HTTPS object stores.

## What the seed has for it

- A root `registry` (urn `registry`, type `registry`, one in the store by T7, no system atom),
  with a grant list that the administrators own, which stays as the seed's other lists do
  (W17): grants are made and removed in it, and the list itself is not removed.
- A scope `@avioos` under `registry` (`urn: registry/avioos`, type `registry.scope`, no system atom, kept by W17/G22, `the-files.md`, `FL10`/`FL14`), with its own grant list `rbac/registry/avioos` granting `group/administrators` `role/owner` and `group/authenticated` `role/builtin-app-reader`.
- A role `role/publisher` that holds `atom.create` and `atom.get` and nothing else (G8), and `role/builtin-app-reader` (`name: builtin-app-reader`, revision 17) that holds `atom.get` and `atom.list` alone for reading `@avioos` built-in apps (`the-files.md`, `FL14`). Do not widen or reuse `role/builtin-app-reader` elsewhere — everyone signed in holds it on `@avioos`; make your own role instead. Of
  the seed's other roles `role/owner` holds every permission, and granting that on
  `registry` would give sharing it too; `role/visitor` holds `address.open` alone, for the
  gateway.
- The types `registry`, `registry.scope` (holds `registry.entry`), `registry.entry` (holds
  `registry.version` and `registry.mark`, lies under `registry.scope`), `registry.version`
  and `registry.mark` (G15).
- Under `system`, the folders `uploads` and `archives` (G17, G21), with the types
  `registry.uploads` and `registry.archive` of what Atom keeps in them.
- The five kinds and their version types, as they are named today, extending those, and
  saying nothing of their own of where they lie.
- The old layout goes from the seed: one service and one scope type for each kind under
  `services` (`fnet.flow.service`, `fnet.flow.scope` and their like), and the storage
  provider type, were of the old API, and were in the seed only because it was taken from
  the old Atom.

A store that was started before the seed had the registry (revision 3) or `uploads` and
`archives` (revision 4) gains them at the next start of an Atom whose seed has them
(`the-seed-upgrades.md`, SU5, SU9), while keeping any old layout atoms it already held
(SU5 f). Only a store whose registry folders were missing or removed still answers `500 store.failed`.

## What is not here

| | Why not now |
| --- | --- |
| Names for a version that move (`latest`, `stable`) | A range already gives the highest. A channel can be an atom under the entry that refers to a version (T5), when something needs one. |
| Removing a version, an entry or a scope | A version taken back still builds what was built with it, and one withdrawn keeps its number from being used again (G15). Removing an entry or a scope whole needs a rule for what its name leaves behind. |
| Scope names that are kept for Atom | One is: `@avioos` and its look-alikes (`G22`, `the-files.md`, `FL14`). A longer list comes before making scopes is granted to everyone (G8). |
| How much a scope may keep | The start settings bound one archive (G19), what waits (G17) and the room left on the disk (G21). A bound on all a scope has published comes with the first installation that needs one. |
| A version that some may get and others not | Who may get an entry may get its versions (G9). What an entry holds, and which of its versions a range gives, is then known from the entry and the names of its children, whoever asks and however many there are: a version with a grant list of its own would have to be read to learn who may see it. A version for a few, a private prerelease, is another entry or another scope. |
| Keeping a scope's owner in the lists below it | An entry given a grant list of its own is governed by that list alone (P4), which need not name the scope's owner; the administrators are in it (W21). G9 keeps the owner in the scope's own list. More comes with being shut out (`open-questions.md`). |
| What a version needs of other versions | A flow that calls a node names it and a range in its doc; reading them is the client's. What Atom runs is one file that carries all it needs (F3 in `the-flows-atom-runs.md`), so nothing of this is asked when a flow runs. |
| A version whose files are served from elsewhere | The old package publish recorded a public address in place of files. A version's doc can say so; nothing reads it yet. |
| Signing what is published | The digest says the bytes are the bytes; who published is the atom's maker. A signature of the publisher comes when something outside Atom has to trust a version. |
| Names that Windows shortens to one (`LONGFI~1.TXT`) | A part with `~` and a digit is a name many packages have. What a system does with short names is that system's; G18 refuses what every system takes for a device, a way out or one path. |
| zip | One format: the one `npm pack` gives, which Atom reads itself as it comes (G18). The platform's own reader of archives unpacks whole into memory, drops links without a word and takes a zip for a tar when told not to, so it is not what checks an archive. |
| Searching the registry | With search (`open-questions.md`). |

## Related

- `the-types.md`: a kind is a type (T2), and what a version says is asked by its type
- `permissions.md`: who may publish and read is a grant
- `who-is-asking.md`: a token for a program (A31 to A34)
- `the-api.md`: how a request and a failure look
- `failures.md`: the names of the failures
- `the-files.md`: FL10, FL13, FL14 (built in Part 5), reserved `@avioos` built-in app scope and deterministic built-in app archives
