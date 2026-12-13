---
tags:
  - atom
  - contract
  - runs
  - flows
  - orchestration

summary: |
  Designed, not built: the third of the three parts of step 6. A run of a flow will be able
  to wait: for a message, for a time, or for whichever comes first. A run that waits is kept
  as an atom, with what the flow asked Atom to keep; it goes on in a new leg when the message
  or the time comes, in whichever Atom on the store is there then, also after a restart. A
  leg is a run as a run is today; what the flow knows after a wait is what it asked to be
  kept. A leg that was lost with its Atom is run again, and told so. A message is sent to a
  run by its id, by who may open what began it. Rules RN1 to RN18.

queries:
  # Questions
  - "Can a run of a flow wait for something in Atom?"
  - "Does a run go on after Atom restarts?"
  - "How do I send a message to a run?"
  - "How does a flow say that it waits?"
  - "What is context.wait?"
  - "What is context.run?"
  - "What is a leg of a run?"
  - "Can a flow sleep until tomorrow in Atom?"
  - "How do I get what a run returned after it waited?"
  - "What does 202 mean from an address that runs a flow?"
  - "Does Atom keep the memory of a flow while it waits?"
  - "Is a leg run twice?"
  - "How long may a run wait?"
  - "Who may send a message to a run?"
  - "Is a run that waits built?"
  - "Does Atom have durable execution, or workflows that survive a restart?"

  # Noun/keyword phrases
  - "run that waits"
  - "durable run"
  - "leg"
  - "context.run context.wait"
  - "run.message run.kept run.again"
  - "POST /api/v1/runs/<id>/message"
  - "GET /api/v1/runs/<id>"
  - "ATOM_RUNS ATOM_RUN_DAYS"
  - "human approval step"
  - "long-running workflow"
  - "timer"

  # Imperative/task forms
  - "Make a flow wait for an approval"
  - "Go on with a run when a payment comes"

  # Symptoms
  - "409 run.not_waiting"
  - "429 run.too_many"
  - "my flow lost its variables after the wait"
---

# The runs that wait

**Designed, not built.** Nothing of this is in the code: a run is as long as its request or
its firing today, and what a flow returns is its answer, whatever it is
(`the-flows-atom-runs.md`, `the-triggers.md`). The rules below say what will be built; "is",
"runs" and "answers" in them are the design's.

It is the third of the three parts of step 6 (`../where-is-atom-today.md`), after the store
keeping what changed (`the-record-of-changes.md`) and a trigger by a change
(`the-triggers-by-a-change.md`), which are built. With it the step is done: a run goes on
after a restart.

```text
a request to an address              leg 1: the flow "order" is run with its params
                                     it returns: wait for "paid", until tomorrow noon, keep { cart }
                                     the request is answered 202, with the id of the run
runs
  4fGh…                              the run, kept: where it waits, what it keeps, what began it

a message "paid" to the run 4fGh…    leg 2: the same flow, the same params, and
                                     run: { id, leg: 2, kept: { cart }, message: { name: "paid", data } }
                                     it returns a value: the run is over, and its value is kept to be asked
```

The words are those of `the-flows-atom-runs.md`: an **entry**, a **file**, a **flow**, the
**process** of a file. A **run** there is one `new Engine(context)` and one
`flow(name).run(params)`; here that is a **leg**, and a **run** is one leg or several, of one
flow with one set of params. A leg **waits** when it returns what `context.wait` gave it
(RN2). A run that has waited is **kept**: it is an atom under `runs`. A **message** is a name
and what comes with it, sent to a kept run by its **id**. A leg is **owed** when what a run
waits for has come and its next leg has not begun. A run is **over** when a leg returned a
value, failed, or could not be begun for good. What **began** a run is the address, or the
trigger, whose request or firing was its first leg.

## What is decided, and why (designed)

