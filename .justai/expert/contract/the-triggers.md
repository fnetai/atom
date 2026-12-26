---
tags:
  - atom
  - contract
  - triggers
  - flows
  - hosting
  - flownet

summary: |
  The third of the three parts of step 5: a trigger is an atom that says when Atom runs a
  flow by itself, without a request. It says what runs as an address does (a flow of a
  version an administrator let run) and when: every so many seconds, counted from the epoch.
  It fires once for each time that is due, whichever Atom on the store sees it, decided in
  the store at that moment; what was missed while no Atom ran is not made up; and what the
  last firing of each trigger came to is kept and can be asked. Written by an administrator
  alone, as an address that runs a flow is. Rules TR1 to TR14, built. A trigger
  that says a place in the place of a time, and runs its flow when atoms there change, is
  in a document of its own (`the-triggers-by-a-change.md`, TR15 to TR24, built too).

queries:
  # Questions
  - "Can Atom run a flow on a schedule?"
  - "How do I run a flow every hour?"
  - "How do I run a flow every night?"
  - "Does Atom have cron?"
  - "Does a trigger run twice when two Atoms share a store?"
  - "What happens to a schedule while Atom is down?"
  - "How do I see whether a scheduled flow ran, and what it came to?"
  - "Who may make a trigger?"
  - "What is a flow given when a trigger runs it?"
  - "How do I stop a trigger without removing it?"
  - "Are triggers built?"
  - "Did the Flownet CLI try triggers?"
  - "fnet deploy with a trigger"
  - "How do I try a trigger on my machine?"
  - "Can a trigger run at 3 am local time?"
  - "Why did my trigger fire early, or twice?"
  - "What does came: busy mean?"
  - "What does came: lost mean?"
  - "was fired for a time that is more than its period after now"
  - "says it was written after now, by more than its period"
  - "no trigger is fired: the store is of a newer Atom"
  - "Does a failed scheduled flow run again?"
  - "Can I run a trigger now, by hand?"
  - "Is what I put in a trigger's params secret?"
  - "What happens to what a token wrote when the token is ended?"

  # Noun/keyword phrases
  - "trigger atom every at"
  - "triggers root"
  - "GET /api/v1/triggers/<id>/firing"
  - "firings folder"
  - "time zone"
  - "retry"
  - "trigger.refused"
  - "context.trigger"
  - "scheduled job"
  - "cron job"
  - "timer"

  # Imperative/task forms
  - "Run a flow every five minutes"
  - "Run a flow daily at three in the morning"

  # Symptoms
  - "my trigger did not fire"
  - "my scheduled job did not run"
  - "400 trigger.refused"
  - "my scheduled flow ran late after a restart"
---

# The triggers

An address runs a flow when a request comes (`the-flows-atom-runs.md`). A trigger runs one
by itself: when a time comes, which is what this document says, or when atoms of a place
change (`the-triggers-by-a-change.md`, TR15 to TR24). A trigger by a time runs one
when a time comes. It is built; how to try one on this machine is in
`how-do-i-start-atom.md` ("Trying a trigger").

```text
registry
  @acme
    shop
      1.0.2
      runs:1.0.2                an administrator said: of this version, the flows quote and reindex
triggers
  nightly                       a trigger an administrator wrote:
                                the flow "reindex" of @acme/shop, ^1.0.0, every 86400 seconds at 10800
```

`nightly` runs the flow `reindex` of the newest `1.x` of `@acme/shop` that may run, once a
day at 03:00 UTC, with the params its doc says, whichever Atom on the store is there to see
that time come.

The words are those of `the-flows-atom-runs.md`: an **entry**, a **file**, a **flow**, a
**run**, the **process** of a file. A **trigger** is an atom of the type `trigger`, or of one
that extends it (T2). A time is **due** when it is one of the trigger's times (TR3) and has
come. A **firing** is what Atom does for one time that is due: it **claims** the time in the
store, and then runs the flow, or finds that nothing may run. The trigger's **record** is
what Atom keeps of its last firing (TR9). An Atom **reads** the triggers (waking on commits,
DI14) and **looks** when a trigger is due (sleeping until the next due time, holding no timer when
there are no time-based triggers). The **epoch** is
1970-01-01T00:00:00Z.

## What is decided, and why

