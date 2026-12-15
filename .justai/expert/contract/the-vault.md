---
tags:
  - atom
  - contract
  - vault
  - secrets
  - flows
  - security

summary: |
  The vault: secrets Atom keeps and gives to the flows it runs, so that a flow needs no
  environment and no file of keys near its process. Rules VT1 to VT12, designed, not built. A
  secret is kept sealed with the key of the installation, under a folder no request about atoms
  reaches; its value is written and never read back by a request; it has versions, and a new one
  rotates it; an administrator writes it, with proof, and binds a flow's declared name to it
  where the version is let run; a leg reads a bound secret by `context.secret(name)`, and
  Atom's caller refuses a run that would send a value it read out of the process (an answer, a
  wait's keep or tell, an ask). Every read is said, by name and version, never by value.

queries:
  # Questions
  - "Where do I keep an API key for a flow in Atom?"
  - "How does a flow read a secret in Atom?"
  - "Does Atom have a vault like HashiCorp Vault?"
  - "How do I rotate a secret?"
  - "Can I read a secret back once it is written?"
  - "Who may write or bind a secret?"
  - "Why is context.secret undefined?"
  - "Why did my flow fail with a secret in its answer?"
  - "Is the vault in a snapshot?"
  - "Is the vault built yet?"

  # Noun/keyword phrases
  - "vault"
  - "secrets"
  - "context.secret"
  - "engine.secret"
  - "rules VT1 to VT12"
  - "PUT /api/v1/vault/:name"
  - "vault.bound"
  - "vault.write"
  - "sealed with the installation key"

  # Imperative/task forms
  - "Give a flow an API key"
  - "Bind a flow's secret to the vault"
  - "Rotate a secret"

  # Symptoms
  - "a secret come from the Atom"
  - "flow.failed with a secret in the answer"
---

# The vault

A flow that calls a service needs a key, and until now Atom gave it none: `context.secret`
answers nothing (F7 in `the-flows-atom-runs.md`), and a flow's process gets none of Atom's
environment (F5, A37). The Flownet CLI's `secrets:` declares the names a flow needs, and its
`engine.secret(name)` asks the host alone where the host gives `context.secret`. This part makes
Atom that host: it keeps secrets, sealed, and gives each flow the ones an administrator bound to
its names, and nothing else.

## What is decided, and why

