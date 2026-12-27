---
tags:
  - atom
  - contract
  - runs
  - flows
  - orchestration

summary: |
  A run of a flow can wait: for a message, for a time, or for whichever comes first. A run
  that waits is kept as an atom, with what the flow asked Atom to keep; it goes on in a new
  leg when the message or the time comes, in whichever Atom on the store is there then, also
  after a restart. A leg is a run as the processes run one; what the flow knows after a wait
  is what it asked to be kept. A leg that was lost with its Atom is run again, and told so.
  What a run is at is asked by its id, by who may open what began it; a message needs the
  key of the wait too, which the flow hands out. An address or a trigger has a share of the
  runs, and they go with it. Rules RN1 to RN19, built: the third of the three parts of
  step 6.

queries:
  # Questions
  - "Can a run of a flow wait for something in Atom?"
  - "Does a run go on after Atom restarts?"
  - "How do I send a message to a run?"
  - "How does a flow say that it waits?"
  - "How do I make a flow wait?"
  - "How do I try a run that waits?"
  - "Can I pause a flow and resume it later?"
  - "What is context.wait?"
  - "What is context.run?"
  - "What is a leg of a run?"
  - "Can a flow sleep until tomorrow in Atom?"
  - "Can a flow run longer than four minutes?"
  - "How do I get what a run returned after it waited?"
  - "What does 202 mean from an address that runs a flow?"
  - "How do I poll for the result of a run, or its status?"
  - "How does a webhook from another system reach a run that waits?"
  - "Is a message kept when the run is not waiting yet?"
  - "How do I cancel a run, or list the runs?"
  - "What is the key of a wait, and who holds it?"
  - "Can one public address fill all the runs?"
  - "Does Atom keep the memory of a flow while it waits?"
  - "Is a leg run twice?"
  - "How long may a run wait?"
  - "Who may send a message to a run?"
  - "Is a run that waits built?"
  - "How do I make something happen only once when a leg is run again?"
  - "Does Atom have durable execution, or workflows that survive a restart?"

  # Noun/keyword phrases
  - "run that waits"
  - "durable run"
  - "leg"
  - "context.run context.wait"
  - "run.message run.kept run.again run.key"
  - "wait for until keep tell"
  - "POST /api/v1/runs/<id>/message"
  - "GET /api/v1/runs/<id>"
  - "AVIOOS_RUNS AVIOOS_RUN_DAYS"
  - "run.source"
  - "background job"
  - "human approval step"
  - "long-running workflow"
  - "wait until a time inside a run"

  # Imperative/task forms
  - "Make a flow wait for an approval"
  - "Go on with a run when a payment comes"

  # Symptoms
  - "409 run.not_waiting"
  - "507 run.too_many"
  - "404 for a message to a run that is there"
  - "my flow lost its variables after the wait"
---

# The runs that wait

It is the third of the three parts of step 6 (`../where-is-atom-today.md`), after the store
keeping what changed (`the-record-of-changes.md`) and a trigger by a change
(`the-triggers-by-a-change.md`). With it the step is done: a run goes on after a restart.
Before it, a run was as long as its request or its firing, and nothing of it was kept.


```text
a request to an address              leg 1: the flow "order" is run with its params, and
                                     run: { id, key, leg: 1 }
                                     it hands the key to who is to say "paid", and returns:
                                     wait for "paid", until tomorrow noon, keep { cart }
                                     the request is answered 202, with the id of the run
runs
  <the address's id>
    4fGh…                            the run, kept: where it waits, what it keeps, what began it

a message "paid", with the key,      leg 2: the same flow, the same params, and
to the run 4fGh…                     run: { id, key, leg: 2, kept: { cart }, message: { name: "paid", data } }
                                     it returns a value: the run is over, and its value is kept to be asked
```

