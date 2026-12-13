---
tags:
  - atom
  - contract
  - changes
  - store
  - orchestration

summary: |
  The first of the three parts of step 6: the store keeps what changed. Every operation that
  makes, changes, moves or removes an atom writes one change into a record, in the
  transaction that does it: which atom, what happened to it, where it lies, who did it, and
  a number that orders the changes of a store. A change does not say what the atom holds.
  The record keeps the last hundred thousand changes and forgets the ones before; who reads
  it says the number it read last, and is told when it missed some. It is how several Atoms
  on one store hear of each other's writes, and what a flow run by a change and a run that
  waits are built on. An administrator can read it over HTTP. Rules C1 to C8, designed and
  not built yet.

queries:
  # Questions
  - "Does Atom keep a record of what changed?"
  - "Does Atom keep a history of an atom?"
  - "Who changed this atom?"
  - "How do I see what was removed from Atom?"
  - "How does one Atom hear of what another wrote to the same store?"
  - "Is there a change feed in Atom?"
  - "Is there an audit log in Atom?"
  - "How long does Atom keep the record of changes?"
  - "Does a change say what the doc was before?"
  - "What does missed: true mean?"
  - "Is the record of changes built?"
  - "What is format 3 of the store?"
  - "Does removing a folder write a change for every atom in it?"
  - "Can I undo a change in Atom?"
  - "Who may read the record of changes?"

  # Noun/keyword phrases
  - "record of changes"
  - "change feed"
  - "change log"
  - "audit log"
  - "event log"
  - "GET /api/v1/changes"
  - "changes.read"
  - "created updated moved removed"
  - "step 6 orchestration"

  # Imperative/task forms
  - "Follow what changes in an Atom"
  - "List the last changes of a store"
  - "Find out who removed an atom"

  # Symptoms
  - "the change I look for is not in the record any more"
  - "my reader of changes was told it missed some"
  - "403 permission.denied on /api/v1/changes"
---

# The record of changes

An atom says what it is: who made it, who changed it last, how many times it was changed
(R10, R12 in `the-record.md`). Nothing says what happened, in what order: an atom that is
removed leaves nothing behind, and another Atom on the same store hears of no change at all.
Step 6 (`where-is-atom-today.md`) needs both, in each of its three parts:

| Part | |
| --- | --- |
| The record of changes | this document: designed, not built |
| A flow run by a change | a trigger that fires when an atom changes; reads the record. Not designed yet |
| A run that waits | a run of a flow kept as an atom, which waits for a signal or a time and goes on after a restart; Atoms hear of each other's runs by the record. Not designed yet |

```text
number  kind     atom                       by      says more
    41  created  orders/1042   (order)      ada
    42  updated  orders/1042   (order)      ada
    43  moved    orders/1042   (order)      root    from: orders
    44  removed  archive/2025  (folder)     root    atoms: 318
```