| | Why |
| --- | --- |
| **A trigger says what runs as an address says it.** | One way to say a flow of a version, one way to find the version that may run (F4), one process for a file whoever asks for it (F5). What an administrator let run is run by a request or by a time; nothing else is trusted for either. |
| **When is a number of seconds, counted from the epoch.** | The times a trigger is due are then the same for every Atom that reads it, with nothing kept to know them: `at + k × every`. No time zone, no day of a month, no cron: each is a way to be wrong twice a year, and comes when it is asked for (below). |
| **A firing is claimed in the store, and decided there.** | Several Atoms may run on one store (`the-store-and-its-upgrades.md`). The store is the one thing they share: the one that writes first that a time was fired, fires it. And what is fired is decided from the trigger as the store has it in that moment, not from what an Atom read of it some seconds before: tried with two Atoms that had read two versions of one trigger, each undid what the other kept of it at every look, and nothing fired. |
| **Clocks that disagree stop a trigger; they never make it fire more.** | A time is an Atom's own clock's. Letting an Atom fire past a record that another clock wrote was tried, with two clocks two minutes apart: each wrote over the other at every look, and the trigger fired every second. So a record is never moved back, and what waits for a clock to catch up says so. A store that is a server of its own has a clock of its own, which claims and writes will take then. |
| **What was missed is not made up.** | A trigger that should have run every minute for an hour that no Atom was there is not run sixty times when one comes back: that is a flood of what nobody waits for. It is run once, for the time that was due last. |
| **A trigger begins when it is written.** | Its times are fired from the one after it was last written. Nothing has to be kept to know when a trigger is new or was changed: the atom says when it was written (R10), and Atom itself never writes it. |
| **A run by a change of an atom is not here.** | When the triggers were made, Atom kept what an atom is and not what happened to it: an atom that was removed left nothing to say so, and another Atom on the same store heard of no change at all. Running a flow for a change takes the store keeping what changed, which a run that waits takes too. The store keeps it now (`the-record-of-changes.md`, the first part of step 6); a trigger that fires by it is built (`the-triggers-by-a-change.md`). A webhook is an address that runs a flow: it is there (F7). |

## The rules

### What a trigger is