The words are those of `the-flows-atom-runs.md` (an **entry**, a **file**, a **flow**, the
**process** of a file) and of `the-triggers.md` (a **look**, waking on commits and deadlines
instead of polling while idle, DI14, and a **claim**, a write to the store that only one Atom's holds). A **run** there is
one `new Engine(context)` and one `flow(name).run(params)`; here that is a **leg**, and a
**run** is one leg or several, of one flow with one set of params. A leg **waits** when it
returns what `context.wait` gave it (RN2). A run that has waited is **kept**: it is an atom
under `runs`. A **message** is a name and what comes with it, sent to a kept run by its
**id**, with the **key** of its wait. A leg is **owed** when what a run waits for has come
and its next leg has not begun. A run is **over** when a leg returned a value, failed, or
could not be begun for good. What **began** a run is the address, or the trigger, whose
request or firing was its first leg; it has a **share** of the runs: a tenth of what may be
kept (RN14).

## What is decided, and why

| | Why |
| --- | --- |
| **A run that waits is made of legs, and Atom keeps what lies between them.** | A flow's memory is in its process, which Atom ends when it likes (F6) and which ends with Atom. So nothing waits in a process: a leg ends, and what the run needs after the wait is what the flow asked Atom to keep. Each leg is a run as the processes run one today, with its time (F10) and its place (F11). |
| **The flow says that it waits by what it returns.** | `context.wait(...)` gives back something that only Atom's caller can make; a leg that returns it waits. Returned and not thrown: a thrown value is caught by whatever catches on its way, and tried again by whatever tries again. What it is cannot be made by a flow out of data, so no value a flow means to return is taken for a wait. |
| **Atom keeps data, not a place in the flow.** | What is kept is JSON the flow chose. Where in itself a flow goes on is the flow's own: it reads `run.leg`, `run.kept` and `run.message` and decides. An engine can keep its own place there (the step to go on with, and the variables), and Atom needs to know nothing of it. |
| **The run is made when its first leg waits, not before.** | Most requests to a flow never wait, and a run made for each would be two writes to the store for every one of them. So a first leg has no run behind it yet: where the run cannot be kept, the leg has failed though it ran (RN5), and a message sent before it ended finds no run. A flow that cannot bear either waits first, for no time, and does its work in the second leg. |
| **A leg that was lost is run again; while the clocks run, a leg is not run by two Atoms at once.** | A run that could not go on after its Atom stopped would not be one that waits. So a leg whose Atom went away is begun again, and told that it is (`again`): what a leg does has to bear being done twice, as far as it had come. That two Atoms do not begin it is decided in the store, as a firing is. That one Atom is gone is judged by time, so an Atom held still for minutes (a machine that slept) can go on with a leg that another has begun again (RN11). |
| **What it waits for is a message or a time.** | A message is what comes from outside: a person's answer, another system's call. A time is a wait that ends by itself. Both together is a message with a last moment for it. A wait for a change of an atom is a trigger by a change whose flow sends a message; it is not a third kind. |
| **The id of a run lets its holder ask what it is at; a message needs the key of the wait too.** | The id is given in the answer that said the run waits: who began the run holds it, and on a public address that is anyone. Were the id enough to send a message, the customer of the example could say "paid" for themselves, and the true message would find no wait. So each leg is given a key made for it, which Atom keeps only a digest of, and a message has to say the key of the wait it ends: who holds it was handed it by the flow. Both are asked beside the permission that let the run begin (`address.open`, or an active administrator's `flow.run`; of a trigger, an active administrator's `flow.run`): no new one to grant. |
| **A run is of what began it, and goes with it.** | The runs of an address or a trigger lie in a folder of its own: it has a share of the runs and no more, so that one public address cannot take the room of all the others; and when it is removed, its runs are. A run is ended too when the version it runs may run no more, at a look and not only at its next leg: an administrator stops the runs of a flow by what stops the flow. |
| **A run has an end, and there are so many at most.** | A run that waits is an atom that Atom has to look at when its time comes. So a run lives thirty days at most and there are ten thousand kept at most, unless the start settings say otherwise; a run that is over makes room for a new one, and where none is over, one more is refused where it would begin to wait. |

## The rules

### A leg that waits

| Rule | |
| --- | --- |
| RN1 | **Every leg is given `run`, and a way to wait.** `context` holds, beside what it held (F7, TR8, TR22), `run`: `{ id, key, leg, again, kept, message }`, and `wait`, a function. `id` is the run's: 22 characters of `A-Z a-z 0-9 _ -`, made by chance for each run, the same in all its legs. `key` is 22 such characters, made by chance each time a leg is begun: the key of the wait that this leg may return (RN7). `leg` is which leg this is: 1 for the first. `again` is how many times this leg was begun before and lost (RN11): 0 unless it was lost, and 0 again in the leg after; a beginning that ran nothing (RN12) is not counted. `kept` is what the leg before asked to be kept: not there in a first leg, nor where the leg before kept nothing. `message` is the message that ended the wait, `{ name, data }`, `data` not there where the message said none: not there in a first leg, nor where a time ended the wait. Every leg of a run is given the same `params`, and the same `request` or `trigger`, as its first: a later leg has no request to answer (RN12). |
| RN2 | **A leg waits by returning what `wait` gave it.** `context.wait({ for, until, keep, tell })` gives back a value that the leg returns from `run(params)` to say that the run waits. `for` is a name, or a list of one to eight names, each once: the messages that end the wait (a name is 1 to 64 of `a-z 0-9 . _ -`). `until` is a time, as text, written as `Date.prototype.toISOString` writes one and no other way (`2026-12-14T12:00:00.000Z`): when the wait ends by itself. One that has come already is a wait that ends at once: a leg is owed at the next look (RN8). One of the two is said, or both. `keep` is a JSON value: what the next leg is given as `kept`; nothing where it is not said or is `undefined` (`null` is kept, as `null`). `tell` is a JSON value: what the `202` says beside the run (RN4); nothing where it is not said or is `undefined`; it is thrown away where the leg is not the first leg of a request. `wait` fails, inside the flow where it can be caught, where what it is given is none of this: a `for` or an `until` that is none, neither of them, anything else named, a `keep` or a `tell` that JSON cannot write, a `keep` that is longer than 256 KiB written or a `tell` longer than 64 KiB (the failure says how long it was, and how long it may be), an `until` after the run's end (RN13). A leg may call `wait` more than once: it waits as the call said whose value it returns. A leg that returns anything else is over as F9 says a run is; one that returns what a call of `wait` gave in another leg or another run has failed. |
| RN3 | **A run that waits is kept as an atom.** When a first leg waits, Atom makes the run: an atom of the type `run`, with the urn `run/<id>`, named by the run's id. It lies under `runs`, in the folder of what began it: one atom of the type `run.source` for each address or trigger that began a run that is kept, named by that atom's id; it is read, and made where it is not there, in the transaction that makes the run. An atom is a run only where it is of that type and lies so: `run/` is among the urns that no request about atoms may say (W18). `runs` is Atom's own and one of the secret folders: no request about atoms reaches it (W14), the record of changes is not answered of it (C8), no trigger by a change is given a change of it (TR17), and it is kept (W17). The run says what began it, the user who answers for it, the entry, the version and the file that are run and the flow (RN10), the `params`, the `request` or the `trigger` of its first leg, which leg it is at, what it waits for, the digest of the key of its wait (RN7), what it keeps, when it began and when it ends (RN13). The id is kept as it is: who reads the store's file reads the runs themselves. The key is not kept. The run is written in one transaction: of a request with nothing else, in the name of the one who asked (C3); of a firing with the trigger's record (RN4), by nobody. What began it is asked again in that transaction, as a request is asked before its run (F6) and a firing before its (TR7): where it is not there any more, or would begin the run no more, the run is not made (RN5). A run is not there before its first leg waited: a request about it is `404` until then (RN7). |
| RN4 | **A request whose leg waits is answered `202`.** With `{ "run": { "id" }, "waits": { "for", "until" }, "tell" }`: `for` and `until` as the leg said them (`for` a list, or not there; `until` as text, or not there), `tell` where the leg said one; and `Location: /api/v1/runs/<id>`; as JSON, with `nosniff` and `Cache-Control: no-store`, as F9 answers (W22). The key is not answered: a flow whose caller is the one to send the message says it in `tell`. A firing whose leg waits says so in the trigger's record, written in the transaction that makes the run: `came: "waiting"`, and `run`, the id (TR9, TR23). Nothing more is written there of that run: what it came to is asked of the run (RN15), and the trigger fires again when it next would, a run of its own. It is a firing that returned, for what a trigger by a change is owed (TR21). |
| RN5 | **Where a run cannot be kept, its first leg has failed, though it ran.** What the leg did before it returned was done, as where a value is too long to answer (F9). Where there are so many runs and none makes room (RN14): `507 run.too_many`, which goes to no log (W5). Where the run as it would be written is longer, or nested deeper, than a run may be (RN17, R13), the store has no `runs` (RN19), or what began it would begin it no more (RN3: the address was removed while the leg ran): `502 flow.failed`, as F6 answers a run whose version may run no more. Where the store could not be written: what any request that writes answers (`503 store.busy`). A firing's record says `failed` for all of these but the last; where the store could not be written the record stays as the claim wrote it, and is answered `lost` (TR13). None says `Retry-After`: asking again runs the first leg again. A flow whose work must not be done for nothing waits before it does it: a wait `until` a time that has come costs a second, and the leg after it has a run that is kept. |

### What ends a wait

| Rule | |
| --- | --- |
| RN6 | **A message ends a wait that names it.** `POST /api/v1/runs/<id>/message` with `{ "name", "key", "data"? }`: `name` as RN2 says a name, `key` 22 characters as RN1 says them (one that is not is `400` too, before the run is looked at), `data` a JSON value of at most 64 KiB written, nothing where it is not said; anything else in the body is `400 input.invalid` (a body longer than that and a kibibyte more: `413 request.too_large`, W9), and so is `data` nested deeper than a run can hold (R13), which is found when the message is written. The run is read and written in one transaction, and what is read there decides. Where it waits (the store says so, and its `until`, where it has one, has not come by the clock of the Atom that takes the message, read in the transaction when the store is held) and `name` is one of its `for`, the message is taken: it is written to the run, in the place of a message it held before, with who sent it and when, in the sender's name (C3); a leg is owed (RN8); and the answer is `202` with `{ "run": { "id" }, "leg" }`, the leg that is owed. That says a leg is owed and nothing of what it will do: who wants that asks the run (RN15). Else `409 run.not_waiting`: it waits for other names or for a time alone, its time has come, a leg of it is owed or on its way, or it is over. A message that comes when nobody waits for it is not kept for later. One message is taken for one wait: of two that come at once, one is taken and the other is `409`. A time that has come has ended the wait though no look saw it yet: the leg is then given no message (RN1). |
| RN7 | **Who may open what began the run, and says the key of its wait, may send it a message.** The request is one of the API, on Atom's own names (W1), asked as any (W10 to W12): by a session, a token, or the guest. Where the run was begun at an address, the one who asks either holds `address.open` on that address's atom — the guest, where the address is open to all; the user of a session, whose `POST` has the guard and comes from Atom's own origin (W11); a token or agent that names `address.open` and reaches the address (A33, AG2) — or is an active member of the administrators (never an agent, AG3), with a session or a personal token that names `flow.run` and reaches the address (matching trigger-begun runs and AC3). Where it was begun by a trigger, the one who asks is an active member of the administrators; with a token, a personal one that names `flow.run` and reaches the trigger (A33). And `key` is a key the run knows: that of its last wait, or that of the leg it began last. Each was made for one leg and given to that leg alone (RN1), and the run keeps their digests (SHA-256, as a token's is kept: A31): that of a leg's key is written by its claim (RN9), stays whatever that leg comes to, until another leg is begun, and is that of the run's last wait from when the leg waits (RN12) until a later leg does. So a message with the last wait's key after the wait has ended is `409`, and so is one with the key of the last leg of a run that is over; one with the key of a leg that has not waited yet, which the leg handed out before it returned, is `409` too, and its sender asks again; and the key of a leg that was lost is no key of the run once the leg is begun again. A first leg has no run behind it yet (RN3): a message with its key is `404` until it has waited. So the id, which the `202` gave to whoever began the run, sends nothing by itself. The answers come in this order: who asks (`401`, W10); of a session, its guard (`403 request.forged`, W11); the body (`400`); the run, that the one who asks may open what began it, and the key: `404 atom.not_found` alike for a run that is not there, one whose address or trigger the one who asks may not open, and a key that is none of the run's; and only then `409` (RN6). A page of another origin is answered as W13 says, only where the start settings name its origin and never with a cookie: a page on a host of the gateway sends a message through an address that runs a flow, or by itself where an administrator named its origin. The id is in the path, which a front server may log; the key is in the body. |
| RN8 | **A time ends a wait by itself, and a leg that is owed is begun at a look.** A run that waits `until` a time is owed a leg when that time has come, by the clock of an Atom that looks: every second (TR5). A leg that is owed, by a time or by a message, is begun by whichever Atom sees it first, at a look: within about a second. |

