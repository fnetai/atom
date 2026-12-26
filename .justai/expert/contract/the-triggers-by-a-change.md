---
tags:
  - atom
  - contract
  - triggers
  - changes
  - flows
  - orchestration

summary: |
  The second of the three parts of step 6, built. A trigger by a change is a trigger that
  says a place in the place of a time: its flow is run when atoms at or below that place
  are made, changed, moved or removed, and is handed the changes, as the record of changes
  says them. Each change is given to at most one run, a hundred at a time and one run of a
  trigger at a time, whichever Atom on the store takes them; a run that failed is not run
  again, and the next is told that it may have missed some. It is a notice and not a queue
  that keeps everything: whoever may write much can make it miss. Written by an
  administrator alone, as every trigger is. Rules TR15 to TR24, beside those of every
  trigger (TR1 to TR14, `the-triggers.md`).

queries:
  # Questions
  - "Can a flow be run when an atom changes?"
  - "How do I run a flow when an atom is created?"
  - "How do I run a flow when an atom is updated, moved or removed?"
  - "Can I watch a folder in Atom?"
  - "Does Atom have hooks, listeners or database triggers on atoms?"
  - "Is a trigger by a change built?"
  - "How do I try a trigger by a change on my machine?"
  - "What is on.under in a trigger?"
  - "Can one trigger say both every and on?"
  - "What does missed mean in a trigger's run?"
  - "Does a trigger by a change run twice for one change?"
  - "Does Atom retry a flow that failed for a change?"
  - "What is a flow given when an atom changes?"
  - "In what order does a flow get the changes, and how many at once?"
  - "How soon after a change does the flow run?"
  - "Does a trigger fire for changes made while it was off?"
  - "Can a trigger watch every atom?"
  - "Can a flow rely on being told of every change?"
  - "How does a flow read the atom that changed?"

  # Noun/keyword phrases
  - "src/server/triggers/follow.ts"
  - "BY_CHANGE_AT_ONCE TAKEN_AT_MOST FOLLOWED_AT_MOST BEHIND_AT_MOST APART_MS"
  - "trigger on under kinds types"
  - "context.trigger.changes"
  - "context.trigger.missed"
  - "event trigger"
  - "change trigger"
  - "webhook on change"
  - "why: place"
  - "at most once"

  # Imperative/task forms
  - "Run a flow when an order is made"
  - "Keep something in step with the atoms of a folder"

  # Symptoms
  - "came: busy for a trigger by a change"
  - "400 trigger.refused field on"
  - "400 trigger.refused field on.under"
  - "my trigger that says on and every stopped firing"
  - "says on, and what it says cannot be read"
---

# The triggers by a change

Built (`src/server/triggers/follow.ts`); how to try one on this machine is in
`../how-do-i-start-atom.md` ("Trying a trigger by a change"). Before it was, a trigger that
said `on` beside `every` was taken and fired by its time, its `on` meaning nothing to Atom;
such a trigger says both now, which Atom cannot read: it fires nothing until it is written
again, and Atom says so in its log (TR11).

It is the second of the three parts of step 6 (`../where-is-atom-today.md`). The first is
the store keeping what changed (`the-record-of-changes.md`, C1 to C9): a trigger by a change
reads that record. The third, a run that waits, is built too
(`the-runs-that-wait.md`).

```text
orders                          a folder
  1042                          an order, made a moment ago
triggers
  ordered                       a trigger an administrator wrote, which says:
                                "runs": { "of": "@acme/shop", "version": "^1.0.0", "flow": "confirm" },
                                "on":   { "under": "<the id of orders>", "kinds": ["created"], "types": ["order"] }
```

`ordered` runs the flow `confirm` when an atom of the type `order` is made at or below
`orders`, and hands it the changes that match and were not given to a run yet, a hundred at
most, whichever Atom on the store takes them. (Shown by names: `under` is an id.)