| | Why |
| --- | --- |
| **A run that waits is made of legs, and Atom keeps what lies between them.** | A flow's memory is in its process, which Atom ends when it likes (F6) and which ends with Atom. So nothing waits in a process: a leg ends, and what the run needs after the wait is what the flow asked Atom to keep. Each leg is a run as the processes run one today, with its time (F10) and its place (F11). |
| **The flow says that it waits by what it returns.** | `context.wait(...)` gives back something that only Atom's caller can make; a leg that returns it waits. Returned and not thrown: a thrown value is caught by whatever catches on its way, and tried again by whatever tries again. What it is cannot be made by a flow out of data, so no value a flow means to return is taken for a wait. |
| **Atom keeps data, not a place in the flow.** | What is kept is JSON the flow chose. Where in itself a flow goes on is the flow's own: it reads `run.leg`, `run.kept` and `run.message` and decides. An engine can keep its own place there (the Flownet engine: the step to go on with, and the variables), and Atom needs to know nothing of it. |
| **A leg that was lost is run again; a leg is never run twice at once.** | A run that could not go on after its Atom stopped would not be one that waits. So a leg whose Atom went away is begun again, and told that it is (`again`): what a leg does has to bear being done twice, as far as it had come. That it is not run by two Atoms at once is decided in the store, as a firing is. |
| **What it waits for is a message or a time.** | A message is what comes from outside: a person's answer, another system's call. A time is a wait that ends by itself. Both together is a message with a last moment for it. A wait for a change of an atom is a trigger by a change that sends a message; it is not a third kind. |
| **A message is sent by who may open what began the run, and knows the run's id.** | The id is long and made by chance, and given only in the answer that said the run waits: who holds it was handed it by the flow's caller. And the permission is the one that let the run begin: no new one to grant. What a message says is the sender's own, and the flow's to check. |
| **A run has an end, and there are so many at most.** | A run that waits is an atom that Atom has to look at when its time comes. So a run lives thirty days at most and there are ten thousand kept at most, unless the start settings say otherwise; one more is refused where it would begin to wait. |

## The rules (designed)

### A leg that waits

| Rule | |
| --- | --- |
| RN1 | **Every leg is given `run`, and a way to wait.** `context` holds, beside what it held (F7, TR8, TR22), `run`: `{ id, leg, again, kept, message }`, and `wait`, a function. `id` is the run's: 22 characters of `A-Z a-z 0-9 _ -`, made by chance for each run, the same in all its legs. `leg` is which leg this is: 1 for the first. `again` is how many times this leg was begun before (RN10): 0 unless it was lost. `kept` is what the leg before asked to be kept, and `message` the message that ended its wait, `{ name, data }`; both are not there in a first leg, and `message` is not there where a time ended the wait. Every leg of a run is given the same `params`, and the same `request` or `trigger`, as its first. |
| RN2 | **A leg waits by returning what `wait` gave it.** `context.wait({ for, until, keep })` gives back a value that the leg returns from `run(params)` to say that the run waits. `for` is a name, or a list of one to eight names, each once: the messages that end the wait (a name is 1 to 64 of `a-z 0-9 . _ -`). `until` is a time, as text (`2026-12-14T12:00:00.000Z`): when the wait ends by itself. One of the two is said, or both. `keep` is a JSON value: what the next leg is given as `kept`; nothing where it is not said. `wait` fails, inside the flow where it can be caught, where what it is given is none of this: a `for` or an `until` that is none, neither of them, a `keep` that JSON cannot write or that is longer than 64 KiB written, an `until` after the run's end (RN12). A leg that returns anything else is over as F9 says a run is; one that returns what another call of `wait` gave, in another leg or another run, has failed. |
| RN3 | **A run that waits is kept as an atom.** When a first leg waits, Atom makes the run: an atom of the type `run` under the folder `runs`, named by the run's id. `runs` is Atom's own, out of reach of the requests about atoms and kept, as `firings` is (W14, W17). The run says what began it (the id of the address or of the trigger), the user who answers for it (RN9), the entry, the version and the file that are run and the flow (RN9), the `params`, the `request` or the `trigger` of its first leg, which leg it is at, what it waits for, what it keeps, when it began and when it ends (RN12). It is written in one transaction with nothing else; where it cannot be made (RN13, RN18) the leg has failed. |
| RN4 | **A request whose leg waits is answered `202`.** With `{ "run": { "id" }, "waits": { "for", "until" } }`, as the leg said them (`for` a list, or not there; `until` as text, or not there), and `Location: /api/v1/runs/<id>`; with `Cache-Control: no-store`, as F9 answers. A firing whose leg waits says so in the trigger's record: `came: "waiting"`, and `run`, the id (TR9, TR23); it is a firing that returned, for what a trigger by a change is owed (TR21). |