### The next leg

| Rule | |
| --- | --- |
| RN9 | **A leg is begun once, whichever Atom begins it.** Beginning a leg is a claim in the store, as a firing's (TR5). In one transaction the run is read as the store has it, and whether a leg is owed is judged from what was read there, never from what the Atom remembers: what the run is at, its `until` against the clock, the time of RN11. Then it is written as a change that expects it as it was read (R12), saying that the leg is on its way, which one, when it began, how many times it was lost, and the digest of its key (RN7). Where another Atom wrote the run meanwhile, the write is refused and nothing is run. What an Atom knows of a run in its memory is changed only when that transaction has held. An Atom claims a leg only where the process of its file has a place for it (F11): it takes the place before the claim and gives it back where the claim did not hold. So a leg whose file has no place is not claimed, nothing is written of it, and it stands in the way of no leg of another file. The leg is then run as RN1 says, in the process of the run's file (F5), with the time of F10. |
| RN10 | **Every leg is of the version the run began with, asked again.** The run keeps the entry, the version by its number, the archive and its file, and the flow, as they were when its first leg began (F4), and the user who answered for what began it then (F1, TR7). Before a leg is begun it is asked again, in the claim: what began the run is there still; that user is a member of the administrators still and on, and may get the entry; and the version, by its number, may run that file and that flow as F4 asks now: it has the `runs` that an administrator said, and is neither withdrawn nor taken back. Where the address or the trigger is gone, the run is removed (RN14). Where one of the others is not so, no leg is begun and the run is over: `nothing`, with `why`: `writer`, `version` or `flow`, as TR9 says them. What the address or the trigger says now is not asked: a run goes on with what it began with, also where its address has come to run another flow. The same is asked of the runs at the looks (RN16), so that a run which only waits is ended too. So the runs of a flow are stopped by what stops the flow (its `runs` taken back, its version withdrawn or taken back: F4, F6), and those of one address or trigger by removing it. A look that ends or removes a run, and a claim of its leg, come one after the other in the store: where the claim is the second, it begins nothing; where it was the first, the leg's end finds the run changed or gone, and what the leg came to is thrown away. AG12: what an agent wrote last neither begins nor goes on with a run. |
| RN11 | **A leg that was lost is begun again, three times at most.** A leg that is on its way for longer than a leg may be (the ten seconds a file has to load, the four minutes that a run may be let at most, and fifteen seconds: TR10) was lost with its Atom: it is begun again by whichever Atom sees that, in a claim as RN9's, with `again` one more and a key of its own: the key the lost leg was given is no key of the run any more, and sends nothing (RN7). An Atom does not take for lost a leg that it has on its way itself. So what a leg does may be done twice as far as the lost one had come: a flow that must not do a thing twice keeps what it did, by the run's `id` and `leg`, where it does it. A leg is begun again three times at most: lost once more, the run is over, `lost`. The three are a leg's: the leg after begins at 0. Whether a leg may still be on its way is judged by an Atom's own clock against the time the claim wrote: while the store is a file, the Atoms on it read one clock (TR5). A leg that ends after it was taken for lost writes nothing: its write expects the run as its own claim left it. Two are on their way at once only where an Atom was held still for longer than that while another was not, or where the machine slept under two Atoms: the earlier leg then goes on beside the later, and what it came to is thrown away. |
| RN12 | **What a leg came to is written to the run.** It waits again (RN2): what it waits for and what it keeps take the place of what the run had, and its key is that of the run's last wait (RN7); what was kept before is gone where the leg keeps nothing. It returned a value, or nothing: the run is over, `returned`, and the value is kept as JSON wrote it, where that is at most 256 KiB (longer, or what JSON cannot write: `failed`). Its flow failed saying a status (F9): over, `refused`, with that `status` and `name`. It failed otherwise, its time passed, or its file does not load or has no such flow: over, `failed`, `timeout` or `unloadable`. It could not be run after all, for want of a place that was there at the claim (its process ended meanwhile, or its file cannot be unpacked now: F6, GW12): the leg is owed again, tried no sooner than a second later, in its turn among the legs that are owed by when each came to be owed or was tried last; that is no leg lost, and `again` is as it was. What it kept or returned that is nested deeper than an atom holds (R13) is a failure of the leg, as a value JSON cannot write is: over, `failed`. A leg after the first answers nobody: what it returned, and what it refused with, are asked of the run (RN15). The write expects the run as the claim left it, and is by nobody; a first leg that did not wait leaves no run (RN3). |

