---
tags:
  - atom
  - plan
  - package-store
  - repository
  - registry
  - packages
  - trust

summary: |
  Design for the avioos package store and its repositories, the package store of the VS Code model (its Extensions Marketplace; a small
  core; everything else a package through one door). A repository is a source of packages (each
  avioos's registry is one); a package store is the experience of one avioos, fed by the repositories it
  binds. A package store never binds another package store. Every avioos has a built-in repository and a package store
  bound to it; its administrators may add more repositories (a friend's avioos, a team cluster, a
  popular cloud avioos), so each composes its own package store from distributed repositories. Trust is
  explicit, per repository, pinned to the repository's key rather than its address, with
  TUF-style signed versions, freshness and key rotation reusing the release-signing pattern of
  DI7. Looking never runs code; installing shows what a package contributes and asks. An app runs
  isolated in its frame; code a package runs on the server has a process of its own, never Atom's,
  and is full trust until a sandbox exists. Includes the threat model, audit and revocation, and a staged plan.

queries:
  # Questions
  - "What is the avioos package store (Store)?"
  - "What is the difference between a package store and a repository in avioos?"
  - "Can a package store bind another package store?"
  - "How do I add a friend's avioos repository to my package store?"
  - "How do I add a cloud avioos repository to my package store?"
  - "How does avioos decide whether to trust a repository?"
  - "Why is trust pinned to a repository key and not its address?"
  - "How does avioos protect against dependency confusion between repositories?"
  - "What happens when two repositories have a package with the same name?"
  - "Does looking at a package in the package store run its code?"
  - "What does a package contribute to avioos?"
  - "What are contribution points in avioos?"
  - "How are semantic search, Qdrant and the Markdown app installed?"
  - "What are activation events in avioos?"
  - "onOpen"
  - "Why does Atom say package store instead of store?"
  - "Is the package store built yet?"
  - "How do I install a package in avioos?"
  - "How do I publish a package to my avioos repository?"
  - "typosquatting"
  - "rollback attack"
  - "freeze attack"
  - "extension marketplace"
  - "What happens when I remove or untrust a repository?"
  - "What happens to an installed package when its version is withdrawn upstream?"
  - "Do installed packages keep working offline?"
  - "How are repository keys rotated?"
  - "How does an administrator limit which repositories and scopes a team may use?"
  - "How is the package store related to the registry?"
  - "What is the plan for the package store and repositories?"
  - "What did Homebrew's tap trust teach the avioos package store?"
  - "How does the avioos package store use The Update Framework?"
  # Terms
  - "package store"
  - "package repository"
  - "package manifest"
  - "contribution point"
  - "repository trust"
  - "source repository"
  - "repository fingerprint"
  - "dependency confusion"
  - "tap trust"
  - "TUF"
  - "PK1"
  - "How is a repository's root key kept safe?"
  - "Can a package from another source stop my installed copy?"
  - "Who may install a package in avioos?"
  - "Does a package run inside Atom's own process?"
  - "What happens to avioos when a package crashes or hangs?"
  - "What can a package that runs on the server read and change?"
  - "Which packages are full trust in avioos?"
  - "Can a dependency bring a full-trust package?"
  - "Are packages updated automatically?"
  - "PK14"
  # Paths
  - "plan/store-and-repositories.md"
---

# The package store and its repositories

**Status: designed; the owner kept it and its four open decisions on 2026-12-21 (no rule is built yet).** PK14 was made
stricter on 2026-12-22: package code on the server never runs inside Atom's process, and
dependencies are asked about too. Rule ids here are `PK*` and are proposals until a contract
chapter takes them.

**A word first.** In Atom's documents "the store" already names where atoms are kept (SQLite or
PostgreSQL, `the-store-and-its-upgrades.md`, ST1 to ST18). So this chapter says **package store**
for what people see as "Store", and "the store" keeps its old meaning. The shell may simply say
"Store".

