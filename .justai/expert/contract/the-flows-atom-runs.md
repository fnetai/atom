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
  request there runs one flow of a published version, with what the request says as its
  params, and is answered with what the flow returns. The flow runs in a process of its own,
  started by Atom from one file of the version's archive that imports nothing but what the
  platform has; Atom installs nothing. Code that Atom runs can do what Atom's own user can,
  so running is a permission of its own (`flow.run`), asked of who wrote the address and of
  who published the version. Rules F1 to F13: designed, not built, and nothing of it is in
  the seed or the code. Triggers, the third part, are not designed.

queries:
  # Questions
  - "Can Atom run a flow?"
  - "How does a request run a flow in Atom?"
  - "Does Atom run a flow as a worker or as a process?"
  - "Is the code Atom runs sandboxed?"
  - "Who may make Atom run code?"
  - "Does Atom install the packages a flow needs?"
  - "What does Atom ask of a flow it runs?"
  - "What is a flow given when Atom runs it?"
  - "How long may a flow run?"
  - "What happens when a flow fails or never ends?"
  - "Does publishing a new version change what an address runs?"
  - "Is the running of flows built?"

  # Noun/keyword phrases
  - "serves flow"
  - "flow.run role/runner"
  - "entries.host one file bundle"
  - "flow.failed flow.timeout flow.busy flow.unloadable"
  - "ATOM_FLOWS ATOM_FLOW_SECONDS"
  - "Bun.spawn ipc process per version"
  - "webhook endpoint"

  # Imperative/task forms
  - "Run a published flow at an address"
  - "Give a team the right to run its flows in Atom"

  # Symptoms
  - "504 flow.timeout"
  - "429 flow.busy"
  - "502 flow.failed"
---

# The flows Atom runs

The gateway (`the-gateway.md`) answers a request under a host with a file or a redirect.
This part adds a third thing an address serves: a flow, run by Atom. Nothing of it is built:
the rules below are what will be.

```text
gateway
  api.localhost
    quote                       an address: gateway.address
      (serves the flow "quote" of @acme/shop, ^1.0.0, entry package/dist/host/esm/index.js)
```

`POST http://api.localhost:4280/quote` with `{"items":["tea"]}` runs the flow `quote` of the
newest `1.x` of `@acme/shop` with those params, and is answered with what the flow returns,
as JSON.

## What is decided, and why

| | Why |
| --- | --- |
| **A flow runs in a process of its own**, started by Atom, not in Atom's process and not as a worker in it. | Tried on Bun 1.4.5 (2026-12-13, macOS): such a process is ready 5 ms after it is started, a call into one that is running costs about 9 µs, and one that never returns is gone a millisecond after it is killed. It is given none of Atom's environment, its memory is not Atom's, and what it does to itself (`process.exit`, running out of memory) ends it alone. A worker in Atom's process is no faster to call, shares Atom's memory and environment, and the platform's own document says ending one is still experimental. |
| **Code that Atom runs is trusted as Atom is.** | A process of the same user can read what Atom's user can read, the store and the key of the installation among it, and reach what the machine reaches. Nothing Bun brings confines it. So running is not for whoever may publish: it is a permission of its own, which the seed gives to the administrators alone (F3). |
| **Atom installs nothing.** | What is run is one file out of the archive, which imports nothing but what the platform has. Fetching packages when a request comes would make Atom run what nobody published into it, from wherever a name resolves to. The Flownet side tried such a file (`bun build --target=bun`, 118 KB for a project of nine flows) and builds it when this rule is written. |

## The rules