The words are those of `the-triggers.md` and `the-record-of-changes.md`. A trigger **by a
time** says `every` (TR3); a trigger **by a change** says `on`. Its **place** is the atom
that `on.under` names. **The record of changes** is what the store keeps of what changed
(C1), each change with its **number** (C5); **the trigger's record** is the atom in
`firings` that says what the trigger's last firing came to (TR9). A change **matches** a
trigger as TR17 says. A trigger's `after`, kept in the trigger's record, is the number up to
which its changes are **taken**: given to a firing, or passed over. A trigger's **own last
change** is the change of the trigger atom itself whose `revision` is the trigger's (C2,
R12): where it was written last. An Atom **follows** the record of changes: it reads the
changes it has not read yet.

## What is decided, and why

| | Why |
| --- | --- |
| **The record of changes is the queue.** | Nothing is copied for a trigger when an atom changes: a trigger keeps one number, up to which its changes were taken, and Atom reads the record of changes from there. A write costs what it cost (C1), however many triggers watch. What a trigger can fall behind is what that record keeps (C6); past that it is told so. |
| **A change is given to at most one run, and a run that did not return is not run again.** | As a firing by a time is over when it ran (TR8). Atom cannot know what a run did before it failed, so it cannot give the same changes again without every flow being written for that. |
| **`missed` says so, and it is all Atom does about it.** | Either a run returned for a change, or a later run is told that it may have missed some. What a flow can do then is its own: Atom gives a flow nothing to ask it with (`the-flows-atom-runs.md`). A flow that has to keep something in step with atoms reads them as any program does, over HTTP with a token: one handed to it in the trigger's `params`, which whoever may get the trigger reads (TR2), or one it reads from where it was put for it, as the account can (`the-flows-atom-runs.md`, "Secrets and settings for a flow": nothing is handed to a flow). Without that, a trigger by a change is a notice of what changed, and a notice can be missed. |
| **It can be made to miss.** | The record of changes forgets (C6), and nothing limits how much a user writes (A25). Who may write into a place, or enough elsewhere, can write more than a trigger takes (a hundred changes at a look) for longer than the record keeps: the flow is then told `missed`, run after run, and what others changed in between does not reach it. A limit on what a user writes is not decided (`open-questions.md`). So what must not be missed is not built on this. |
| **One run of a trigger at a time, a hundred changes at a time.** | The changes of a place come to its flow in their order. And who writes much into a watched place gets fewer, fuller runs for it, not more runs: what a trigger by a change takes of a process is one place. |
| **By where, what happened and the type; not by what an atom holds.** | A change does not say what the atom holds (C2). |
| **What Atom keeps for itself fires nothing.** | What a firing came to is written into `firings`, and that is a change: a trigger that it matched would fire itself for ever. No change of the secret folders matches (W14), which is also where the sessions and the tokens are. |
| **An administrator writes it, and may get the place.** | As a trigger by a time (TR4): what runs is code that an administrator let run. And the changes tell of what lies in the place: its writer has to be one who may read the place, asked again at each firing. |

## The rules

### What it says, and who writes it

