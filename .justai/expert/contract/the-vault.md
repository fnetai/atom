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
  Atom fails a leg that would send out a value it was given (an answer, a refusal's name, a
  wait's names, keep or tell, an ask), as a guard against a mistake, not a bound on the flow's
  code, which runs as Atom's account. Every read is said, by name and version, never by value.

queries:
  # Questions
  - "Where do I keep an API key for a flow in Atom?"
  - "How does a flow read a secret in Atom?"
  - "Does Atom have a vault for secrets?"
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
| **Bound where a version is let run.** | Letting a version run is already the administrator's act, with proof (F2): it is where they say which secret each of its names is. Atom gives a flow the secrets bound to its own names and no other; but a flow runs as Atom's account and can read the store and the file of the installation's key (A37, F5), so letting any version run trusts it with every secret in the vault. The binding says what Atom hands over, not what code can take. |
| **The administrators', first.** | A secret reaches code that runs as Atom's account (F5): who writes and binds one is who lets code run. Secrets of one person (a person's own key, used for them alone) are later (VT12). |
| **Every read said, never the value.** | Who used which key, and when, is what one asks after a leak; the value is what must never be said. |
| **A guard against a mistake, said as one.** | Atom looks for a value it gave in what a leg sends back through it (VT8), outside the process, so that a flow that echoes a key by mistake fails instead of handing it to the one who asked. It cannot stop code that means to send a key out, encoded, cut or over the network, and does not claim to. |

## The rules (designed, not built)

| Rule | |
| --- | --- |
| VT1 | **A secret is kept in the vault.** The seed makes a root `vault` (urn `vault`), a secret folder as `tokens` is (W14, A35): no request about atoms names it or what is below it, no list, subtree, search or snapshot shows it (ST8), and it is reached only by the vault's requests (VT3). A secret is an atom of the type `vault.secret` directly under `vault`, named by its name: `^[a-z][a-z0-9_.-]{0,63}$`, unique there (H2); its doc holds its `description` (plain text, at most 200 characters) and `kind` (VT12). Each version is an atom of its own under its secret (type `vault.version`, named by its number); what binds a secret is kept with the version that binds it (VT5), not in the secret's doc, so that no number of bindings or reads keeps a secret from being rotated (R13). |
| VT2 | **A value is sealed, and has versions.** A value is well-formed text (R13) of 1 to 65,536 bytes as UTF-8. Written, it is a new version, numbered from 1 and never numbered again within its secret, kept sealed as A36 seals what has to be read back: AES-256-GCM with a key that is the HMAC-SHA-256 of the installation's key and `atom vault\n`, bound to `atom:vault:v1\0<the secret's id>\0<the version's number>`, so that a sealed value copied to another secret or version does not open. The newest version is the current one. At most ten versions are kept; writing an eleventh removes the oldest that no binding names (VT5), and is refused (`409 vault.full`) where all ten are named. |
| VT3 | **The vault's requests are an administrator's, with proof.** `GET /api/v1/vault` lists the secrets, a page at a time (H14, H15): each its name, description, its versions (number, when made and by whom) and the versions of flows that bind it (VT5); never a value, sealed or not. `PUT /api/v1/vault/:name` with `{ value, description? }` writes a new version (making the secret where it is not there, `201`; else `200`), the answer naming the bindings that hold an older version, so that one who rotates a leaked key sees what still gets the old one; `DELETE /api/v1/vault/:name/versions/:n` removes one version, and `DELETE /api/v1/vault/:name` the secret. Each is asked of a member of the administrators, in a session with its guard (W11) and, for a write or a remove, the proof A27 asks in the same request; or of an administrator's token that names `vault.write` (a new permission of the seed; `vault.read` for the list), a token naming `vault.read` or `vault.write` naming no atoms (as C8 says of `changes.read`); refused to any other token, the guest and an app's token (`404` to who may not see the vault, as W3 answers, `403` to an administrator without proof). Nothing of a value is in a log, a failure or a change of the record (C2): a change says the secret and its version, never its value, and a change below `vault` is read (C8) by a token only where it names `vault.read` as well as `changes.read`. |
| VT4 | **No request answers a value.** No answer of the API, no snapshot, no record of changes and no log holds a secret's value or its sealed form; the list says that a version is there, never what it holds. A value leaves Atom only to a flow's process, as VT6 says, over the channel between Atom and its caller (F5). |
| VT5 | **A version is bound to a flow's names where it is let run.** `PUT /api/v1/registry/@scope/name/<version>/runs` (F2) gains `secrets`: an object of 1 to 64 names the version declares (`doc.secrets` of its mark, as Flownet writes them: `^[a-z][a-z0-9_]{0,63}$`; a name it does not declare is refused, `400 input.invalid` naming it, so that a typo never binds nothing), each to a secret's name, or to `{ secret, version }` to hold one version where rotation is not wanted. Saying `secrets` is an administrator's: a session of a member of the administrators with F2's proof, or an administrator's token that names `vault.write` as well as `flow.run` (A33); any other is refused as F2 refuses. Whether each secret named is there is asked after the proof, with the targets of `roles` and `direct` (F2's order), and refused `400 input.invalid` naming the name, so that nobody the `403` refuses learns what the vault holds. The bindings are kept under the secret folder `runs`, beside the version's roles (AS3), never in the mark (which G12 and G22 answer to whoever reads the version); a version answers its `runs.secrets` (G12) only to an administrator's session or to a token of one that names `vault.read`. Said with `runs: true`, it replaces what was bound; `runs: false` takes every binding of the version back. A secret bound is shown so in its list (VT3); removing a secret, or a version a binding holds, is refused while it is bound (`409 vault.bound`, saying the secret, not who binds it). |
| VT6 | **A leg reads a bound secret, and only its own.** `context.secret(name)` (F7) answers the value of the version the binding says (the current one, unless it holds one), asked of Atom by Atom's caller over its channel at the moment of the read; a name not bound, or whose version does not open (A45), answers `undefined`, as before (so that Flownet's `engine.secret` refuses it with its own sentence). Atom answers a read for the run it sent with that message's id, as it recorded it, never for a run, version or name the process says, and answers `undefined` for a run not on its way in that process; a binding is looked up by the name as an own key alone (`constructor` is a name a flow may declare). A process of a version that has secrets bound is that version's alone: F5's process is then of the archive, its file, the entry and the version, so that no other version's legs share its memory. A leg reads at most 64 times; a message of the caller that asks a name not of the declared form ends the process (F12). A value is never written by Atom, nor sent to a process unasked; Atom keeps in memory, for the life of a leg, the values it gave that leg (VT8). A run that waits reads again in each leg: a rotation between legs gives the later leg the new value. This is what Atom answers, not a bound on what the flow's code can read (A37). |
| VT7 | **Every read is said, never the value.** Each binding (VT5) keeps when it was last read and by which run's leg (its `id` and `leg`), written at most once a minute for a binding (a read in between is counted, not written); the list shows it (VT3). That write is a change of the record (C1), by Atom, naming the binding below the secret folder `runs`, never a value. |
| VT8 | **A value given does not go back out through Atom by mistake.** Atom keeps in its memory alone, for the life of a leg, the values it gave that leg, and looks for each, as it is, with its leading and trailing white space taken off, and as JSON writes it, outside the process, in what the leg sends: its answer (F9), a refused failure's `name` (F9), a wait's `for`, `keep` and `tell` (RN2) and an ask (AS1). Where one is found the leg has failed (`flow.failed`, F9), what it sent sent nowhere, and the one who asked is answered as any `flow.failed`, with nothing more; the secret's name is said only in what the administrators read (Atom's log of the failure). A value of fewer than 8 characters is not looked for (it would be found by chance in what is not it), and the vault's sheet says so. This is a guard against a mistake, not a bound: a value encoded, cut, or sent by the flow's own code over the network or to its process's channel is not found, and a flow that echoes what it is sent lets a sender learn whether a guess was the value. |
| VT9 | **The vault keeps nothing a person types by mistake.** A value is never echoed: the answer to a write is the secret's name and the new version's number. A failure of a write never holds what was sent. The shell, when it shows the vault (VT11), shows what the list shows, and asks a value in a field of several lines whose text is hidden until "Show" is pressed, with `autocomplete="off"`, `spellcheck="false"`, `autocorrect="off"` and `autocapitalize="off"`, never of `type="password"` (which takes line breaks out of a key, and which a password manager fills with the sign-in's password or offers to keep), apart from the proof's field; it is emptied when its sheet closes and is not kept by UX5. |
| VT10 | **What a snapshot leaves out, a restore says.** A snapshot (ST8) leaves the vault out, and the bindings with it (they lie under `runs`, VT5), as it does the other secret folders: a store restored from one has no secrets and no bindings, and a version let run reads each of its names as not bound (VT6) until it is bound again. This is said where a snapshot is made. |
| VT11 | **The shell shows the vault to the administrators.** Under System, a place "Vault" for who may list it: its secrets in a list (name, description, current version, when it was last read), a secret's inspector (its versions, its bindings, the reads), "New secret", "New version" (a sheet with the value's field, VT9, and the proof A27 asks) and "Delete", as the shell changes atoms (`the-shell-changes-atoms.md`, MK3 to MK13). Where the shell lets a version run, it lists each name the version declares (`doc.secrets`), with the line the Flownet CLI writes for it (`doc.secretsSaid[name]`, at most 200 characters, shown as MK13 shows a name: isolated, its control and direction characters as signs; a version without it shows the names alone), and the secret bound to it. Neither the Vault nor Activity (`the-activity.md`) ever shows a value; Activity shows no secret's name, and the reads VT7 keeps are not Activity's items. |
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
| A35, A36, A37, W14 (`who-is-asking.md`, `the-api.md`) | `vault` joins the secret folders; values are sealed with the installation's key for the vault alone, bound to the secret and the version; A37 says that a flow let run can read the installation's key, so that the vault is no bound against it |
| A45 (`who-is-asking.md`) | with a replaced key, the versions of every secret count as gone, and a secret whose version does not open answers `undefined` (VT6); `SEALED_IN` (`key.ts`) gains `vault` |
| The other lists of secret folders | live updates (`watch/match.ts`, LV), search and the kernel's `unindexed` (`start.ts`), triggers by a change (`triggers/follow.ts`) and W17's `KEPT` (`changes.ts`) each gain `vault` |
| F5, F12 (`the-flows-atom-runs.md`), when VT6 is built | a process of a version with secrets bound is of that version alone; a caller's malformed read ends its process |
| G12, G22 (`the-registry.md`), when VT5 is built | a version's `runs.secrets` is answered only to an administrator or a token naming `vault.read`; the mark never holds a binding |
| F2, F7 (`the-flows-atom-runs.md`), when VT5 and VT6 are built | F2's `runs` gains `secrets`; F7's `context.secret` answers a bound secret's value instead of nothing |
| F9, RN2, AS1, when VT8 is built | a leg that would send a value it was given fails as any `flow.failed`, the secret's name in Atom's log alone |
| C1, C2, C8 (`the-record-of-changes.md`) | a write is a change that names the secret and its version; a read's record (VT7) is a change by Atom naming the binding; a token reads changes below `vault` only naming `vault.read` too |
| ST8 (`the-snapshot.md`) | the vault is left out, as the other secret folders |
| P17, P18, the seed | the root `vault`, the permissions `vault.read` and `vault.write`, the types `vault.secret` and `vault.version` |
| Flownet's `secrets:` (fnetai/cli) | its declared names (`doc.secrets`) are what VT5 binds, and its one-line descriptions (`doc.secretsSaid`, from 1.51.0) what VT11 shows beside them; its `engine.secret` asks `context.secret` alone in Atom, and refuses a name answered `undefined` |
| `the-activity.md` (AC1 to AC12) | Activity shows no secret's name or value; VT7's reads are not its items |

