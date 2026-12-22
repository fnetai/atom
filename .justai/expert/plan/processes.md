---
tags:
  - plan
  - processes
  - flows
  - services

summary: |
  Design, for the owner to decide, of avioos as what starts, follows and ends trees of processes: what a
  system that runs other people's programs owes for each of them, what Atom does today, and what is
  missing. Atom is told what it started and from what, follows the whole tree and not only its group,
  ends it in order and leaves nothing it can prove is its own, bounds what a tree may use, shows it with
  the end of its output, and keeps a service running that an administrator turned on. Says where Flownet
  stops and Atom starts, what Linux and macOS do not allow, the threats, the parts in order, and what is
  left for the owner.

queries:
  # Questions
  - "Does avioos manage processes and their children?"
  - "How does avioos orchestrate process trees?"
  - "Can avioos keep a program running as a service?"
  - "What happens to a child process that left its group when avioos ends a flow?"
  - "Can I limit the memory or CPU of a flow?"
  - "Can I see the output of a flow's process?"
  - "What does Flownet clean up and what does Atom clean up?"
  - "What is left running when avioos crashes?"
  - "Why can macOS not prove that an orphan process is ours?"
  # Noun/keyword phrases
  - "process tree"
  - "service supervision restart backoff"
  - "cgroup scope subreaper"
  - "orphan process"
  - "PT1"
  # Paths
  - "plan/processes.md"
---

# Processes