### What bounds it, and what is asked

| Rule | |
| --- | --- |
| RN13 | **A run ends.** A run lives thirty days from when its first leg began, unless the start settings say otherwise (`AVIOOS_RUN_DAYS`, 1 to 365): its `ends` is written when it is made. A wait's `until` is no later than that (RN2). A run that is not over at its end is over then, `expired`, by whichever Atom sees it at a look, in a transaction that reads it again: no leg of it is begun after. A run has 10,000 legs at most: where the 10,000th waits, the run is over, `failed`, with `why: "legs"`. |
| RN14 | **There are so many runs at most, a share of them for each address or trigger, and a run that is over makes room.** Ten thousand runs are kept at most, those that are over among them, unless the start settings say otherwise (`AVIOOS_RUNS`, 1 to 100,000); and of one address or trigger a tenth of that at most, rounded down, and one at least. Both are asked in the transaction that makes a run (RN3). Where there are so many, a run that is over is removed for the new one, in that transaction, asked again there that it is over: the one that was over longest as this Atom knows them (RN16; of two over at one time, the one whose id is first by its bytes), of the same address or trigger where its tenth is what was reached, of all of them else; where that one is gone already, the next that this Atom knows. A run is not removed so within a minute of being over: what it came to is there to be asked for that long at the least. Where this Atom knows of none that is still there and over so long, the run cannot be kept (RN5), though another Atom may have ended one a moment ago. A run that is over is kept for seven days from when it was over, so that what it came to can be asked (RN15), or until its room is needed so; then it is removed by whichever Atom sees it at a look, in a transaction that asks again that it is over so long. The runs of an address or a trigger that is gone are removed with their folder, in one operation, by whichever Atom sees it at a look (RN16). So who may remove an address, or an atom above it, removes its runs, those that wait and what the others came to: they go at the next look that sees it, and until then no leg of them is begun (RN10) and a request about one is `404` (RN7). Removing asks `atom.delete` (W2, W23), and nothing of the administrators. |
| RN15 | **What a run is at can be asked by who may open what began it.** `GET /api/v1/runs/<id>` is asked as RN7 asks a message, without a key, and is `404 atom.not_found` alike where the run is not there or the one who asks may not open what began it (so a token lacking both `address.open` and active-administrator `flow.run` answers `404` under A33 and W3 even on an open address; for operational metadata without `value` using an unbound `atom.get` + `atom.list` admin token without `flow.run`, callers use `GET /api/v1/activity/runs/<id>`, AC2, which also returns bounded, redacted `input` and `result` previews to active administrators with `flow.run` and `atom.get` on `run.entry` while `RN15` remains the raw up-to-256 KiB `value` endpoint). It answers `{ "run": { "id" }, "state", "leg", "began", "ends" }`, with `waits` (`for`, `until`) where it waits, and where it is over what it came to: `value` where it returned one, `status` and `name` where it refused, `why` where it says one. `state` is `waiting`; `owed` (a message was taken, or its time has come before `ends`, and the leg has not begun); `running`; or what it is over as: `returned`, `refused`, `failed`, `timeout`, `unloadable`, `nothing`, `lost`, `expired` (including when `!isOver` and `ends <= now` before a look sweeps it, taking precedence over `until <= now`, keeping `leg` and omitting `waits` and `over`, AC2), `cancelled` (cancelled by hand without exposing who cancelled it, AC3). To who may not get the entry, the `why` of a `nothing` is `entry` in the place of `writer`, `version` or `flow`, as TR10 answers it. Nothing of the `params`, of what it keeps, of a message, or of the key is answered: those are the flow's. With `Cache-Control: no-store`. |
| RN16 | **Every Atom looks after the runs, by the record of changes.** An Atom knows of every run that is kept its id, what began it, its file, what it is at, its times, lightweight terminal outcome metadata (`why`, `status`, `said`) plus lazily-rebuilt sorted buckets for Activity (AC1), and lightweight ask routing metadata when an ask is active (AS4); not what it holds. When it starts it reads the runs, a page at a time; when no runs exist it holds no timer and wakes on store commits, and while runs exist it sleeps until the next due deadline or liveness check (DI14). After that it follows the record of changes (C7) through its own decoupled cursor (`runs.sync()`, AS4): a change under `runs` is read for this (skipping `run.entry`/`run.roles` and never scanning `Memory` on single-run removals); a run is read anew when a change of it is met that this Atom did not write itself; and after every `sync()` (including full `anew()` rebuilds) it reconciles locally executing legs (`mine`) to cooperatively abort any leg whose run ended or changed revision on another Atom (AC3). A follower that fell behind what the record keeps reads the runs anew. At each look the Atom begins the legs that are owed (RN8), those owed longest first among the legs whose file has a place (RN9); takes the legs that were lost (RN11); ends the runs past their end (RN13); removes those that were over for a week (RN14, including `cancelled` runs with the same 7-day retention and 1-minute eviction protection); and asks of a hundred of the runs that are not over, in turn, what RN10 asks of a leg, ending the run or removing the folder where it is not so; and of ten of the folders, in turn, whether what each is named for is there still, so that a `run.source` whose runs are all over or an orphaned `run.entry` goes too (AS3). At most a hundred of each at a look, and of the legs as many as their file has places for. So a run that may not go on any more is over within as many seconds as a hundredth of the runs that are not over: a hundred seconds for ten thousand. |
| RN17 | **What a run costs is bounded.** A run's atom holds its `params` (64 KiB, F7), the `request` or the `trigger` of its first leg (at most 256 KiB written: where it is longer, the run cannot be kept, RN5), what it keeps (256 KiB), a message (64 KiB) and, when it is over and what it kept is gone, a value (256 KiB): within what an atom holds (R13). What `tell` said is not kept. A leg takes a place as any run does (F11), and a leg that has none writes nothing (RN9). What an Atom remembers of a run is a few hundred bytes. Measured on 2026-12-13 with probes outside the repository, on main's kernel (5ed78f5) and Bun 1.4.5, with atoms of the size a run would have: reading 10,000 took 18 ms where each is small, and a quarter of a second where each holds 64 KB; the two counts of RN14 (`ofTypeAtLeast`, `childrenOfTypeAtLeast`, asked past the 1,000 they answered then) took a quarter of a millisecond at 10,000, and grow with the number counted; what RN16 asks of a hundred runs at a look took 1.4 ms. That was before this was built; a run of another Atom's that changed is read whole when its change is met, so an Atom reads each leg's run twice. Each leg writes its run twice, and a message once; those are changes (C1), of `runs`. Nothing bounds what all the runs hold together but their number: a run begun at a public address holds up to some 150 KB of what its visitor sent (the params and the query), so the thousand of one address hold 150 MB, and ten thousand 1.5 GB, for as long as the runs live; with what the flows keep and return, several times that. Who cannot give the store that room says a smaller `AVIOOS_RUNS`. Where a hundred legs are owed, lost, ended and removed at every look, looking after the runs writes some five hundred changes a second, and the hundred thousand that the record keeps (C6) turn over in a few minutes: a trigger by a change whose run takes longer is then told `missed`, as TR24 says of the firings. |
| RN18 | **Looking after the runs has no request behind it, and stops as Atom does.** As firing (TR13): it begins when Atom has started; no leg is begun after Atom was told to stop, and a leg that ends after it writes nothing: it is lost, and begun again by an Atom that is there (RN11). A store this Atom may not write ends it, said once. A failure of Atom's own in it is logged once for as long as it lasts; what a leg came to is in the run and in no log (F14). |
| RN19 | **The seed, the settings, the failures, and a store started before this.** The seed has the folder `runs`, among the secret folders, of a type of its own (`runs`, of which there is one), and the types `run`, `run.source`, `run.entry`, `run.roles`, `run.secrets`, and `run.secret`, Atom's own (T11, AS3; VT5, VT13 in `the-vault.md`): a `run.source` or `run.entry` lies under `runs`, a `run` under a `run.source`, a `run.roles` or `run.secrets` under a `run.entry`, and a `run.secret` under a `run.secrets` (T6); and `run/` is among the urns that are Atom's (W18). The start settings are `AVIOOS_RUNS` and `AVIOOS_RUN_DAYS`, in whole numbers (A47); out of their range, Atom does not start (`settings.invalid`), as F14 says of the flows'. The failures are `run.not_waiting` (`409`), `run.over` (`409`, AC3), `run.too_many` (`507`, to no log: W5), and `ask.invalid` (`422`, AS8). A store that a server started before the seed had `runs` (revision 9) or `run.entry`/`run.roles` (revision 11) gains them at the next start of an Atom whose seed has them (`the-seed-upgrades.md`, SU5, SU9); only where `runs` is absent does a leg that waits fail (RN5), the requests about a run answer `404`, setting ask `roles`/`direct` answer `500 store.failed` (AS3), and nothing is looked after. |

