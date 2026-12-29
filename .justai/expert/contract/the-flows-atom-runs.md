---
tags:
  - atom
  - contract
  - gateway
  - flows
  - hosting
  - flownet

summary: |
  The second of the three parts of step 5: an address of the gateway can run a flow. A
  request there runs one flow of a published version, with the JSON object of its body as the
  params (`{}` for a GET and a DELETE), and is answered with what the flow returns. The flow runs in a
  process of its own, started by Atom from one file of the version's archive that imports
  nothing but what Bun has; Atom installs nothing. Such a process is not confined: it can do
  what the account Atom runs as can. So a version is run only when an administrator said so,
  with proof, of that version, its file and its flows, and at an address an administrator
  wrote last: publishing runs nothing. Rules F1 to F14, built: the request that lets a
  version run and the look at its file, the address and which version it runs, the process,
  and a request as a run with its time and its bounds. Triggers, the third part, are
  in `the-triggers.md`.

queries:
  # Questions
  - "Can Atom run a flow?"
  - "Can I run code on Atom?"
  - "How does a request run a flow in Atom?"
  - "How do I make an API endpoint from a flow?"
  - "Does Atom run a flow as a worker or as a process?"
  - "Is the code Atom runs sandboxed?"
  - "Can a flow read Atom's store or its key?"
  - "Who may make Atom run code?"
  - "Does publishing a version run it?"
  - "How does an administrator let a version run?"
  - "Does Atom install the packages a flow needs?"
  - "How do I build a flow so that Atom can run it?"
  - "What does Atom ask of a flow it runs?"
  - "What is a flow given when Atom runs it?"
  - "How does a flow get a secret or an environment variable?"
  - "Can a flow return a page, or only JSON?"
  - "How long may a flow run?"
  - "What happens when a flow fails or never ends?"
  - "How long does the first request to a flow take?"
  - "Can a page on another site call a flow address?"
  - "Why is a link from another site to a flow address 403?"
  - "Does a GET run a flow?"
  - "How does a flow see the path and the query?"
  - "How do I take back that a version may run?"
  - "Who may write an address that runs a flow?"
  - "Does a taken back (yanked) version still run?"
  - "Is the running of flows built?"
  - "Why does my flow address answer 404 address.unknown?"
  - "My flow address answers 502: why?"
  - "Where does a flow's console.log go?"
  - "How many flows can run at once?"
  - "How many processes does Atom keep?"
  - "Does a flow see AVIOOS_KEY or Atom's environment?"
  - "How do I try a flow on my machine?"
  - "What does a flow see of the machine it runs on?"
  - "Why does my version say runs: false?"
  - "Who can see what a version was let run?"
  - "Which modules may a file that Atom runs import?"
  - "How does Atom end a flow's process?"
  - "Does a flow get SIGTERM before it is killed?"
  - "What happens to a program my flow started when Atom ends the flow?"
  - "What happens to my flow when avioos is stopped?"
  - "How can my flow clean up before it is ended?"

  # Noun/keyword phrases
  - "serves flow"
  - "runs mark of a version"
  - "PUT /api/v1/registry/@scope/name/<version>/runs"
  - "flow.run"
  - "entries.host one file bundle bun build --target=bun"
  - "flow.unfit flow.unloadable flow.failed flow.refused flow.timeout flow.busy"
  - "AVIOOS_FLOWS AVIOOS_FLOW_SECONDS"
  - "SIGTERM SIGKILL grace period of a flow's process"
  - "context.request method path query"
  - "serves.flow.methods"
  - "runs: false"
  - "serverless function"
  - "webhook endpoint"
  - "cold start"

  # Imperative/task forms
  - "Run a published flow at an address"
  - "Let a version of a flow be run by Atom"

  # Symptoms
  - "504 flow.timeout"
  - "429 flow.busy"
  - "502 flow.failed"
  - "502 flow.unloadable"
  - "400 flow.unfit"
  - "400 address.refused serves.flow.of"
  - "410 files.withdrawn when letting a version run"
  - "429 files.busy when letting a version run"
  - "run.roles"
  - "map ask roles on PUT runs"
  - "422 flow.refused"
  - "405 method.unknown on a flow address"
  - "sign_in.again when letting a version run"
  - "403 permission.denied writing an address that serves a flow"
  - "403 request.forged on a flow address"
  - "my new version is published and the address still runs the one before"
  - "What happens if a flow creates a read-only folder in running?"
  - "removeFlowDir"
---

# The flows Atom runs

The gateway (`the-gateway.md`) answers a request under a host with a file or a redirect.
This part adds a third thing an address serves: a flow, run by Atom. It is built: a version
is let run (F2, F3), an address that runs a flow is written (F1), a request there runs the
flow in the process of its file (F5 to F12), and `served` says which version an address
runs now or why none (F4, F13). How to try it on this machine is in
`how-do-i-start-atom.md` ("Trying a flow").

```text
registry
  @acme
    shop                        an entry of the registry
      1.0.2                     a version
      runs:1.0.2                an administrator said: its file package/dist/host/esm/index.js
                                may be run, and of it the flows quote and pay
gateway
  api.localhost
    quote                       an address an administrator wrote
                                (serves the flow "quote" of @acme/shop, ^1.0.0)
```

`POST http://api.localhost:4280/quote` with `{"items":["tea"]}` runs the flow `quote` of the
newest `1.x` of `@acme/shop` that an administrator let run, with that object as its params,
and is answered with what the flow returns, as JSON.