| | Why |
| --- | --- |
| **Kept in Atom, sealed.** | A key kept in a file near a process is read by whatever runs as the account; a key in the store is sealed with the key of the installation (A36, A37), which is not in the store. A copy of the store is no copy of the keys. |
| **Written, never read back.** | A secret is used by flows, not by people: a person who wrote it has it, and one who did not need not. No request answers a value; a mistake is mended by writing it again. |
| **Versions, and rotation by a new one.** | A key is changed without a moment when no key is there: a new version is written, the bindings use it from then, and the one before is kept, to go back to, until it is removed. |
| **Bound where a version is let run.** | Letting a version run is already the administrator's act, with proof (F2): it is where they say which secret each of its names is. A flow gets the secrets bound to its own names, never another's. |
| **The administrators', first.** | A secret reaches code that runs as Atom's account (F5): who writes and binds one is who lets code run. Secrets of one person (a person's own key, used for them alone) are later (VT12). |
| **Every read said, never the value.** | Who used which key, and when, is what one asks after a leak; the value is what must never be said. |

## The rules (designed, not built)

| Rule | |
| --- | --- |
| VT1 | **A secret is kept in the vault.** The seed makes a root `vault` (urn `vault`), a secret folder as `tokens` is (W14, A35): no request about atoms names it or what is below it, no list, subtree, search or snapshot shows it (ST8), and it is reached only by the vault's requests (VT3). A secret is an atom of the type `vault.secret` directly under `vault`, named by its name: `^[a-z][a-z0-9_.-]{0,63}$`, unique there (H2); its doc holds its `description` (plain text, at most 200 characters), its versions and what it is bound to (VT5). |
| VT2 | **A value is sealed, and has versions.** A value is text of 1 to 64 KiB, well-formed (R13). Written, it is a new version, numbered from 1, kept sealed as A36 seals what has to be read back: AES-256-GCM with a key made of the installation's key for the vault alone, bound to the secret's atom and the version's number, so that a sealed value copied to another secret or version does not open. The newest version is the current one. At most ten versions are kept; writing an eleventh removes the oldest that no binding names (VT5), and is refused (`409 vault.full`) where all ten are named. |
| VT3 | **The vault's requests are an administrator's, with proof.** `GET /api/v1/vault` lists the secrets, a page at a time (H14, H15): each its name, description, its versions (number, when made and by whom) and its bindings; never a value, sealed or not. `PUT /api/v1/vault/:name` with `{ value, description? }` writes a new version (making the secret where it is not there, `201`; else `200`); `DELETE /api/v1/vault/:name/versions/:n` removes one version, and `DELETE /api/v1/vault/:name` the secret. Each is asked of a member of the administrators, in a session with its guard (W11) and, for a write or a remove, the proof A27 asks in the same request; or of an administrator's token that names `vault.write` (a new permission of the seed; `vault.read` for the list), refused to any other token, the guest and an app's token (`404` to who may not see the vault, as W3 answers, `403` to an administrator without proof). Nothing of a value is in a log, a failure or a change of the record (C2): a change says the secret and its version, never its value. |
| VT4 | **No request answers a value.** No answer of the API, no snapshot, no record of changes and no log holds a secret's value or its sealed form; the list says that a version is there, never what it holds. A value leaves Atom only to a flow's process, as VT6 says, over the channel between Atom and its caller (F5). |
| VT5 | **A version is bound to a flow's names where it is let run.** `PUT /api/v1/registry/@scope/name/<version>/runs` (F2) gains `secrets`: an object of 1 to 64 of the flow's declared names (as Flownet writes them: `^[a-z][a-z0-9_]{0,63}$`), each to a secret's name, or to `{ secret, version }` to hold one version where rotation is not wanted; each secret named must be there (`400 input.invalid`, naming the name). Said with `runs: true`, it replaces what was bound; `runs: false` takes every binding of the version back. A secret bound is shown so in its list (VT3); removing a secret, or a version a binding holds, is refused while it is bound (`409 vault.bound`, saying the secret, not who binds it). |
| VT6 | **A leg reads a bound secret, and only its own.** `context.secret(name)` (F7) answers the value of the version the binding says (the current one, unless it holds one), asked of Atom by Atom's caller over its channel at the moment of the read, for the run's own version (RN10); a name not bound answers `undefined`, as before (so that Flownet's `engine.secret` refuses it with its own sentence). A value read is never kept by Atom outside the process, nor sent to it unasked. A run that waits reads again in each leg: a rotation between legs gives the later leg the new value. |
| VT7 | **Every read is said, never the value.** The secret's doc keeps, for each binding, when it was last read and by which run's leg (its `id` and `leg`), written at most once a minute for a binding (a read in between is counted, not written); its list shows it (VT3). A read is not a change of the record of changes (C1). |
| VT8 | **A value read does not leave the process by the run.** Atom's caller keeps, inside the process, what a leg read; a leg that would send one of those values, as it is, in its answer (F9), a wait's `keep` or `tell` (RN2) or an ask (AS1) has failed (`flow.failed`, F9), the value sent nowhere and named nowhere: the failure says that a secret was in what the run would send, and its name, never the value. A value of fewer than 8 characters is not looked for (it would be found by chance in what is not it), and a secret's description says so. |
| VT9 | **The vault keeps nothing a person types by mistake.** A value is never echoed: the answer to a write is the secret's name and the new version's number. A failure of a write never holds what was sent. The shell, when it shows the vault (VT11), shows what the list shows, and asks a value in a field of `type="password"`, never filled again. |
| VT10 | **What a snapshot leaves out, a restore says.** A snapshot (ST8) leaves the vault out, as it does the other secret folders: a store restored from one has no secrets, and the bindings of its versions name secrets that are not there, read as not bound (VT6) until they are written again. This is said where a snapshot is made. |
| VT11 | **The shell shows the vault to the administrators.** Under System, a place "Vault" for who may list it: its secrets in a list (name, description, current version, when it was last read), a secret's inspector (its versions, its bindings, the reads), "New secret", "New version" (a sheet with the value's field, VT9, and the proof A27 asks) and "Delete", as the shell changes atoms (`the-shell-changes-atoms.md`, MK3 to MK13). |
| VT12 | **What a secret may be later is left room for.** The doc keeps `kind` (`"text"` now) so that a structured secret (an OAuth grant from which a token is made for each use) can come; a binding names a secret, not a value, so that a secret of one person (`context.secret(name, { for: "by" })`, read only where a person answered the leg, AS9) can come without a second table. |

## What it is not

| | |
| --- | --- |
| A person's own secrets | VT12 leaves room; who may write one for whom, and a leg that reads it for the person who answered, is a design of its own with the security role. |
| Structured and leased secrets | OAuth grants turned into short-lived tokens for each use, for MCP clients and services: VT12 leaves room. |
| A new key of the installation | Sealing again every secret, and every other sealed value (A36), with a new key is a part of its own, with the store's upgrades. |
| A secret given to an app | Apps (SH) never get a value: an app's frame is no place for a key. |
| A secret by environment | No flow Atom runs reads Atom's environment (F5); `context.secret` is its one way. |

## What other rules say

| | What it says |
| --- | --- |
| A35, A36, A37, W14 (`who-is-asking.md`, `the-api.md`) | `vault` joins the secret folders; values are sealed with the installation's key for the vault alone, bound to the secret and the version |
| F2, F7 (`the-flows-atom-runs.md`), when VT5 and VT6 are built | F2's `runs` gains `secrets`; F7's `context.secret` answers a bound secret's value instead of nothing |
| F9, RN2, AS1, when VT8 is built | a run that would send a value it read fails, its name said |
| C1, C2 (`the-record-of-changes.md`) | a write is a change that names the secret and its version; a read is no change |
| ST8 (`the-snapshot.md`) | the vault is left out, as the other secret folders |
| P17, P18, the seed | the root `vault`, the permissions `vault.read` and `vault.write`, the type `vault.secret` |
| Flownet's `secrets:` (fnetai/cli) | its declared names are what VT5 binds; its `engine.secret` asks `context.secret` alone in Atom, and refuses a name answered `undefined` |

## Where it is to be tested

`src/server/vault.test.ts`: VT1: the folder reached by no request about atoms, no list or search;
names refused and taken; VT2: a value sealed (not in the store as text), opened only for its
secret and version (a sealed value copied to another fails), ten versions, the eleventh dropping
the oldest unbound and refused where all are bound; VT3: each request as an administrator with
proof and without (`403`), as another user (`404`), with a token naming `vault.write`, another
token, the guest and an app's token; nothing of a value in an answer, a log line or a change;
VT4: a snapshot and the record without values; VT5: `runs` with `secrets` (a missing secret
`400`, a held version), replaced, taken back; a bound secret and version refused removal
(`409 vault.bound`); VT6: a flow reading its bound secret, a name not bound `undefined`, another
version's names not readable, a rotation between two legs of a run that waits; VT7: the last
read kept, written once a minute; VT8: an answer, a keep, a tell and an ask holding a value read
failing with the secret's name and not the value, a value of 7 characters not looked for; VT9:
a write's answer without the value; VT10: a restore with bindings to missing secrets read as not
bound. `shell-vault.test.ts` for VT11, with `atom-design-director`.

## Related

- `the-flows-atom-runs.md`: F2 (letting a version run), F5 (the process), F7 (`context`)
- `who-is-asking.md`: A27 (proof), A35 to A37 (secrets, sealing, the installation's key)
- `the-runs-that-wait.md`, `the-asks.md`: what a leg sends out
- `the-snapshot.md`: what a snapshot leaves out
