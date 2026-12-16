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
  environment and no file of keys near its process. Rules VT1 to VT13 built (Vault server,
  store format 7, and Vault in the shell). A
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
  - "Can one flow read another flow's secret?"
  - "Which flow read a secret, and when?"
  - "Why can't I delete a secret?"
  - "What happens to the secrets when the key of the installation is replaced?"
  - "Where is Vault in the shell?"
  - "/vault"

  # Noun/keyword phrases
  - "vault"
  - "secrets"
  - "context.secret"
  - "engine.secret"
  - "rules VT1 to VT13"
  - "PUT /api/v1/vault/:name"
  - "vault.bound"
  - "vault.write"
  - "vault.read"
  - "vault.full"
  - "GET /api/v1/vault"
  - "DELETE /api/v1/vault/:name"
  - "doc.secrets"
  - "doc.secretsSaid"
  - "run.secret"
  - "sealed with the installation key"

  # Imperative/task forms
  - "Give a flow an API key"
  - "Bind a flow's secret to the vault"
  - "Rotate a secret"

  # Symptoms
  - "The secret is declared, and the host gave none when it was asked (context.secret)"
  - "In an Atom, secrets come from the Atom"
  - "flow.failed with a secret in the answer"
---

# The vault

A flow that calls a service needs a key, and before the vault Atom gave it none: `context.secret`
answered nothing (F7 in `the-flows-atom-runs.md`), and a flow's process gets none of Atom's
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

## The rules (VT1 to VT13, built)