### What ends a wait

| Rule | |
| --- | --- |
| RN5 | **A message ends a wait that names it.** `POST /api/v1/runs/<id>/message` with `{ "name", "data"? }`: `name` as RN2 says a name, `data` a JSON value of at most 64 KiB written, nothing where it is not said; anything else in the body is `400 input.invalid`. Where the run waits and `name` is one of its `for`, the message is taken: it is written to the run, with who sent it and when, a leg is owed (RN7), and the answer is `202` with `{ "run": { "id" }, "leg" }`, the leg that is owed. Where the run is kept and does not wait for that name (it waits for others, or for a time alone, a leg of it is owed or on its way, or it is over), `409 run.not_waiting`: a message that comes when nobody waits for it is not kept for later. One message is taken for one wait: of two that come at once, one is taken and the other is `409`. |
| RN6 | **Who may open what began the run may send it a message.** The request is asked as any of the API (W10 to W12, A33). Where the run was begun at an address, the one who asks holds `address.open` on that address, as a request to it is asked (GW7): the guest too, where the address is open to all. Where it was begun by a trigger, the one who asks is a member of the administrators; with a token, one that names `flow.run`. A run that is not there, one whose address or trigger is gone, and one that the one who asks may not send to, are `404 atom.not_found` alike. Knowing the id is what lets one say which run: nothing lists the runs. |
| RN7 | **A time ends a wait by itself, and a leg that is owed begins at the next look.** A run that waits `until` a time is owed a leg when that time has come, by the clock of an Atom that looks: every second (TR5). A leg that is owed is begun by whichever Atom sees it first, at its next look, or at once by the Atom that took the message (RN8). |

### The next leg

| Rule | |
| --- | --- |
| RN8 | **A leg is begun once, whichever Atom begins it.** Beginning a leg is a claim in the store, as a firing's (TR5): in one transaction the run is read as the store has it, and written as a change that expects it as it was read (R12), saying that the leg is on its way, which one, and when it began. Where another Atom wrote the run meanwhile, the write is refused and nothing is run. What an Atom knows of a run in its memory is changed only when that transaction has held. The leg is then run as RN1 says, in the process of the run's file (F5), with the time of F10 and a place among the sixteen of F11. |
| RN9 | **Every leg is of the version the run began with, asked again.** The run keeps the entry, the version by its number, the archive and its file, and the flow, as they were when its first leg began (F4), and the user who answered for what began it then (F1, TR7). Before a leg is begun it is asked again, in the claim: that user is a member of the administrators still and on, and may get the entry; the version still has the `runs` that an administrator said, for that file and that flow, and is not withdrawn (F2, F4). Where it is not so, no leg is begun and the run is over: `refused`, with `why`: `writer`, `version` or `flow`. A version that was taken back (yanked) after the run began runs its legs still: taking back says what a range gives from now, and the run was given its version. |
| RN10 | **A leg that was lost is begun again, three times at most.** A leg that is on its way for longer than a leg may be (the ten seconds a file has to load, the four minutes that a run may be let at most, and fifteen seconds: TR10) was lost with its Atom: it is owed again, by whichever Atom sees that, with `again` one more. So what a leg does may be done twice as far as the lost one had come: a flow that must not do a thing twice keeps what it did, by the run's `id` and `leg`, where it does it. A leg that was lost three times is not begun a fourth: the run is over, `failed`, with `why: "lost"`. Whether a leg may still be on its way is judged by an Atom's own clock against the time the claim wrote: while the store is a file, the Atoms on it read one clock (TR5). A leg that ends after it was taken for lost writes nothing: its write expects the run as its own claim left it. |
| RN11 | **What a leg came to is written to the run.** It waits again (RN2): what it waits for and what it keeps take the place of what the run had. It returned a value, or nothing: the run is over, `returned`, and the value is kept as JSON wrote it, where that is at most 256 KiB (longer, or what JSON cannot write: `failed`). Its flow failed saying a status (F9): over, `refused`, with that `status` and `name`. It failed otherwise, its time passed, or its file does not load or has no such flow: over, `failed`, `timeout` or `unloadable`. It found no place (F6, F11, GW12): the leg is owed still, and begun at a later look: finding no place is not a leg lost. The write expects the run as the claim left it; a first leg that did not wait leaves no run (RN3). |