**Status: proposed on 2026-12-22, for the owner to decide. Nothing here is built, but for the clean end (F6, #256), which is in
review.** Rule ids are `PT*` and are proposals until a contract chapter takes them.

avioos starts programs that others wrote: a flow, an app's flow, later a package's service. A system that does that answers for
each of them from its start to its end. This plan says what that means, part by part.

## Asked the Flownet expert

| Question | What it said | What it did not |
| --- | --- | --- |
| What happens to child processes when a flow ends, times out or is interrupted? | Every step that runs a program ends its children itself: `SIGTERM`, up to five seconds, `SIGKILL`; `call: bin:` puts each in a group of its own on purpose (`call-a-node-binary-from-a-flow.md`) | How `shell:` and `fork:` clean up; that is being written with fnetai/cli#515 |
| How is a long-running program kept running? | `@fnet/service` hands it to launchd, systemd or Windows' service manager: register, start, stop, status, health, logs | Anything about a service that a host such as Atom keeps |
| What does a host that runs flows do, and what does Flownet do? | "Flownet is the language and the tools; Atom is the place" (`what-is-atom.md`); isolation is the container's job (`how-is-atom-built.md`) | Who answers for a tree when the flow does not end it |

## What is expected, and what is there

| Expected | Today |
| --- | --- |
| Who started what, from which version, by whose word | Built: F1 to F4, TR, AC1 to AC5 |
| Started by a request, a time or a change | Built: F7, TR1 to TR24 |
| Work that waits survives a restart | Built: RN1 to RN19 |
| What fails again and again is not started without end | Built: F11 |
| Ended in order: told, given time, then ended | #256 (F6) |
| Nothing of the tree left behind | Only what is in the process's group. What left it stays, and nobody is told |
| A tree cannot take the whole machine | Time and count only (F10, F11). No memory, no processor, no number of processes |
| What runs can be seen | Atom's own processes (AC5); not their children, not what they use, not what they said |
| A program that stays | Not there: a process ends after five minutes without a run (F6) |
| After a crash of Atom, nothing old goes on | A flow's process ends itself when it finds Atom gone (F6); its children do not |
| Work on more machines | One runner (CL11). Nothing chooses among several |

## Where Flownet stops and Atom starts

**Flownet answers for the tree inside a step. Atom answers for every tree on the machine it started.** A flow knows which child
belongs to which branch, when a terminal is there, and what an orderly end is; Atom knows none of it and does not guess. Atom
knows that a tree exists, what it may use and that it has to be gone, whether the flow did its part or not. So Flownet ends
cleanly, and Atom makes sure. The contract on Flownet's side is fnetai/cli#515; F6's ten seconds are its five and room.

## Rules

| Id | Rule |
| --- | --- |
| PT1 | **Every process Atom starts has a record of its own.** What it is (a flow, a service), the entry, the version and the file, what asked for it first (an address, a trigger, a run), who let it run, when it started and why it ended (idle, taken back, over a limit, by a person, by itself with its code). Kept while it runs and for the last hundred that ended, in memory and with the names of AC5's; a pid is never said outside Atom. |
| PT2 | **Atom follows the tree, not the group.** While a process lives, Atom looks at who descends from it: at every look F6 makes, and once more right before it ends it. A descendant is kept by its number *and* the time it started, so that a number used again is another process. One that was seen under the process stays its descendant after its parent ended and wherever its group is. |
| PT3 | **The end of a tree is F6's, and then what is left of it.** After the group is gone, each descendant Atom had seen and that still lives, number and start time both the same, is ended (`SIGTERM`, a second, `SIGKILL`), deepest first. What cannot be shown to be Atom's own is not signalled. It is written to the log and to the record (PT1), so that somebody knows. |
| PT4 | **Where the system can hold a tree, Atom lets it.** On Linux with a systemd of the user, each process starts in a scope of its own (a cgroup): ending it is `cgroup.kill`, which takes all of it whatever left the group, and PT5's limits are the kernel's. Where there is none (a container, another init), and on macOS, PT2 and PT3 are what there is. `avioos status` says which of the two holds. |
| PT5 | **A tree has a limit of memory and of processes.** Said with `runs` (F2) by the administrator who lets the version run, with defaults from the start settings. Over it, the tree is ended in order, its runs are `502 flow.failed`, and the record says so. In a cgroup the kernel holds it (`memory.max`, `pids.max`, `memory.oom.group`); elsewhere Atom's look finds it, so a tree can be over it for as long as one look. The processor is shown, not bounded, but for `cpu.max` in a cgroup. |
| PT6 | **The last of what a process said is kept, for administrators.** The last 64 KiB of its output and its errors, in memory, gone a while after the process. A secret given to one of its legs is cut out where it stands in it (as VT8 looks for it), which is no promise: a program can write it another way. Read by an administrator's session alone; never in Atom's log, a backup, the API of tokens or MCP. |
| PT7 | **Activity › Processes shows trees.** Each process with its descendants, what they use, how long, what it was started for, the end of its output, and *End*, which asks first when runs are on their way. Phone and desktop alike. What an administrator ends is written with their name. |
| PT8 | **A service is a program Atom keeps running.** A version says in its manifest that it holds one (PK20, `service`); an administrator turns it on with proof, as F2, and off. It starts with Atom and ends with it, after the flows. It is up when it says so on the channel F5 uses, within a time it may set (at most two minutes); down when its process ends or it does not answer a check. Down, it is started again after a second, then two, four, to five minutes; ten minutes up count as well again. After ten starts in a row it is left down and the administrators are told in Waiting. |
| PT9 | **A service gets little, and is told where.** A folder of its own that stays (`services/<entry>`, the account's alone), a Unix socket or a port on this machine that Atom chose, its bound secrets, and none of Atom's environment (F5). It has places of its own, not of the eight (F6). In a cluster one Atom keeps it, by a lease in the store as TR5's; until the parts say otherwise it does not run where there is a runner (PK14). |
| PT10 | **After a crash, the old ones are ended first.** Atom writes each process's number, start time and descendants beside its folder in `running`. At its start it ends what still lives of them and is the same process, before it starts any. |
| PT11 | **Watching costs nothing when nothing runs.** No timer and no look without a process (DI14); a look at one tree is one reading of the system's list, never a program started for it. |

## What a system does not allow

| | Linux with a user's systemd | Linux without | macOS |
| --- | --- | --- | --- |
| An orphan that left its group before Atom saw it | held by the cgroup | found if Atom takes orphans to itself (`PR_SET_CHILD_SUBREAPER`, not inherited by children, since 3.4) | **cannot be proven ours; it may stay** |
| Atom itself is killed (`SIGKILL`) | the scope goes on; PT10 ends it | PT10 | PT10, as far as it was seen |
| A limit of memory | kernel | at a look | at a look |

Tried on 2026-12-22, macOS 27.3, Bun 1.5.0: a mark in the environment, which children inherit, is read back in 30 ms for 800
processes (`sysctl KERN_PROCARGS2`), but not of the system's own programs (`/bin/sleep`, `/bin/sh`, `/usr/bin/perl`), whose
environment macOS hides. So a mark can help to find a stray one and can never show that there is none. Measured by the Flownet
side the same day with F6's change: `isolate: true`, 55 ms, or 5.0 s where the child ignores `SIGTERM`; nothing left.

## Threats

| Threat | Answer |
| --- | --- |
| A signal to somebody else's process (a number used again) | Number and start time both the same, read right before the signal; else none (PT2, PT3). macOS's `ps` says the start to the second: too coarse, `proc_pidinfo` is to be tried in part 2 |
| A flow that makes processes without end | `pids.max`, or the look's count, ends the tree (PT5) |
| A flow that fills the memory | The tree is over its limit before the machine is, where a cgroup holds it; at a look elsewhere, said openly (PT5) |
| Secrets in output | Administrators only, in memory only, known values cut out (PT6) |
| A service as a way in | Full trust until a sandbox exists (PK14): administrators only, with proof, never by an update alone, listening on this machine only (PT8, PT9) |
| A service that is down and up without end | Longer and longer waits, then left down and said (PT8) |
| Reading who runs what | AC5's rules: administrators, no numbers, no paths (PT1, PT7) |
| Code that hides from the look on purpose | Not held outside a cgroup. A flow is let run by an administrator and is trusted as Atom is (F2, A37) |

## In what order

| Part | What | Needs |
| --- | --- | --- |
| 1 | The clean end (F6, #256) | in review |
| 2 | Records, following and ending the whole tree, what a crash left (PT1 to PT3, PT10, PT11) | 1 |
| 3 | Seeing it: trees, use, the end of the output, *End* (PT6, PT7) | 2 |
| 4 | Limits, and cgroup scopes on Linux (PT4, PT5) | 2 |
| 5 | Services (PT8, PT9) | 2 to 4. Before Part 6 of the package store: Qdrant and an embedder are services |
| 6 | More than one runner, and which of them runs what | Cloud |

## What it is not

- **No sandbox.** A tree that is followed and bounded is not a tree that is walled in (PK14, "The wall").
- **No scheduler of containers.** Kubernetes and Docker do that; avioos runs in them as well.
- **No replacement of `@fnet/service`.** Who wants a program the operating system keeps running, without avioos, uses that.

## Left for the owner

1. **What a process said (PT6): kept or not?** Recommended: the last 64 KiB in memory, administrators only, never on disk.
2. **Limits when nobody says one (PT5).** Recommended: 1 GiB and 64 processes for a flow's tree, changed per version; a service
   says its own and the administrator sees it when turning it on.
3. **May a flow in an Atom call an installed program (`call: bin:`)?** Today it cannot: it looks in the home folder, and a flow's
   is its own empty one. Recommended: not. A package brings its program as a service, and an administrator lets it run.
4. **The order.** Recommended: parts 2 and 3 after Files Part 6; 4 and 5 before the package store's Part 6.

## Related

- `../contract/the-flows-atom-runs.md`: F5 to F14, a flow's process today
- `../contract/the-activity.md`: AC5, what is shown of processes
- `../contract/the-cloud.md`: CL11 to CL14, the runner and stopping
- `store-and-repositories.md`: PK14, PK20, PK21, packages that run code
- `find-anything.md`: §3.5, Qdrant as a service
- fnetai/cli#515: Flownet's contract for the processes of a step
- Linux: https://man7.org/linux/man-pages/man2/pr_set_child_subreaper.2const.html, https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html