## What a flow has to know

| | |
| --- | --- |
| Every leg begins the flow anew | With the same `params` and the same `request` or `trigger`. A flow that waits reads `run.leg` first. |
| Nothing of its memory is kept | Variables, open connections, timers: all of it ends with the leg. What the next leg needs is in `keep`: 256 KiB at most as JSON writes it, and gone where a later leg keeps nothing. |
| A leg has the time of any run | Thirty seconds unless the settings say otherwise (F10). Waiting is how a flow goes on for longer: for thirty days at most (RN13), and no `until` is later than the run's end. |
| Only the first leg answers a request | With its value, or `202` and what `tell` said. What a later leg returns is kept to be asked (256 KiB at most), and what it refuses with is the run's `state`; nobody is sent either. |
| The first leg has no run behind it | The run is made when the first leg waits (RN3). Where it cannot be kept, the leg has failed though it did its work (RN5); and a message sent before the leg ended finds no run. A flow that cannot bear that waits first, `until` now, and does its work, and hands out its key, in the second leg. |
| Work that outlasts its request is a run that waits at once | A background job: the first leg waits `until` now, its request is answered `202`, and the work is done in the legs after it, each with the time of a run. |
| A leg may be run again | After its Atom stopped (RN11): `run.again` says so. `id` and `leg` are the same when a leg is run again, and `key` is not: so `<id>:<leg>` is the name to give anything outside that must happen once (a payment, a mail), where what takes it can tell a name it has seen. |
| The id is for asking, the key for sending | Who began the run holds its id, and may ask what it is at. A message needs the key of the wait: the flow hands `run.key` to who is to send it, in the leg that waits, or says it in `tell` where that is its caller. Each leg has a key of its own: one that was handed out is worth nothing after the wait it was for. |
| A message is as trustworthy as who the key was handed to | Its name and its data are the sender's (RN7). A flow checks what a message says as it checks a request, and where the message stands for another system's word, that system's proof is in `data`. |
| A call from another system comes to an address | Another system's webhook speaks its own shape, not a message's (RN6). It is sent to an address that runs a flow, with the run's id and key in what the first flow gave it; that flow checks it and sends the message: with a token it holds (RN7; nothing hands a flow one), or as the guest where the address that began the run is open to all. |
| `wait` fails where it is asked what it cannot do | Inside the flow, where it can be caught (RN2). `run.message` is not there where a time ended the wait. |
| What a process holds is shared | The flows of one file share a process (F5): an id or a key that a flow keeps in what its file holds is there for every flow of that file. |