### What bounds it, and what is asked

| Rule | |
| --- | --- |
| RN12 | **A run ends.** A run lives thirty days from when its first leg began, unless the start settings say otherwise (`ATOM_RUN_DAYS`, 1 to 365): its `ends` is written when it is made. A wait's `until` is no later than that (RN2). A run that is not over at its end is over then, `expired`, by whichever Atom sees it: no leg of it is begun after. A run has 10,000 legs at most: a leg that would be one more is not begun, and the run is over, `failed`, with `why: "legs"`. |
| RN13 | **There are so many runs at most, and a run that is over is kept for a week.** Ten thousand runs are kept at most, those that are over among them, unless the start settings say otherwise (`ATOM_RUNS`, 1 to 100,000): a first leg that waits where there are so many has failed, and its request is answered `429 run.too_many`. A run that is over is kept for seven days from when it was over, so that what it came to can be asked (RN14), and then removed by whichever Atom sees it, in a transaction that asks again that it is over so long. |
| RN14 | **What a run is at can be asked by who may send it a message.** `GET /api/v1/runs/<id>` answers, to whom RN6 lets send it one (`404` alike else): `{ "run": { "id" }, "state", "leg", "began", "ends" }`, with `waits` (`for`, `until`) where it waits, and where it is over what it came to: `value` where it returned one, `status` and `name` where it refused, `why` where it says one. `state` is `waiting`, `owed`, `running`, or what it is over as: `returned`, `refused`, `failed`, `timeout`, `unloadable`, `expired`. Nothing of the `params`, of what it keeps, or of a message is answered: those are the flow's. With `Cache-Control: no-store`. |
| RN15 | **Every Atom looks after the runs, by the record of changes.** An Atom knows the runs that are not over: when it starts it reads them, and after that it follows the record of changes (C7) for what is written under `runs`, by itself and by others, and reads a run anew when a change of it is met. A follower that fell behind what the record keeps reads the runs anew. At each look it begins the legs that are owed (RN7), takes the legs that were lost (RN10), ends the runs past their end (RN12), and removes those that were over for a week (RN13): at most a hundred of each at a look, those that waited longest first. |
| RN16 | **What a run costs is bounded.** A run's atom holds its `params` (64 KiB, F7), the `request` or the `trigger` of its first leg (TR22), what it keeps (64 KiB), a message (64 KiB) and a value (256 KiB): within what an atom holds (R13). A leg takes a place as any run does (F11); a leg that finds none is owed still, and tried again at each look, at most once a second for a run. Looking after the runs reads the changes under `runs` and, at a look, at most four hundred runs. Each leg writes its run twice, and a message once; those are changes (C1), of `runs`, which no trigger by a change matches (TR17). |
| RN17 | **Looking after the runs has no request behind it, and stops as Atom does.** As firing (TR13): it begins when Atom has started; no leg is begun after Atom was told to stop, and a leg that ends after it writes nothing: it is lost, and begun again by an Atom that is there (RN10). A store this Atom may not write ends it, said once. A failure of Atom's own in it is logged once for as long as it lasts; what a leg came to is in the run and in no log (F14). |
| RN18 | **The seed, the settings, the failures, and a store started before this.** The seed has the folder `runs` and the type `run`. The start settings are `ATOM_RUNS` and `ATOM_RUN_DAYS`. The failures are `run.not_waiting` (`409`) and `run.too_many` (`429`). A store that a server started before the seed had `runs` keeps none: there a leg that waits has failed (`502 flow.failed` for a request, `failed` for a firing), the requests about a run are `404`, and nothing is looked after. |