| Rule | |
| --- | --- |
| TR15 | **A trigger says a time or a place.** After `runs` (TR2), it is asked which: a doc that has both `on` and `every` is `400 trigger.refused` with `field: "on"`; one that has neither, with `field: "every"`, as before; one that has `every` alone is a trigger by a time (TR3). One that has `on` alone is a trigger by a change, and is asked, in this order: that it has no `at` (`field: "at"`); that `on` is `{ under, kinds?, types? }` and nothing else (`on`); that `under` is well-formed text of 1 to 255 bytes, as an id is (`on.under`); that `kinds`, where it is said, is a list of one to four of `created`, `updated`, `moved` and `removed`, each once (`on.kinds`); that `types`, where it is said, is a list of one to sixteen names, each well-formed text of 1 to 255 bytes, each once (`on.types`); and `off`, as TR3. Where `kinds` is not said, all four; where `types` is not said, any type. A trigger by a change is a trigger in all that TR1 says: it lies under `triggers`, holds nothing, and is counted among the 1,000. |
| TR16 | **Its place is an atom its writer may get.** When a trigger by a change is written, TR4 is asked of it as of any trigger, and after the entry the place, as the entry is asked (GW9): `under` names an atom that the requests about atoms reach (W14) and that the one who asks may get (`atom.get`; of a token, one that names the permission asked, which on a system atom is `system.get` (P18), and reaches the place, A33); else `400 trigger.refused` with `field: "on.under"`, an atom that is not there and one that may not be got alike. At each firing it is asked again, with what TR7 asks and of the same user, who wrote the trigger last (the user, not the token it was written with): where the place is no more there, or that user may not get it, nothing is run, and the trigger's record says `why: "place"`. It is asked of the place alone: what lies below it under a grant list of its own is not asked atom by atom. The place is named by its id: moved, it is the place still. AG12: a trigger an agent wrote last reaches no place. |
| TR17 | **A change matches by where its atom lies, what happened to it, and its type.** A change (C2) matches where its atom lies, or lay, at or below the place: its `path`, or the path of its `from`, holds `under`, the place itself among them; its `kind` is one of `kinds`; and, where `types` is said, its `type`, or the type of its `was`, is one of them. So an atom that was moved into the place, out of it or within it matches a `moved`, and one that became or stopped being of a type matches an `updated`. One operation is one change, of the atom it was asked of (C4): what went or moved below that atom is not looked at. So where `types` is said, removing or moving a folder that holds atoms of those types matches nothing, unless the folder's own type is among them: a trigger that has to be told of that says no `types`. A change of what lies, or lay, in one of the secret folders (W14: `runs`, where the runs that wait are kept, among them) matches no trigger, whatever its place. A change of an atom that the place lies in matches nothing. And what goes under `rbac` with an atom that is removed is told by no change (C4): a trigger whose place is a grant list, or holds them, is not told of that. |
| TR18 | **A trigger by a change begins when it is written.** As TR6 says of a time: a change whose number (C5) is at or below that of the trigger's own last change matches nothing for it. So making it, changing any part of it, renaming it or switching it on again begins it anew: what changed before, and while it was `off`, is not taken later, what an Atom had read for it as it was written before counts for nothing, prior firings (`history`) recorded for an earlier writing are dropped and not shown, and what it was owed (TR21) is owed no more. Where the record of changes has forgotten the trigger's own last change (C6) and nothing was taken yet for the trigger as it is written now, it begins with the oldest change that record keeps, and its first run is told `missed`. |

### A firing

