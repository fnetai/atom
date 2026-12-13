---
tags:
  - atom
  - contract
  - changes
  - store
  - orchestration

summary: |
  Designed, not built: the first of the three parts of step 6, the store keeping what
  changed. As designed, every operation that makes, changes, moves or removes an atom will
  write one change into a record, in the transaction that does it: which atom, what happened
  to it, where it lies, who did it, and a number that orders the changes of a store. A
  change will not say what the atom holds. The record will keep the last hundred thousand
  changes and forget the ones before; who reads it says the number it read last, and is told
  when it missed some. It is meant for who follows a store (the other Atoms on it, a flow run
  by a change, a run that waits), and an administrator will read it over HTTP. It is no
  history of an atom and no audit: whoever may write can make it forget. Rules C1 to C8.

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
  - "Which token made this change?"
  - "Can I subscribe to changes of Atom?"
  - "Does Atom send changes over a WebSocket or server-sent events?"
  - "What are read and last in the answer of /api/v1/changes?"
  - "Is the record of changes built?"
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

**Designed, not built.** Nothing of this is in the code yet: no record, no format 3 of the
store, no `changes`, no `GET /api/v1/changes`, no permission `changes.read`. The rules say
what will be built; "is" and "says" below are the design's.

An atom says what it is: who made it, who changed it last, how many times it was changed
(R10, R12 in `the-record.md`). Nothing says what happened, in what order: an atom that is
removed leaves nothing behind, and another Atom on the same store hears of no change at all.
Step 6 (`where-is-atom-today.md`) needs both, in each of its three parts:

| Part | |
| --- | --- |
| The record of changes | this document: designed, not built |
| A flow run by a change | a trigger that fires when an atom changes; it will read the record. Not designed yet |
| A run that waits | a run of a flow kept as an atom, which waits for a message or a time and goes on after a restart; Atoms will hear of each other's runs by the record. Not designed yet |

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
writes** are those no user asked for: the load of the seed, and what Atom keeps for itself
(when a session was last used, what a trigger's firing came to). The record is not
`src/server/changes.ts`, which holds the requests that change atoms, nor an `AtomChange`,
which is what an update is given.

## What is decided, and why

| | Why |
| --- | --- |
| **The store keeps the record, and the kernel writes it.** | Whatever changes an atom goes through the kernel: a request, Atom's own writes, a load of the seed. Written there, in the transaction of the change, no change can be left out and none is told that did not hold. And the store is the one thing several Atoms share (`the-store-and-its-upgrades.md`): what one wrote, the others read there. |
| **A change says what happened to an atom, not what the atom holds.** | A record with the docs in it is a second copy of everything, the secrets of signing in among it, kept where no permission is asked atom by atom. What an atom holds is asked of the atom, by who may read it; its count of changes (R12) says whether it is still as that change left it. |
| **One operation is one change.** | Removing a folder of a million atoms is one change, which says how many went; the grant lists that go with them (P9) are part of it, and no changes of their own. Moving it is one. The schema of the earlier Atom (`atom-db`) had a history table for eleven days of its git history: before each update of a row a trigger of the database copied the row, its doc included, without who made the change; making and removing wrote nothing; and as a move writes the path of every atom below anew, one move wrote a row for each of them. |
| **The order is a number of the store, not a time.** | As an atom counts its changes and reads no clock for it (R12). Several Atoms have several clocks; the store gives one order, the one in which the changes held. |
| **The record forgets, and anyone who may write can make it.** | It is for who follows a store: the other Atoms on it, a flow that is run by a change. They read within a second, and each time to the end. A record that kept everything grows without end on a store that Atom itself writes to all day, and is one more thing an installation has to look after. So it keeps the last hundred thousand. Nothing limits how much a user writes into what is its own: one user changing one atom of its directory again and again wrote 1,800 changes a second into a store in a file on the machine this was designed on (tried on 2026-12-13, without the record), which is the whole record in under a minute. So nothing that has to last is built on what the record remembers: a reader that fell behind is told so, and given nothing in place of what it missed. |
| **Only the administrators read it.** | A change tells of an atom that may be gone, of which no permission can be asked any more. So it is not answered atom by atom to who may read each: it is answered to who may read everything. |

## The rules

Decided for the new Atom; the earlier one keeps no record (`the-contract-of-atom.md`: the
kind new).

| Rule | |
| --- | --- |
| C1 | **Every operation that changes an atom writes one change, and nothing else does.** An operation of the kernel that makes, changes, moves or removes an atom writes its change in the same transaction: where the operation holds, its change is there, and where it fails, or the transaction it is part of is undone, none is. That holds of whatever writes: a request, Atom's own writes, the load of the seed, each atom of it. A change that leaves the atom as it was (the same doc written again, a move to the parent it has) is a change: the atom counts it (R12), and so does the record. `changes` (C6) writes nothing. What a store keeps beside its atoms (ST2: its key of the marks, the fingerprint of the key of the installation) is no atom, and writing it is no change. |
| C2 | **A change says which atom, what happened, where, and who.** `number` (C4); `kind`: `created`, `updated`, `moved` or `removed`; and of the atom as the change left it (as it last was, of one that was removed): `id`, `parent_id`, `path` (the ids from the root down to it), `name`, `type`, `revision` (R12; of a `removed`, the last it had); `at`, a time as an atom's times are written (R10): of a `created`, an `updated` and a `moved` the atom's `updated_at` as the change left it, of a `removed` the clock of the Atom that removed it; and `by`. A `moved` says `from`: the `parent_id` and the `path` it had before, which are those it has where it was moved to the parent it had. An `updated` that left the atom with another name or another type says `was`: the `name` and the `type` it had before; any other `updated` says no `was`. A `removed` says `atoms`: how many atoms went, itself and everything below it (H12: what `remove` answers). A change says nothing of the doc, the config or the urn, before or after. |
| C3 | **`by` is the user who asked.** Every operation takes the user it is by: `remove` too, which took none before (`remove(id, by?)` in the `Model`). A write that a user asked for says that user: a request of a session or of a token says its user, in every write it causes, the removal of a grant list or of a mark among them. `null` is for a write no user asked for: Atom's own writes, and a request that has no user yet (setting up, signing in, a stranger whom a provider lets in being made a user). Where none is said, the atom goes on naming who wrote it last with a name (R10) while its change says `null`. |
| C4 | **One operation is one change, and it covers what it touched.** An atom that went lies at or below the atom of a `removed` change, by the path that change says, or is a grant list of such an atom or a grant in one (P9: they go with it, in the same operation, and are told of by no change of their own; a list is named by the id of its atom). An atom that came to lie elsewhere lies at or below the atom of a `moved` change, by both of its paths. So a reader that watches a place finds every change of it by paths alone, however many atoms one operation touched. Nothing says which changes held in one transaction. |
| C5 | **The number orders the changes of a store.** The first change of a store is 1, and each is one more than the one before, also after the record has forgotten (C6); a change that did not hold took no number. The order of the numbers is the order in which the changes held, whichever Atom wrote them. A reader that was given the changes up to a number is never later given that number or a lower one for a change it had not been given: no change appears behind a reader. `at` orders nothing: two Atoms have two clocks. That holds for as long as the store is not put back as it was earlier (from a copy, `the-store-and-its-upgrades.md`): a store that was put back gives again the numbers after the last it holds. |
| C6 | **The record keeps the last hundred thousand changes.** A change whose number is at or below the newest number less 100,000 is not kept: it goes in the transaction that writes the change which puts it there. Nothing else removes a change, and no request does. |
| C7 | **A reader says the number it read last.** `changes(after, limit)` answers the changes whose number is greater than `after`, in the order of their numbers, at most `limit` of them; `last`, the number of the newest change of the store (0 where it has none); and `missed`. `after` is a whole number from 0 to 2^53 − 1, 0 when it is not said; `limit` a whole number from 1 to 1,000, 100 when it is not said; anything else is `input.invalid`. `missed` is `true` exactly where `after` is less than `last` less 100,000 (changes after it were forgotten) or greater than `last` (it was not this record that gave it: a store that was put back). A reader goes on from the number of the last change it was given. One that was told `missed` knows less than the store: it reads what it follows anew, and goes on from `last`. A reader that keeps its number outside the store is not told when a store that was put back has since passed that number: it then skips what was written in between. It is answered from one state of the store, as every read is (ST1). Inside a transaction `changes` is refused with `input.invalid`: there it would tell of changes, and give numbers, that are not there when the transaction is undone. |
| C8 | **An administrator reads the record over HTTP.** `GET /api/v1/changes?after=<number>&limit=<number>` answers `{ changes, read, last, missed }`. It is asked first who asks: a member of the administrators and nobody else, whatever is granted, in a session, or by a token of such a member that names `changes.read` and names no atoms (A33: a token that names atoms is its user on those atoms alone, and the record is of the whole store); anyone else, the guest too, is `403 permission.denied`, which names `changes.read`. Then `after` and `limit`, each written in digits and nothing else, the first where one is said twice (as W7 reads a `limit`): anything else is `400 input.invalid`. What no request about atoms reaches, no request about changes tells of: a change of an atom that lies, or lay, at or below one of the secret folders (W14: its `path`, or the path of its `from`, holds the folder) is left out of `changes`. `limit` counts the changes that were read, those left out among them, so `changes` may be empty where `last` is ahead; `read` is the number of the last change that was read for the answer (`after` where none was), and it is the number to go on from. `last` and `missed` are as C7 says them. The numbers that are left out are seen to be missing: how many writes Atom made in those folders, and when, can be counted by who reads the record, and nothing else of them. Asking with a session or a token may write when it was last used (A30), which is a change of those folders. |

## What a store has to have

| | |
| --- | --- |
| Format 3 | The record is a table of the store's own, beside the atoms: format 3 (ST4, ST5). A store of format 2 that is brought to it gets an empty record: what happened before is not in it, `last` is 0, and its first change is 1. An Atom of format 2 that still has the store open stops at its next operation (ST12), so no atom is changed without its change. The copy written before that upgrade (ST6) is of format 2 and has no record; the copy of a later upgrade holds the record as it holds the atoms: who made, changed and removed what, the secret folders too, for the last hundred thousand changes. A store of format 2, written by the Atom of format 2, is kept in the repository when format 3 comes (ST7). ST2, which says what a store holds, will say the record too. |
| A snapshot | It carries atoms and not the record (S1, ST8): a store that atoms are loaded into records their making as its own changes, by the user the load is said to be by, or by nobody. |
| `permission/changes.read` | A token names a permission that is an atom of the seed (A33). The seed will hold `permission/changes.read`. A store keeps the seed it was started with (A52): on a store started before, no token can name it (`400 permission.unknown`), and the record is read in a session there. |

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
| An audit | The record forgets (C6), and whoever may write can make it forget what came before: a user who removes what it may remove and then writes a hundred thousand times has left no change that says so. Atom's own writes are changes too (a session or a token writes when it was last used at most once a minute, a trigger's firing writes at most twice). Nothing yet limits how much a user writes (A25); a record that lasts is not decided (`open-questions.md`). Who changed an atom last, and when, the atom says for as long as it is there (R10). |
| What a user may see of it | It is the administrators' alone (C8). Answering each user the changes of what it may read needs an answer for what is gone; it comes when something asks for it. |
| Which token wrote | A change says the user (`by`). Saying the token too, for as long as what it wrote is there, is a field of the atom and not of a record that forgets: open. |
| A push | A reader asks again, with the number it has (C7, C8). Nothing is sent to a browser that waits. |
| A flow run by a change | The next part of step 6, which reads this record. It has to decide what this part leaves to it: a follower that reads to `last` at each look; where a follower keeps its number, so that keeping it is not itself a change it then reads; and that what Atom writes for itself of a firing fires nothing. |
| A grant list named for what is in a secret folder | It would lie under `rbac`, and C8 would tell of it by its path. None is there: no request makes one (W14) and Atom makes none. What makes the first has to leave its changes out as it closes its lists (`open-questions.md`, on the time of an answer). |
| The second kind of store | C5 asks of a store that several Atoms write at once what a file that one Atom writes at a time gives by itself: numbers in the order the changes held, none left out and none behind a reader. The PostgreSQL store (ST9) has to give it by what it offers; a counter alone does not. |

