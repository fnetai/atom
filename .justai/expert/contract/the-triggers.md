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
  It fires once for each time that is due, whichever Atom on the store sees it; what was
  missed while no Atom ran is not made up; and what a firing came to is kept, the last of
  each trigger. Written by an administrator alone, as an address that runs a flow is. Rules
  TR1 to TR12: designed, not built. A flow run by a change of an atom is not here: it comes
  when the store keeps what changed, with step 6.

queries:
  # Questions
  - "Can Atom run a flow on a schedule?"
  - "How do I run a flow every hour?"
  - "How do I run a flow every night?"
  - "Does Atom have cron?"
  - "Does a trigger run twice when two Atoms share a store?"
  - "What happens to a schedule while Atom is down?"
  - "How do I see whether a scheduled flow ran, and what it came to?"
  - "Can a flow be run when an atom changes?"
  - "Who may make a trigger?"
  - "What is a flow given when a trigger runs it?"
  - "How do I stop a trigger without removing it?"
  - "Are triggers built?"

  # Noun/keyword phrases
  - "trigger atom every at"
  - "triggers root"
  - "GET /api/v1/triggers/<id>/fired"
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
  - "400 trigger.refused"
  - "my scheduled flow ran late after a restart"
---

# The triggers

An address runs a flow when a request comes (`the-flows-atom-runs.md`). A trigger runs one
when a time comes. Nothing of it is built: the rules below are what will be.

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
**run**, the **process** of a file. A **firing** is one time a trigger was due and what
Atom did then. The **epoch** is 1970-01-01T00:00:00Z.

## What is decided, and why

| | Why |
| --- | --- |
| **A trigger says what runs as an address says it.** | One way to say a flow of a version, one way to find the version that may run (F4), one process for a file whoever asks for it (F5). What an administrator let run is run by a request or by a time; nothing else is trusted for either. |
| **When is a number of seconds, counted from the epoch.** | The times a trigger is due are then the same for every Atom that reads it, with nothing kept to know them: `at + k × every`. No time zone, no day of a month, no cron: each is a way to be wrong twice a year, and comes when it is asked for (below). |
| **A firing is claimed in the store.** | Several Atoms may run on one store (G21, ST). The store is the one thing they share: the one that writes first that a time was fired, fires it. |
| **What was missed is not made up.** | A trigger that should have run every minute for an hour that no Atom was there is not run sixty times when one comes back: that is a flood of what nobody waits for. It is run once, for the time that was due last. |
| **A run by a change of an atom is not here.** | Atom keeps what an atom is, not what happened to it: an atom that is removed leaves nothing to say so, and another Atom on the same store hears of no change at all. Running a flow for a change takes the store keeping what changed, which a run that waits for a signal takes too: step 6. A webhook is an address that runs a flow: it is there (F7). |

## The rules

### What a trigger is