| Rule | |
| --- | --- |
| TR19 | **A firing takes the earliest changes that match and were not taken, a hundred at most.** In the order of their numbers. A trigger by a change has one firing on its way, whichever Atom began it: the next begins when the trigger's record no more says one that is `running` and may still be (not `lost`, TR10), and no sooner than a second after that one began. Both are judged by an Atom's own clock against the time the claim wrote: while the store is a file, the Atoms on it read one clock (TR5). So a trigger by a change fires once a second at most, however many Atoms have the store. |
| TR20 | **Each change is taken once, whichever Atom takes it.** The trigger's record keeps `after`, and the revision of the trigger that it is of. An Atom reads the trigger's record, then the changes after `after` in the record of changes, outside any transaction (C7). It claims what it took in one transaction, as TR5: there the trigger and its record are read again, and the claim holds only where the trigger still has the revision the changes were matched with, and its record is still as it was read before the changes were (R12: the write expects that revision of it). Else nothing is taken and nothing run at that look: another Atom took them, or the trigger was written meanwhile. The claim writes the new `after`: the number of the last change taken. Where it read changes for the trigger and none matched, it claims nothing; it goes on from there at its next look, for as long as the trigger is written as it was. Where it has so read, for a trigger for which nothing waits to be taken, no firing is on its way and nothing is owed for what was forgotten (TR21: that rests on what the record says was read), more than half of what the record of changes keeps (C6: fifty thousand changes) past what the trigger's record says was read, it writes the trigger's record, expecting it as a claim does, with the `after` it read to and the revision of the trigger. Where the trigger's record was of that revision already, nothing else in it is changed: not what the last firing came to, nor what is owed (TR21), nor its prior firings (TR9, TR23). Where it was of an earlier writing, or there was none, the record says no firing: a new writing is owed nothing (TR18), and what is asked of it (TR23) answers `last: null` until it fired. So a trigger whose place is quiet is not told `missed` for changes that were read and did not match. What may run is asked in the claim as TR7 asks it, and the place (TR16); where nothing may run, the changes are taken all the same, and the firing is `nothing`. A firing that ran nothing, or whose run did not return, is over as one by a time is (TR8): its changes are not given again. |
| TR21 | **Either a run returned for a change, or a later run is told `missed`.** A run is told `missed: true` where changes that matched, or may have, were given to no run of the trigger, as it is written now, that returned: the firing before it came to anything but `returned` (`refused`, `failed`, `timeout`, `unloadable`, `busy`, `nothing`, or was lost); or the record of changes had forgotten changes after what the trigger's record says was read for it (C6; and C7 of a store that was put back): after its `after`, or, for a trigger whose record is not of its writing yet, after its own last change (TR18); the Atom then takes what the record of changes still keeps. It says that some may have been missed, not that any were. It is told to each run until one returned: the trigger's record keeps what the last firing came to. Else `missed` is `false`. A firing whose leg waits (`waiting`, RN4) returned, for this: its run is kept, and goes on by itself. |
| TR22 | **The run is given the changes, as they are recorded.** A firing by a change is a run as TR8 says one is, in the process of the version's file, which the addresses that run flows of that file share (F5), with the `params` the trigger says. `context` holds `trigger`: `{ id, name, changes, missed }`, and `signal`, `run` and `wait` (RN1 of `the-runs-that-wait.md`), and no `request`; there is no `due`. `changes` is the changes that were taken for it, one to a hundred, in the order of their numbers, each as C2 says a change: `number`, `kind`, `id`, `parent_id`, `path`, `name`, `type`, `revision`, `at`, `by`, and `from`, `was` or `atoms` where it has one. Of these, the `name` and the `type`, also those of a `was`, are what whoever wrote the atom chose, within what the types let them write there: they say nothing of who wrote. `by` is the user who asked, or `null` (C3). The trigger's `id` and the `number` of a change name what a run was given. What the run returns is thrown away. Every leg of a run that waits is given the `trigger` of its first (RN1). AG12: of a change an agent made, `by` is the agent's id (no user, so a check of who wrote fails closed), `for` its owner, and the change says `agent: true`. |

### What is kept, asked, and what it costs