## What it is for

avioos must stay simple, flexible, extendable and powerful. The model is VS Code's:

1. A small core that is useful with nothing added: Atom (the tree, permissions, the record) and
   word search.
2. Everything else is a **package**, the built-in ones too, through the same door: the Markdown
   app, semantic search, an embedding model, Qdrant, graph algorithms, flows.
3. A package says in a **manifest** what it contributes (**contribution points**). The core knows
   the contribution points, never the packages.
4. A package wakes when it is needed; one nobody turns on costs nothing (DI14).
5. A package failing never takes the core down.
6. A **package store** ("Store") finds, installs, updates and removes packages in one step.

This chapter is point 6 and the manifest of point 3.

## Two concepts

| | Is | Holds |
| --- | --- | --- |
| **Repository** | a source of packages | scopes, entries, versions and their archives; signed |
| **Package store** | the experience of one avioos ("Store" in the shell) | the list of repositories it binds, what is installed, from where |

- **A repository is today's registry** (`the-registry.md`, G1 to G23), seen from outside. Every
  avioos has one, built in; Flownet already publishes into it (`fnet deploy`, `fnode deploy`).
- **A package store binds one or more repositories**, and is fed by them. Its own built-in repository is
  always bound, first, and cannot be removed.
- **A package store never binds another package store.** Only repositories are sources. So there is no chain of
  package stores, no loop, and no trust that passes through someone else's choices: what you trust is
  exactly the list you made.
- **Distributed by design.** A repository may be a friend's local avioos, a team's cluster, or a
  popular avioos in a cloud. Each person composes their own package store from the repositories they
  chose.

```text
my avioos
  package store
    sources
      built-in        (this avioos's own registry)                      always, first
      friend          (id 7f3a…c21e shown short, at https://friend.example)   trusted 2026-12-21
      team            (id 0b91…44d0 shown short, at https://team.example)     trusted, policy: @team/* only
    installed
      @avioos/markdown   1.0.0   from built-in
      @find/semantic     0.3.1   from team
      @friend/recipes    2.1.0   from friend
```

## Rules (proposed)

### Repositories and their keys