## What it is not

| | Why not |
| --- | --- |
| A place in the flow that Atom keeps | Atom keeps what `keep` says. Going on at a step is the engine's to build on that: an engine can keep the step to go on with, and its variables, in `keep`. |
| Two waits at once in one run | A leg returns one wait. Branches that each wait are runs of their own, or one wait for several names. |
| A message kept for a wait that comes later | It is `409 run.not_waiting` (RN6). The sender asks again, or the flow waits before it lets the key out: a message with the key of a leg that has not waited yet is `409` too (RN7), so a sender that answers within the leg's time asks again. |
| What must reach a flow without fail | A message that finds no wait is refused (RN6), and a leg lost four times ends its run (RN11). A sender that must be heard asks again until it is taken. |
| A wait for a change of an atom | Atom does not wait on a change by itself. A trigger by a change whose flow holds a token sends the message (`the-triggers-by-a-change.md`, RN7). |
| A list of the runs, and one run ended by hand | Built in `the-activity.md` (`AC1` to `AC3`): `GET /api/v1/activity/runs`, `GET /api/v1/activity/runs/<id>`, and administrator-only cooperative `POST /api/v1/runs/<id>/cancel` (`409 run.over`). |
| A limit on how often one visitor begins a run | As for a flow (`the-flows-atom-runs.md`): nothing limits how often one visitor asks an address. One public address whose flow waits can be filled to its tenth of the runs, and then its own visitors are refused (`507 run.too_many`) until its runs end; ten such addresses filled can refuse every flow that waits. Where its runs end soon, one visitor who begins a tenth of the runs there takes the room of what the others' runs came to, once each was over for a minute (RN14): what a run came to is to be asked for soon. A trigger by a change whose flow waits is filled the same way by whoever may write in its place, a run a second (TR24). An administrator who sees it removes the address or the trigger, and its runs go with it. |
| A run begun by a request that answers when the run is over | A request is answered when its leg ends: with the value, or `202`. Who wants what the run came to asks for it (RN15). |
| An answer sent to another server when a run is over | A flow's last leg can send one. Atom sends nothing by itself. |
| A leg tried again because its flow failed | A flow that failed is over (RN12). Trying again is the flow's own: it waits for a time, and goes on. |
| A run that outlives its version | RN10: every leg is of the version the run began with, and a version that may run no more ends its runs, one taken back too. A flow that changed is another version, which runs begin with from then. |
| What a leg printed | Thrown away, as of any run (`the-flows-atom-runs.md`). |