| Rule | |
| --- | --- |
| TR1 | **A trigger is an atom under `triggers`.** The root `triggers` (urn `triggers`, of the type `triggers`) holds atoms of the type `trigger` and nothing else; a trigger lies nowhere else (T6), and holds nothing. The root is the seed's, kept as `gateway` is (GW16): not removed, moved, renamed or given another type. A trigger's doc says what runs (`runs`, TR2) and when (`every`, `at`, TR3), and may say `off: true`, which keeps it and fires nothing. There are at most 1,000 triggers: one more is `409 atom.too_many`. |
| TR2 | **What it runs is said as an address says it.** `runs: { of, version?, flow?, params? }` and nothing else in it. `of`, `version` and `flow` are as F1 says them: a name, a version or a range (`*` when not said), and the name of a flow (`main` when not said). `params` is a JSON object, `{}` when it is not said, of at most 64 KiB as JSON writes it, as the body of a request is (F7): it is what the flow is run with, each time. Anything else is `400 trigger.refused` with its `field` (`runs`, `runs.of`, `runs.params`), asked when the trigger is written, as GW6 asks of an address and where it is asked. |
| TR3 | **When is every so many seconds, counted from the epoch.** `every` is a whole number of seconds from 60 to 604,800 (a week). `at` is a whole number of seconds from 0 to less than `every`, 0 when it is not said. The trigger is due at `at + k × every` seconds after the epoch, for every whole `k`: `every: 3600` is on the hour; `every: 86400, at: 10800` is each day at 03:00 UTC. Anything else is `400 trigger.refused` with `field` (`every`, `at`, `off`). The times are the same for every Atom that reads the trigger, and move with nothing: not with when it was written, nor with when it last ran. |
| TR4 | **An administrator writes it.** A request about atoms that leaves a trigger (making it, changing any part of it, changing its type into a trigger's, moving or renaming it) is asked of a member of the administrators and of nobody else, whatever is granted: in a session, or by a token of such a member that names `flow.run`; anyone else is `403 permission.denied`, asked after the shape of the doc and before anything of the entry, as F1 asks it. Then it is asked what GW9 asks: `atom.get` on the entry, else `400 trigger.refused` with `field: "runs.of"`. A trigger that is `off`, or that says nothing an administrator would have to answer for, is asked the same: what is written is what may fire. |

### A firing

| Rule | |
| --- | --- |
| TR5 | **A trigger fires once for each time that is due, whichever Atom sees it.** Each Atom reads the triggers every ten seconds, and looks every second whether one of those it read is due. The time that is due is the latest one that is not after now. Firing it is claimed in the store, in one transaction: what Atom keeps of a trigger says the time it fired last, and an Atom fires a time only where it writes that no later or equal time was fired. So of several Atoms on one store, one fires it. An Atom whose clock is ahead fires it that much early: the times are the store's to agree on only as far as the clocks do. |
| TR6 | **What was missed is not made up, and a new trigger begins with the next time.** Where the time that was due last was fired by nobody (no Atom ran, or none saw it in time), it is fired when an Atom sees it, late, once: the times before it are passed over. A trigger that is seen for the first time, or whose `every` or `at` is another than when it was seen last, is not fired for the time that was due last: what Atom keeps of it begins there, and it fires at the next. So writing a trigger runs nothing by itself, and neither does changing when it is due. A trigger that was `off` and is on again begins the same way. |
| TR7 | **At each firing it is asked again what may run.** As F1 and F4 ask it of an address at each request: the user who wrote the trigger last (R10) is a member of the administrators still, on, and may get the entry; the version is the highest that satisfies and may run, and is not taken back; the flow is one its `runs` says. Where it is not so, nothing is run, and the firing is kept as that (`writer`, `version`, `flow`: TR9). It is asked again before a process is started and before the run is sent, as F6 says of a request. |
| TR8 | **A firing is a run, as a request's is.** In the process of the version's file (F5), which addresses that run flows of it share; one `new Engine(context)` and one `flow(name).run(params)`, with the `params` the trigger says. `context` holds `trigger`: `{ id, name, due }`, `due` the time that was due, as text (`2026-12-13T03:00:00.000Z`), by which a flow can tell a firing it has seen; and `signal` (F10); and no `request`. The run has the time of F10 and its place among the sixteen of F11. Where the process has no place for it, cannot be started, or is not started again yet, the firing runs nothing, and is not tried again: the next is the next time that is due. What the run returns is thrown away. |
| TR9 | **What the last firing came to is kept, and can be asked.** For each trigger, the last firing: the time that was due, when it began and how long it took, and what it came to: `returned`; `refused`, with the status and the name the flow's failure said (F9); `failed`; `timeout`; `unloadable`; `busy`; or that nothing was run, and why (`writer`, `version`, `flow`: TR7). `GET /api/v1/triggers/<id>/fired` answers `{ trigger: { id }, next, last }` to who may get the trigger (`atom.get`): `next` the time it is due next, or `null` where it is `off`; `last` as above, or `null` where it never fired. The firings before the last are not kept. None of it is logged: a flow's failure is an answer to nobody here, and is kept in its place (F14). |

### What bounds it, and what it adds

| Rule | |
| --- | --- |
| TR10 | **What Atom cannot read fires nothing.** A trigger that reached the store another way (the kernel, a snapshot) and says a `runs` or an `every` that TR2 and TR3 do not take fires nothing, as an address that says a `serves` Atom cannot read serves nothing (GW6). |
| TR11 | **What a trigger costs is bounded by what bounds a run.** A firing takes a place as a request's run does: at most sixteen runs in a process (F11), at most as many processes as the settings say (F6). Many triggers due at one time are fired one after another as they are read, and those that find no place are `busy` (TR8). Reading the triggers reads at most 1,000 atoms every ten seconds (TR1). A trigger fires at most once a minute (TR3). |
| TR12 | **The seed, the failure, and a store started before this.** The seed has the root `triggers`, the types `triggers` and `trigger`, a grant list for the root that grants the administrators `role/owner` and nobody else anything, and the folder `fired`, Atom's own, which no request about atoms reaches (W14). The failure it adds is `trigger.refused` (`400`, with `field`). A store that a server started before the seed had these has no root, and so no trigger: the request of TR9 is `404 atom.not_found` there, and nothing fires. |

## The failures it adds

| Name | When | Status |
| --- | --- | --- |
| `trigger.refused` | a request about atoms that leaves a trigger with a `runs`, an `every`, an `at` or an `off` that is none, or that runs a flow of an entry that is not there or that the one who asks may not get; answered with `field` | 400 |

And of the names there are: `permission.denied` (TR4), `atom.too_many` (TR1), `atom.kept`
(the root, TR1), `atom.not_found` (TR9, TR12).

## What other rules gain

With the part that builds it:

- F7, F8, F9: a run by a trigger has no request: nothing of F7's path, query and body, of
  F8, or of F9's answer is asked of it. `context` holds `trigger` in the place of `request`.
- F6: a process is also kept from being ended as idle by a firing, which is a run asked of it.
- W14: `fired` is one more folder no request about atoms reaches.
- T6: a trigger lies under `triggers` alone.
- A33, P8: `flow.run` is also what a token names to write a trigger.
- `how-is-atom-built.md`: a trigger is run by Atom itself, in each Atom's own process, with
  no service beside it.

## What is not here

| | Why not |
| --- | --- |
| A flow run by a change of an atom | Atom keeps what an atom is, not what happened to it (above). It comes with the store keeping what changed: step 6, which needs it for a run that waits. |
| A time said as a calendar says it: a day of a week or a month, a time zone, cron | A number of seconds from the epoch is the same for every Atom and every reader. A calendar's time comes when one is asked for that seconds do not say: the first of a month, a local hour through a change of clocks. |
| Every firing kept, and what each returned | The last of each is kept, to see whether a trigger works. A run as an atom, with what it was given and what it returned, is step 6. |
| A firing tried again | A firing that found no place, or whose flow failed, is over: the next is the next time that is due. Trying again is the flow's own to ask for, with what step 6 brings. |
| Firing more often than once a minute | A flow that is to run all the time is a process of its own, which Atom does not keep: what it starts lives as long as a run is asked of it (F6). |
| Triggers written by others than the administrators | As an address that runs a flow (F1): it comes with the wall. |
| A trigger for each user, run as that user | A flow is run with nothing of who asks (F7); a trigger has nobody who asks. |
| A trigger fired by hand | Asking an address that runs the same flow does that (F7). |

## Related

- `the-flows-atom-runs.md`: what may run (F1 to F4), the process and a run (F5 to F12)
- `the-gateway.md`: addresses, which are how a request runs a flow; a webhook is one
- `the-registry.md`: versions and the marks beside them (G15)
- `the-store-and-its-upgrades.md`: several Atoms on one store
- `open-questions.md`: what is not decided
