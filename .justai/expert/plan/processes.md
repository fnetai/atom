---
tags:
  - plan
  - processes
  - flows
  - services

summary: |
  Design, kept by the owner, of avioos as what starts, follows and ends trees of processes: what a
  system that runs other people's programs owes for each of them, what Atom does today, and what is
  missing. Atom keeps a record of what it started and from what, follows the whole tree and not only its
  group, ends it in order and leaves nothing it can show to be its own, bounds what a tree may hold, shows
  it with the end of its output, and keeps a service running that an administrator turned on. Says where
  Flownet stops and Atom starts, what Linux and macOS do not allow, what it would change in rules already
  written, the threats, the parts in order, and what the owner decided.

queries:
  # Questions
  - "Does avioos manage processes and their children?"
  - "How does avioos orchestrate process trees?"
  - "Can avioos keep a program running as a service?"
  - "Can a flow leave a program running in the background?"
  - "What happens to a child process that left its group when avioos ends a flow?"
  - "How much memory and how many processes may a flow use?"
  - "What if a flow starts processes without end?"
  - "Can I see what a flow printed?"
  - "How do I end a stuck flow process?"
  - "What happens when a service crashes or does not start?"
  - "How long does a service get to end?"
  - "Can a flow in Atom call an installed program with call: bin:?"
  - "What does Flownet clean up and what does Atom clean up?"
  - "What is left running when avioos crashes?"
  - "When can macOS not prove that an orphan process is ours?"
  - "What did the owner decide about processes and services?"
  - "Is process orchestration built yet?"
  - "In what order are processes and services built?"
  - "What is still to settle about processes for the contract chapter?"
  - "Can I limit the CPU of a flow?"
  - "Is a service always on or started when needed?"
  - "Can two Atoms run the same service?"
  # Noun/keyword phrases
  - "process tree"
  - "service supervision restart backoff"
  - "cgroup scope subreaper"
  - "orphan process"
  - "fork bomb"
  - "keep Qdrant running with avioos"
  - "NOTE_FORK NOTE_TRACK macOS"
  - "PROC_PIDUNIQIDENTIFIERINFO"
  - "PR_SET_CHILD_SUBREAPER Bun.spawn"
  - "PT1 PT2 PT3 PT4 PT5 PT6 PT7 PT8 PT9 PT10 PT11 PT12"
  # Paths
  - "plan/processes.md"
---

# Processes