## Where it is to be tested

`src/server/vault.test.ts`: VT1: the folder reached by no request about atoms, no list or search;
names refused and taken; VT2: a value sealed (not in the store as text), opened only for its
secret and version (a sealed value copied to another fails), ten versions, the eleventh dropping
the oldest unbound and refused where all are bound; VT3: each request as an administrator with
proof and without (`403`), as another user (`404`), with a token naming `vault.write`, another
token, the guest and an app's token; nothing of a value in an answer, a log line or a change;
a token naming `changes.read` alone not reading the vault's changes; VT4: a snapshot and the
record without values; VT5: `runs` with `secrets` (a name the version does not declare `400`, a
missing secret `400` only after the proof, a non-administrator `403` with no word of the vault,
a token without `vault.write` refused, a held version), replaced, taken back, the bindings not in
the mark and answered by G12 to an administrator alone; a bound secret and version refused
removal (`409 vault.bound`); VT6: a flow reading its bound secret, a name not bound `undefined`,
`constructor` not found on the prototype, two versions with one archive in two processes, a read
for another run's id `undefined`, a 65th read failing, a rotation between two legs of a run that
waits; VT7: the last read kept, written once a minute; VT8: an answer, a refusal's name, a wait's
`for`, a keep, a tell and an ask holding a value given (as it is, trimmed, and JSON-escaped, a
PEM key among them) failing as `flow.failed` with nothing more, the name in the log, a value of 7
characters not looked for; VT9: a write's answer without the value, a rotation's answer naming
the bindings on an older version; VT10: a restore with no secrets and no bindings. `shell-vault.test.ts` for VT11, with `atom-design-director`.

## Related

- `the-flows-atom-runs.md`: F2 (letting a version run), F5 (the process), F7 (`context`)
- `who-is-asking.md`: A27 (proof), A35 to A37 (secrets, sealing, the installation's key)
- `the-runs-that-wait.md`, `the-asks.md`: what a leg sends out
- `the-snapshot.md`: what a snapshot leaves out