| Rule | |
| --- | --- |
| TR1 | **A trigger is an atom under `triggers`.** The root `triggers` (urn `triggers`, of the type `triggers`) holds triggers and nothing else; a trigger lies nowhere else, and holds nothing: its type says both (T6). The root is the seed's, kept as `gateway` is (GW16, W17): not removed, moved, renamed or given another type. A trigger's doc says what runs (`runs`, TR2) and when: every so many seconds (`every`, `at`, TR3: a trigger by a time), or as atoms of a place change (`on`: a trigger by a change, TR15 in `the-triggers-by-a-change.md`); and it may say `off: true`, which keeps it and fires nothing; what else it says is its writer's own and means nothing to Atom. The type `trigger` says that there are at most 1,000 of it, those of a type that extends it among them (T7): one more is `400 type.refused`, as T7 answers. A type that extends `trigger` is written as any type is, by who may write under `types`, which the seed gives to the administrators alone: changing it so that it extends `trigger` no more stops the triggers of that type without one of them being written. |
| TR2 | **What it runs is said as an address says it.** `runs: { of, version?, flow?, params? }` and nothing else in it. `of`, `version` and `flow` are as F1 says them: a name, a version or a range (`*` when not said), and the name of a flow (`main` when not said). `params` is a JSON object, `{}` when it is not said, of at most 64 KiB as JSON writes it (the bytes of `JSON.stringify` of it, in UTF-8): it is what the flow is run with, each time. It is no secret: whoever may get the trigger reads it, and a snapshot carries it. Anything else is `400 trigger.refused` with its `field` (`runs`, `runs.of`, `runs.version`, `runs.flow`, `runs.params`): the type `trigger` says nothing of what a trigger's doc holds, so that it is this one failure that answers. |
| TR3 | **When is every so many seconds, counted from the epoch.** Of a trigger by a time, which says `every` and no `on` (TR15 says which a trigger is, and that it is one of the two). `every` is a whole number of seconds from 60 to 604,800 (a week). `at` is a whole number of seconds from 0 to less than `every`, 0 when it is not said. The trigger's times are `at + k × every` seconds after the epoch, for every whole `k`: `every: 3600` is on the hour; `every: 86400, at: 10800` is each day at 03:00 UTC. `off` is `true` or `false`. Anything else is `400 trigger.refused` with `field` (`every`, `at`, `off`). The times are the same for every Atom that reads the trigger, and move with nothing: not with when it was written, nor with when it last ran. |
| TR4 | **An administrator writes it.** A request about atoms that leaves a trigger (making it, changing any part of it, `off` too, changing its type into a trigger's, moving or renaming it) is asked TR2, and TR3 or TR15, of the atom as the request leaves it, where GW6 is asked of an address: after the permissions on the atom and what the types ask (W2, T12). Then it is asked of a member of the administrators and of nobody else, whatever is granted: in a session, or by a token of such a member that names `flow.run`; anyone else is `403 permission.denied`, asked before anything of the entry, as F1 asks it. Last it is asked what GW9 asks: `atom.get` on the entry, else `400 trigger.refused` with `field: "runs.of"`, an entry that is not there and one that may not be got alike; and of a trigger by a change, after the entry, its place (TR16). Removing a trigger is asked as removing any atom is (`atom.delete`): it stops a firing and starts none. Atom itself never writes a trigger: who wrote it last (R10) is always the administrator who did. |

### A firing

| Rule | |
| --- | --- |
| TR5 | **A trigger fires once for each time that is due, whichever Atom sees it.** Each Atom reads the triggers on relevant commits (holding no timer when there are no time-based triggers, DI14) and sleeps until the next trigger is due (at most 60 seconds at a time). What is fired is decided in the store, in one transaction for all that an Atom finds due at one look: the trigger is read again as the store has it then, and its time is claimed by writing its record, before anything is run. The record is written as R12 says a change is that expects the one before it: where another Atom wrote it meanwhile, or made it first, the write is refused, alone among the claims of that look, and that is no failure: the other Atom fired the time. So of several Atoms on one store one fires a time. A claim the store could not take in time (`store.busy`) is tried at the next look, while that time is still the one to fire. A time is claimed by an Atom's own clock, and a record is never moved back: where the record says a time after an Atom's own now, that Atom fires nothing for that trigger until its clock has passed it, and where that time is more than one of the trigger's periods (`every`) ahead it says so in the log, once for that trigger. So clocks that disagree stop a trigger and say so; they never make it fire more. While the store is a file, the Atoms on it are on one machine and read one clock. |
| TR6 | **The time that is fired is the latest that is due, after the trigger was last written.** At a look, a trigger's time is the latest of its times that is not after now. It is fired where the trigger is not `off`, was last written before that time (`updated_at`, R10, to the millisecond: one written in the very moment of its time is not before it), and its record says no later or equal time. So what was missed is not made up: where no Atom ran, or none saw a time, the latest is fired when one sees it, late, once, and the times before it are passed over. And a trigger begins when it is written: making one, changing any part of it, renaming it, or switching it on again fires nothing for a time that had come before; its first firing is the next of its times. A trigger that says it was written after an Atom's own now was written by another clock, or by many writes in one moment (R10 moves that time forward at each): it fires nothing until that Atom's clock has passed it, which is said in the log once where it is more than a period ahead; removing it and making it anew begins it by the clock of the Atom that is asked. |
| TR7 | **At each firing it is asked again what may run.** In the transaction that claims the time, as F1 and F4 ask it of an address at each request: the user who wrote the trigger last (R10) is a member of the administrators still, on, and may get the entry (`writer`); the version is the one F4 gives: the highest that satisfies and may run, and nothing where that one is taken back (`version`); the flow is one its `runs` says (`flow`). Where it is not so, the time is claimed and nothing is run; the record says which (TR9). And as F6 says of a request, all of it is asked again before a process is started and once the file loaded, and of the trigger too: where the trigger is no more there, is `off`, or was changed since the claim (it counts its changes, R12), nothing is run (`trigger`); where one of the three above is no more so, that one is said. A trigger by a change is asked its place too, and says `place` (TR16). |
| TR8 | **A firing is a run, as a request's is.** In the process of the version's file (F5), which addresses that run flows of it share; one `new Engine(context)` and one `flow(name).run(params)`, with the `params` the trigger said when its time was claimed. `context` holds `trigger`, of a firing by a time `{ id, name, due }` (of one by a change `{ id, name, changes, missed }`, TR22), `due` the time that was claimed, as text (`2026-12-13T03:00:00.000Z`), by which a flow can tell a firing it has seen; and `signal` (F10); and no `request`. The run has the time of F10 and its place among the sixteen of F11. The firings of one look are started one after another, none waiting for another's run. Where the process has no place for it, is not started again yet, or its file cannot be unpacked now, the firing runs nothing, and is not tried again: of a trigger by a time, the next is the next time that is due (of one by a change: TR20). What the run returns is thrown away. A firing is the first leg of a run: `context` holds `run` and `wait` too, and a firing whose leg waits is kept as a run (`the-runs-that-wait.md`, RN1, RN4). |
| TR9 | **A trigger has one record: what its last firing came to.** It lies in the folder `firings`, Atom's own, which no request about atoms reaches (W14): one atom for each trigger that fired (and, of a trigger by a change, for each that changes were read for: TR20), of the type `trigger.firing`, named by the trigger's id (so that what a flow's failure was named is kept there as `said`, and answered as `name`, TR10). Of a trigger by a time (of one by a change: TR23) it says `due`, the time that was claimed; `began`, when; `took`, how many milliseconds the firing took, or `null` while its run is on its way; and `came`, what it came to: `running`; `returned` (a value, or nothing: F9's `200` and `204`); `refused`, then with the `status` and the `name` the flow's failure said (F9); `failed`; `timeout`; `unloadable` (the file does not load, its process is not started again yet, or it has no flow of that name: F9, F11); `busy` (no place in the process or among the processes, or its file could not be unpacked then: F6, F11, GW12); or `nothing`, then with `why`: `writer`, `version`, `flow` or `trigger` (TR7). It is written when the time is claimed and again when the run ended, the second time as a change that expects the record as the claim left it (R12): a run that outlasted the next time, or whose record is gone, writes nothing. Up to nine prior firings are retained in `history` on the same record atom (bounded to 10 recent firings total for Activity `AC4`, cleared on change-trigger revision resets per `TR18`, and omitted when empty); `GET /api/v1/triggers/<id>/firing` (`TR10`) continues to answer `last` alone. A record whose trigger is no more there is removed by whichever Atom next reads the triggers, each in a transaction that asks again that its trigger is not there. Where the leg waited: `waiting`, with `run`, the id of the run that is kept (RN4), written in the transaction that makes the run; nothing more is written to the record of that run, and where the run could not be kept the firing `failed` (RN5). |
| TR10 | **What the last firing came to can be asked.** `GET /api/v1/triggers/<id>/firing` is a request of the API (W1), asked as any is: it answers `{ trigger: { id }, off, next, last }` to who may get the trigger (`atom.get`); an id that names no trigger, and a trigger that may not be got, are `404 atom.not_found` alike (W3). Of a trigger by a time (TR23 says what is answered of one by a change, which has no `next`), `next` is the next of its times after now, as text, or `null` where it will not fire: it is `off`, says what Atom cannot read, or is past the first 1,000 (TR11). `last` is the record as TR9 says it (`due`, `began`, `took`, `came`, and `status` and `name`, or `why`), the times as text, or `null` where it has none. A `running` that began longer ago than a firing may take on any Atom of the store (the ten seconds a file has to load, the four minutes that a run may be let at most, and fifteen seconds for unpacking: F6, F10, F14) is answered `lost`: the Atom that began it stopped, or could not write what it came to (TR13). To who may not get the entry, `last` says of a `refused` no `status` and no `name`, and of a `nothing` the `why` `entry` in the place of `writer`, `version` or `flow`: those tell of the entry's versions (as `served` does, F13). It fires nothing. Of a `waiting`, `last` says `run`: what the run came to is asked of the run (RN15). |

### What bounds it, and what it adds

| Rule | |
| --- | --- |
| TR11 | **What Atom cannot read fires nothing, and what came another way fires as it says.** A trigger that reached the store past the requests about atoms (the kernel, a snapshot) and says a `runs`, an `every`, an `at` or an `off` that TR2 and TR3 do not take, or an `on` that TR15 does not take (a time and a place both among them: as a trigger written before triggers by a change were built may say, which fired by its time then), fires nothing, and of one that says `on` Atom says so in its log, once for each for as long as it is so. It fires nothing, as an address that says a `serves` Atom cannot read serves nothing (GW6). One that can be read is fired as any other, answered for by whoever it says wrote it last: TR4 was not asked of it, and TR7 is. One that names nobody, as a trigger a snapshot made does, has no writer to answer for it and runs nothing (`writer`) until an administrator writes it. Where more than 1,000 triggers lie under `triggers`, the first 1,000 by the bytes of their names (not H14's order) are read, each by its name, however long what they say, and the others fire nothing. One that comes to be among the first 1,000, as another went, is read from then: by a time it fires at its next time, and by a change it takes what the record of changes still keeps since its own last change, as any does (TR18). |
| TR12 | **What a trigger costs is bounded by what bounds a run.** A firing takes a place as a request's run does: at most sixteen runs in a process (F11), at most as many processes as the settings say (F6); a firing that finds none is `busy`. Reading the triggers reads at most 1,000 atoms when triggers change; a look claims what is due in one transaction, in which an entry that several of those triggers name is read once; a trigger by a time fires at most once a minute (TR3; one by a change: TR24), and writes its record twice for it. What firings cost the addresses beside them is their writer's to weigh: a flow that never returns is ended with its process after the time of F10, and with it the runs that addresses had on their way in it; triggers that are due at one time take the places of a process that addresses share; and after Atom was stopped for long, every trigger that missed a time fires at once when it starts. |
| TR13 | **Firing has no request behind it, and stops as Atom does.** It is one of the two things Atom writes of its own accord; the other is looking after the runs that wait (RN18 of `the-runs-that-wait.md`). It begins when Atom has started, and ends before the store is closed: no claim is begun after Atom was told to stop, and a run that ends after it writes no record: the record stays as the claim wrote it (`running`), as it does where Atom ended without stopping, and is answered `lost` once a run could be on its way no more (TR10). Where the store has no `triggers` or no `firings`, nothing fires, and nothing is said of it. A store this Atom may not write (`store.too_new`, ST12) ends it, said once. A failure of Atom's own in it is logged once for as long as it lasts, not at every look: one of reading the triggers until a reading holds again, one of following the record of changes until a look of it holds again (TR19), one of a look's claims until a look's claims hold again (`store.failed`), one of starting a run (a process that cannot be started at all, F14) until a run returns; and the firing it struck is `failed`; what a flow came to is in the record and in no log (F14). |
| TR14 | **The seed, the failure, and a store started before this.** The seed has the root `triggers`, the types `triggers`, `trigger` (which says 1,000 and that it holds nothing, TR1) and `trigger.firing` (a record's, TR9), a grant list for the root that grants the administrators `role/owner` and nobody else anything, and the folder `firings`, kept and out of reach as `uploads` and `archives` are (W14, W17): no request about atoms reads or changes what is in it or the folder itself (`404`), and none gives it a grant list. The failure it adds is `trigger.refused` (`400`, with `field`). A store that a server started before the seed had these (revision 7) gains them at the next start of an Atom whose seed has them (`the-seed-upgrades.md`, SU5, SU9); only where `triggers` or its types are absent is writing a trigger `400 type.unknown`, the request of TR10 `404 atom.not_found`, and nothing fires. |

## Tried with the Flownet CLI

On 2026-12-13 the Flownet CLI 1.40.0 was tried against Atom's main as it stood after these
rules (TR1 to TR14) were built (8bd0b36), on macOS with Bun 1.4.5: run and reported from the CLI's side,
and not repeated here. A flow project was published with the released `fnet deploy` and let
run; one of its flows writes down what it was run with, as what a firing returns is thrown
away. Five triggers were written with the token that names `flow.run`, each for every
minute: two that run that flow, one whose flow fails saying a status, one whose flow fails
saying none, and one that is `off`.

| | What was seen |
| --- | --- |
| Writing | The publishing token was refused (`403`). Right after each was written, `firing` said the next whole minute as `next` and `last: null`: nothing ran at the write. |
| A firing | At the minute, 0.3 s after it, the flow was run with `trigger` (`id`, `name`, `due`: that minute as text), a signal, the trigger's params, and no request; a minute later again, with the next minute as `due`. The same flow asked at an address before was given the request and no trigger. |
| Two triggers due at one second | The two that run the same flow were each fired, a millisecond apart, with the same `due` and each its own `id`: `due` and `id` together name a firing. |
| What `firing` said | Of the two: `returned`, in 6 and 7 ms. Of the third: `refused` with `status: 409` and the name the flow's failure said. Of the fourth: `failed`, and nothing more. Of the fifth, which is `off`: `next: null`, and it never fired. |
| Not tried | `at`, an `every` other than a minute, changing a trigger, a version taken back under one (`nothing` and its `why`, and `entry` for who may not get the entry), a run past its time (`timeout`), a file that does not load (`unloadable`), a firing while the process is busy or gone (`busy`, `lost`), more triggers than 1,000, a second Atom on the store, a node project under a trigger. |

## The failures it adds

| Name | When | Status |
| --- | --- | --- |
| `trigger.refused` | a request about atoms that leaves a trigger with a `runs`, an `every`, an `at`, an `on` or an `off` that is none (TR15: `field` may be `on`, `on.under`, `on.kinds`, `on.types`), a place that is not there or that the one who asks may not get (`on.under`, TR16), or that runs a flow of an entry that is not there or that the one who asks may not get; answered with `field` | 400 |

And of the names there are: `permission.denied` (TR4), `type.refused` (one more trigger than
1,000, TR1), `atom.kept` (the root and `firings`, TR1, TR14), `atom.not_found` (TR10),
`type.unknown` (TR14).

## What other rules gain

Each is said in its own rule now: F7 (what `context` holds for a request, and TR8 for a
firing), W1 and the table of requests (`…/firing`), W14 and W17 (`firings` out of reach,
`triggers` and `firings` kept), A33 and `permissions.md` (`flow.run` is also what a token
names to write a trigger), the failure in `failures.md`. What F6, F14 and W5 say holds of a
firing as it does of a request's run: a firing is a run asked of a process; a process that
cannot be started is logged, with no request to answer `500` (TR13). T6, T7 and T11 say of
the two types what they say of any: where a trigger lies, its count, that they are kept.

## What is not here

| | Why not |
| --- | --- |
| A flow run by a change of an atom | Not in this document: a trigger that says a place in the place of a time (`the-triggers-by-a-change.md`, TR15 to TR24). |
| A time said as a calendar says it: a day of a week or a month, a time zone, cron | A number of seconds from the epoch is the same for every Atom and every reader. A calendar's time comes when one is asked for that seconds do not say: the first of a month, a local hour through a change of clocks. |
| Every firing kept, and what each returned | Only the last firing and up to nine prior firings are kept on the trigger's record (`history`, ten recent firings total for Activity `AC4`), never an unbounded log or what each returned. A run that waits is kept as an atom, with what it came to (`the-runs-that-wait.md`); a firing that does not wait keeps only its bounded record (TR9). |
| A firing tried again | A firing that found no place, or whose flow failed, is over: the next is the next time that is due. Trying again is the flow's own: it waits for a time, and goes on (`the-runs-that-wait.md`, RN2, RN12). |
| A trigger by a time that fires more often than once a minute | A flow that is to run all the time is a process of its own, which Atom does not keep: what it starts lives as long as a run is asked of it (F6). A trigger by a change fires as often as once a second, when what it watches changes (TR24). |
| Triggers written by others than the administrators | As an address that runs a flow (F1): it comes with the wall. |
| A trigger that fires though clocks disagree | TR5 and TR6: it waits, and says so. One clock for all that write a store comes with a store that has one. |
| What a token wrote, taken back with the token | A trigger, an address that runs a flow and a `runs` are their writer's: the user is asked again each time (TR7, F1, F4), and not the token it wrote them with. Ending a token that was lost ends nothing it wrote: that is found by who wrote it and when (R10), and taken back by hand, or all at once by switching the user off. Saying which token wrote an atom is not decided: the record of changes says the user, and forgets (`the-record-of-changes.md`). |
| A secret for a trigger | `params` is read by whoever may get the trigger (TR2). Secrets for flows run by a trigger are built in `the-vault.md` (VT1 to VT17), where a leg reads bound sealed secrets via `context.secret(name)`. |
| A limit on how many firings begin at one time | The places of a process and the number of processes bound it (TR12); a firing that finds none is `busy`, and is over. Spreading what is due at one time comes when many triggers are written for the same second and that hurts. |
| A trigger for each user, run as that user | A flow is run with nothing of who asks (F7); a trigger has nobody who asks. |
| A trigger fired by hand | Asking an address that runs the same flow does that (F7). |

## Related

- `the-triggers-by-a-change.md`: a trigger that says a place, and runs its flow when atoms
  there change (TR15 to TR24)
- `the-flows-atom-runs.md`: what may run (F1 to F4), the process and a run (F5 to F12)
- `the-gateway.md`: addresses, which are how a request runs a flow; a webhook is one
- `the-registry.md`: versions and the marks beside them (G15)
- `the-store-and-its-upgrades.md`: several Atoms on one store
- `open-questions.md`: what is not decided
