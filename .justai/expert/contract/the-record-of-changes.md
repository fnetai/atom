---
tags:
  - atom
  - contract
  - changes
  - store
  - orchestration

summary: |
  The first of the three parts of step 6, built: the store keeps what changed. Every
  operation that makes, changes, moves or removes an atom writes one change into a record,
  in the transaction that does it: which atom, what happened to it, where it lies, who
  asked, and a number that orders the changes of a store. A change does not say what the
  atom holds. The record keeps the last hundred thousand changes and forgets the ones
  before; who reads it says the number it read last, and is told when it missed some. It is
  for who follows a store (the triggers by a change and the runs that wait of every
  Atom on it), and an administrator reads it over HTTP. It is no
  history of an atom and no audit: whoever may write can make it forget. Rules C1 to C9.

queries:
  # Questions
  - "Does Atom keep a record of what changed?"
  - "Who changed this atom?"
  - "Who deleted an atom in Atom?"
  - "How do I see what was removed from Atom?"
  - "How does one Atom hear of what another wrote to the same store?"
  - "Is there a change feed in Atom?"
  - "Is there an audit log in Atom?"
  - "How long does Atom keep the record of changes?"
  - "Does a change say what the doc was before?"
  - "What does missed: true mean?"
  - "Why is by null in a change?"
  - "Why does a change say for?"
  - "Which agent made this change?"
  - "Which token made this change?"
  - "Can I subscribe to changes of Atom?"
  - "Does Atom send changes over a WebSocket or server-sent events?"
  - "What are read and last in the answer of /api/v1/changes?"
  - "Is the record of changes built?"
  - "How do I try the record of changes on my machine?"
  - "How does a request say who its writes are by?"
  - "What is format 3 of the store?"
  - "Does removing a folder write a change for every atom in it?"
  - "Can I undo a change in Atom?"
  - "Who may read the record of changes?"
  - "Can a user wipe the record of changes?"

  # Noun/keyword phrases
  - "record of changes"
  - "change feed"
  - "change log"
  - "audit log"
  - "event log"
  - "GET /api/v1/changes"
  - "changes.read"
  - "created updated moved removed"
  - "kernel.changes"
  - "kernel.transaction by"
  - "writingAs"
  - "src/server/record"
  - "CHANGES_KEPT"

  # Imperative/task forms
  - "Follow what changes in an Atom"
  - "List the last changes of a store"
  - "Find out who removed an atom"

  # Symptoms
  - "the change I look for is not in the record any more"
  - "my reader of changes was told it missed some"
  - "403 permission.denied on /api/v1/changes"
  - "a change I made is missing from /api/v1/changes"
  - "the record of changes is empty after the store was upgraded"
  - "permission.unknown changes.read"
  - "an empty page of changes though last is ahead"
---

# The record of changes

Built: the kernel writes the record and reads it (`src/kernel/`), the server says who its
writes are by and answers the one request (`src/server/record/`). How to try it on this
machine is in `how-do-i-start-atom.md` ("Trying the record of changes").

An atom says what it is: who made it, who changed it last, how many times it was changed
(R10, R12 in `the-record.md`). The atoms alone say nothing of what happened, in what order:
an atom that is removed leaves nothing behind among them, and another Atom on the same
store would hear of no change at all. The record says it. Step 6
(`where-is-atom-today.md`) needs that in each of its three parts:

| Part | |
| --- | --- |
| The record of changes | this document: built |
| A flow run by a change | a trigger that fires when atoms of a place change; it reads the record. Built: `the-triggers-by-a-change.md`, TR15 to TR24 |
| A run that waits | a run of a flow kept as an atom, which waits for a message or a time and goes on after a restart; Atoms hear of each other's runs by the record. Built: `the-runs-that-wait.md`, RN1 to RN19 |

```text
number  kind     atom, where it lies after        by      says more
    41  created  orders/1042 (an order)           a user
    42  updated  orders/1042                      a user
    43  moved    archive/2025/1042                a user  from: orders
    44  removed  archive/2025 (a folder)          a user  atoms: 318
```

Shown by names, to be read here: a change says ids (C2), `by` the id of a user, a place the
ids from the root down.