The words: a **change** is one operation of the kernel that held: an atom was made,
changed, moved or removed. The **record** is the changes a store keeps. A change's
**number** is its place in the record. A **reader** is whoever asks for the changes after a
number: another part of Atom, or an administrator over HTTP. **Atom's own writes** are those
no user asked for: the seed, and what Atom keeps for itself (a session's last use, the
record of a trigger's firing).

## What is decided, and why

| | Why |
| --- | --- |
| **The store keeps the record, and the kernel writes it.** | Whatever changes an atom goes through the kernel: a request, Atom's own writes, a load of the seed. Written there, in the transaction of the change, no change can be left out and none is told that did not hold. And the store is the one thing several Atoms share (`the-store-and-its-upgrades.md`): what one wrote, the others read there. |
| **A change says what happened to an atom, not what the atom holds.** | A record with the docs in it is a second copy of everything, the secrets of signing in among it, kept where no permission is asked atom by atom. What an atom holds is asked of the atom, by who may read it; its count of changes (R12) says whether it is still as that change left it. |
| **One operation is one change.** | Removing a folder of a million atoms is one change, which says how many went, and moving it is one. The earlier Atom had a table of history for eleven days (`atom-db`): it was written by a trigger of the database for each row, an update only, without who did it, and one move wrote a row for every atom below. |
| **The order is a number of the store, not a time.** | As an atom counts its changes and reads no clock for it (R12). Several Atoms have several clocks; the store gives one order, the one in which the changes held. |
| **The record forgets.** | It is for who follows a store: the other Atoms on it, a flow that is run by a change. They read within seconds. A record that kept everything grows without end on a store that is written to all day by Atom itself, and is one more thing an installation has to look after. So it keeps the last hundred thousand, and a reader that fell behind is told so, and given nothing in place of what it missed. A history that lasts is not this (below). |
| **Only the administrators read it.** | A change tells of an atom that may be gone, of which no permission can be asked any more. So it is not answered atom by atom to who may read each: it is answered to who may read everything. |

## The rules

| Rule | |
| --- | --- |
| C1 | **Every change is in the record, and nothing else is.** An operation that makes, changes, moves or removes an atom writes its change in the same transaction: where the operation holds, its change is there, and where it fails, or the transaction it is part of is undone, none is. That holds of whatever writes: a request, Atom's own writes, the load of the seed. A change that leaves the atom as it was (the same doc written again) is a change: the atom counts it (R12), and so does the record. Reading writes nothing. |
| C2 | **A change says which atom, what happened, where, and who.** `number` (C4); `kind`: `created`, `updated`, `moved` or `removed`; and of the atom as the change left it (as it last was, of one that was removed): `id`, `parent_id`, `path` (the ids from the root down to it), `name`, `type`, `revision` (R12); `at`, a time of the clock of the Atom that wrote it; and `by`, the user the operation was said to be by, or `null` where none was said, as Atom's own writes say none. A `moved` says `from`: the `parent_id` and the `path` it had before. An `updated` that left the atom with another name or another type says `was`: the `name` and the `type` it had before. A `removed` says `atoms`: how many atoms went, itself and everything below it (H12). It says nothing of the doc, the config or the urn, before or after. |
| C3 | **One operation is one change, and it covers what it touched.** An atom that went lies at or below the atom of a `removed` change, by the path that change says; an atom that came to lie elsewhere lies at or below the atom of a `moved` change, by both of its paths. So a reader that watches a place finds every change of it by paths alone, however many atoms one operation touched. The grant lists that go with what is removed (P9) lie elsewhere, under `rbac`: each is a `removed` change of its own, written in the same transaction before the change of the atom they were named for. |
| C4 | **The number orders the changes of a store.** Each change is given a whole number greater than every number the store gave before, also after the record has forgotten (C5): the first is 1. The order of the numbers is the order in which the changes held, whichever Atom wrote them. A reader that was given the changes up to a number is never later given one with a lower number that it had not been given: a change does not appear behind a reader. `at` orders nothing: two Atoms have two clocks. |
| C5 | **The record keeps the last hundred thousand changes.** A change whose number is at or below the newest number less 100,000 is not kept: it goes in the transaction that writes the change which puts it there. Nothing else removes a change, and no request does. |
| C6 | **A reader says the number it read last.** `changes(after, limit)` answers the changes whose number is greater than `after`, in the order of their numbers, at most `limit` of them; `last`, the number of the newest change of the store (0 where it has none); and `missed`. `after` is a whole number, 0 or more, and 0 when it is not said; `limit` is as a page's (H15): 100 unless said, at most 1,000; anything else is `input.invalid`. `missed` is `true` where the record cannot have given this reader all there was: `after` is less than `last` less 100,000, so changes after it were forgotten; or `after` is greater than `last`, so it was not this record that gave it (a store that was put back from a copy). It is answered from one state of the store, as every read is (ST1). A reader that was told `missed` knows less than the store: it reads what it follows anew, and goes on from `last`. |
| C7 | **The record comes with format 3 of the store.** A store of format 2 that is brought to format 3 (ST5) gets an empty record: what happened before is not in it, `last` is 0, and its first change is 1. An Atom of format 2 that still has the store open stops at its next operation (ST12), so no atom is changed without its change. The copy written before the upgrade (ST6) has no record. A snapshot (S1, ST8) carries atoms and not the record: a store that atoms are loaded into records their making as its own changes. |
| C8 | **An administrator reads the record over HTTP.** `GET /api/v1/changes?after=<number>&limit=<number>` answers `{ changes, last, missed }` as C6 says them. It is asked of a member of the administrators and of nobody else, whatever is granted: in a session, or by a token of such a member that names `changes.read` and names no atoms (A33: a token that names atoms is its user on those atoms alone, and the record is of the whole store); anyone else is `403 permission.denied`, the guest too. What no request about atoms reaches, no request about changes tells of: a change of an atom that lies, or lay, at or below one of the secret folders (W14: its `path`, or the path of its `from`, holds the folder) is left out of the answer. So the numbers of an answer need not follow one another, and `last` may be greater than the number of the last change answered when nothing was missed. A wrong `after` or `limit` is `400 input.invalid`. |

## What it is not

| | |
| --- | --- |
| A history of an atom | A change does not hold what the atom was (C2): nothing is undone with it, and no earlier doc is read from it. Whether Atom keeps earlier docs of an atom is open (`open-questions.md`). |
| An audit that lasts | The record forgets (C5). How far it reaches back depends on how much is written: Atom's own writes are changes too (a session or a token writes its last use at most once a minute, a trigger's firing writes twice), so on a busy store it may be an hour. Who changed an atom last, and when, the atom says for as long as it is there (R10). |
| What a user may see of it | It is the administrators' alone (C8). Answering each user the changes of what it may read needs an answer for what is gone; it comes when something asks for it. |
| Which token wrote | A change says the user (`by`). Saying the token too, for as long as what it wrote is there, is a field of the atom and not of a record that forgets: open. |
| A push | A reader asks again, with the number it has (C6). Nothing is sent to a browser that waits. |
| A flow run by a change | The next part of step 6, which reads this record. |
| The second kind of store | C4 asks of a store that several Atoms write at once what a file that one Atom writes at a time gives by itself: numbers in the order the changes held, and none behind a reader. The PostgreSQL store (ST9) has to give it by what it offers; a counter alone does not. |

## Where it is tested

Not built. C1 to C6 are rules of the model, with tests in `contract/rules/changes.ts`
against the kernel (the old Atom keeps no record: they are of the kind new,
`the-contract-of-atom.md`); what C4 says of several Atoms, C5 and C7 in
`src/kernel/store.test.ts`, with several Atoms as processes of their own (as ST9); C8 in
`src/server/changes-read.test.ts`. The speed targets (`how-is-the-kernel-made.md`) are
measured again with the record written.

## Related

- `the-store-and-its-upgrades.md`: the formats of a store, upgrades, several Atoms on one
  store
- `the-record.md`: what an atom says of itself (R10, R12)
- `the-triggers.md`: a flow run by a time; a flow run by a change follows this record
- `open-questions.md`: a history of an atom
- `../where-is-atom-today.md`: the parts of step 6