| Rule | |
| --- | --- |
| F1 | **An address can serve a flow.** `serves: { flow: { of, version?, entry, flow? } }` and nothing else in it, the third thing a `serves` may be (GW6). `of` and `version` are as GW10 says them: a name, and a version or a range, `*` when not said, found again at each request. `entry` is the path in the archive of the file that is run (`package/dist/host/esm/index.js`), as G18 says a path is. `flow` is the name of the flow to run, 1 to 128 bytes without a control character, `main` when it is not said. Anything else is `400 address.refused` with its `field` (`serves.flow.entry`), asked when the address is written, as GW6 says. |
| F2 | **What is run is one file, as it was published.** The file `entry` names is read out of the archive (GW12) and written, alone and under a name of Atom's own, into a folder of its own that only Atom's user can open; the process is started there. Nothing else of the archive is beside it, and no package: a file that imports what is neither the platform's own nor itself does not load, and the address gives `502 flow.unloadable`. Its default export is what Flownet builds: for a flow project a class, of which `new Engine(context).flow(name).run(params)` runs a flow; for a node project one function, which is its only flow, `main`. A file whose default export is neither, and a flow it has none of by that name, is `502 flow.unloadable` too. |
| F3 | **Running is a permission of its own, asked of who wrote the address and of who published the version.** `flow.run` is asked on the entry of the registry. A request about atoms that leaves an address serving a flow is asked it, with `atom.get`, as GW9 asks for files: without either, or where the entry is not there, `400 address.refused` with `field: "serves.flow.of"`. At every request it is asked again of the user who wrote the address last, and of the user who published the version that would run, each as that user is then: where either is no user that is on and holds `flow.run` on the entry, the address serves nothing (`404 address.unknown`). So publishing into an entry does not by itself run code in Atom, and neither does writing an address. The seed gives `flow.run` to the administrators, by `role/owner`, and has a role that holds it with `atom.get` and nothing else (`role/runner`): who else may run an entry's code is a grant of that role on the entry or its scope, which is data. |
| F4 | **A version has one process, started when it is first asked for.** A process is of an archive and an entry: the addresses that serve flows of it share it, and another version has another. It is started with the platform's own executable, Atom's runner and the file of F2, in its own folder, with no environment of Atom's (none at all but what the platform sets itself), nothing to read as its input, and what it writes to its output thrown away. It says when it has loaded the file; one that has not said so after ten seconds is ended, and the address gives `502 flow.unloadable`. It is ended when no run was asked of it for five minutes, when its archive goes (GW12), when the version is withdrawn, and when Atom stops; and there are at most eight of them (`ATOM_FLOWS`, 1 to 256): a ninth takes the place of the one asked longest ago that has no run on its way, and where each has, the request is `429 flow.busy`. |
| F5 | **A request runs the flow once.** `POST` with a JSON object as its body, at most 64 KiB (W9), runs it with that object as its params; `GET` runs it with the query as its params, each name once with the value said last, as text. Any other method is `405 method.unknown`; a body that is no JSON object is `400 input.invalid`. What is left of the path after the address has to be nothing (or one `/`): else `404 address.unknown`. Each run is one `new Engine(context)` and one `run`, so nothing one run set is there for the next but what the file keeps for itself. `context` holds `signal`, which F7 uses, and nothing of who asks. |
| F6 | **The answer is what the flow returned.** `200` with the value as JSON (`application/json`), `204` without a body when it returned nothing; with `Cache-Control: no-store` and `nosniff`, as the API answers (W22), and without `Access-Control-*` (GW3). A value that is not JSON, or is longer than 1 MiB as JSON, is `502 flow.failed`. A failure the flow gives a name and a status of 400 to 499 (as Flownet's failures have them) is answered so: that status with `{ "error": "<name>" }`, the name at most 64 bytes of `a` to `z`, digits, `.`, `_` and `-`; any other failure is `502 flow.failed`, with nothing of what it said. |
| F7 | **A run has a time.** Thirty seconds, unless the start settings say otherwise (`ATOM_FLOW_SECONDS`, 1 to 3,600). Past it the run is told to stop (`context.signal`), which a flow heeds between two steps; a process whose run has not ended a second after that is ended, with every run that was on its way in it. The run past its time is `504 flow.timeout`; the others that ended with the process are `502 flow.failed`, and the next request starts a process anew. |
| F8 | **A process has so many runs on their way.** Sixteen at once; one more is `429 flow.busy` with `Retry-After: 1`. A process that ends by itself (it exits, it is killed, it runs out of memory) fails the runs on their way in it (`502 flow.failed`); one that has ended so three times within a minute is not started again for that minute (`502 flow.unloadable`), so that a file that cannot run does not keep Atom starting it. |
| F9 | **What a run costs Atom is bounded, and what it does is not.** Atom holds its body (64 KiB), its answer (1 MiB) and a place in sixteen; it waits for it thirty seconds; and it keeps eight processes. What the process does in that time, to the disk, the network and the machine's memory, is not Atom's to bound with what Bun brings: that is why F3 is asked. |
| F10 | **The order.** After the address that serves and may be opened is found (GW15): the method (`405`); what is left of the path (`404`); who answers for it and what it gives now, as F3 and GW10 say (`404`); the body (`400`, `413`); a process for it (`429`, `502 flow.unloadable`); the run (`200`, `204`, the flow's own `4xx`, `502`, `504`). |
| F11 | **`served` says what runs.** For an address that serves a flow, `GET /api/v1/gateway/served` (GW14) answers `serves: "flow"`, with the `version` and the `flow` to who may get the entry, or `nothing`: `writer` or `publisher` (F3), `version`, `archive` (GW10), `entry` (the archive holds no such file, known once it is unpacked), `unloadable` (F2, F8, known once it was tried). It starts nothing. |
| F12 | **What is not answered is not logged, and what Atom did wrong is.** A flow's failure, a time that passed and a process that ended are answers, as a `files.busy` is: a visitor who asks often does not fill the log. A process that cannot be started at all (the platform's executable is not there, the folder cannot be made) is a failure of Atom's own: `500 server.failed`, logged. |
| F13 | **The seed and the settings.** The permission `flow.run`; `role/runner`, which holds `flow.run` and `atom.get`; `role/owner` holding `flow.run` too. `ATOM_FLOWS` and `ATOM_FLOW_SECONDS` are start settings (A47). The folder of the processes is `running` in the folder of the archives (G21), emptied when Atom starts: nothing in it is kept. |

## What it asks of the Flownet side

One thing, and it is asked when these rules are merged:

- A build output that is **one file**: ESM, for the `bun` target, with the project's code, its
  flows and every package they use inside it, and no import left but the platform's own
  modules (`node:fs`, `bun`); its default export the `Engine` of a flow project, or the
  function of a node project. Where a project cannot be built so (a package with a native
  add-on, one that reads its own files by a path), the build of that output fails and the
  version has none: such a version is published and is not run.
- The archive carries it (`dist/host/esm/index.js`), and the version's doc names it
  (`entries.host`), so that whoever writes the address knows the `entry` to say. Atom reads
  neither: the address says the path (F1).

## The failures it adds

| Name | When | Status |
| --- | --- | --- |
| `flow.unloadable` | an address that serves a flow whose file does not load, has no such flow, or whose process ended three times within a minute (F2, F4, F8) | 502 |
| `flow.failed` | a run that failed without a name and a status of its own, returned what is not JSON or too long, or ended with its process (F6, F7, F8) | 502 |
| `flow.timeout` | a run that had not ended in its time (F7) | 504 |
| `flow.busy` | one more run than a process has places, or one more process than Atom keeps while each has a run on its way (F4, F8) | 429 |

And of the names there are: `address.refused` (F1, F3), `address.unknown` (F3, F5),
`method.unknown` and `input.invalid` (F5), `request.too_large` (F5, W9), `server.failed`
(F12).

## What other rules gain

With the part that builds it:

- GW6: `serves` has a third key, `flow`. GW9: what it says of files, it says of a flow too,
  with `flow.run` (F3). GW14: `served` (F11). GW15: the order goes on as F10 says.
- W22: a flow's answer is JSON that nothing keeps, as the API's.
- A47: the start settings gain `ATOM_FLOWS` and `ATOM_FLOW_SECONDS`.
- P8, A33: `flow.run` is one more permission there is; a token writes an address that runs
  only when it names it.
- G21: the folder `running` among the archives is the gateway's, as `unpacked` is.
- `open-questions.md`: "What does Atom ask of a flow it runs?" is answered here.

## What is not here

| | Why not |
| --- | --- |
| A wall around the process | Bun brings none on macOS. On Linux a process can be started inside a control group (`cgroup` of `Bun.spawn`), which bounds its memory and its processes, where Atom's user was given a part of the tree: it comes as a start setting when an installation asks for it. Until then the bound is whom F3 lets. |
| Running in Atom's own process, as a worker | It buys five milliseconds, once for a version, and costs what "What is decided" says. |
| Who asks, told to the flow | A flow is run with what the request says and nothing of who sent it: the visitor of a host is the guest or a token's user (GW7), and what a flow may do in that user's name is a question of its own. It comes with signing in on a host (step 7). |
| An answer that is no JSON (a page, a file, a stream), and headers of the flow's own | A flow returns a value. Pages are files (GW10). |
| Secrets and settings for a flow | A flow that needs a key reads it from where it was put, as Atom's user can. Handing an address what its flow may know, from atoms that are sealed, comes with it being asked for. |
| What a run printed | Thrown away. A place to read the output of a run comes with the runs as atoms (step 6). |
| A flow that goes on after its answer, or waits | A run is as long as its request. Runs that wait and go on after a restart are step 6. |
| Triggers | The third part of step 5: a flow run by a time or by a change. A webhook is an address that serves a flow: it is here. |

## Related

- `the-gateway.md`: addresses, who may open them, who answers for them (GW4, GW7, GW9), what is unpacked (GW12)
- `the-registry.md`: versions and their archives
- `permissions.md`: grants
- `who-is-asking.md`: the start settings (A47), tokens (A33)
- `open-questions.md`: what is not decided