| Rule | |
| --- | --- |
| PK1 | **A repository is a registry, named by its first root key.** Each avioos's registry is a repository with an identity: the fingerprint of its first Ed25519 root key (SHA-256 of the raw 32 bytes, 256 bits; a short form is shown only for display, after trust) is the repository's id, and stays its id through every rotation (PK6). Addresses are hints where to reach it, never its identity. |
| PK2 | **Repository keys are a class of their own.** Three roles, as DI7's release keys: a **root key** that only names the other keys, a **version key** that signs statements of versions and marks, and a **freshness key** that signs listings. The version and freshness keys are sealed in the Vault (`the-vault.md`) as keys of their own class: never revealed (VT14), never bound to a flow (VT5), never written by `PUT /vault`, and used for signing only inside Atom. **The root key's private half is not kept on the avioos at all by default**: it is made once, exported sealed under a passphrase or a passkey (or printed), and brought back only to sign a rotation. That export is also how an identity survives a snapshot (the Vault is not in one, VT10) and a replaced installation key (A45). |
| PK3 | **What is signed says what it is, and is checked before it is read.** Every signed statement carries its `type` (`root`, `version`, `mark`, `listing`, `withdrawals`) and the id of the key that signed it; it is verified over its exact bytes before it is parsed, and one signed by a key of another role is refused (as DI7's tests already refuse). A version statement is `{ type, repository, name, kind, version, digest, size, unpacked_size, manifest_digest, icon_digest?, readme_digest?, published_at }`. These signatures protect against mirrors and men in the middle; against a repository's own server or administrators they protect nothing, and signing by each publisher is later work. |
| PK4 | **A listing is made for one reader, fresh, and only moves forward.** A listing is `{ type: "listing", repository, audience, counter, expires, entries: [statement digests], withdrawals: <digest of the withdrawal log> }`, signed by the freshness key. `audience` is the digest of the reading token's id, or `"public"`; a package store refuses a listing made for another audience. `counter` is the larger of the signing time in milliseconds and the last counter plus one, so replicas whose clocks disagree still move forward (never the store's change sequence, which would tell a reader how many writes others made, C8, and goes back with a rollback of the store). A listing expires within one day, and a package store holds its own upper bound on that whatever the listing says. A marks (`yanked`, `withdrawn`) counts only as named, by digest, in a fresh listing. No install or update is taken from an expired listing; the administrator is told "cannot tell whether up to date". |
| PK5 | **What a package store has seen does not go back.** For each `(source, name)` a package store keeps every statement it has seen, and checks rollback per package, not per listing. An entry missing from a listing (a grant changed, or something hidden) never undoes a withdrawal and never lowers the highest version seen. Whether a version is taken back follows the newest fresh listing, so an upstream un-yank (G15) reaches readers; only a withdrawal is permanent. |
| PK6 | **A rotation is a chain, and a root rotation is confirmed by hand.** A rotation of the root key carries a generation exactly one higher, signed by the old root and the new; a rotation of the version or freshness key is signed by the root and carries a strictly higher generation of its own (as `src/cli/keys.ts` keeps release and freshness generations), so an old rotation cannot be replayed to bring a stolen key back. A statement signed by a key rotated out still counts only when a fresh listing names it. A package store never follows a root rotation on its own: it freezes the source and asks the administrator to confirm the new fingerprint out of band. Two different rotations of one generation are equivocation: the source is frozen and the event recorded. Identity and policy are keyed on the first fingerprint plus the chain since. |
| PK7 | **Whose token a remote package store holds.** A remote package store reads a repository with a token the repository's administrator made for that reader, belonging to a user made for that purpose (never an administrator's own, who sees all, A51: a listing asked with an administrator's token is refused), bound to `registry` or to scopes (A33). Each entry is asked `atom.get` (G11), never `atom.list`, which would show the ids, names and types of what is not granted (W7). Sharing a repository is sharing atoms, decided by the tree's grants; public packages are a grant to `unauthenticated` (A2). The listing is a new endpoint of the registry. |

### The package store