| Rule | |
| --- | --- |
| TR23 | **The trigger's record says what was taken; the request says how many.** In the place of `due`, the trigger's record of a trigger by a change says `after` and the revision of the trigger it is of (TR20); `taken`: the number of the first change that was given, that of the last, and how many; `missed`, what the run was told (TR21); and `began`, `took` and `came` as TR9 says them, with `why: "place"` among what a `nothing` says. `GET /api/v1/triggers/<id>/firing` (TR10) answers of such a trigger `next: null`, as it has no time, and `last` with `count`, how many changes the firing was given, and `missed`, in the place of `due`; the rest as TR10 says it, `lost` too; and `last: null` where it has fired nothing as it is written now. No number of the record of changes is answered there: those are the administrators' to read (C8). To who may not get the place, a place that is no more there among them, `last` says no `count`; `why: "place"` it says to whoever may get the trigger: it tells that nothing ran for want of the place, not whether the place is there. Where the leg waited, `came` is `waiting`, with `run` (RN4). Up to nine prior firings of the same trigger revision (`of`) are retained in `history` on the record atom as TR9 says (omitted when empty, cleared on a new writing per TR18, and exposed only to Activity `AC4` with the same `count` redaction and zero change numbers, while `GET /api/v1/triggers/<id>/firing` continues to answer `last` alone). |
| TR24 | **What a trigger by a change costs is bounded, and what it may be made to cost is said.** It has one run on its way, which takes one place of its process (F11); a firing is given a hundred changes at most; a trigger fires once a second at most (TR19): a hundred changes a second. Of the sixteen places of a process (F11), firings by a change take eight at most: one more is `busy`, so that what users write does not take from the addresses all the places of their process. So at one look an Atom claims for eight triggers of one file at most: a ninth that has changes waiting is not claimed then, and loses nothing; and the triggers are claimed in turn, each look beginning after where the one before it left off, so that where more triggers of a file wait than it has places, each has its runs. A firing is `busy` where firings of an earlier look are still on their way in the process. The processes themselves are not kept so: triggers on the files of as many versions as Atom keeps processes (F6) can have each of them busy, and an address of another file is then `busy`, as slow requests to the addresses of as many files make it. Following reads 10,000 changes of the record of changes at a look at most, and finds the triggers a change may match by its paths. For a trigger that is behind what was followed, an Atom reads 10,000 changes more at a look at most, for sixteen such triggers at most: those it has read least far for first. Where triggers came to be known with no change of their own to meet (TR11), what the record of changes keeps is read once more, for all of them together, to find where each begins (TR18). A firing writes the trigger's record twice, and those writes are changes (C1), of `firings`, which match nothing: a thousand triggers that each fire every second write two thousand changes a second, and the record of changes then forgets within a minute what it would have kept for longer (C6), so that a trigger whose run takes longer than that is told `missed` at each. Who may write in a watched place makes its trigger fire as often as once a second, and decides by what it writes what the flow works on: what that takes of the process that addresses and other triggers share (F11: sixteen places) is its writer's to weigh, with `kinds` and `types` to narrow it; nothing bounds it across triggers. A flow that writes into its own place, with a token it was handed, fires its own trigger: such writes are not told apart, their `by` is that token's user. |

## How an Atom does it

Not rules of their own: how TR18 to TR21 are kept when several Atoms have one store, and
when a trigger is written while changes come (`src/server/triggers/follow.ts`). A change under
`runs` matches no trigger (runs follow the record of changes through their own `runs.sync()`
cursor, `the-runs-that-wait.md`, RN16, AS4).

| | |
| --- | --- |
| Following | Each Atom follows the record of changes: waking on store commits (holding no timer when idle, DI14) and reading on from where it read to, 10,000 changes at most. When it starts, it reads the triggers, and then from the oldest change that record keeps. The kernel says which that is (`first`, C7). |
| One state for a trigger and what was read | An Atom reads a trigger in the same reading (ST18) as the changes it follows there: so what it knows of the trigger is of the state up to which it read. Tried with two kernels on one store: a trigger that was read after the changes, and written once more in between, was at a revision whose own last change lay past what the Atom had read, though it had read "to the newest". |
| A follower that fell behind | A follower that is told `missed` (C7: more was written than it read, for longer than the record keeps) knows of no trigger what it knew: it reads every trigger anew and follows from the oldest change kept, as when it started. |
| Which writing of a trigger | An Atom reads a trigger anew when it meets a change of it in the record of changes: what the trigger says in that state. It matches for a trigger only once it knows the trigger's own last change: it met a change of the trigger whose `revision` is the trigger's; or the trigger's record is of that revision already; or, in one reading with the trigger, it has read from the oldest change kept to the newest without meeting one, which says that the record of changes forgot it (TR18). A trigger it came to know while it followed, with no change of the trigger's own to meet (the trigger came among the first 1,000, TR11), may have its own last change in what was followed before: the Atom looks for it there first. As it was first built it did not, and such a trigger was given what had changed before it was written. Until then it claims nothing for that trigger. What it remembers of a trigger (how far it read for it, TR20) is of that revision of it, and is dropped with it. |
| The claim | TR20: what is expected of the trigger's record is its revision as it was read before the changes were read, and of the trigger the revision the changes were matched with. What an Atom knows of a trigger (what waits for it, its record) is changed only once the transaction of the look's claims has held: as it was first built, a claim that held in a transaction which was then undone had dropped its changes, and they were given to no run. Tried with two kernels on one store: where the claim expected the trigger's record only as it was read again inside the transaction, the same three changes were given to two runs, one after the other. Where the trigger has no record yet, the claim makes it, and of two Atoms that do, the second is refused, as two firings by a time are (TR5). |
| Where nothing matched | An Atom that read changes for a trigger and found none that match remembers how far it read, for itself and for that writing of the trigger, and writes nothing until it has read more than half of what the record of changes keeps past what the trigger's record says (TR20). After a restart it reads again what the trigger's record does not say was read. |
| A trigger Atom cannot read | One that says `on` and `every`, or an `on` TR15 does not take, fires nothing (TR11 in `the-triggers.md`), and Atom says so in its log, once for each such trigger for as long as it is so: among them may be one that fired by its time before this was built. |
| Finding the triggers of a change | By a map from the id of a place to its triggers, asked for each id in the `path` of a change and in the path of its `from`. Tried on a full record: 10,000 changes against 1,000 triggers took 134 ms asked one against one, and 4 ms by the map. |