The words: an **entry** is an entry of the registry (`@acme/shop`); the **file** is the one
file of a version's archive that is run; a **flow** is one of the flows that file holds (a
Flownet build's file has a default export, `Engine`, of which `new Engine(context)` is made
for each run and `flow(name).run(params)` runs one flow; the file built of a node project has
the same shape, with its one function as the flow `main`). **Atom's caller** is a small program of Atom's own that
runs inside the process: it loads the file, and calls a flow each time Atom asks. **Bun** is
the platform Atom runs on, and `bun` its executable. **The account** is the system's user
that Atom's process runs as (not an `atom.user`).

## What is decided, and why

| | Why |
| --- | --- |
| **A flow runs in a process of its own**, started by Atom, not in Atom's process and not as a worker in it. | Measured with `bench/flow-in-a-process.ts` (its answers are beside it; 2026-12-13, Bun 1.4.5, macOS): a process is ready 6.6 ms after it is started with a small file and 87 ms with one of 3 MB (the script's second argument makes the file that long), a call into one that is running takes 8 µs there and back, and one that never returns is gone a millisecond after it is killed. It sees none of Atom's environment, where a worker sees all of it; its memory is not Atom's; and Bun's own document says ending a worker is still experimental. A worker is ready 5 ms sooner with the small file and 50 ms sooner with the long one; either is paid once for a file. |
| **Code that Atom runs is trusted as Atom is.** | A process of the same account can read what Atom can read: the store, the file of the installation's key, and the key itself where it was given in the environment Atom was started with, which the system still shows to that account after a process took it out of its own (the same script shows it). It can write where Atom writes, the archives among it, and reach what the machine reaches. Nothing Bun brings confines it on macOS, and on Linux only what an installation sets up for it (below). |
| **So an administrator says of each version that it may run, and where.** | Publishing asks for creating in an entry, which a scope's maker and a build's token hold; neither is the trust above. What is trusted is an act of a member of the administrators about one version, whose bytes never change after (G15): this file of it, these flows of it (F2); and another about one address: this flow, asked with these methods (F1). The first lets code in, and carries the proof that making a token does (A27). |
| **Atom installs nothing.** | What is run is one file out of the archive, which imports nothing but what Bun has. Started as it is, `bun` fetches a package a file names and does not find, from the network, while a request waits: Atom starts it so that it does not (F5), and looks at what the file imports before it lets it run (F3). The Flownet side tried such a file (`bun build --target=bun`: 118 KB for a project of nine flows, by its report) and builds it since its version 1.39.0 (below). |

## The rules

### What may run