| Rule | |
| --- | --- |
| PK8 | **Adding a repository is an explicit act of trust, by its full fingerprint.** Only an administrator adds a source, in a session with its guard, by an address and the full 256-bit fingerprint they were given out of band (pasted, scanned from a code, or typed); the machine compares it, and the field is never filled in from what the address answers. The root statement's bytes are verified against the fingerprint before they are parsed. A mismatch is refused, never offered "anyway". The administrator gives the source a label of their own. A source, and the token it reads with, are kept where no request about atoms reaches (W14), the token sealed (A36); only the token's id goes in the record. A token is renewed before its year ends (A32). |
| PK9 | **Atom fetches only addresses an administrator chose.** `https` only (`http` only to a loopback address the administrator typed); no redirect to another origin; private, link-local and loopback addresses refused unless the administrator typed them; the name resolved once and the connection pinned to that address. An address change a repository announces (signed by its root) is offered to the administrator, never applied on its own. |
| PK10 | **A package remembers where it came from.** An installed package is `(source id, @scope/name, version, digest)`. It is updated only from that source, and what it depends on is resolved only in its own source or in a source it names by id, never in "the first source that has it" (the dependency-confusion attack). The same name in two sources is two packages; one never shadows or replaces the other. `@avioos` and every look-alike of it (FL14's folding) come only from the built-in source and are refused from any other. At install, a name is checked for look-alikes against what is installed and against the built-in names (by a check of its own, wider than G1's folding of `-`, `.` and `_`: digits for letters such as `0`/`o`, letter pairs such as `rn`/`m`, and names that add a word to a built-in one such as `@avioos-apps`), and the administrator warned. Wherever a package is named (the consent screen, SH13; the band around an app, SH17; the list of apps, SH7) its source is shown by the administrator's label and a short fingerprint, never by a name the repository chose for itself. |
| PK11 | **Installing copies, outside the registry.** Installing fetches the version's archive, reads it to exactly the `size` its statement names, checks its digest before reading a byte of it, and holds it to G18 (the shape of a tar, its paths, no links) and to this avioos's own G19 and G21 limits, unpacking to exactly `unpacked_size`. The copy is kept under the package store, per source, outside the registry and every listing: it is never served again under this avioos's key, which would be exactly the trust that "never binds another package store" forbids. An installed package keeps working when its source is offline, moved or removed. |
| PK12 | **Looking never runs code, and never tells the repository.** Browsing, a package's page, searching, comparing versions: all read data only, from listings already synced (one sync per source at a time, bounded in bytes, entries, versions and JSON depth, with DI7's 30-second stall). The manifest is JSON checked against its schema. Icon and readme are files of their own, named by digest in the statement and capped (icon 256 KiB, readme 256 KiB, and a total per source that the start settings bound), fetched with the listing only for entries shown and served as SH7 serves icons. A readme is plain text or Markdown without raw HTML and without images (a remote image would tell the repository who looked), its links shown as their full address. Every remote string passes through MK13 (control and direction characters shown as signs) and is capped in length. Nothing of a package is evaluated before it is installed and allowed to run. (Homebrew 6.0.0's tap trust had to fix exactly this: `brew info` on an untrusted tap evaluated its Ruby, GHSA-8rrh-86hp-m68g.) |
| PK13 | **Installing asks as SH6 and F2 ask.** Installing, and an update that asks more, is a request of an administrator's session with its guard and A27's proof in the same request; it is refused to tokens and joins AG3's list, so agents are refused too. Before it, the package store shows the contribution points of the package and of every dependency it brings, and what each needs (types it opens, places it reads or writes, permissions, services it runs, MCP tools it adds, network it reaches), the source label and fingerprint, the signing key and the version; consent is to that list. A member may install, where policy allows (PK18), only for themselves, by the same request in their own session with its guard and A27's proof (still refused to tokens and agents): listed and opened only for that member, never anyone's default (SH12), and never a process (PK14). |
| PK14 | **What runs on the server runs in a process of its own, is full trust, and says so.** An app runs isolated as today: a frame of no origin with a token for its place (SH8 to SH14). Any other code a package brings (the planned `flows`, `service`, `embedder`, `search.provider` and `mcp.tools`, `find-anything.md` §7.1) runs in a process apart from Atom's, as a flow does today (F5), and is never loaded into Atom's own. So a package that crashes or hangs ends that package, not the core: Atom waits for its process a bounded time and takes only bounded messages from it (as F10 and F12). What the process takes of the machine's memory, disk and processor is not bounded (F12), so it can still starve Atom. It is no wall against a hostile one either: the process runs as Atom's own account (F5) and can read and write what Atom can, `AVIOOS_KEY` and so everything the Vault holds among it (A37, VT2). Until a sandbox exists it is **full trust**. Atom decides this from the contribution points (PK20), never from what the package says of itself, and asks it of **every package an install or an update would bring, its dependencies included**, at the exact versions: where any of them runs a process, the whole is an administrator's request. Its install screen says "can read and change everything in this avioos"; it is never updated automatically, whatever its source, and never installed by a member. An avioos that signs as a repository is advised not to run process packages from other sources. In a cluster with a runner, flows run behind CL11's wall; other server code of a package does not run in such a cluster at all, neither on Atom's pods nor in the runner, until Part 6 says where. |
| PK15 | **Updates are offered, and taken in one step with the way back.** The package store syncs its sources once a day (DI9; never while idle beyond that, DI14), offers newer versions that satisfy a package's track, and installs one in a step that keeps the previous copy until the new one has started (as DI10). Automatic updates are a choice per source, off by default for every source but the built-in one, and never for a process (PK14). |

### Revocation, policy, audit

| Rule | |
| --- | --- |
| PK16 | **Untrusting a source stops its updates, and says so.** Removing or untrusting a source keeps what was installed from it running, marked "no source", with no update ever again from anywhere else (PK10). Removing the package is a separate, explicit act. |
| PK17 | **Upstream marks reach installed copies, and only the matching one.** A mark acts only on the matching `(source id, name, version, digest)`. A version taken back upstream (`yanked`, which a publisher may do, G15) is only no longer offered for install or update: the installed copy keeps running and its consents stay, and the administrator is told (a yank is not a kill switch). A version withdrawn upstream stops the copy on its own only where the administrator marked the source "may stop my copies" (on by default for the built-in source alone); for any other source it blocks new opens and shows a loud notice, and the administrator decides. Withdrawals are an append-only log, the same for every reader, named by digest in every listing (PK4), so a withdrawal aimed at one reader can be seen. An entry of the log names only the digest of the version statement it withdraws: a reader matches it against the statements it holds and learns nothing of versions it cannot see (W3, G11); the log's length still tells how many withdrawals there were, which is accepted. |
| PK18 | **Policy is data, changed as sign-in settings are.** An administrator may set which sources may be added at all (allow and forbid lists by repository id, asked again after a root rotation), which scopes may be installed from each, and whether members may install for themselves. Policy is changed only by a request of its own with A27's proof, never by writing atoms, never by a token or an agent. A team's cluster holds its own policy; on a member's own avioos the member is its administrator (A51), so a team's policy is advice there, and the design says no more. |
| PK19 | **An audit trail of its own.** Adding, untrusting and removing a source; a rotation followed or refused; installing, updating, stopping and removing a package; a consent given; a listing refused (rollback, bad signature, another audience, equivocation): each is kept in an audit trail no request about atoms changes, as the Vault keeps one for reveals (VT14 to VT17). For an install or update it holds the exact bytes of the signed statement with its signature and key id, the listing's audience and counter, the archive's digest and size, the manifest's digest, the list consented to, who consented and by which proof, the source id and the address used; for a rotation, both keys and the statement. Never a token, a private key, or remote text without a bound; refusals of one source are coalesced so that a hostile repository cannot flood it. It is read by administrators alone, as VT14's reveals are. Neither R1 (what an atom says) nor the record of changes (`the-record-of-changes.md`, C1 to C9, "no audit") is this trail. |

### The manifest and contribution points

| Rule | |
| --- | --- |
| PK20 | **A manifest says what a package contributes, as data.** A version's doc may hold `contributes`: an object whose keys are contribution points the core knows, today `app` (SH5's shape, moved under `contributes` and still read at its old place), and planned `types`, `search.provider`, `embedder`, `service`, `mcp.tools`, `flows`. For each point the core knows whether it runs code on the server (PK14); of today's and the planned ones only `app` and `types` do not, and a new one counts as running code unless its rule says otherwise. An unknown key is refused at publish by a check of its own, as SH5 refuses a bad `app` (`400 app.refused`); types alone would not (T3: a field a type does not name is free). So a package cannot ask for something the core has no door for. |
| PK21 | **A package wakes on its events.** A contribution names when it is needed (`onOpen:<type>`, `onSearch`, `onCommand:<name>`, `onSchedule`); the core starts it then and stops it when idle. Nothing contributes "always on" without the administrator seeing that at install (PK13). |
| PK22 | **Built-in packages use the same door.** What ships inside `avioos` (`@avioos/*`, FL13–FL16; Text, JSON, YAML, and Markdown built) has the same manifest and the same isolation, and no back door into the core. FL14 marks built-ins by Atom itself, matched against the compiled manifest, without an administrator's consent; this design keeps that for built-ins (they come with the program the administrator installed) and shows them in the package store like any other package, which can be turned off. |