The words: a **change** is what the record says of one operation of the kernel that held:
an atom was made, changed, moved or removed. The **record** is the changes a store keeps. A
change's **number** is its place in the record. A **reader** is whoever asks for the
changes after a number: another part of Atom, or an administrator over HTTP. **Atom's own
writes** are those no user asked for: the load of the seed or of another snapshot; what Atom
keeps of a trigger's firing; what it writes while it finds who asks (when a session or a
token was last used, A30, and that one ended whose user is switched off); and what it puts
in order when it starts. The record is not
`src/server/changes.ts`, which holds the requests that change atoms, nor an `AtomChange`,
which is what an update is given.

## What is decided, and why

| | Why |
| --- | --- |
| **The store keeps the record, and the kernel writes it.** | Whatever changes an atom goes through the kernel: a request, Atom's own writes, a load of the seed. Written there, in the transaction of the change, no change can be left out and none is told that did not hold. And the store is the one thing several Atoms share (`the-store-and-its-upgrades.md`): what one wrote, the others read there. |
| **A change says what happened to an atom, not what the atom holds.** | A record with the docs in it is a second copy of everything, the secrets of signing in among it, kept where no permission is asked atom by atom. What an atom holds is asked of the atom, by who may read it; its count of changes (R12) says whether it is still as that change left it. |
| **One operation is one change.** | Removing a folder of a million atoms is one change, which says how many went; the grant lists that go with them (P9) are part of it, and no changes of their own. Moving it is one. The schema of the earlier Atom (`atom-db`) had a history table for eleven days of its git history: before each update of a row a trigger of the database copied the row, its doc included, without who made the change; making and removing wrote nothing; and as a move writes the path of every atom below anew, one move wrote a row for each of them. |
| **The order is a number of the store, not a time.** | As an atom counts its changes and reads no clock for it (R12). Several Atoms have several clocks; the store gives one order, the one in which the changes held. |
| **The record forgets, and anyone who may write can make it.** | It is for who follows a store: the other Atoms on it, a flow that is run by a change (the triggers by a change follow it, and in the same following the runs that wait of every Atom). They are to read within a second, and each time to the end. A record that kept everything grows without end on a store that Atom itself writes to all day, and is one more thing an installation has to look after. So it keeps the last hundred thousand. Nothing limits how much a user writes into what is its own: one user changing one atom of its directory again and again wrote 1,800 changes a second into a store in a file on the machine this was designed on (tried on 2026-12-13, without the record), which is the whole record in under a minute. So nothing that has to last is built on what the record remembers: a reader that fell behind is told so, and given nothing in place of what it missed. |
| **Only the administrators read it.** | A change tells of an atom that may be gone, of which no permission can be asked any more. So it is not answered atom by atom to who may read each: it is answered to who may read everything. |

## The rules

Decided for the new Atom; the earlier one keeps no record (`the-contract-of-atom.md`: the
kind new).