| Rule | |
| --- | --- |
| F1 | **An address can serve a flow, and an administrator writes it.** `serves: { flow: { of, version?, flow?, methods? } }` and nothing else in it, the third thing a `serves` may be (GW6). `of` and `version` are as GW10 says them: a name, and a version or a range, `*` when not said. `flow` is the name of the flow to run: 1 to 128 bytes without a control character, `main` when it is not said. `methods` is a list of one to five of `GET`, `POST`, `PUT`, `PATCH` and `DELETE`, each once: `["POST"]` when it is not said. Anything else is `400 address.refused` with its `field` (`serves.flow.methods`), asked when the address is written and of whoever writes it, as GW6 says and where GW6 is asked: after the permissions on the atom and what the types ask (W2, T12), and after the address's name (GW5). Then a request about atoms that leaves an address serving a flow (GW6: making it, changing any part of it, changing its type, moving or renaming it) is asked of a member of the administrators and of nobody else, whatever is granted: in a session, or by a token of such a member that names `flow.run`. Anyone else is `403 permission.denied`, asked before anything of the entry is, so that it tells nothing of the entry. Last it is asked what GW9 asks for files: `atom.get` on the entry, else `400 address.refused` with `field: "serves.flow.of"`. At every request all of it is asked again of the user who wrote the address last (R10), as that user is then: a member of the administrators, on, and one who may get the entry; else the address gives nothing (`404 address.unknown`). So that a flow is reached at an address, and with which methods, is an administrator's to say. Who may open the address is GW8's, as of any address, and what lies above it is renamed and moved by who may change that (GW9): an address that is not for everyone is put where the administrators alone share. An address made below it serves its own paths, as GW4 says of any. AG12: an address whose last writer was an agent gives no authority: it runs nothing (`authorOf`, `the-agents.md`). |
| F2 | **A version runs only when an administrator said so, with proof.** `PUT /api/v1/registry/@scope/name/<version>/runs` with `{ runs: true, file, flows, roles?, direct?, secrets? }` says it (where optional `roles` and `direct` configure private ask-role mappings and direct user/group targeting under `runs`, AS3 in `the-asks.md`, and optional `secrets` binds declared flow secret names to vault secrets under `runs/<entry>/secrets:<version>`, VT5 in `the-vault.md`; omitting `roles`, `direct`, or `secrets` keeps existing settings, `{}` or `direct: false` clears them, and a token saying `secrets` must also be unbound and name `vault.write`), and with `{ runs: false }` takes it back (removing any `run.roles` and `run.secrets` atomically), each with nothing else in it but the proof below (`400 input.invalid`); each answers `{ scope, entry, version }` as G12 says. `file` is a path in the version's archive (G18); `flows` is a list of 1 to 64 names, each once and as F1 says a flow's name is. It is asked of a member of the administrators and of nobody else, whatever is granted; anyone else who may get the entry is `403 permission.denied`, as of a withdrawal (G15). In a session, saying `runs: true` carries in the same request what signs that user in, as A27 says and in A27's fields (`current` and `code`, or `proof`), asked of an administrator only and counted as A27 counts it: without it or with a wrong one, `sign_in.again`, and after too many, `429 sign_in.too_many` (A15). A session alone is not enough: on this machine other servers receive its cookie (A10), and what is let in here runs as Atom. By a token, saying it or taking it back, it is one of such a member that names `flow.run` and reaches the entry (A33); making it took that proof. Whoever holds such a token can have the account Atom runs as run what they publish: what the token is bound to bounds what it publishes and lets run, and nothing of what that code then does. Taking it back (`runs: false`) carries no proof, and one that is sent with it is refused as any other key is. What is said is kept beside the version, as its being taken back is: an atom of the type `registry.mark` under the entry, named `runs:<version>`, whose doc holds `file` and `flows`, and which says who said it last (R10); private `roles` and `direct` (`run.roles`, named `<version>`, AS3) and vault bindings (`run.secrets`, named `secrets:<version>`, holding `run.secret` atoms, VT5) are kept separately under the version's `run.entry` in the secret `runs` folder; the version's own atom stays as it was published. Said again as it is by the user who said it last (with unchanged `file`, `flows`, `roles`, `direct`, and `secrets`), it changes nothing; said by another administrator, or with other `file`, `flows`, `roles`, `direct`, or `secrets`, the mark says what was said then, by who said it: so a mark whose maker is no administrator any more (F4) is taken over by saying it again. A version answers it as `runs: { file, flows }` or `runs: false` (G12), to whoever may read the version — with `roles` and `direct` included only for an administrator session or an administrator token naming `flow.run` reaching the entry (AS3, A33, SH18), and `secrets` included only for an administrator session or an unbound administrator token naming `vault.read` (VT5): the mark is an atom read as any (G22), so what a package was let run here is read by who reads the package, the guest too of a public one. It is what the mark says, whether or not it still counts (F4): what an address runs now is asked of `served` (F13). A withdrawn version is not let run (`410 files.withdrawn`); a mark it had before lets nothing run (F4). In order, as G7 orders a request of the registry, and after the guard of a session's change (W11): what is said (syntax and bounds, `400 input.invalid`, `413`); the version, to who may get its entry (`404`); who asks (`403`, including unbound `vault.write` for a token saying `secrets`, VT5); and then, of `runs: true` alone: the proof, asked of nobody the `403` refused (`sign_in.again`, `429`); a withdrawn version (`410`); post-proof `roles`/`direct` target lookups and `secrets` declared-name and vault lookups (`400 input.invalid` / `500 store.failed`, AS3, VT5); the file (F3). Taking it back asks none of those: of a withdrawn version too. `runs` of a version under `@avioos` or a look-alike (`alikeUrn === "registry/avioos"`), true or false, is `409 atom.kept` to anyone signed in, before the body and what is there are looked at; the guest is `403` (`the-files.md`, FL14). |
| F3 | **What is let run is looked at first.** Saying `runs: true` reads `file` out of the archive, unpacked as GW12 says and answered as GW12 answers where it cannot be now (`429 files.busy`, `507 files.no_space`); an archive that went while it was read is its version withdrawn meanwhile (`410`, G21), and one that its version still names and is not there is a fault of Atom's own (`500`, logged, G20). It has to be a file of the version's archive (a version without an archive has none), of at most 16 MiB, be read as a module (a first line that begins with `#!` is read as a comment, as `bun` reads it, and ends where a line does), and import nothing but Bun's own modules, as far as it says so in an `import`, an `export` from another module, a `require("…")` or an `import("…")` with the name written out; else `400 flow.unfit`, with `field`: `file`, or `imports`, and then with `import`, the first name that is not Bun's, cut to 256 bytes where a character ends: text the publisher wrote, to be shown as text. A module is Bun's own when Bun says so itself (`isBuiltin` of `node:module`): Node's, named with `node:` or without (`node:fs`, `path`), `bun` and those of `bun:` (`bun:sqlite`), and the packages Bun carries (`ws`, `undici`); a name that passes so and does not load is found when the file is loaded (F9). A file beside it (`./chunk.js`) is no module of Bun's: what is let run is one file. What loads another way is not seen, though its name is written out: `import.meta.require("…")`, which a build writes for a `require` it left outside (`__require("…")`), `createRequire`, a `require` under another name, a `Worker`. Looking at a file of 16 MiB holds Atom for some tenths of a second, which is why it is asked last, of an administrator who gave proof. A name that is made when the file runs cannot be seen then: where it is found when it runs is said in F5. Whether the file holds the flows that `flows` names is not asked here, as that takes running it: a flow it has none of is found at a request (F9). |
| F4 | **An address runs the highest version that may run, and taking one back stops it.** A version may run when it has `runs`, said last by a user who is still a member of the administrators and on, and is not withdrawn (G15). A range gives the highest such version that satisfies it, and a version said by its number is that version. Where the version so found is taken back (G15), nothing is run: unlike its files (GW10), a version taken back is not run by its number, and unlike a range of the registry (G14), the range does not go on to the one before it. So taking a version back, which who may edit it can do, stops what it runs and moves no address to other code; an address goes to another version only by what an administrator does (`runs` said or taken back, a version withdrawn). The flow the address names has to be one of the `flows` that version's `runs` says. Where there is no such version, it is taken back, or it has no such flow, the address gives nothing (`404 address.unknown`), as where its writer does not answer for it (F1). All of it is asked again at each request. So a version published into an entry is not run by an address until an administrator says so, and what ran before it goes on running. A leg after the first of a run that waits is asked the same, of the version the run began with, by its number (`the-runs-that-wait.md`, RN10). AG12: a `runs` mark an agent wrote last lets nothing run. |