## Threat model

| Threat | Answer |
| --- | --- |
| A mirror or a man in the middle that lies about a version | Typed statements signed by the version key, verified before parsing (PK3); size and digest checked before reading (PK11); TLS is transport only. A repository's own server or administrators are not defended against: signing by each publisher is later work |
| An old, vulnerable version served as newest (rollback) | Counter only moves forward, and rollback is checked per package (PK4, PK5) |
| Updates or a withdrawal held back by a stale listing (freeze) | Listings expire within a day, bounded by the reader too; no install from an expired listing (PK4) |
| A listing made for someone else, or the public one shown to me | Listings name their audience (PK4) |
| An entry silently dropped from my listing | Absence never undoes a mark or lowers what was seen (PK5) |
| A stolen version or freshness key | The root names a new one (PK6); these keys are never revealed or bound (PK2) |
| A stolen root key | Not on the avioos by default (PK2); a root rotation is confirmed by hand, equivocation freezes the source (PK6) |
| A flow, or any package process, reading Atom's keys | Root key offline (PK2). The version and freshness keys are exactly as safe as the installation key file, which any process of this avioos can read (A37, F5); recovery is a rotation by the root (PK6). Process packages are full trust, said at install, never auto-updated (PK14) |
| A malicious package that spreads through a repository it reaches | Process packages, one that comes as a dependency included, never auto-update and never come from members (PK14); signing avioos advised not to run others' process packages |
| The same name in another repository (dependency confusion) | A package and its dependencies are bound to their source (PK10) |
| Look-alike names (typosquatting) | `@avioos` look-alikes refused from remote sources; look-alikes checked at install; source shown by the administrator's label and fingerprint (PK10) |
| A forged fingerprint at first contact | Full 256 bits, out of band, compared by the machine, never filled in from the answer (PK8) |
| Atom made to fetch inside its own network (cloud metadata, localhost) | Addresses only as PK9 allows |
| Code run by looking (Homebrew GHSA-8rrh-86hp-m68g) | Looking reads data only (PK12) |
| A manifest, readme or icon that injects into the shell or tracks who looked | Schema-checked, text only, no remote images, MK13, capped (PK12) |
| A member installing an app that reads other users' documents | Installs are administrators' (PK13); a member's own install is for that member only |
| A repository stopping my copies remotely (kill switch), or one reader alone | Marks act on the matching copy only; a yank only stops offers; automatic stop on withdrawal only where allowed; one withdrawal log for all readers, naming digests only (PK17) |
| A remote package store reading private packages | Readers' tokens belong to users made for them, never an administrator's; `atom.get` per entry (PK7) |
| A repository that floods a package store or its audit trail | Bounds on listings and archives (PK11, PK12); refusals coalesced (PK19) |
| Re-serving a friend's package under my key | Installed copies live outside the registry and every listing (PK11) |
| Policy changed by a token, an agent or an atom write | Only by its own request with A27's proof (PK18) |