| Rule | |
| --- | --- |
| C1 | **Every operation that changes an atom writes one change, and nothing else does.** An operation of the kernel that makes, changes, moves or removes an atom writes its change in the same transaction: where the operation holds, its change is there, and where it fails, or the transaction it is part of is undone, none is. That holds of whatever writes: a request, Atom's own writes, the load of the seed, each operation of it (an atom of the seed that names another is made, and then changed). A change that leaves the atom as it was (the same doc written again, a move to the parent it has) is a change: the atom counts it (R12), and so does the record. `changes` (C7) writes nothing. What a store keeps beside its atoms (ST2: its key of the marks, the fingerprint of the key of the installation) is no atom, and writing it is no change. Internal derived or backfilled columns written by the kernel without altering `doc`, `config`, `urn`, `name`, `type`, `parent_id`, or `revision` (`atom.sort_key`, `ST19`; one-time `atom.text_by`/`atom.text_via` backfill, `GR1`/`GR3`) write no change. |
| C2 | **A change says which atom, what happened, where, and who.** `number` (C5); `kind`: `created`, `updated`, `moved` or `removed`; and of the atom as the change left it (as it last was, of one that was removed): `id`, `parent_id`, `path` (the ids from the root down to it), `name`, `type`, `revision` (R12; of a `removed`, the last it had); `at`, a time written as an atom's `created_at` and `updated_at` are: of a `created`, an `updated` and a `moved` the atom's `updated_at` as the change left it, of a `removed` the time it went, by the clock of the Atom that removed it, and after the atom's last `updated_at` as any change of it is (R10: a millisecond after it where the clock has not passed it); and `by`. A `moved` says `from`: the `parent_id` and the `path` it had before, which are those it has where it was moved to the parent it had. An `updated` that left the atom with another name or another type says `was`: the `name` and the `type` it had before; any other `updated` says no `was`. A `removed` says `atoms`: how many atoms went, itself and everything below it (H12: what `remove` answers; what went with them under `rbac`, C4, is not counted); a bulk `created` from Undo, Restore, or Copy likewise writes one `created` change for the restored or copied root with `atoms`: how many atoms came back or were copied (grant lists created under `rbac` beside them are not counted and write no changes of their own). A change says nothing of the doc, the config or the urn, before or after. Of a change an agent made (AG12 in `the-agents.md`), `by` is the agent's id and the change says `for`: the user it acted for, its owner; one made by a held call says `allowed_by` too, the user who allowed it. A change no agent made says neither: those are the only fields a change has beside the ones above. |
| C3 | **`by` is who asked: a user, or an agent acting for one.** Every operation takes the user it is by: `remove` too, which took none before (`remove(id, by?)` in the `Model`); and a transaction of the kernel can say it once, for the operations in it that say none (one in it cannot say that it is by nobody). A request writes what it writes for what was asked in the name of the one who asks (A1): the user of its session or of its token, or the guest. That holds of what it changes of atoms and of the registry, a grant or a mark it removes and what it keeps of an archive among it, and of signing in: a password, a token, a passkey, a second step, a provider, the settings, a session or a token that it ends. A link to a provider says the user who asked for it in a session, though it is written when the provider sends the browser back, in a request that reads no session (W10). Where a user is made by setting up or by a provider, the atoms made for it (A3, A48: its membership of `authenticated`, its directory, the list and the grants of it) say that user. `null` is for what no user asked for: Atom's own writes; and, but for those two, what the requests of setting up and of signing in write, which nobody who is signed in asks: at setting up the user, its password and its membership of the administrators; at signing in the session, and what signing in keeps of a password, a passkey or a second step; of a stranger whom a provider lets in the user, its link and its folder of signing in. Where none is said, the atom goes on naming who wrote it last with a name (R10) while its change says `null`. A run that waits (`the-runs-that-wait.md`) is written in the name of who asked where a request's first leg made it or a message was taken, and by nobody where a firing made it, a leg began or ended, or a look ended or removed it. With an agent's key (AG5), who asked is the agent acting for its owner: every operation takes that (`Asked` in the `Model`: a user's id, or `{ agent, for, allowed_by? }`), the change says the agent as `by` and the owner as `for` (C2), and the atom names the owner as who made or changed it (R1, R10) and the agent in `created_via` and `updated_via` (AG12). An operation that says nobody leaves both as they were. |
| C4 | **One operation is one change, and it covers what it touched.** An atom that went lies at or below the atom of a `removed` change, by the path that change says; or it is a child of `rbac` that is named by the id of an atom that went so, or lies below such a child (P9: the grant list of what goes, and what is in it, go in the same operation and are told of by no change of their own). An atom that came to lie elsewhere lies at or below the atom of a `moved` change, by both of its paths. So a reader that watches a place outside `rbac` finds every change of it by paths alone, however many atoms one operation touched. One that watches a grant list does not: a `removed` names the atom that was removed and none of those below it, so after each `removed` it asks whether the atom its list is named for is still there. Nothing says which changes held in one transaction. |
| C5 | **The number orders the changes of a store.** The first change of a store is 1, and each is one more than the one before, also after the record has forgotten (C6); a change that did not hold took no number. The order of the numbers is the order in which the changes held, whichever Atom wrote them. A reader that was given the changes up to a number is never later given that number or a lower one for a change it had not been given: no change appears behind a reader. `at` orders nothing: two Atoms have two clocks. That holds for as long as the store is not put back as it was earlier (from a copy, `the-store-and-its-upgrades.md`): a store that was put back gives again the numbers after the last it holds. |
| C6 | **The record keeps the last hundred thousand changes.** A change whose number is at or below the newest number less 100,000 is not kept: it goes in the transaction that writes the change which puts it there. Nothing else removes a change, and no request does. |
| C7 | **A reader says the number it read last.** `changes(after, limit)` answers the changes whose number is greater than `after`, in the order of their numbers, at most `limit` of them; `first`, the number of the oldest change the record keeps (the number after `last` where it keeps none: 1 for a record that has none yet); `last`, the number of the newest change of the store (0 where it has none); and `missed`. `after` is a whole number from 0 to 2^53 − 1, 0 when it is not said; `limit` a whole number from 1 to 1,000, 100 when it is not said; anything else is `input.invalid`. `missed` is `true` exactly where `after` is less than `first` less one (changes after it were forgotten: with a full record that is `last` less 100,000) or greater than `last` (it was not this record that gave it: a store that was put back); no changes are answered then, and `first` and `last` are. `first` is of the same state of the store as the rest: who reads from `first` less one, in one reading, reads all that is kept. A reader goes on from the number of the last change it was given. One that was told `missed` knows less than the store: it reads what it follows anew, and goes on from `last`. A reader that keeps its number outside the store is not told when a store that was put back has since passed that number: it then skips what was written in between. It is answered from one state of the store, as every read is (ST1), and inside a reading (ST18) it is one of its reads: what changed and the atoms it names are then read from one state. Inside a transaction, also in a reading that is inside one, `changes` is refused with `input.invalid`: there it would tell of changes, and give numbers, that are not there when the transaction is undone. |
| C8 | **An administrator reads the record over HTTP.** `GET /api/v1/changes?after=<number>&limit=<number>` answers `{ changes, read, last, missed }` (not `first`: its reader goes on from `read`). It is asked first who asks: a member of the administrators and nobody else, whatever is granted, in a session, or by a token of such a member that names `changes.read` and names no atoms (A33: a token that names atoms is its user on those atoms alone, and the record is of the whole store); anyone else, the guest too, is `403 permission.denied`, which names `changes.read`. Then `after` and `limit`, each written in digits and nothing else, sixteen of them at most (which hold every number C7 takes), the first where one is said twice (as W7 reads a `limit`): anything else, one that is said with no digits too, is `400 input.invalid`. What no request about atoms reaches, no request about changes tells of: a change of an atom that lies, or lay, at or below one of the secret folders (W14: its `path`, or the path of its `from`, holds the folder) is left out of `changes`. `limit` counts the changes that were read, those left out among them, so `changes` may be empty where `last` is ahead; `read` is the number to go on from: the number of the last change that was read for the answer, `after` where there was none to read, and `last` where `missed` is `true`. `last` and `missed` are as C7 says them. The numbers that are left out are seen to be missing: how many writes were made in those folders, when, and between which other changes (a user who is switched off is one change that is answered, followed by one that is left out for each session and token of it that was not yet written as ended), can be told by who reads the record, and nothing else of them. Asking with a session or a token may write when it was last used (A30), which is a change of those folders, by nobody (C3). A token names a permission that is an atom of the seed (A33), and the seed holds `permission/changes.read` (revision 8); a store started before the seed had it gains it at the next start of an Atom whose seed has it (`the-seed-upgrades.md`, SU5, SU9), and only where the permission is absent is a token naming it refused (`400 permission.unknown`) while sessions still read the record. `runs` and `vault` are among the secret folders: the record is not answered of a run or of a vault write or secret reveal (`revealed_at`/`revealed_by`/`reveal_count`, VT15 in `the-vault.md`). |
| C9 | **The record comes with format 3 of the store.** It is a table of the store's own, beside the atoms (ST4, ST5). A store of format 2 that is brought to format 3 gets an empty record: what happened before is not in it, `last` is 0, and its first change is 1. An Atom of format 2 that still has the store open stops at its next operation (ST12), so no atom is changed without its change. |