## What other rules gained

| Rule | Gained |
| --- | --- |
| F4, F7, F9 to F14 | that a version is asked of a leg after the first too, by its number; `run` and `wait` in `context`; the `202`; that the time and the places are a leg's; the wait as a message of the caller's; where the answers of a run that waits come; the seed and the settings |
| F5 | that a process is started with no cache of what Bun makes of the files it runs: found when the caller grew past what Bun caches |
| TR8, TR9, TR10, TR13 | that a firing is the first leg of a run; `came: "waiting"` and `run`; that looking after the runs is the second thing Atom writes of its own accord |
| TR17, TR21 to TR23, and "How an Atom does it" in `the-triggers-by-a-change.md` | `runs` among the secret folders; that a firing whose leg waits returned, for what is owed (`Runs` follows the record of changes through its own `runs.sync()` cursor, AS4) |
| W1, W5, W14, W17, W18 | the two requests of a run; `run.too_many` in no log; `runs` out of reach and kept; `run/` among Atom's urns |
| C3, C8 | who a run's changes are by; that the record is not answered of `runs` |
| A33, A47 | what a token has to name to send a message; the two settings |
| T11, T14, and the `Model` | the types of the runs; the two counts (`ofTypeAtLeast`, `childrenOfTypeAtLeast`) answer for a number up to 100,000, where they answered up to 1,000 |
| `failures.md` | `run.not_waiting`, `run.too_many` |

## How an Atom does it

`src/server/runs/open.ts`. A run is made in one transaction when a first leg returns a wait
(`keep`): the folder of what began it is read or made there, what began it is asked again,
the two counts are asked, and a run that is over is removed where there are so many. After
that the run is one atom, and every write of it expects the revision that was read (R12).

Each Atom keeps of every run a few fields (`memory.ts`) and hears of what others wrote by
its own change-record cursor (`runs.sync()` in `open.ts`, decoupled from `triggers/follow.ts`,
AS4). A look (`look`, scheduled event-driven on commits and run deadlines with zero timers when no
runs exist, DI14) finds in that memory what may
need seeing to, and then asks the store: one transaction for each run (`see`) reads the run
as it is, ends or removes it where RN10, RN13 or RN14 say so, and claims its leg where one
is owed or was lost. What the Atom remembers is changed only when that transaction has held.
A place in the process of the run's file is taken before the claim (`flows/pool.ts`, `take`)
and given back where nothing was claimed.

A leg is run with what the run's atom says (`run`), and what it came to is written where the
run is still as the claim left it (`finish`). A message (`message.ts`) is taken in one
transaction that reads the run, asks who sends it and the key, reads the clock, and writes.

## Where it is tested

`src/server/runs.test.ts`, with the clock that the tests of the flows and of the triggers
hold Atom to, and the looks taken by hand.