Compared with TUF 1.0.37: one root key (no threshold) is acceptable for a personal repository only with PK2 and PK6 (offline root, generations, both signatures, confirmation by hand); one online version key with no delegations is a first step; TUF's snapshot is merged into the listing, safe because the listing names every statement by digest and its audience (PK4); the freshness key is TUF's timestamp, with TUF's usual one day.

## How it builds on what is there

- **Registry**: unchanged as the repository's storage and API (G1 to G23). New: its identity and
  signatures (PK1 to PK3), and a listing endpoint for package stores.
- **Apps**: SH5's `app` becomes the first contribution point (PK20); SH6's administrator mark
  becomes the install consent (PK13) for apps from any source, with the same proof.
- **Releases**: the key pattern (root, version, freshness, rotation) is DI7's, reused per repository.
- **Vault**: holds each repository's version and freshness keys as a class of their own; the root key stays offline (PK2).
- **Find (#233)**: the package store's search is find's first real customer (all bound sources, locally);
  semantic search, the embedder, Qdrant and graph become packages with contribution points
  `search.provider`, `embedder`, `service` and `mcp.tools`. This supersedes the delivery planned in
  `find-anything.md` (`avioos vector install`, #239): Qdrant comes as a `service` package instead.
- **Peer protocol (step 8)**: when it exists, it is one more way to reach a repository; the trust
  (PK6, PK8) does not change.
- **Payment (later)**: a version may say it is paid; nothing here assumes free, nothing here pays.

## Staged plan

Each part is one PR, with the roles that read it.

| Part | What | Roles |
| --- | --- | --- |
| 0 | This design, then the contract chapter `the-package-store.md` with the rules the owner keeps | knowledge-keeper, security, contract |
| 1 | The manifest: `contributes` with `app` moved under it (SH5 kept readable), unknown keys refused; activation events declared, not yet used | contract, kernel, security |
| 2 | The package store over the built-in source only: list, install, update, remove, consent screen, record; `@avioos` built-ins through it (FL13/FL14) | contract, security, design director |
| 3 | Repository identity and signatures: keys in the Vault, signed version statements and marks, signed fresh listings, rotation | security, platform, contract |
| 4 | Remote sources: add by address and fingerprint, listing sync, install-copies, untrust, upstream marks | security, contract, kernel |
| 5 | Policy for teams and clusters: allow and forbid lists, scopes per source, who may install | security, contract |
| 6 | Contribution points for find: `search.provider`, `embedder`, `service`, `mcp.tools`; then #236 to #240 are built as packages | contract, security, platform |

## Left for the contract chapter

What the readings of PK14 found, to settle in Part 0 or in the part that builds it:

- how a `service` runs is designed in `processes.md` (PT4 to PT12): its folder, its limits, its end;
- which parts of F5 a `service` keeps, being a native program and not a file `bun` runs: none of
  Atom's environment, a folder and a process group of its own, ended whole (F6);
- a limit of their own for package processes, so that they do not take the eight of the flows (F6);
- whether a token may let an installed `flows` package run, as F2 allows today, where PK13 refuses it;
- a built-in with server code (PK22): off until an administrator turns it on, on PK14's screen, and
  changed only with the program;
- that stopping or removing a process package does not undo what it did (PK16, PK17);
- signing a rotation with the process packages stopped, or elsewhere, while the root key is back (PK2);
- a member's own install (PK13) limited to `app`: `types` holds for the whole avioos;
- where server code other than flows runs in a cluster (CL11).

## Decided by the owner (2026-12-21)

1. **Who adds sources:** administrators only (PK8); a member may install for themselves only where
   policy allows (PK13), never add a source.
2. **Withdrawn upstream:** stops the copy on its own only for sources marked "may stop my copies"
   (by default the built-in one alone); for any other source it blocks new opens and warns (PK17).
3. **Automatic updates:** off by default for every source but the built-in one, never for a
   process (PK15).
4. **The root key offline by default** (PK2): kept as a sealed export or a printout, brought back
   only to rotate.

## Sources

- Homebrew 6.0.0, tap trust: https://brew.sh/2026/06/11/homebrew-6.0.0/
- Homebrew advisory GHSA-8rrh-86hp-m68g: https://github.com/Homebrew/brew/security/advisories/GHSA-8rrh-86hp-m68g
- The Update Framework specification (1.0.37): https://github.com/theupdateframework/specification/blob/master/tuf-spec.md
- Ed25519 in Bun 1.5.0's Web Crypto (`crypto.subtle.generateKey({ name: "Ed25519" })`), checked with Bun 1.5.0 (`.bun-version`); the release keys already use Ed25519 through `node:crypto` (`src/cli/keys.ts`)