## What follows for a store

Nothing here is a rule of its own: each follows from the rules above and from those of the
store.

| | |
| --- | --- |
| A copy | The copy written before the upgrade to format 3 (ST6) is of format 2 and has no record. The copy of a later upgrade holds the record as it holds the atoms: who made, changed and removed what, the secret folders too, for the last hundred thousand changes. It is kept as carefully as the store (`the-store-and-its-upgrades.md`). |
| The store of format 2 in the repository | A store of format 2, written by the Atom of format 2, is kept in the repository (`src/kernel/fixtures/format-2.sqlite`), and the steps of format 3 have their fingerprint (ST7). The contract is run against it as it is brought to format 3. |
| A snapshot | It carries atoms and not the record (S1, ST8). A store that atoms are loaded into records each operation of the load as a change of its own (C1), by nobody (C3): a load says no user. |

## What it tells the administrators that nothing told before

For as long as the record remembers: every write of every user outside the secret folders,
in its order, with who and when, where an atom says only who wrote it last; and the id, the
name and the type of what was removed, of which nothing was left before. The name of a
removed user is among them, which for who came in by a provider is an e-mail address
(A25). It does not tell who signed in when, nor when a session or a token was used: those
are changes of the secret folders, which are left out (C8), and failed tries are no atoms.
A51 says that Atom keeps nothing from its administrators; this is one more thing they see.