**Status: designed; the owner kept it on 2026-12-22 and decided its five open questions as recommended (see "Decided by the owner"). Of the parts below
only the first is built:** the clean end of F6 (issue #256, merged with #263). Rule ids are `PT*` and are proposals until a contract chapter takes them. This is the
design of the chapter *Services* in `../where-is-atom-today.md`, and first of what the flows need of it already.

avioos starts programs that others wrote: a flow, later a package's service. A system that does that answers for each of them
from its start to its end. This plan says what that means, part by part.

## Asked the Flownet expert

| Question | What it said | What it did not |
| --- | --- | --- |
| What happens to child processes when a flow ends, times out or is interrupted? | `call: bin:` ends its children itself: `SIGTERM`, up to five seconds, `SIGKILL`; each is in a group of its own on purpose (`call-a-node-binary-from-a-flow.md`) | How `shell:` and `fork:` clean up on Bun; that is being written with fnetai/cli#515, which records what they leave behind today |
| How is a long-running program kept running? | `@fnet/service` hands it to launchd, systemd or Windows' service manager: register, start, stop, status, health, logs | Anything about a service that a host such as Atom keeps |
| What does a host that runs flows do, and what does Flownet do? | "Flownet is the language and the tools; Atom is the place" (`what-is-atom.md`); isolation is the container's job (`how-is-atom-built.md`) | Who answers for a tree when the flow does not end it |
| What do the current `@fnet/end-tree` and `@fnet/shell-flow` do for the tree inside a step, and what do they leave to the host? *(2026-12-22, Part 2)* | `@fnet/end-tree` (used by `@fnet/shell-flow` and bundled into Flownet CLI's `call: bin:` and `pipeline:` templates) identifies a step's tree by parent chain, macOS creator unique id after a parent ends, or the inherited `FNET_RUNS` mark (`<above>:<program>:<step>`), coordinates nested flows via `fnet-ending-<topmost>` in `os.tmpdir()` and `globalThis[Symbol.for("@fnet/ending")]`, sends `SIGTERM`, waits 5 s (`grace`), then `SIGKILL` (`end-a-process-and-everything-below-it.md`, `how-does-flownet-know-which-processes-are-its-own.md`). It explicitly leaves alive detached services in their own session, background processes left by a step on a normal flow exit, and on macOS a system binary behind two shells such as `(sleep 60 &)` (`what-happens-to-the-programs-of-a-flow-when-it-is-told-to-end.md`) | Host-side cleanup when a flow crashes or is `SIGKILL`ed before running its own cleanup, whether macOS `kqueue` `NOTE_FORK` catches fast-exiting multi-hop background forks, what `PROC_PIDUNIQIDENTIFIERINFO` shows when a middle parent exited unseen, and how Linux `PR_SET_CHILD_SUBREAPER` coexists with Bun's own `Bun.spawn` waiting |

## What is expected, and what is there

| Expected | Today |
| --- | --- |
| Who started what, from which version, by whose word | Built: F1 to F4, TR1 to TR24, AC1 to AC5 |
| Started by a request, a time or a change | Built: F7, TR1 to TR24 |
| Work that waits survives a restart | Built: RN1 to RN19 |
| What fails again and again is not started without end | Built: F11 |
| Ended in order: told, given time, then ended | Built: F6 (#256) |
| Nothing of the tree left behind | Only what is in the process's group is ended. What left it, and the flow did not end itself, stays, and nobody is told. On Linux under `avioos start`, systemd ends it when Atom itself ends (by its documentation, not tried); on macOS and in a container nothing does |
| A tree cannot take the whole machine | Time and count only (F10, F11). No memory, no number of processes |
| What runs can be seen | The flows' processes (AC5); not their children, not what they use, not what they said |
| A program that stays | Not there: a process ends after five minutes without a run (F6) |
| After a crash of Atom, nothing old goes on | A flow's process ends itself when it finds Atom gone (F6); its children do not, but on Linux under `avioos start` |
| Work on more machines | One runner (CL11). Nothing chooses among several |

## Where Flownet stops and Atom starts

**Flownet answers for the tree inside a step. Atom answers for every tree it started on the machine.** A flow knows which child
belongs to which branch, when a terminal is there, and what an orderly end is; Atom knows none of it and does not guess. Atom
knows that a tree exists, what it may hold and that it has to be gone, whether the flow did its part or not. So Flownet ends
cleanly, and Atom makes sure. Flownet's side is fnetai/cli#515. The ten seconds #256 gives a process to end are the five that
a comment there proposes for every step, and room; until they are decided, a `shell:` step on Bun can ask for more and is cut off.

## Rules

| Id | Rule |
| --- | --- |
| PT1 | **Every process Atom starts has a record of its own.** What it is (a flow's, a service), the entries and versions it serves and its file, what asked for it first (an address, a trigger, a run), who let it run, when it started and why it ended (idle, taken back, over a limit, by a person, by itself and with what code). Kept while it runs and for the last hundred that ended, in memory. A process's number is never said outside Atom. |
| PT2 | **Atom follows the tree, not the group.** Atom looks at who descends from a process soon after it starts and after each run begins in it, then less and less often until F6's look, and once more right before it ends it. A descendant is kept by its number *and* the time it started, so that a number used again is another process; it is one only where it did not start before its parent. One seen under the process stays its descendant after its parent ended and wherever its group is. |
| PT3 | **The end of a tree is F6's, and then what is left of it.** Nothing of the tree is touched while the flow has its time to end (but over a limit, PT5): a child may be writing for it. After it, all that Atom had seen and that still lives is told to end, all together (a parent that watches its child starts it again when the child goes first), has a second, and is ended, each with number and start time read again right before its signal. Atom looks again, three times at most, until nothing is left. What cannot be shown to be Atom's own is not signalled; where Atom saw it once, it is written to the log and to the record, so that somebody knows. In a cgroup (PT4) this ends what a flow leaves by habit too (a kept `ssh`, `gpg-agent`, a build daemon: who needs one makes it a service). Elsewhere a program that goes to the background does so within milliseconds and is mostly not seen: it stays, and nobody is told, unless a trial of part 2 turns out to help. What another program starts for the flow (`launchctl`, `at`, `docker run -d`) is never seen. |
| PT4 | **Where the system can hold a tree, Atom lets it.** On Linux with systemd each tree has a cgroup of its own *below Atom's unit*, so that ending it takes what left the group too (`cgroup.kill`) and systemd still ends all of it with Atom. Where there is none, and on macOS, PT2 and PT3 are what there is. `avioos status` says which of the two holds. This holds what leaves by accident or by habit, not code that means to leave: a process of the same account can change its cgroup or go to another. |
| PT5 | **A tree has a limit of memory and of processes.** Said with `runs` (F2) by the administrator who lets the version run, never above the maximum in the start settings, where the defaults are too; a process that serves several versions has the smallest. Memory is what the tree really holds, not the addresses it reserved. In a cgroup the kernel ends the tree at once when it is full (`memory.max`, `memory.swap.max`, `memory.oom.group`), and refuses a process too many (`pids.max`). The limit is each tree's; all of them together have one as well where a cgroup holds them. Elsewhere a look finds it, and the tree is ended at once, all of it, not in order: ten seconds more are ten seconds more of growing. Its runs are `502 flow.failed` and the record says why. |
| PT6 | **The last of what a process said is kept, for an administrator who proves to be one.** The last 64 KiB of its output and its errors, in memory, gone ten minutes after the process. It can hold what people sent and what a secret was. So it is read in a session with the proof of A27, and that it was read is said as a reveal is (VT14, VT15). The secrets given to the process are cut out before it is kept, which is a help and no promise: a program can write one another way. Never in Atom's log, a backup, a token's answer or MCP. Atom always reads the pipe, so that a process that says much does not stop, and never waits for its end to say that a process has ended. |
| PT7 | **Activity › Processes shows trees.** Each process with its descendants (the program's name, never its arguments), what they hold, how long, what it was started for, and *End*: an administrator's session with the guard (W11), which says first how many runs go with it. No token, no agent. *End* of a service turns it off. |
| PT8 | **A service is a program Atom keeps running, turned on by an administrator and asked again.** It runs when it is needed, or always where its package says so (decision 4). A version's manifest says it holds one (PK20, `service`); an administrator's session turns it on with proof, never a token or an agent (PK13). It is of that one version. At each start and each look Atom asks again: who turned it on is still an administrator and on, and the version is not withdrawn. Else it is ended and left off, and the administrators are told. For a version from another source PK17 decides, as the owner did: a withdrawal there ends it only where that source may stop copies; else it goes on, and the administrators are told; one taken back goes on. |
| PT9 | **Up, down, and given up.** **Up** is when it says so on the channel of F5, or, for a program that knows nothing of Atom, when it answers at its socket or port, within a time it may set (two minutes at most). **Down** is when its process ended, or when three checks in a row, ten seconds apart, had no answer in five. It is then ended as any tree, in the time it says it needs (F6's ten seconds, a minute at most: a database that writes needs more), which Atom's own stop and DI5 count too. It is **started again** when the whole old tree is gone: after a second, two, four, to a minute. It is **given up** after five starts in a row that did not come up, or twenty in a day however long each was up (counted are starts after it was down, not those after it was stopped because nobody needed it); administrators are told at the third failure and at the end, in Waiting. The count is kept with the service, so that one that takes Atom down with it is counted as well. |
| PT10 | **A service is given little; it can take what Atom's account can (PK14, A37).** A folder of its own that stays, by source and package (`services/<source>/<package>`), closed to other accounts; its bound secrets in a file, never as an argument; none of Atom's environment. It is asked to listen on a Unix socket in its folder, or, where it cannot, on a port of this machine with a key Atom made for this start. Atom sends it nothing and calls it up only after it has seen that who listens is a process of this tree and on this machine alone, and sees it again for each new connection; while it is down nothing is sent: another account can take a free port. A program that takes neither a socket nor a key is not run as a service. Places for services are counted apart from the flows' eight. |
| PT11 | **One Atom keeps a service, and the folder shows it.** Where more than one Atom has the store, on one machine or in a cluster, one keeps the service by a lease in the store: a new thing, with an end, renewed, and claimed with the conditional write of TR5. A holder that cannot renew it, also because the store is away, ends the service before that end. The folder is held besides by a lock of the system that the service's processes inherit, so that it is not free while one of them holds it. A program can close it: the lock helps, and the end of the whole tree (PT3, PT12) is what counts. The lease says which machine had the folder; from another one the service is not started by itself, and an administrator is told. Where there is a runner it does not run until the parts say otherwise (PK14). |
| PT12 | **What an Atom that is gone left is ended first, and only that.** Beside each folder in `running` lies a record: the process and its descendants by number and start time, the Atom that started them by the same, and the machine's start (`boot_id`, `kern.bootsessionuuid`), after which nothing written before counts. An Atom that starts, and `avioos stop`, `uninstall` and `profile remove` where none runs, end what still lives of an Atom that is gone, one by one, never by the number of a group. What belongs to an Atom that lives is not touched. A record is input: read with a limit, no link followed, no path in it, a number above 1 and none of Atom's own or its parents'; one that does not read so is thrown away. |

Watching costs nothing when nothing runs: no timer and no look without a process (DI14). A look reads the system's list in Atom's
own process and starts no program for it. Measured on macOS 27.3 with Bun 1.5.0 and some 730 processes: under 1 ms, where `ps`
takes 10 to 36.

## What a system does not allow

| | Linux, a cgroup below Atom's unit | Linux without | macOS |
| --- | --- | --- | --- |
| A child whose parent ended before Atom saw it, and that left the group | held | found if Atom takes orphans to itself (`PR_SET_CHILD_SUBREAPER`, tried in part 2 below) | **direct orphan found via `PROC_PIDUNIQIDENTIFIERINFO`; unseen multi-hop chain cannot be proven without a fast `NOTE_FORK` worker** (tried in part 2 below) |
| Atom itself is killed | systemd ends all of it | PT12 | PT12, as far as it was seen |
| A limit of memory | the kernel's | at a look: it can be over by all a program takes in between, which can be all there is (1 GiB was written in 75 ms here) | the same |
| Disk, network, processor | not bounded; the processor can be (`cpu.max`) | not bounded | not bounded |

| Tried on 2026-12-22 (macOS 27.3 & Linux 6.8, Bun 1.5.0) | |
| --- | --- |
| Start time of a process to the microsecond, from Bun | works. `sysctl KERN_PROC_PID` also for a child that runs as root, `proc_pidinfo` not for that one |
| A mark in the environment, which children inherit | read back for other programs, not for the system's own (`/bin/sleep`, `/bin/sh`), whose environment macOS hides. A help to find a stray one, never a sign that there is none |
| A flow's own clean end, a real host build, by the Flownet side (then with the signal to the whole group) | `isolate: true` 55 ms; 5.0 s where the child ignores the signal; nothing left |
| A program that goes to the background (its parents end within milliseconds), looked for every 1, 10 and 100 ms | seen 0 times in 10, each; it lived on |
| Who listens at a port, asked of the system from Bun | works for a process of one's own account |
| **Part 2 trial 1 (`#270`): `kqueue` `EVFILT_PROC` `NOTE_FORK` on macOS 27.3 (Darwin 27.3.0 arm64, C + Bun 1.5.0 `Worker` FFI)** | `NOTE_TRACK` is **not supported** on macOS (`EV_ERROR data=45`, `ENOTSUP`); only `NOTE_FORK`, `NOTE_EXEC`, and `NOTE_EXIT` work. Watching with `NOTE_FORK \| NOTE_EXIT` in an immediate blocking `kevent` loop (`0 ms` delay) that scans `proc_listallpids` + `PROC_PIDUNIQIDENTIFIERINFO` and registers `NOTE_FORK \| NOTE_EXIT` on every new child caught `single-fork` (`0 ms` exit) **20/20**, `double-fork` (`fork` → `setsid` → `fork` → `_exit`, `0 ms`) **50/50** in C and **30/30** in a Bun `Worker` via `bun:ffi`, and `/bin/sh -c '(/bin/sleep 30 &)'` **30/30** in both C and Bun `Worker` (0 survivors after `SIGKILL`). Because Darwin lacks kernel `NOTE_TRACK`, multi-hop fast exits are race-sensitive to watcher latency: adding a `1 ms` / `2 ms` / `5 ms` delay before scanning dropped `double-fork 0 ms` to **1/30**, **0/30**, **0/20** and `sh -c '(/bin/sleep 30 &)'` to **7/20** (`2 ms`) and **0/20** (`5 ms`). Single-hop orphans stayed **20/20** even at `5 ms` delay when paired with `p_puniqueid` (vs **0/20** with `ppid` alone). *Still unknown:* catch rate under sustained heavy CPU contention and `bun:ffi` `Worker` behavior inside a Developer-ID-signed Hardened Runtime `avioos.app` (`DI15`) |
| **Part 2 trial 2 (`#270`): `proc_pidinfo` `PROC_PIDUNIQIDENTIFIERINFO` (flavor 17) on macOS 27.3 (Darwin 27.3.0 arm64, Bun 1.5.0 FFI + compiled binary)** | Private XNU ABI (`proc_info_private.h`, absent from public Xcode SDK headers); returns **56 bytes** (`p_uuid[16]` @ 0, `p_uniqueid` u64 @ 16, `p_puniqueid` u64 @ 24, `p_idversion` i32 @ 32). Full scan of all **948** live processes (`proc_listallpids` returns PID count, not bytes; 20 runs each) read **947/948** (only PID 0 failed; `PROC_PIDTBSDINFO` read 661/948) in **0.51 ms** median (`1.02 ms` p95) under `bun` and **0.48 ms** median (`1.13 ms` p95) in a `bun build --compile` binary. For a **direct orphan** (`R` → `/bin/sleep 30`, after `R` exited and was reaped), `D.ppid = 1` yet `D.p_puniqueid === R.p_uniqueid` still holds (including for Apple SIP system binaries whose environment is hidden), and both `p_uniqueid` and `p_puniqueid` survive `execve()` unchanged (`p_uuid` updates to the new Mach-O UUID). For an **unseen middle parent** (`R` → `M` → subshell → `/bin/sleep 30`, `M` exited before any scan), `D.ppid = 1` and `D.p_puniqueid` holds `M`'s dead `p_uniqueid` (owned by no live process; `p_uuid` is `D`'s own binary UUID, not a tree id): without observing `M` while alive, flavor 17 alone cannot link `D` back to `R`. *Still unknown:* long-term ABI stability of private flavor 17 across future macOS releases and `dlopen("libSystem.B.dylib")` under notarized Hardened Runtime (`DI15`) |
| **Part 2 trial 3 (`#270`): `PR_SET_CHILD_SUBREAPER` on Linux 6.8.0-117-generic arm64 (`oven/bun:1.5.0` throwaway containers, `uid=0`, unprivileged `uid=65532` non-PID-1 `pid=8`, and compiled binary)** | `prctl(PR_SET_CHILD_SUBREAPER /* 36 */, 1)` via `bun:ffi` (`libc.so.6`) succeeds (`ret=0`, `PR_GET_CHILD_SUBREAPER=1`) as non-PID-1 `pid=8` for both `uid=0` and unprivileged `uid=65532`, and in a `bun build --compile` binary. Unseen double-fork orphans (`sh -c '(setsid sleep 30 &)'`) are reparented to the Bun process (`PPid = 8`, visible in `/proc/self/task/*/children`) even when the middle shell exits in microseconds. Bun does **not** auto-reap adopted orphans: after exit or `SIGKILL`, an orphan stays `State: Z` until reaped. **Naive `waitpid(-1, WNOHANG)` is unsafe beside `Bun.spawn`:** if a direct `Bun.spawn` child exits before Bun's epoll tick (40 ms JS stall, verified for both `uid=0` and `uid=65532`), `waitpid(-1, WNOHANG)` steals its PID and exit code (`42`), causing `Bun.spawn.exited` to **reject with `ECHILD` (`errno -10`)**. **Targeted `waitpid(orphanPid, WNOHANG)` skipping tracked direct `Bun.spawn` PIDs is safe:** adding each `Bun.spawn` PID synchronously to `directPids` (removed only after `.exited` settles) and calling `waitpid(pid, WNOHANG)` only on non-direct children in `State: Z` from `/proc/self/task/*/children` (with `/proc/<pid>/status` fallback) reaped **30/30** double-fork orphans (`0` leftover children/zombies) while **50/50** concurrent `Bun.spawn` children resolved with exact exit codes (`0` wrong, `0` hung, `0` stolen), including when a direct child (`exit 42`) and an orphan (`exit 17`) were zombies simultaneously during a 40 ms JS stall. *Still unknown:* musl/Alpine libc `dlopen` soname (glibc `libc.so.6` was tested; musl targets were not yet tried) and `/proc/<pid>/status` fallback scan cost on kernels without `CONFIG_PROC_CHILDREN` |
| **To be tried first, parts 4 and 5** | A cgroup below the unit (`Delegate=`); a lock that is inherited; who listens at a port, on Linux |

## Threats

| Threat | Answer |
| --- | --- |
| A signal to somebody else's process | Number and start time read right before it, else none (PT2, PT3). F6 ends a group by its number alone, just after its head ended; in that moment the number could be another's: a small risk, and there today |
| An Atom that starts ends another's processes on the same store | Only those of an Atom that is gone (PT12) |
| A record in `running` that a flow wrote | It is input (PT12); a flow can signal the same processes itself while it runs |
| Processes without end, memory without end | `pids.max` refuses the next, `memory.max` ends the tree; elsewhere a look does, said openly (PT5) |
| Secrets and people's data in output | Proof, a record of who read it, in memory only, known values cut out (PT6) |
| Another account answers in a service's place, or listens beside it | A socket in a closed folder; else a key for each start, and nothing sent before Atom saw who listens (PT10). Atom can see where a program listens and end it; it cannot prevent it |
| A service whose administrator is one no more | Asked again at every look (PT8) |
| Two of one service on one folder | A lease with an end, the end of the whole tree, and a lock as a help (PT11) |
| Hostile code | Not held by any of this. A flow or a service is let run by an administrator and is trusted as Atom is (F2, A37, PK14). The wall is CL11's, or another account |

## What it changes in what is written

| Where | Says today | With this |
| --- | --- | --- |
| F5 and "What is not here" in `../contract/the-flows-atom-runs.md` | Output is thrown away; cgroups are the operator's job | PT6; PT4 and PT5 |
| AC5 and "What it is not" in `../contract/the-activity.md` | No output; a process that serves several runs is not ended from the page | PT6 asks more than AC5; *End* says how many runs go with it (PT7) |
| DI14 | An idle Atom keeps no process | A service that runs is not idle; one that is turned on and not needed has no process |
| PK14 | A process's memory is not bounded | PT5, where the system can |
| PK21 | A package's service starts when it is needed and stops when idle | The same by default; a package may say always on, and the administrator sees it at install (PK13) and again when turning it on (decision 4 below) |
| `find-anything.md` §3.5 | Qdrant's output in log files; never started by a cluster's pods | PT6: in memory; PT11: by one Atom, or not at all. §3.5 follows what is decided here |

## In what order

| Part | What | Needs |
| --- | --- | --- |
| 1 | The clean end (F6, #256) | built |
| 2 | Records, following and ending the whole tree, what an Atom that is gone left (PT1 to PT3, PT12). First its trials, above | 1 |
| 3 | Seeing it: trees, what they hold, the end of the output, *End* (PT6, PT7) | 2 |
| 4 | Limits, and cgroups on Linux (PT4, PT5) | 2 |
| 5 | Services (PT8 to PT11) | 2 to 4, and the manifest (Part 1 of the package store). It brings the `service` point that Part 6 of the store lists: Qdrant is one, and an embedder may bring one |
| 6 | More than one runner, and which of them runs what | Cloud |

## What it is not

- **No sandbox.** A tree that is followed and bounded is not walled in. That is CL11's runner, or a container.
- **No scheduler of containers.** Kubernetes and Docker do that; avioos runs in them as well.
- **No replacement of `@fnet/service`.** Who wants a program the operating system keeps running, without avioos, uses that.

## Decided by the owner (2026-12-22)

1. **What a process said (PT6) is kept, in memory only:** the last 64 KiB, for an administrator who proves it again, each reading
   recorded, never on disk. It helps to find out why a flow fails, and it can hold secrets and what people sent.
2. **Limits when nobody says one (PT5): 1 GiB and 256 processes for a flow's tree** (twenty steps side by side, each a pipeline,
   make some eighty). That is each tree's: with F6's eight processes it is 8 GiB together, so a smaller machine says less, here or
   in `AVIOOS_FLOWS`; a service says its own, and the administrator sees it when turning it on.
3. **A flow in an Atom does not call an installed program (`call: bin:`).** It is something the machine's owner installed, not
   something the version brought. Today it cannot either: it looks in the home folder, and a flow's is its own empty one. A
   package brings its program as a service, and an administrator lets it run.
4. **A service is on when needed, unless its package says always on (PK21),** which is seen when it is turned on. So an avioos
   where nobody searches by meaning spends nothing on it. The first use waits until it is up.
5. **The order:** parts 2 and 3 now (Files Part 6 is built); 4 and 5 before Part 6 of the package store.

## Left for the contract chapter

What the readings found, for the chapter to settle:

- PT12 before F5's sweep of `running`, with the records touched as the folders are; none for a store in memory; the namespace of
  the numbers in it, for containers of one machine; done by `avioos stop` after Atom is gone too;
- orphans that come to Atom from its own helpers: written down, not ended;
- who sees which part of a record (AC5 also answers a token), and where "ended by a person" is kept;
- cutting secrets before the last 64 KiB are kept, across pieces, for as long as the output lives; output and names of programs
  drawn as MK13 draws them;
- whether an end for a limit counts for F11, and who reads the limits a mark says (G22);
- when a service that nobody needs stops again;
- a service's check: its path held to a form, no redirect, a bounded answer; another account that holds its port's connections;
- a service's folder when it is turned off or removed; a path too long for a socket (DI8); its secrets under VT7;
- who follows trees in a runner, whose output is not trusted (CL10 to CL13).

## Related

- `../contract/the-flows-atom-runs.md`: F5 to F14, a flow's process today
- `../contract/the-activity.md`: AC5, what is shown of processes
- `../contract/the-cloud.md`: CL11 to CL14, the runner and stopping
- `../where-is-atom-today.md`: the chapters in order, *Services* among them
- `store-and-repositories.md`: PK13, PK14, PK20, PK21, packages that run code
- `find-anything.md`: §3.5, Qdrant as a service
- fnetai/cli#515: Flownet's contract for the processes of a step
- Linux: https://man7.org/linux/man-pages/man2/pr_set_child_subreaper.2const.html, https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html