### The process

| Rule | |
| --- | --- |
| F5 | **A file that may run has one process, started when it is first asked for.** A process is of an archive and its `file`: the addresses that run flows of it share it, with what the file keeps for itself between runs — except when a version has vault secrets bound (VT6 in `the-vault.md`), in which case its process is dedicated to `(digest, file, entry, version)` alone so no other version shares its memory (and any previously shared process is ended at the next look). It is started with `bun`, Atom's caller and the file, so that nothing is fetched or installed (`--no-install`) and no file of settings is read from where it starts (`--no-env-file`, an empty `bunfig`: the folder is Atom's own to write, and these make sure of what it holds); in a folder of its own that only the account can open, which holds the file under a name of Atom's own (`flow.js`), Atom's caller, and an empty `package.json` and `tsconfig.json` so that those of the folders above say nothing of it; with none of Atom's environment: that folder said to be its home (`HOME`), and what makes an Atom that is one program start as `bun` (`BUN_BE_BUN`), and nothing else; with nothing to read as its input and its output thrown away; and as the head of a group of processes of its own. The folder is in `running`, in the folder of the archives (G21), which only the account can open, or in the system's folder for such things for a store in memory (where what a crash leaves is the system's to clear); it goes when the process ends, making any read-only directories strictly inside that folder owner-writable (`0o700`, never following symlinks) before removing it; one that still cannot be removed stays, and holds nobody up. `running` is a folder of its own: what stands in its place and is none, a link among them, is not followed, and Atom does not start (`settings.invalid`), as GW12 says of `unpacked`. What a crash left in `running` for more than an hour goes when Atom starts (strictly after `PT12` in `the-processes.md` sweeps dead-owner `<uuid>.process.json` crash records, and also reclaiming stale untouched `.process.json` files from other Linux PID namespaces), making any read-only directories inside that leftover folder owner-writable without following any link, and removing a link or file as itself and not what it names: a folder a process lives in (together with its `<uuid>.process.json`) is touched without following symlinks at every look (F6, `PT12`), so that it is no leftover however long the process lives, of this Atom or of another on the same store. A name the file imports only as it runs is looked for by `bun` as it looks for any: not on the network, and in `node_modules` of the folders above that one, which are the installation's own to keep empty. It is started with no cache of what Bun makes of the files it runs (`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`): Bun 1.4.5 writes one into the home of a process for every file of four kibibytes or more (`Library/Caches/bun` there on macOS, `.bun/install/cache` on Linux), and a folder that is made for one process and goes with it has no later start to read it. |
| F6 | **A process is ended whole, in order, and when it is not needed.** Ending one tells the process to end (`SIGTERM`), so that a flow can end what it started itself, what is in a group of its own too, as a flow the Flownet CLI builds does for the programs its steps run, within five seconds; its group is ended (`SIGKILL`) when the process has ended, and after ten seconds at the latest. A flow that wants the time listens (`process.on("SIGTERM", …)`) and exits when it is done; one that does not listen ends at once. The process alone is told and not its group, since many a program takes being told twice for "now". To everybody else the process is gone at once: its place is given up, the runs on their way in it are `502 flow.failed`, and nothing it says after is heard. There are at most as many processes on their way out as there may be processes: one more ends the oldest of them now. Where a process ends by itself, its group is ended at once. Tracked descendants that left the group (`setsid` or another process group) are then swept in up to three ordered passes (`PT2`, `PT3` in `the-processes.md`, with each OS's limits stated there), strictly after `F6`'s grace period or root self-exit and before the folder is removed and `ended` settles. A process is ended when it has not said within ten seconds that it loaded the file (`502 flow.unloadable`); when no run was asked of it for five minutes; when no version that may run (F4) says its archive and its `file` any more (its `runs` taken back or said of another file, its version taken back or withdrawn, the one who said it no administrator any more); and when Atom stops. A file whose top-level load exits before saying it loaded (including an unsettled top-level `await` with no active handles, which Bun 1.5.0 exits at once rather than hanging) fails immediately with the same `502 flow.unloadable` and is held unloadable for a minute (F11), never a silent success and never a hang. The two in the middle are found by a look each Atom takes at its own processes every ten seconds while any flow process or cooldown is active (and holds no timer when idle, DI14): a process goes on for at most that long after what it runs may run no more, runs on their way in it then are `502 flow.failed`, and it has the ten seconds to end like any other. It runs nothing for a request meanwhile: what a request is asked before its body is read (the address that serves for the one who asks, who answers for it, the version that may run and its flow: F13) is asked again as it was at first when the body was read, before a process is started for it, and once more when the file loaded, before the run is sent; where the answer is no more the same run, the request is `404 address.unknown`. So what an administrator took back, of a version, a flow or an address, starts nothing after, however slowly a request came. A process whose Atom is gone ends itself when it next has nothing on its way; one that is in the middle of a run then goes on to that run's end. What it started itself is then its own to end: nothing is left to end its group. There are at most eight processes (`AVIOOS_FLOWS`, 1 to 256): a ninth takes the place of the one asked longest ago that has no run on its way and none waiting for it to load, and where each has one, the request is `429 flow.busy` with `Retry-After: 1` and `{ error, wait: 1 }`. |

### A run

| Rule | |
| --- | --- |
| F7 | **A request runs the flow once.** The methods are those the address says (F1); another is `405 method.unknown`, with `Allow`. A `POST`, `PUT` or `PATCH` has a JSON object as its body, at most 64 KiB (`413 request.too_large`, W9), said as `Content-Type: application/json`: that object is the flow's params; anything else is `400 input.invalid`. A `GET` and a `DELETE` have no body that is read, and the params are `{}`. What is left of the path after the address is at most 32 parts, each a part as GW5 says one is, a `/` at its end adding none; anything else is `404 address.unknown`, and so is a path that an address below covers (GW4). The query is at most 64 names, each of 1 to 256 bytes and said once, with a value of at most 1,024 bytes; anything else is `400 input.invalid`. Both are told to the flow with the method: `context.request` is `{ method, path, query }`, `path` a list of the parts as they read, `query` an object of texts. Each run is one `new Engine(context)` and one `flow(name).run(params)`, `Engine` being the file's default export, whatever kind of project it was built of; `context` holds `request`, `signal` (F10), and `run` and `wait`, as every run is the first leg of a run that may come to wait (RN1, RN2 in `the-runs-that-wait.md`), and `secret`, an async function that asks Atom over IPC for a vault secret bound to that version's declared name (VT6 in `the-vault.md`, answering `undefined` when unbound, when F4 no longer lets the version run, or when the key was replaced; at most 64 reads per leg, with the 65th failing the leg, and out-of-process leak guarding across outputs per VT8), and nothing of who asks; for a run that a trigger asked, it holds `trigger` in the place of `request` (TR8 in `the-triggers.md`; TR22 in `the-triggers-by-a-change.md` for what it holds of a firing by a change). The params and the query reach the flow as JSON reads them: a name such as `__proto__` is there a name like any other. |
| F8 | **A browser's request from elsewhere is refused.** A request to an address that runs a flow, which says where it comes from, has to come from the host it asks. It is read as W11 reads a change with a session, `Origin` first, but of every request, and against the host that is asked: `Origin`, where it says one, names the name and the port the request itself names (`Host`), a port left off being its scheme's own; its scheme is `https` where Atom holds a certificate itself (A40), and is not compared elsewhere, as Atom is not told the scheme a server before it was asked with; an `Origin` that names no origin (`null`) is none of the host's. Behind a front server, `Host` has to be the one the browser asked, its port as the browser said it: where the front server says another, a browser's request is refused, never let. Where it says no `Origin`, `Sec-Fetch-Site` is `same-origin` or `none`. Otherwise `403 request.forged`, before anything is run, with any method: a page on another origin, a host beside this one among them, does not make Atom run a flow. A request that says neither is taken for a program's. That holds of a request that changes something, of which a browser says `Origin` whenever it comes from another site; it does not hold of every `GET`: a picture or a link on a page elsewhere asks with `GET` and says no `Origin`, and `Sec-Fetch-Site` only where the browser is a new one and the address is `https` or on this machine, and what follows a link for someone (a preview, a scanner of mail) says neither. So an address runs its flow on `GET` only where its writer said so (F1), and then for whatever says neither: that is for a flow anything may ask any number of times, asked by programs and by the host's own pages. A link to it on another site is refused in a browser that says where it comes from, and is not what such an address is for. No answer says `Access-Control-*` (GW3), so a page elsewhere reads no answer either. A page of the same host is not elsewhere: what a host's files hold (GW10) asks the host's flows as its visitor does. |
| F9 | **The answer is what the flow returned, or `202` where it waits.** `200` with the value as JSON writes it (`application/json`), `204` without a body when it returned nothing (`undefined`); with `Cache-Control: no-store` and `nosniff`, as the API answers (W22). A value JSON cannot write (one that holds itself, a `BigInt`, a function), or that is longer than 1 MiB written, is `502 flow.failed`. A failure of the flow that says a `status` of 400, 403, 404, 409, 410 or 422 is answered with that status and `{ "error": "flow.refused", "name" }`, `name` being the failure's own `name` when that is 1 to 64 bytes of `a` to `z`, digits, `.`, `_` and `-`, and left out when it is not. What tells is `error`, which a flow's failure never sets: `name` is the flow's own word, and may be spelt as a name of Atom's is. Any other failure is `502 flow.failed`, with nothing of what it said; an engine that cannot be made for a run (`new Engine(context)` fails) is that run's failure, read the same. A file that does not load, or whose default export is nothing `new` makes, is `502 flow.unloadable`, held as F11 says; one that gives no flow of the name asked (`flow(name)` fails, or gives nothing with a `run`) is `502 flow.unloadable` of that request alone, and its process goes on. A run that returns what `context.wait` gave it waits: its request is answered `202` with the run that is kept (RN4 of `the-runs-that-wait.md`), or as RN5 says where it cannot be kept. |
| F10 | **A run has a time.** Thirty seconds, unless the start settings say otherwise (`AVIOOS_FLOW_SECONDS`, 1 to 240); Atom keeps the connection for that time and fifteen seconds more, for what unpacking the file and loading it take before the run begins: the server ends a request without a body that it was told nothing of some ten seconds after it came, and keeps none for more than 255 seconds, which is why a run's time is four minutes at most; where unpacking and loading take more than the fifteen seconds, the server may end the connection of a request without a body before the run's own time is over. At its end the request is answered `504 flow.timeout`, whatever the run returns after, and the run is told to stop (`context.signal`), which a flow heeds between two steps. A process whose run has not ended a second after it was told to is ended (F6), with every run that was on its way in it: those are `502 flow.failed`, and the next request starts a process anew. Of a run that waits, the time is a leg's: each of its legs has it (RN1). |
| F11 | **A process has so many runs on their way, and is not started without end.** Sixteen at once, those that wait for it to load among them; one more is `429 flow.busy` with `Retry-After: 1` and `{ error, wait: 1 }`. Of the sixteen, firings by a change take eight at most (TR24 in `the-triggers-by-a-change.md`): one more of those is `busy`, so that requests keep places whatever is written where triggers watch. A process that ends by itself (it exits, it runs out of memory, something else ends it) fails the runs on their way in it (`502 flow.failed`), and so is a request answered that waited for a process which was ended before it was sent a run. One that has ended so three times within a minute, or did not load (F6), is not started again until a minute after the last of those: until then its addresses are `502 flow.unloadable`. A process Atom ended itself (F6, F10) is not counted, but for one it ended for what it wrote (F12). A leg of a run that waits takes a place as any run does, and takes it before the leg is claimed in the store (RN9); cancelling an in-flight run (`POST /api/v1/runs/<id>/cancel`, AC3 in `the-activity.md`) sends cooperative `{ stop }` to abort `context.signal` without killing the shared process (`pool.ts` also exposes a strictly read-only pool `snapshot()`, cooldown pruning in `look()`, and lifecycle transition hooks `onLifecycle` for AC5/AC6). |
| F12 | **What a run costs Atom is bounded.** Atom holds a run's body (64 KiB), its path and its query (F7), and its place among sixteen; waits for it as long as F10 says; and keeps as many processes as F6 says. Of a process it takes only what Atom's caller writes: an answer to no run that is on its way is thrown away, and what is no message of the caller's ends the process, counted as one that ended by itself (F11). The length of an answer (F9) is kept by Atom's caller inside the process, before it is sent, and is asked of the message again as it comes. That a value's text is JSON is the caller's doing alone: Atom sends it on as it came, said as `application/json` and with `nosniff`, so code that writes around the caller can make the body anything of that length, and no page of it. What the code F2 let in does around the caller, and to the disk, the network and the machine's memory, is not bounded by this (the wall, below). A wait is one more message of the caller's (`kind: "wait"`, with `for`, `until`, `keep`, `tell`, and optional `ask`): the caller holds what it says to RN2's and AS1/AS2's rules and lengths inside the process, and Atom asks them again as it comes (`pool.ts`); a wait that is not as RN2 and AS1/AS2 say ends the process, as any message that is none. A secret read is also a message of the caller's (`{ kind: "secret", id, name }`, VT6 in `the-vault.md`): a malformed one ends the process as F12 says, and a leg's 65th read fails the leg (`502 flow.failed`). |

### Asking, and the order

| Rule | |
| --- | --- |
| F13 | **The order, and what `served` says.** After the address that serves and may be opened is found (GW15): where the request comes from (`403`, F8); the method (`405`); what is left of the path (`404`); who answers for the address, and the version that may run (`404`, F1, F4); the query and then the body (`400`, `413`); whether the session or the token asked with still stands (`401`, A28); what was asked before the body, asked again (`404`, F6); a process for it (`502 flow.unloadable` where it is held, `429 flow.busy`; and what unpacking its file answers, `429 files.busy`, `507 files.no_space`, GW12, or `404` where the archive went meanwhile); the run (`200`, `204`, the flow's own refusal, `502`, `504`). For such an address `GET /api/v1/gateway/served` (GW14) answers `serves: "flow"`, with the `version` and the `flow` to who may get the entry, or `nothing`: `writer` (who wrote the address does not answer for it, F1), `version` (none that satisfies may run, or the one that does is taken back, F4), `flow` (the version that may run does not say that flow), `unloadable` (F11, for as long as it holds). Why is said to who may get the entry; to who may get the address and not the entry, `nothing` is `entry`. It starts nothing. Where the run waits, the last of them is `202` (RN4), or `507 run.too_many` or `502 flow.failed` where its run cannot be kept (RN5). |
| F14 | **What is an answer is not logged; the seed and the settings.** A flow's failure, a time that passed, a process that ended and one that is not started again are answers, as `files.busy` is: asking often does not fill the log. A process that cannot be started at all (`bun` is not there, the folder cannot be made) is a failure of Atom's own: `500 server.failed`, logged. The seed has the permission `flow.run`, which no role holds: it is what a token names (F1, F2). `AVIOOS_FLOWS` and `AVIOOS_FLOW_SECONDS` are start settings (A47), in whole numbers; out of their range, Atom does not start (`settings.invalid`). The seed, the settings and the failures of the runs that wait are RN19's (`the-runs-that-wait.md`). |

## What it asks of the Flownet side

The Flownet CLI builds it since 1.39.0 (`features: host: true`, with the `bun` runtime), by
the report of its side; how is in that repository (`build-the-one-file-an-atom-runs.md` in
fnetai/cli).

- A build output that is **one file**: ESM, for the `bun` target, with the project's code, its
  flows and every package they use inside it, and no import left but Bun's own modules
  (`node:fs`, `bun`). Its default export is an `Engine`, of which `new Engine(context)` and
  `flow(name).run(params)` run a flow (F7): a flow project's own, and for a node project one
  that holds its function as the flow `main`. Where a project cannot be built so (a package
  with a native add-on, one that reads its own files by a path), that output is not built,
  and such a version is published and cannot be let run (F3). What Atom's look does not see
  is the build's to refuse: a `require` left outside (`__require("…")`), and the path of the
  building machine written into the file.
- The archive carries it (`dist/host/esm/index.js`), and the version's doc names it
  (`entries.host`) with the flows it holds, so that an administrator knows what to say in
  `runs`. Atom reads neither: `runs` says the file and the flows (F2).
- A deploy publishes, and the version waits to be let run: by an administrator, in a session
  (F2). A deploy that says `runs` itself, and writes an address that runs a flow (F1), needs
  a token of a member of the administrators that names `flow.run`: that token is worth what
  the installation is (F2), so such an option is off unless it is said. It is not built.
- A secret a flow declares (`secrets:`, Flownet 1.50.0) is asked of `context.secret` where
  the host gives it, and of nowhere else: Atom answers bound secrets over IPC (F7, VT6 in
  `the-vault.md`) and answers `undefined` for unbound names, which Flownet's `engine.secret`
  refuses with a sentence that says secrets come from the Atom.

What a page of a Flownet build asks of an API beside it was seen when the gateway was tried
(`the-gateway.md`, "Tried with the Flownet CLI"): JSON sent with `POST` to a path at the
root of its host, and a file's bytes sent with `PUT` to a path below it. The first is F7;
the second is not here (below).

## Tried with the Flownet CLI

On 2026-12-13 the Flownet CLI 1.39.0 was tried against Atom's main as it stood after these
rules were built (53d015b), on macOS with Bun 1.4.5: run and reported from the CLI's side,
and not repeated here. Four projects were published with the released `fnet deploy` and
`fnode deploy` into an Atom started with `try/local.ts`; `runs` was said and the addresses
were written with the token that names `flow.run`; the requests were made without a token.

| | What was seen |
| --- | --- |
| Letting run | The publishing token was refused (`403`). The one file the build makes for Atom was accepted for each project: a flow project of eight flows (65 KB, no import), one with a form flow (87 KB), a node (4 KB, importing `crypto`, `fs` and `path` without `node:`), and one whose page asks its own flow (231 KB). Another output of the same archive was `400 flow.unfit` with the import that is not Bun's (`./chunk-….js` of the library, a package of the command line program). |
| A run | Values answered `200`, the first request in 13 ms and the next in 1 ms; a flow that returns nothing, `204`; the query and what is left of the path reached the flow's steps; a `GET` to an address that says it ran with params `{}`, and another method was `405`. |
| A flow's failure | One that says a status of the six and a name was answered with them (`404 {"error":"flow.refused","name":"item.unknown"}`); a name that is not of the letters F9 takes was left out; a status of 418, and a failure that says none, were `502 flow.failed`. |
| The time | A flow that waits forty seconds was `504 flow.timeout` after 30.004 s; a request sent right after was answered by the same process in 3 ms. |
| What may run | An address naming a flow that `runs` does not say was `404`; a request with the `Origin` of another host, `403 request.forged`; a body that is no JSON, `400 input.invalid`. A version deployed after was not run until `runs` was said of it: the address went on with the one before, and `served` said so; a flow the new version was not let run of became `404`, `served` saying `nothing: "flow"`. |
| A flow with a form step | Let run on purpose, though the build does not name such a flow: `502 flow.failed`, and the process went on answering its other flows. |
| A page and its flow | One deploy: a host serving the page's files (GW10), and below it an address that runs the page's flow. The page opened in Chrome 159, and its `POST` of JSON to that address was answered and shown. |
| Not tried | A flow with a step that sets a schedule, sixteen runs at once, more files than Atom keeps processes, five idle minutes, another Atom on the same store, TLS. |

## The failures it adds

| Name | When | Status |
| --- | --- | --- |
| `flow.unfit` | saying that a version may run, of a `file` that is none of its archive, is too long, or imports what is not Bun's own (F3); answered with `field`, and with `import` where that is the field | 400 |
| `flow.unloadable` | a request to a flow whose file does not load, has no such flow, did not say in time that it loaded, or whose process is not started again yet (F6, F9, F11) | 502 |
| `flow.failed` | a run that failed without a status of its own that F9 takes, returned what JSON cannot write or what is too long, ended with its process, exceeded 64 secret reads in one leg (VT6), or would have sent a secret value it was given back out through Atom (VT8, logged as Atom's own failure with the secret's name) (F9, F10, F11, VT6, VT8) | 502 |
| `flow.refused` | a run that failed with a status of 400, 403, 404, 409, 410 or 422: answered with that status, and the failure's `name` (F9) | as the flow says |
| `flow.timeout` | a run that had not ended in its time (F10) | 504 |
| `flow.busy` | one more run than a process has places, or one more process than Atom keeps while each has a run on its way (F6, F11), with `Retry-After: 1` and `{ error, wait: 1 }` | 429 |

And of the names there are: `address.refused` (F1), `address.unknown` (F1, F4, F7),
`permission.denied` (F1, F2), `sign_in.again`, `sign_in.too_many`, `files.withdrawn` (F2), `request.forged` (F8),
`method.unknown`, `input.invalid`, `request.too_large` (F7), `files.busy`, `files.no_space`
(F3, F13), `settings.invalid`, `server.failed` (F3, F14). `files.withdrawn` is also the
answer to letting a withdrawn version run, with the status it has (`410`).

## What other rules gain

Each is said in its own rule now: GW6, GW8, GW9, GW14 and GW15 (`serves` has a third key,
who writes such an address, what `served` says of it, the order), G4, G12, G15 and G21
(`runs` in a doc is refused, a version answers `runs`, the third mark, the folder
`running`), A27, A33, A37 and A47 (the proof, what a token names, what a process of the
same account reads, the two settings), W1, W5, W11 and W22 (an answer under a host is also a
flow's value, what goes to the log, where a request may come from), the permission in
`permissions.md`, the failures in `failures.md`.

## A store started before this

The permission `flow.run` comes with the seed (revision 6). A store that a server started
before the seed had it gains `flow.run` at the next start of an Atom whose seed has it
(`the-seed-upgrades.md`, SU5, SU9). Only a store where `flow.run` is absent (for example,
removed by an administrator) refuses a token naming it with `400 permission.unknown` (A33)
while sessions still let a version run and write its address. Everything else of this part
asks nothing of the seed but what the registry and the gateway need.

## What is not here

| | Why not |
| --- | --- |
| A network or OS sandbox around the local process | Bun brings none on macOS, and local single-process runs share Atom's OS account. In a cluster, `avioos runner` (`the-cloud.md`, `CL11`–`CL13`) provides a dedicated credential and process-space wall with zero database, installation-key, or storage credentials; OS cgroup/network egress restriction remains the host or cluster operator's job, so `F2` stays administrator-only. |
| Letting others than the administrators say that a version runs or write its address, and letting a range run what is published without that | Each gives the trust of "What is decided" to who holds a permission. They come with the wall, which makes that trust smaller. |
| Running in Atom's own process, as a worker | It buys 5 to 50 milliseconds, once for a file, and costs what "What is decided" says. |
| Who asks, told to the flow | A flow is run with what the request says and nothing of who sent it: the visitor of a host is the guest or a token's user (GW7), and what a flow may do in that user's name is a question of its own. It comes with signing in on a host (step 7). |
| A body that is no JSON object (a file's bytes), an answer that is no JSON (a page, a file, a stream), and headers of the flow's own | A flow takes params and returns a value. Pages are files (GW10). What a page sends that is no JSON comes when a flow can be handed a body as it comes. |
| Per-user and structured secrets | The administrators' vault is built (`the-vault.md`, VT1 to VT17): bound text secrets reach a flow via `context.secret` (F7), managed in the shell under System → Vault and on registry versions. Per-user secrets and structured/leased OAuth secrets are left room for by VT12 and not built yet. |
| What a run printed | Thrown away. The runs that wait keep what a run returned and not what it printed (`the-runs-that-wait.md`); a place to read the output of a run comes when it is asked for. |
| A flow that goes on after its answer | A leg is as long as its request, and is ended with it. A flow that has more to do waits (`the-runs-that-wait.md`, RN1 to RN19): its request is answered `202`, and the run goes on in a leg of its own, also after a restart. |
| A limit on how often one visitor asks, and a share of the processes for each address | As for the gateway and the API. Sixteen requests that do not end hold a process for the time of F10, and with it every address that runs a flow of its file; and as many slow requests as Atom keeps processes (`AVIOOS_FLOWS`), each to an address of another file, hold them all for that time, so that a flow of any other file, a private one too, is `429 flow.busy` until one ends. A public address that runs a flow is as open to that as it is public: `AVIOOS_FLOWS` is set above the number of files that public addresses run, and `AVIOOS_FLOW_SECONDS` as short as the flows allow. |
| Hiding what a version was let run from who may read it | The mark lies beside the version and is read with it (G22): the file's path and the flows' names, which the archive holds too, and that this Atom runs them. Keeping it where only the administrators read comes when a package that is public is run by an Atom that is not to say so. |
| What a token wrote, taken back with the token | A `runs` and an address that runs a flow are their writer's: the user is asked again each time (F1, F4), and not the token it wrote them with. Ending a token that was lost ends nothing it wrote: that is found by who wrote it and when (R10), and taken back by hand, or all at once by switching the user off. Saying which token wrote an atom is not decided: the record of changes says the user, and forgets (`the-record-of-changes.md`). |
| A process for each address | Addresses that run flows of one file share its process, and so what the file keeps between runs, public ones and private ones alike: also what a run changed there that it should not have (a prototype it wrote into), until the process ends. What is not to be shared is not kept by the file. |
| Proof in the request that writes an address which runs a flow | A request about atoms carries none: a session of an administrator writes such an address, as it withdraws a version. What a session that is another's reaches so is a flow an administrator let run already, at one more address; never code of its own, which F2 asks proof for. |
| Refusing to run flows where the key came in Atom's environment, or where a `node_modules` lies above | The file of the key is as open to the same account as the environment is, and code that F2 let in can import by any path. Either would look like a bound and be none. |
| Triggers | The third part of step 5: a flow run by a time is `the-triggers.md`, built. A webhook is an address that runs a flow: it is here. |

## Related

- `the-gateway.md`: addresses, who may open them, who answers for them (GW4, GW7, GW9), what is unpacked (GW12)
- `the-registry.md`: versions, their archives, the marks beside them (G15)
- `the-processes.md`: whole-tree records, tracking, ordered cleanup, Linux subreaper/reaper, and crash recovery (`PT1` to `PT3`, `PT12` to `PT16`)
- `../plan/processes.md`: design of later process work: cgroup limits, output, Activity › Processes UI, and services (`PT4` to `PT11`)
- `who-is-asking.md`: the administrators, tokens (A33), the start settings (A47), a browser's change (W11 in `the-api.md`)
- `the-asks.md`: private ask-role mapping on `PUT .../runs` (AS3, built)
- `the-activity.md`: read-only local process snapshots (`GET /api/v1/activity/processes`), lifecycle nudges, and cooperative run cancellation without killing shared processes (AC3, AC5, AC6, built)
- `the-vault.md`: vault secrets, `PUT .../runs` `secrets`, `context.secret(name)`, per-version process isolation, leak guard, audited session-only reveal, and shell UI (VT1 to VT17, built)
- `open-questions.md`: what is not decided