## What a flow has to know (designed)

| | |
| --- | --- |
| Nothing of its memory is kept | Variables, open connections, timers: all of it ends with the leg. What the next leg needs is in `keep`. |
| A leg may be run again | After its Atom stopped (RN10): `run.again` says so. What must not be done twice is kept by the run's `id` and `leg`, where it is done. |
| A message is as trustworthy as who may open what began the run | Its name and its data are the sender's (RN6). A flow checks what a message says as it checks a request. |
| The id of a run lets its holder send it messages and ask what it came to | With the permission to open what began it. It is given in the `202`, and to the flow as `run.id`: where the flow sends it is the flow's to weigh. |
| Every leg begins the flow anew | With the same `params` and the same `request` or `trigger`. A flow that waits reads `run.leg` first. |

## What it is not

| | Why not |
| --- | --- |
| A place in the flow that Atom keeps | Atom keeps what `keep` says. Going on at a step is the engine's to build on that (the Flownet CLI: a step that waits, kept with the step to go on with). |
| Two waits at once in one run | A leg returns one wait. Branches that each wait are runs of their own, or one wait for several names. |
| A message kept for a wait that comes later | `409 run.not_waiting` (RN5). The sender asks again, or the flow waits before it lets the id out. |
| A wait for a change of an atom | A trigger by a change that sends a message to a run does it (`the-triggers-by-a-change.md`), once a flow can send one: a flow is given nothing to ask Atom with yet. |
| A list of the runs, and a run ended by hand | Nothing lists them (RN6), and nothing ends one but its flow, its end, or what RN9 asks. They come when something asks for them, with the interface (step 7). |
| A run begun by a request that answers when the run is over | A request is answered when its leg ends: with the value, or `202`. Who wants what the run came to asks for it (RN14). |
| An answer sent to another server when a run is over | A flow's last leg can send one. Atom sends nothing by itself. |
| A leg tried again because its flow failed | A flow that failed is over (RN11). Trying again is the flow's own: it waits for a time, and goes on. |
| A run that outlives its version | RN9: every leg is of the version the run began with. A flow that changed is another version, which runs begin with from then. |

## What other rules will say (when this is built)

Until then they say what is built, and are right.

| Rule | Will say |
| --- | --- |
| F7, TR8, TR22 | that `context` holds `run` and `wait` too (RN1) |
| F9 | that a leg which returns a wait is answered `202` (RN4) |
| F13 | where `429 run.too_many` and the `202` come in the order of a request's answers |
| F14, TR14 | the seed's `runs` and `run`, the two settings, and a store started before them |
| TR9, TR10, TR23 | `came: "waiting"` and `run` in the trigger's record, and what `firing` answers of it |
| TR21 | that a firing whose leg waits returned, for what is owed |
| W1 | the two requests of a run |
| W14, W17 | `runs` out of reach, and kept |
| A33 | that a token sends a message to a run begun by a trigger only where it names `flow.run`, and to one begun at an address only where it names `address.open` |
| `failures.md` | `run.not_waiting`, `run.too_many` |

## Where it will be tested

Nothing is tested yet. RN1 to RN18 will be in `src/server/runs.test.ts`, with two Atoms on
one store where a rule says "whichever Atom" (RN8, RN10), and with the clock that the tests
of the flows and of the triggers hold Atom to.

## Related

- `the-flows-atom-runs.md`: what may run, the process, a run as one leg (F1 to F14)
- `the-triggers.md`, `the-triggers-by-a-change.md`: a firing, which may be a first leg
- `the-record-of-changes.md`: how an Atom hears of what another wrote (C7)
- `the-gateway.md`: an address, and who may open it (GW7)
- `../where-is-atom-today.md`: the parts of step 6