| Rule | |
| --- | --- |
| VT1 | **A secret is kept in the vault.** The seed makes a secret folder `vault` under `system`, as `runs` is (urn `vault`, of the type `vault`, a type of its own as `runs` has, RN19; W14, A35): no request about atoms names it or what is below it, no list, subtree, search or snapshot shows it (A35, ST8), and it is reached only by the vault's requests (VT3). A secret is an atom of the type `vault.secret` directly under `vault`, named by its name: `^[a-z][a-z0-9_.-]{0,63}$`, unique there (H2); its doc holds its `description` (plain text, at most 200 characters) and `kind` (VT12). Each version is an atom of its own under its secret (type `vault.version`, named by its number); what binds a secret is kept with the version that binds it (VT5), not in the secret's doc, so that no number of bindings or reads keeps a secret from being rotated (R13). |
| VT2 | **A value is sealed, and has versions.** A value is well-formed text (R13) of 1 to 32,768 bytes as UTF-8 (a value whose JSON, with the proof, is more than W9's 64 KiB for a body not about an atom is `413 request.too_large`, as any body). Written, it is a new version, numbered from 1 and never numbered again within its secret (the secret's doc keeps the next number, written in the version's transaction), kept sealed as A36 seals what has to be read back: AES-256-GCM with a key that is the HMAC-SHA-256 of the installation's key and `atom vault\n`, bound to `atom:vault:v1\0<the secret's id>\0<the version's number>`, so that a sealed value copied to another secret or version does not open. The newest version is the current one. At most ten versions are kept; writing an eleventh removes, in the transaction of that write, the oldest that no binding holds (VT5), and is refused (`409 vault.full`) where all ten are held. With a replaced key of the installation (A45) every version counts as gone, counted in the start's log, and reads as not bound (VT6). |
| VT3 | **The vault's requests are an administrator's, with proof.** `GET /api/v1/vault` lists the secrets, a page at a time (H14, H15): each its name, description, its versions (number, when made and by whom) and the versions of flows that bind it (VT5); never a value, sealed or not. `PUT /api/v1/vault/:name` with `{ value, description? }` writes a new version (making the secret where it is not there, `201`; else `200`), the answer naming the bindings that hold an older version, so that one who rotates a leaked key sees what still gets the old one; `DELETE /api/v1/vault/:name/versions/:n` removes one version, and `DELETE /api/v1/vault/:name` the secret. Each is asked of a member of the administrators, in a session with its guard (W11) and, for a write or a remove, the proof A27 asks in the same request; or of an administrator's token that names `vault.write` (a new permission of the seed; `vault.read` for the list), a token naming `vault.read` or `vault.write` naming no atoms (as C8 says of `changes.read`); refused to any other token, the guest and an app's token. Who asks is asked first, before the name is read: anyone who is not an administrator, and an administrator's token naming neither `vault.write` nor (for the list) `vault.read`, is `403 permission.denied` naming the permission (as C8 answers), so that no name is learned by a refusal; an administrator's session without the proof is `401 sign_in.again` (`429 sign_in.too_many` after too many, A27). A secret's `kind` (`"text"`, VT12) is in the list. Removing the current version while a binding follows the current one (holds no version, VT5) is refused (`409 vault.bound`), so that no removal rolls a binding back unsaid; removing a secret's only version removes the secret, and is refused as the secret's removal is while it is bound. Nothing of a value is in a log, a failure or a change of the record (C2): a change says the secret and its version, never its value; a change at or below `vault`, as of every secret folder, is left out of C8's answer. |
| VT4 | **No request answers a value.** No answer of the API, no snapshot, no record of changes and no log holds a secret's value or its sealed form; the list says that a version is there, never what it holds. A value leaves Atom only to a flow's process, as VT6 says, over the channel between Atom and its caller (F5). |
| VT5 | **A version is bound to a flow's names where it is let run.** `PUT /api/v1/registry/@scope/name/<version>/runs` (F2) gains `secrets`: an object of 0 to 64 names the version declares (`{}` takes every binding back) (`doc.secrets` of the version, as Flownet writes them: `^[a-z][a-z0-9_]{0,63}$`; a name it does not declare is refused, `400 input.invalid` naming it, so that a typo never binds nothing), each to a secret's name, or to `{ secret, version }` to hold one version where rotation is not wanted. Saying `secrets` is an administrator's: a session of a member of the administrators with F2's proof, or an administrator's token that names `vault.write` as well as `flow.run` (A33; such a token names no atoms, VT3); any other is refused as F2 refuses. Whether each secret named, and each version held, is there is asked after the proof, with the targets of `roles` and `direct` (F2's and AS3's order), and asked again in the transaction that writes the binding; one not there is `400 input.invalid` naming the name, so that nobody the `403` refuses learns what the vault holds. VT2's removal of the oldest and VT3's `409 vault.bound` are asked in the transaction of their own write. The bindings are kept as `run.secrets` under the version's `run.entry` in the secret folder `runs`, beside its roles (AS3), each binding an atom of its own (with its reads, VT7), never in the mark (which G12 and G22 answer to whoever reads the version); a version answers its `runs.secrets` (G12) only to an administrator's session or to a token of one that names `vault.read`. Said with `runs: true`, it replaces what was bound; `runs: true` without `secrets` leaves the bindings as they are, so that only who may say `secrets` replaces or empties them (and F2's "said again as it is" counts `secrets` among what is said); `runs: false` takes every binding of the version back. A binding is read only in a run of its version, which F4 lets run; withdrawing the version (G15) or removing its entry takes its bindings back in the same transaction, and `folders(runs)` sweeps any left as it sweeps `run.entry` (AS3), so that no stale binding holds a secret. A binding holds its secret and version (VT2, VT3) for as long as it is there: until `runs: false` or `{}`, the version withdrawn (G15), or its entry removed; a version taken back (yanked) or one whose maker is no administrator any more still holds them. A binding names its secret by its id: a secret removed and made again is not bound by it, and a binding whose secret or held version is not there reads as not bound (VT6). Each binding is an atom of the type `run.secret`, named by the name the version declares (`doc.secrets`), below the version's `run.secrets` (of the type `run.secrets`, named `secrets:<version>` under the `run.entry` named for the entry, so it does not collide under H2 with AS3's `run.roles` atom named `<version>` in the same `run.entry`, T6). A secret bound is shown so in its list (VT3); removing a secret, or a version a binding holds, is refused while it is bound (`409 vault.bound`, saying the secret, not who binds it). |
| VT6 | **A leg reads a bound secret, and only its own.** `context.secret(name)` (F7) answers the value of the version the binding says (the current one, unless it holds one), asked of Atom by Atom's caller over its channel at the moment of the read; a name not bound, or whose version does not open (A45), answers `undefined`, as before (so that Flownet's `engine.secret` refuses it with its own sentence). Atom answers a read for the run it sent with that message's id, as it recorded it, never for a run, version or name the process says, and answers `undefined` for a run not on its way in that process; a binding is looked up by the name as an own key alone (`constructor` is a name a flow may declare). A process of a version that has secrets bound is that version's alone: F5's process is then of the archive, its file, the entry and the version, so that no other version's legs share its memory; a read is answered only in a process that is of the run's version alone, `undefined` in any other, and when a version is given secrets, the process it shared is ended at the next look (F6). A read is a message of the caller to Atom (`kind: "secret"`, the run's message id and a name of Flownet's form); a malformed one ends the process (F12), and a leg reads at most 64 times (its 65th read fails the leg, `flow.failed`). A value is never written by Atom, nor sent to a process unasked; Atom keeps in memory, for the life of a leg, the values it gave that leg (VT8). A run that waits reads again in each leg: a rotation between legs gives the later leg the new value. This is what Atom answers, not a bound on what the flow's code can read (A37). |
| VT7 | **Every read is said, never the value.** Each binding (VT5) keeps when it was last read and by which run's leg (its `id` and `leg`): the read that is written, at most once a minute for a binding, the minute asked of the time stored, as A30 asks it, so that it holds across several Atoms on one store. The write is in a transaction that reads what it changes there (or with the revision it read, R12); one that fails or finds the store busy is dropped and neither fails nor delays the read. It is a change of the binding's atom by nobody (C3, Atom's own write), left out of C8's answer as every change below a secret folder is; its number is seen to be missing. The list shows it (VT3). |
| VT8 | **A value given does not go back out through Atom by mistake.** Atom keeps in its memory alone, for the life of a leg, the values it gave that leg, and looks for each form of it, as it is and with its leading and trailing white space taken off, each also as JSON writes it, outside the process, when it receives what the leg sends, at the leg's end: its answer (F9), a refused failure's `name` (F9), a wait's `for`, `keep` and `tell` (RN2) and an ask (AS1). Where one is found the leg has failed (`flow.failed`, F9), what it sent sent nowhere, and the one who asked is answered as any `flow.failed`, with nothing more; the secret's name is said only in what the administrators read (Atom's log of the failure). What Atom keeps for this is bounded: at most 64 values of 32 KiB for a leg (2 MiB), each looked for in four forms in what a leg may send (F9, RN2), for at most sixteen legs of a process (F11). A value of fewer than 8 characters is not looked for (it would be found by chance in what is not it), and the vault's sheet says so. This is a guard against a mistake, not a bound: a value encoded, cut, or sent by the flow's own code over the network or to its process's channel is not found, and a flow that echoes what it is sent lets a sender learn whether a guess was the value. |
| VT9 | **The vault keeps nothing a person types by mistake.** A value is never echoed: the answer to a write is the secret's name and the new version's number. A failure of a write never holds what was sent. The shell, when it shows the vault (VT11), shows what the list shows, and asks a value in a field of several lines whose text is hidden until "Show" is pressed, with `autocomplete="off"`, `spellcheck="false"`, `autocorrect="off"` and `autocapitalize="off"`, never of `type="password"` (which takes line breaks out of a key, and which a password manager fills with the sign-in's password or offers to keep), apart from the proof's field; it is emptied when its sheet closes and is not kept by UX5. |
| VT10 | **What a snapshot leaves out, a restore says.** A snapshot of all atoms (ST8) leaves the vault out, as A35 leaves out `sign-in`, `sessions`, `tokens` and `idps`, and `runs` with it, where the bindings lie (VT5); A35 gains both: a store restored from one has no secrets and no bindings, and a version let run reads each of its names as not bound (VT6) until it is bound again. This is said where a snapshot is made. |
| VT11 | **The shell shows the vault to the administrators.** Under System, a place "Vault" for who may list it: its secrets in a list (name, description, current version, when it was last read), a secret's inspector (its versions, its bindings, the reads), "New secret", "New version" (a sheet with the value's field, VT9, and the proof A27 asks) and "Delete", as the shell changes atoms (`the-shell-changes-atoms.md`, MK3 to MK13). Where the shell lets a version run, it lists each name the version declares (`doc.secrets`), with the line the Flownet CLI writes for it (`doc.secretsSaid[name]`, at most 200 characters, shown as MK13 shows a name: isolated, its control and direction characters as signs; a version without it shows the names alone; the publisher's words, never drawn as a suggestion of which secret to pick), and the secret bound to it. Neither the Vault nor Activity (`the-activity.md`, AC1 to AC12) ever shows a value; Activity shows no secret's name, and the reads VT7 keeps are not Activity's items. |
| VT12 | **What a secret may be later is left room for.** The doc keeps `kind`, `"text"` now, and the list answers it (VT3), so that a structured secret (an OAuth grant from which a token is made for each use) can come; a binding names a secret, not a value, so that a secret of one person (`context.secret(name, { for: "by" })`, read only where a person answered the leg, AS9) can come without a second table. |
| VT13 | **The seed, the failures, and a store started before this.** The seed has the secret folder `vault` under `system`, as `runs` is (of the type `vault`), the types `vault.secret`, `vault.version`, `run.secrets` and `run.secret` (Atom's own, T11) and the permissions `vault.read` and `vault.write`; `vault` joins the folders of the seed W17 keeps. The failures are `409 vault.full` and `409 vault.bound`, in `failures.md` and in `ErrorCode` (`contract/model.ts`). The kernel of the vault is format 7 (ST4, ST5): every store an Atom of it opens is brought to format 7, with ST6's copy, so that an older Atom refuses it (`store.too_new`) or stops (ST12) instead of serving `vault` as plain atoms or rebuilding the index of names without it. At that first open the index of names is built again without `vault` (SC12), in one transaction, holding other Atoms for its time. A store started before the seed had the vault (revision 12) gains `vault`, its types, `vault.read`/`vault.write`, and the updated `run.entry` config at the next start of an Atom whose seed has them (`the-seed-upgrades.md`, SU5, SU9); only where `vault` or its permissions are absent do the vault's requests answer `500 store.failed` (as AS3's), `secrets` in `runs` fail, `context.secret` answer `undefined`, and tokens naming `vault.*` fail `400 permission.unknown`. |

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
| A35, A36, A37, W14 (`who-is-asking.md`, `the-api.md`) | `vault` joins the secret folders, and A35's snapshot leaves out `vault` and `runs`; values are sealed with the installation's key for the vault alone, bound to the secret and the version; A37 says that a flow let run can read the installation's key, so that the vault is no bound against it |
| A45 (`who-is-asking.md`) | with a replaced key, the versions of every secret count as gone, and a secret whose version does not open answers `undefined` (VT6); `SEALED_IN` (`key.ts`) gains `vault` |
| The lists of secret folders | `SECRET_FOLDERS` (`atoms.ts`), which the requests about atoms (W14), live updates (`watch/match.ts`, LV5), search (`search/find.ts`) and the index of names (`unindexed`, `start.ts`), triggers by a change (`triggers/follow.ts`) and C8's answer (`record/read.ts`) all read, and W17's `KEPT` (`changes.ts`), each gain `vault` |
| G12, G15, G22 (`the-registry.md`) | a version's `runs.secrets` is answered only to an administrator or a token naming `vault.read`; the mark never holds a binding; withdrawing a version takes its bindings back |
| F2, F7 (`the-flows-atom-runs.md`) | F2's `runs` gains `secrets`; F7's `context.secret` answers a bound secret's value instead of nothing |
| RN2, AS1 | a wait's names, keep and tell, and an ask are looked at for a value given |
| C1, C2, C3, C8 (`the-record-of-changes.md`) | a write is a change that names the secret and its version, never the value; a read's record (VT7) is a change of the binding by nobody; changes at or below `vault` are left out of C8's answer as every secret folder's |
| A35, ST8 (`who-is-asking.md`, `the-store-and-its-upgrades.md`) | the vault is left out, as the other secret folders |
| `permissions.md` (the seed's permissions), T11, W17 (`the-api.md`) | the permissions `vault.read` and `vault.write`; the types `vault`, `vault.secret`, `vault.version`, `run.secrets` and `run.secret` Atom's own; `vault` among the seed's folders kept |
| A27, A33, A51 (`who-is-asking.md`) | the vault's writes and removes carry the proof; a token naming `vault.read` or `vault.write` names no atoms and is an administrator's; the administrators reach everything but A35's secret folders, the vault among them |
| W9 and the requests (`the-api.md`) | the vault's four requests and `secrets` on `PUT .../runs` in its tables; a value within the 64 KiB of a body not about an atom |
| LV5 (`the-live-updates.md`) | `vault` among the secret folders it names |
| F2, F4, F5, F9, F12, F14 (`the-flows-atom-runs.md`) | F2 says `secrets` again as it is, and leaving it out keeps the bindings, where leaving out AS3's `roles` clears them; a binding is read only where F4 lets its version run, and holds its secret until it is taken back (VT5); a process of a version with secrets bound is of that version alone (F5); a read is a caller's message, bounded, a malformed one ending the process (F12); a leg that sends a value fails as any `flow.failed` (F9), with nothing more in its answer, and the name in Atom's log as Atom's own failure, not the flow's (F14) |
| `failures.md`, `ErrorCode` (`contract/model.ts`) | `409 vault.full`, `409 vault.bound` (VT13); `flow.failed`'s row says that a leg failed by VT8 is logged as Atom's own failure, with the secret's name |
| ST4, ST5, ST12, A52, SU9 (`the-store-and-its-upgrades.md`, `who-is-asking.md`, `the-seed-upgrades.md`) | format 7, its upgrade the index of names built again; a store started before revision 12 gains `vault`, its types, permissions, and `run.entry` config on upgrade (SU5, SU9) |
| Flownet's `secrets:` (fnetai/cli) | its declared names (`doc.secrets`) are what VT5 binds, and its one-line descriptions (`doc.secretsSaid`, fnetai/cli#220, not yet released) what VT11 shows beside them; its `engine.secret` asks `context.secret` alone in Atom, and refuses a name answered `undefined` |
| `the-activity.md` (AC1 to AC12) | Activity shows no secret's name or value; VT7's reads are not its items |

## Where it is tested

`src/server/vault.test.ts` (built, VT1 to VT10, VT12, VT13):

- VT1: the folder reached by no request about atoms, no list or search; names refused and
  taken; a description of 201 characters refused.
- VT2: a value of 0 and of 32,769 bytes refused, of 32,768 taken, 32,768 bytes of `"` `413`; a value sealed (not in the
  store as text), opened only for its secret and version (a sealed value copied to another
  fails); ten versions, the eleventh dropping the oldest unheld and refused where all are held;
  a replaced key (A45) reading every version as not bound.
- VT3: each request as an administrator with proof (`201` making, `200` after) and without
  (`401 sign_in.again`), as another user and the guest (`403` naming the permission, before the
  name is read), with a token naming `vault.write`, one naming neither, an app's token; nothing
  of a value in an answer, a log line or a change; no change below `vault` in C8's answer; the
  current version refused removal while a binding follows it; the only version's removal
  removing the secret; `kind` in the list (VT12).
- VT4: the record without values; a snapshot without them when ST8 is built.
- VT5: `runs` with `secrets`: 65 names and a name not of Flownet's form `400`; a name the
  version does not declare `400`; a missing secret or held version `400` only after the proof;
  a non-administrator `403` with no word of the vault; a token without `vault.write` refused;
  `runs: true` without `secrets` keeping the bindings; `{}` taking them back; replaced, taken
  back; coexistence of `run.secrets` (`secrets:<version>`) with AS3's `run.roles` (`<version>`)
  under the same `run.entry` (H2); a version yanked, its secret's removal refused, un-yanked and read; a secret removed and
  made again under its name not bound; withdrawn with
  the version; the bindings not in the mark and answered by G12 to an administrator alone; a
  bound secret and version refused removal (`409 vault.bound`).
- VT6: a flow reading its bound secret; a name not bound `undefined`; `constructor` not found
  on the prototype; two versions with one archive in two processes; a version given secrets
  while it shares a process, its leg's read `undefined` and the process ended at the next look;
  a read for another run's id `undefined`; a malformed read ending the process; a 65th read
  failing; a rotation between two legs of a run that waits.
- VT7: the last read kept, written once a minute by the time stored, with two Atoms on one
  store; a write that finds the store busy dropped without failing the read.
- VT8: an answer, a refusal's name, a wait's `for`, a keep, a tell and an ask holding a value
  given (as it is, trimmed, JSON-escaped, and a PEM key with a trailing line break trimmed and
  put in JSON) failing as `flow.failed` with nothing more, the name in the log; a value of 7
  characters not looked for.
- VT9: a write's answer without the value; a failed write's answer holding nothing sent; a
  rotation's answer naming the bindings on an older version.
- VT10: when ST8 is built, a restore with no secrets and no bindings; the sentence where a
  snapshot is made.
- VT13: a store started before the seed had the vault; a store of format 6 brought to 7 with its
  copy and its index of names built again; an older Atom refusing the store.

`src/server/shell-vault.test.ts` (built, VT9 and VT11): Vault under System for administrators and restricted view for non-administrators; multiline masked-until-"Show" value field (never `type="password"`, `autocomplete="off"`, `spellcheck="false"`, `autocorrect="off"`, `autocapitalize="off"`, emptied on close and not kept in UX5); VT8 <8-character note; secret inspector (versions, bindings, reads, rotation `holding_older` notice, remove version, delete secret with `focus="cancel"` and `vault.bound` refusal); registry version `Flow runs` section & sheet with `doc.secrets`, MK13-isolated `doc.secretsSaid`, `PickerField` binding/pinning (zero `<select>`), A27 proof, Activity silence, and phone/desktop layout checks.

## Related

- `the-flows-atom-runs.md`: F2 (letting a version run), F5 (the process), F7 (`context`)
- `who-is-asking.md`: A27 (proof), A35 to A37 (secrets, sealing, the installation's key)
- `the-runs-that-wait.md`, `the-asks.md`: what a leg sends out
- `who-is-asking.md` (A35) and `the-store-and-its-upgrades.md` (ST8): what a snapshot leaves out