| Rule | The test shows |
| --- | --- |
| RN1, RN2 | what a first leg is given; each thing `wait` refuses, inside the flow, and what it takes; a leg that called `wait` twice, one that returns another run's wait, a value that only looks like a wait; and what the caller's message of a wait has to be (F12) |
| RN3, RN4 | the `202`, its headers and `tell`; the run's atom, its folder and its urn; that the key is nowhere but as a digest; who the changes are by; that no request about atoms reaches a run, the record of changes is not answered of it, `run/` is refused as a urn and the type `run` elsewhere |
| RN5, RN14 | `507 run.too_many` without `Retry-After` and in no log, though the leg ran; a tenth for one address; a run that is over makes room after a minute, and is gone then; of two over at one time the one whose id is first, and the next where that one is gone already; so many in all; a firing whose run cannot be kept says `failed`; a run too long or nested too deep, an address removed while its leg ran, a store without `runs` |
| RN6, RN7, RN15 | a message taken once, the leg given it and what was kept, and the value asked after; who its three changes are by (C3); a message without data, and with data nested too deep; two at once; a run that waits for a time alone; the order of the answers, with a token, a session without its guard, a wrong key; a key of a leg that has not waited yet (`409`), and of the wait before (`404`); open vs private address runs, active administrator `flow.run` parity and atom scoping across address- and trigger-begun runs, no guest fallback for tokens lacking `address.open` and `flow.run`, AG3 agent refusal, A4 switched-off administrator refusal, and `why` redaction without `atom.get` |
| RN8 | a time that ends a wait: `owed` before any look, a message after it `409`, the leg without a message; a wait for a time that has come already; what was kept gone where a leg keeps nothing |
| RN4 of a firing, TR9, TR10, TR21 | by a time: `came: "waiting"` and `run` written with the run, by nobody; the administrators' messages, a token with and without `flow.run`, and one that does not reach the trigger. By a change: the firing returned for what is owed, every leg is given its changes, and no change of a run matches a trigger (TR17) |
| RN9, RN16 | two Atoms on one store that look at once begin a leg once; an Atom hears of another's run, and reads the runs when it starts; a leg whose file has no place leaves the run and the record of changes as they were; a place that was taken is given back where the claim did not hold; where the processes say a run may not go on and the store says it may, the leg is owed again; the legs owed longest first, sixteen at a look for one file (the Atoms of these tests are in one process; some have their processes stood in for, so that a test ends a leg when it likes) |
| RN10 | a version taken back ends its runs at a look, with `why`, and `entry` to who may not get the entry; an address removed: its runs go with their folder in one operation, by nobody, and are `404` before that |
| RN11, RN18 | a leg whose Atom stopped is begun again by another, with `again` and a key of its own; its own Atom does not take it for lost; what ends after Atom stopped writes nothing; a leg that ends after another Atom began it again writes nothing, and what the later leg came to stays; lost a fourth time: `lost` |
| RN12 | `refused` with its status and name, `failed`, `timeout`, a value too long or nested too deep; a leg that was claimed and could not be run: owed again, `again` as it was, not tried within the second (with an Atom whose processes are stood in for) |
| RN13 | `expired` at the run's end; `AVIOOS_RUN_DAYS`; the 10,000th leg that waits |
| RN14 | a run that is over is removed after seven days |
| RN19 | the two settings and their ranges; the seed; the digest of a key |

Not shown by a test: RN11's two legs at once after a machine slept, which needs a clock no
test holds; that looking after the runs logs a failure of its own once, and that a store of a
newer Atom ends it (RN18), which the triggers' tests show of the same lines of firing; the
ten folders at a look; `503 store.busy` where a run is made, and the record answered `lost`
after it (RN5); a session whose guard holds (RN7: the test shows one without it refused); of
RN10, a writer who is no administrator any more, a version withdrawn or whose `runs` was
taken back, an address that has come to run another flow, and a look against a claim (the
test shows a version taken back, and an address removed); `unloadable` (RN12); a follower
that fell behind reading the runs anew (RN16: the test shows an Atom that starts); the
clock of a message read while the store is held, which only another Atom holding the store
at that moment would tell (RN6); and what is asked again in a transaction of what this Atom
remembers, where the memory is right: that a run removed for another is over for a minute
(RN14), and that the address of a folder is gone (RN16). Three Atoms as processes of their
own on one store, each sending every message and looking every few milliseconds, were tried
by a probe outside the repository on 2026-12-13: of 80 runs each leg was begun once and each
message taken once. `bun run test` runs the tests on macOS and on Linux.

## In the code

| | |
| --- | --- |
| `src/server/runs/open.ts` | making a run, the look, the claim of a leg, what a leg came to |
| `src/server/runs/said.ts`, `places.ts`, `memory.ts` | what a run's atom says, where it lies and how it is found, what an Atom remembers |
| `src/server/runs/goes.ts`, `who.ts` | what RN10 asks; who may open what began a run |
| `src/server/runs/message.ts`, `asked.ts`, `answer.ts`, `asks.ts`, `roles.ts`, `ask-schema.ts`, `routes.ts` | the requests of runs and asks, private `run.roles` mapping, form validation, and the `202` |
| `src/server/flows/caller.mjs`, `pool.ts` | `context.run` and `context.wait` (including `ask`) in the process; the wait as an outcome, and a place taken ahead |
| `src/server/gateway/answers.ts`, `triggers/fire.ts`, `triggers/follow.ts` | where a first leg that waits is kept: of a request, of a firing by a time, of one by a change |
| `seed/system.yaml` | `runs`, and the types `runs`, `run.source`, `run`, `run.entry`, and `run.roles` |

## Related

- `the-flows-atom-runs.md`: what may run, the process, a run as one leg (F1 to F14)
- `the-triggers.md`, `the-triggers-by-a-change.md`: a firing, which may be a first leg
- `the-record-of-changes.md`: how an Atom hears of what another wrote (C7)
- `the-gateway.md`: an address, and who may open it (GW7)
- `the-asks.md`: what waits for a person — `context.wait({ ..., ask })`, `/api/v1/me/asks`, `/api/v1/runs/<id>/answer`, and Waiting in the shell (AS1 to AS14, built)
- `the-activity.md`: Activity — runs list/detail, cooperative cancellation, triggers, processes, `watch: { activity: true }`, and Activity in the shell (AC1 to AC12, built)
- `../where-is-atom-today.md`: the parts of step 6