## What it is not

| | |
| --- | --- |
| A history of an atom | A change does not hold what the atom was (C2): nothing is undone with it, and no earlier doc is read from it. Whether Atom keeps earlier docs of an atom is open (`open-questions.md`). |
| An audit | The record forgets (C6), and whoever may write can make it forget what came before: a user who removes what it may remove and then writes a hundred thousand times has left no change that says so. Atom's own writes are changes too (a session or a token writes when it was last used at most once a minute, a trigger's firing writes at most twice, a leg of a run that waits writes its run twice). Nothing yet limits how much a user writes (A25); a record that lasts is not decided (`open-questions.md`). Who changed an atom last, and when, the atom says for as long as it is there (R10). |
| What a user may see of it | Raw changes are the administrators' alone (C8). For live invalidation notices scoped to what a user may see, without raw changes or secret folders, see `the-live-updates.md` (`GET /api/v1/watch`, LV1 to LV5). |
| Which token wrote | A change says the user (`by`), or the agent and the user it acted for (C2, AG12). Saying the token too, for as long as what it wrote is there, is a field of the atom and not of a record that forgets: open. |
| A push | `GET /api/v1/changes` is polled with the number read (C7, C8); live push invalidation notices over WebSocket are in `the-live-updates.md` (`GET /api/v1/watch`, LV1 to LV10). |
| A flow run by a change | The next part of step 6, which reads this record: built (`the-triggers-by-a-change.md`, TR15 to TR24). It had to decide what this part leaves to it, and each is said there: a follower that reads to `last` at each look; where a follower keeps its number, so that keeping it is not itself a change it then reads; that what Atom writes for itself of a firing fires nothing; what a trigger does that was told `missed`, as it cannot fire for changes it was not given; and that who may write in a place that is watched makes its trigger fire as often as it writes, which the places of a flow's process bound (F11) and nothing else does, so that it can crowd out the firings of others. A run that waits for a change has the same to decide: after `missed` it looks at the atoms again. |
| A grant list named for what is in a secret folder | It would lie under `rbac`, and C8 would tell of it by its path. None is there: no request makes one (W14) and Atom makes none. What makes the first has to leave its changes out as it closes its lists (`open-questions.md`, on the time of an answer). |
| The second kind of store | C5 asks of a store that several Atoms write at once what a file that one Atom writes at a time gives by itself: numbers in the order the changes held, none left out and none behind a reader. The PostgreSQL store (ST9) has to give it by what it offers; a counter alone does not. |

## What was tried for the design

On 2026-12-13, before it was built, with probes outside the repository, on the SQLite of
Bun 1.4.5. What it costs as it is built is in `how-is-the-kernel-made.md` ("How fast").