What was tried was tried on 2026-12-13 with probes outside the repository, on main's kernel
(9104ab5) and Bun 1.4.5.

## What the kernel gained

C7 says one thing more since this was built: the kernel's `changes` answers `first`, the
number of the oldest change the record of changes keeps (the number after `last`, where it
keeps none: 1 for a record that has none yet), also where `missed` is `true`. It is of the
same state of the store as the rest of the answer, and `missed` is said by it: `after` is
less than `first` less one, or greater than `last`. Before, the oldest had to be reckoned
from `last` and from how many changes are kept, which only the kernel knows for sure, by two
reads; they are of one state where they are made in one reading (ST18), and where they were
not (tried with another Atom writing 6,000 changes a second) 128 of 3,056 such pairs of
reads were told `missed` and given nothing. The `Model` has it with C7; the request of C8
does not answer it: its reader goes on from `read`, and from `last` where it missed.

## What other rules gained

Each says it in its own text now.

| Rule | Says |
| --- | --- |
| TR1 | that a trigger says what runs and a time or a place; `on` means something to Atom |
| TR3 | that `every` is of a trigger by a time; `at` too |
| TR4 | that a trigger that is written is asked TR15 beside TR2 and TR3, and, of one by a change, the place after the entry (TR16) |
| TR7 | `place` among the reasons nothing ran |
| TR8 | what `context.trigger` holds of a firing by a time (`due`) and by a change (TR22); that "the next is the next time that is due" is of a trigger by a time |
| TR9, TR10 | what the trigger's record and `last` say of a firing by a change (TR23); `next: null` for one |
| TR11 | that a trigger in the store that says both `on` and `every`, or an `on` that TR15 does not take, is one Atom cannot read, and fires nothing until it is written again, which Atom says in its log once for each: also one written before this was built, which fired by its time (above). And that a trigger which comes to be among the first 1,000 by the bytes of their names (not H14's order) takes what the record of changes still keeps since its own last change, as any does (TR18) |
| TR12 | that "at most once a minute" is of a trigger by a time; TR24 for one by a change |
| TR13 | that a failure of following the record of changes is logged once for as long as it lasts, as one of reading the triggers is |
| "The failures it adds", `failures.md` | the fields `on`, `on.under`, `on.kinds`, `on.types` of `trigger.refused` |
| "What is not here": firing more often than once a minute | that a trigger by a change fires as often as once a second |
| F7 | TR22 beside TR8 for what `context.trigger` holds |
| F11 | that firings by a change take eight of the sixteen places at most (TR24) |
| C7, the `Model` | `first`, and `missed` said by it (above); C8 stays as it is |

## What it is not

| | Why not |
| --- | --- |
| A queue that keeps every change | The record of changes forgets (C6), and a firing that failed took its changes with it (TR20). What must reach a flow without fail is not built on a notice; nor does a run that waits make it so, where a message that finds no wait is refused (`the-runs-that-wait.md`, RN6). |
| A change given again | Giving changes again until a run returned asks of every flow that it can be run twice for one change, and of Atom when to stop trying. The next run is told `missed` (TR21). |
| A way for the flow to read the atom | A flow is given nothing to ask Atom with. One that has a token, from the trigger's `params` or from where it was put for it, reads as any program does (`the-flows-atom-runs.md`, "Secrets and settings for a flow"). |
| A webhook sent out | Atom sends nothing to another server when an atom changes. A flow that a trigger runs can; and an address that runs a flow takes one in (F7). |
| What an atom held, or holds | A change says which atom and what happened (C2). |
| A place that is everything | `under` is one atom. Each root is a place; so is a folder that holds all that matters. |
| The removal of what the place lies in, or of the place | TR17: only what lies, or lay, at or below the place matches; and the firing that would be given the place's own removal finds no place, and runs nothing (TR16). Ids are not given again (R4): such a trigger fires no more. |
| A firing held back until the writing has settled | A firing takes what matched when an Atom looked; what comes a moment later is the next firing's. |
| A limit on how much may be written into a place | Not decided (`open-questions.md`). Until it is, a trigger by a change on a place that many may write is theirs to fire. |
| A trigger written by others than the administrators, or run as who changed the atom | As a trigger by a time (`the-triggers.md`, "What is not here"). |
| One order over several triggers | Each trigger takes its changes in their order. Two triggers that match one change are fired in no order. |

## Where it is tested

TR15 to TR24 are in `src/server/triggers-by-change.test.ts`, with two Atoms on one store for
"whichever Atom takes it" (TR20), a record of changes that keeps sixty where a test needs it
to forget (TR18, TR20, TR21), a thousand triggers before one for the trigger that comes
among the first 1,000 (TR11, TR18), and nine triggers on one file for the eight places
(TR24). That a trigger by a change lies under `triggers`, holds nothing and is counted among
the 1,000 is its type's doing, shown for the type in `src/server/triggers.test.ts` (TR1).
`first` is in `contract/rules/changes.ts` and `src/kernel/store.test.ts` (C7).

Not shown by a test: that following reads 10,000 changes at a look at most, and for
sixteen triggers that are behind at most, those it read least far for first (TR24: the
bounds are in the code, `FOLLOWED_AT_MOST` and `BEHIND_AT_MOST`, and no test writes so
much); that a failure of following is logged once for as long as it lasts, and that a store
of a newer Atom ends it (TR13: as firing by a time, whose tests show it for that); what TR19
says of clocks that disagree; that a trigger which is behind is told `missed` where what
it had not read was forgotten while the Atom itself kept up (TR21: the tests show it for an
Atom that fell behind, and for a trigger whose own last change was forgotten); what TR16
says of a token at a firing (the place is asked of the user: no token is there to ask) and
of `system.get` for a place that is a system atom; and what TR17 says of `rbac`.

## In the code

| | |
| --- | --- |
| `src/server/triggers/said.ts` | what a trigger says: `readSaid` (TR2, TR3, TR15), `matches` (TR17) |
| `src/server/triggers/written.ts` | what is asked when one is written: the place after the entry (TR16) |
| `src/server/triggers/follow.ts` | following the record of changes, the claim and the run (TR18 to TR22, TR24) |
| `src/server/triggers/record.ts` | the trigger's record of a trigger by a change: `takingDoc`, `takingOf` (TR20, TR23) |
| `src/server/triggers/asked.ts` | what `firing` answers of one (TR23) |
| `src/server/flows/pool.ts` | `BY_CHANGE_AT_ONCE`: eight of the sixteen places (TR24) |
| `src/kernel/kernel.ts`, `contract/model.ts` | `first` in what `changes` answers (C7) |

## Related

- `the-triggers.md`: a trigger, what it runs, who writes it, a firing by a time (TR1 to
  TR14, built)
- `the-record-of-changes.md`: what a change says, its number, what the record keeps and
  forgets (C1 to C9, built)
- `the-flows-atom-runs.md`: the process a run is in, what a flow is given (F5, F7, F11)
- `open-questions.md`: a limit on what a user writes
- `../where-is-atom-today.md`: the parts of step 6