## What was tried for the design

On 2026-12-13, with probes outside the repository, on the SQLite of Bun 1.4.5:

| | |
| --- | --- |
| Numbers with several Atoms | Three processes writing one store in a file, 4,000 transactions each, parts of them undone, the oldest changes removed at every write, and a reader asking all the while: 14,400 changes, none left out, none behind the reader. The number is given while the store is held for writing. |
| The number as a key of the table | A table whose rows are numbered only by the store's own row number was numbered anew when the store was packed (`VACUUM`); with the number as the table's whole-number key it kept its numbers. |
| What a write costs | Making an atom in a store of a million atoms with a full record: a median of 30 µs became 37 µs (`durability: "normal"`), and 414 µs became 511 µs (`full`). An estimate: the change was written by a trigger of the database, not by the kernel. |
| How much room | About 123 bytes for a change of an atom four levels deep: 12 MB for the hundred thousand. A change is bounded by the limits of a name and of the depth (R13, H17): at their ends about 2.3 KB, estimated. |

## Where it will be tested

Nothing is tested yet. C2, C4, C5 as far as one Atom goes, C7, and of C1 and C3 what the
`Model` can show will be rules of the model in `contract/rules/changes.ts`, against the
kernel; the `Model` gets a `Change`, `changes()` and `by` on `remove`, and the `Model` over
the earlier Atom answers that it keeps no record. What C1 says of a transaction that is
undone, C5 with several Atoms as processes of their own (as ST9), C6 and the format will be
in `src/kernel/store.test.ts`; C8, and that the server's writes say who asked (C3), in
`src/server/changes-read.test.ts`. The speed targets (`how-is-the-kernel-made.md`) will be
measured again with the record written.

Rules that will say more when this is built: ST2 (a store holds the record), W1 (the
record's one request), A33 (`changes.read` among the permissions that are not about atoms),
A34 (what a token that reads the record can count of the secret folders), and the rows of
`input.invalid` and `permission.denied` in `failures.md`.

## Related

- `the-store-and-its-upgrades.md`: the formats of a store, upgrades, several Atoms on one
  store, going back
- `the-record.md`: what an atom says of itself (R10, R12)
- `the-triggers.md`: a flow run by a time; a flow run by a change will follow this record
- `open-questions.md`: a history of an atom
- `../where-is-atom-today.md`: the parts of step 6