| | |
| --- | --- |
| Numbers with several Atoms | Three processes writing one store in a file, 4,000 transactions each, parts of them undone, the oldest changes removed at every write, and a reader asking all the while: 14,400 changes, none left out, none behind the reader. The number is given while the store is held for writing. |
| The number as a key of the table | A table whose rows are numbered only by the store's own row number was numbered anew when the store was packed (`VACUUM`); with the number as the table's whole-number key it kept its numbers. |
| What a write costs | Making an atom in a store of a million atoms with a full record: a median of 30 µs became 37 µs (`durability: "normal"`), and 414 µs became 511 µs (`full`). An estimate: the change was written by a trigger of the database, not by the kernel. |
| How much room | 13.4 MB in the store's file for a hundred thousand changes of atoms four levels deep, with the pages they lie in: 134 bytes for each, measured on a table that was a guess at the format. A change is bounded by the limits of a name and of the depth (R13, H17): at their ends about 2.3 KB, estimated. |

## Where it is tested

C2, C4, C5 as far as one Atom goes, C7 but for what it says of a transaction and of a record
that has forgotten, and of C1 and C3 what the `Model` can show are rules of the model in
`contract/rules/changes.ts`, run against the kernel on a new store and on a store of each
earlier format. The `Model` has a `Change`, `changes()` and `by` on `remove`; the `Model`
over the earlier Atom keeps no record, and is not asked. What C1 and C7 say of a
transaction, a transaction that says who its operations are by (C3), C5 with several Atoms
as processes of their own (three that write, parts of what they write undone, and one that
reads), a store that was put back (C5, C7), C6, what C7 says where the record has
forgotten, and C9 are in `src/kernel/store.test.ts`. C8 is in
`src/server/changes-read.test.ts`, and with it who the server's writes are by (C3), and the
load of the seed (C1): that is asked of the kernel's `changes`, as most of those writes lie
in the secret folders, which C8 leaves out. The kinds of write C3 names are shown where
their requests are tested: a passkey and a proof by one in `passkeys.test.ts`, a second
step, its recovery codes and a proof by one in `steps.test.ts`, a provider made, changed and
removed, a link and a stranger let in in `providers.test.ts`, what is kept of an archive
that was sent in `files.test.ts`, the mark that lets a version run in `flows.test.ts`, what
Atom keeps of a firing in `triggers.test.ts`.

Not shown by a test: what Atom puts in order when it starts being by nobody (C3; it says no
user, as no request is there to say one); that an Atom of format 2 stops when this one
brings its store to format 3 (C9), which rests on the tests of ST12, where the newer format
is one this Atom does not know; and the two sentences that say what the record does not
say (C4: which changes held in one transaction; C5: that `at` orders nothing).

Rules that say more since this was built: ST2 (a store holds the record), W1 (the record's
one request), A33 (`changes.read` among the permissions that are not about atoms), A34
(what a token that reads the record can count of the secret folders), and the rows of
`input.invalid` and `permission.denied` in `failures.md`.

## In the code

| | |
| --- | --- |
| `contract/model.ts` | `Change` (with `for` and `allowed_by`, AG12), `Changes` (with `first`), `CHANGES_KEPT`, `Asked`, and in the `Model` `changes(after, limit)` and `remove(id, by)` |
| `src/kernel/store.ts` | format 3: the table `change`, whose key is the number; format 10: its `for_user` and `allowed_by` |
| `src/kernel/kernel.ts` | each operation writes its change and takes away the one it puts out of the last hundred thousand; `changes`; `transaction(work, by)` |
| `src/server/asker.ts` | `writingAs(kernel, asker, work)`: a transaction in the name of the one who asks; `askedBy(asker)`: the user, or the agent for its owner |
| `src/server/changes.ts` | `changing(kernel, asker, work)`: the transaction of a request about atoms, of the registry, of letting a version run |
| `src/server/record/` | `read.ts` the request (C8), `routes.ts` |

## Related

- `the-store-and-its-upgrades.md`: the formats of a store, upgrades, several Atoms on one
  store, going back
- `the-record.md`: what an atom says of itself (R10, R12)
- `the-triggers.md`: a flow run by a time
- `the-triggers-by-a-change.md`: a flow run by a change, which follows this record
- `open-questions.md`: a history of an atom
- `../where-is-atom-today.md`: the parts of step 6
