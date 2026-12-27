---
tags:
  - atom
  - contract
  - agents
  - mcp
  - tokens
  - waiting
  - approvals
  - activity
  - security

summary: |
  Chapter 1 (Agents), built (rules AG1 to AG17, Parts 1a, 1b, 2a, 2b, 3a, 3b, 3c, 4a, and 4b):
  agents and their keys over the API and browser-approved `avioos agent create`,
  `avioos agent connect`, `avioos mcp --agent`, AG6's words on `/approve` and the CLI, AG17's
  rates of 120/min per agent and 240/min per owner's agents across every door — atomic approximate
  sliding-window counter in PostgreSQL's `agent_rate` table and in-process on SQLite — Part 2a's
  server-side held calls on every door, AG7 to AG10, with agent reads, owner session-only single
  and batch answers, `refuse-waiting`, staleness checks, and DI14 zero-timer-at-idle expiry/lost
  sweeping, Part 2b's AG14 Waiting integration in `/me/asks`, `/me/asks/:id`, `watch: { asks: true }`,
  and the shell's Waiting and Home views, Part 3a's store format 11 + server backend for AG13:
  30-day `agent_trail` with 10,000-entry / 256 MiB per-owner cap (`409 agent.trail_full`), exact
  R12 put-back (`409 atom.changed`), approximate daily `agent_reads` flushed at most once a minute
  with DI14 zero timers at idle, session-only `GET /api/v1/activity/agents` and `/:id` with strict
  owner-vs-admin W3 redaction, `can_see_agents`, `key_name` single-proof creation, and
  `watch: { activity: true }`, Part 3b's lazy view CSS (`ensureCss`) keeping Home well under `SH4`'s
  150 KiB ceiling, Part 3c's shell `You › Agents` (`/you`, `/you/agents/:id`, create walkthrough,
  narrow-no-proof / widen-proof edit, 7-day expiring Extend, one-time key reveal & 8-trigger synchronous
  wipe + MCP host settings copy without key, Stop/Start/Remove), `Activity › Agents` (`/activity/agents`,
  `/activity/agents/:id`, bounded diffs + owner Put back, quiet approximate reads, W3/admin redaction,
  and live updates), and global **Stop all agents** sheet from `You › Agents` and `⌘K`, and Part 4a's
  AG15 macOS notification helper (`Contents/Helpers/avioos-notify.app`, fixed wording with zero names,
  profile-slug-only click-to-open `/waiting` without a LaunchAgent, local SQLite owner-only server
  controller with 10 s rate cap & immediate lower/clear, `You › Notifications` switch, and contextual
  `Waiting` prompt; store format 11 and seed revision 14), and Part 4b's default-on helper bundling plus
  inside-out signing, zero-entitlement verification, and outer-only stapling in `.github/workflows/{release,dev-release}.yml`. An AI agent becomes
  someone of its own in Atom, under one person, its owner (not the owner of the installation,
  OW). What an agent may do is what its key, the agent and its owner allow together, asked at
  every call; it holds no grants of its own, names only permissions about atoms and opening
  addresses, and is never an administrator: the asker carries the agent, and every check for
  an administrator refuses it. Hold rules make some of its calls wait for the owner: by
  default every delete, every move, every flow run and every write outside the owner's own
  atoms; they are asked on every door (the API, MCP, the gateway, messages to runs). A held
  call is kept with what it would touch (revisions, the size of a subtree, the exact code of a
  run), capped and rate-limited, shown in Waiting in Atom's own words, and done only when the
  owner allows it in a session (fresh proof for a delete), in one transaction that refuses it
  if anything changed. Stopping an agent ends its keys for good; one switch stops all of a
  person's agents. The record keeps the agent, the person it acted for and who allowed it; an
  atom an agent wrote carries no authority. Activity shows what each agent did, within what the
  viewer may see, and the owner can put back what an agent changed; a native notification on the Mac says that something waits, in fixed words.
  Atom holds an agent at its doors only: a program that runs as the person's own account can
  do what the account can (OW13).

queries:
  # Questions
  - "How do AI agents work in Atom?"
  - "Can an agent have its own identity in avioos?"
  - "How do I give an AI agent access to my atoms?"
  - "Can an agent's action wait for my approval?"
  - "How do I stop an AI agent?"
  - "How do I stop all my agents at once?"
  - "What did my agents change today?"
  - "Can an agent do more than I can?"
  - "Can an agent read the Vault?"
  - "What does an agent limited to a folder see?"
  - "Limit an agent to one folder"
  - "How does an agent find the folders it may use?"
  - "Can an agent be an administrator?"
  - "Can an agent bypass approval through the API?"
  - "Can an agent copy my private atoms somewhere else?"
  - "Why does deleting through an agent ask me to confirm it's me?"
  - "Who is shown as the author of a change an agent made?"
  - "How do I connect Claude Code to avioos as an agent?"
  - "Is Claude Code on my own account limited by avioos?"
  - "Does avioos notify me when an agent waits for approval?"
  - "What is a held call?"
  - "Why did my agent's call answer 202?"
  - "Is Agents chapter 1 designed?"
  - "Is Agents chapter 1 built?"
  - "What does Part 1a of Agents build?"
  - "Where is an agent's key kept?"
  - "Why does created_via say true?"
  - "How do I make a key for an agent?"
  - "How do I start an agent again?"
  - "Why did my agent's watch close after I changed it?"

  # Noun/keyword phrases
  - "agents"
  - "agent identity"
  - "agent key"
  - "hold rules"
  - "held call"
  - "approval gate"
  - "human in the loop"
  - "kill switch"
  - "agent audit"
  - "You › Agents"
  - "Activity › Agents"
  - "avioos agent create"
  - "avioos agent connect"
  - "avioos mcp --agent"
  - "POST /api/v1/me/agents"
  - "POST /api/v1/me/agents/stop"
  - "POST /api/v1/me/agents/:id/keys"
  - "POST /api/v1/me/agents/:id/start"
  - "GET /api/v1/held-calls/:id"
  - "POST /api/v1/held-calls/:id/answer"
  - "POST /api/v1/held-calls/answer"
  - "POST /api/v1/me/agents/:id/refuse-waiting"
  - "held_call_get"
  - "held-call://<id>"
  - "agent.stopped"
  - "GET /api/v1/agents"
  - "created_via updated_via"
  - "for allowed_by in a change"
  - "Asker agent"
  - "src/server/agents"
  - "agent_rate"
  - "agent_trail"
  - "agent_reads"
  - "GET /api/v1/activity/agents"
  - "POST /api/v1/me/agents/:id/changes/:changeId/put-back"
  - "can_see_agents"
  - "key_name"
  - "409 atom.changed"
  - "You › Notifications"
  - "avioos-notify.app"
  - "GET /api/v1/system/notifications"

  # Imperative/task forms
  - "Make an agent"
  - "Stop an agent"
  - "Allow a held call"
  - "Don't allow a held call"
  - "Hold every delete an agent makes"
  - "Connect an MCP host as an agent"

  # Symptoms
  - "an MCP client acts with my personal token"
  - "I cannot tell what my agent changed from what I changed"
  - "my agent deleted something I did not want deleted"
  - "409 held_call.stale after allowing"
  - "410 held_call.ended"
  - "409 held_call.full"
  - "429 held_call.too_fast"
  - "429 agent.too_fast"
  - "409 agent.trail_full"
  - "409 agent.exists"
  - "409 agent.too_many"
  - "409 token.too_many for an agent's keys"
  - "409 agent.stopped"
  - "an administrator's agent gets 403 permission.denied"
  - "Put back what my agent changed"
---

# Agents

An AI agent that works on a person's atoms today holds that person's own key (MC4, A33). Four
things follow, and none of them is acceptable for agents that act on people's data:

- **The record cannot tell them apart.** What the agent changed and what the person changed
  carry the same `by` (C3).
- **One agent cannot be stopped by itself.** Stopping it means finding the right key among the
  person's own.
- **There is no "ask me first".** MCP's bans (MC8) are all or nothing.
- **Nobody sees what agents did.** Activity shows runs, triggers and processes (AC1 to AC5).

This chapter makes an agent someone of its own, under one person, its **owner**. (An agent's
owner is the person it works for. It is not the owner of the installation, `the-owner.md`.)
The owner decides what the agent may do, which of its calls wait for them, and when it stops.
In the shell a token is called a key, and a held call a request.

## What it defends against, and what it does not

| Threat | What holds |
| --- | --- |
| An agent's key leaks | The key is the agent's, narrowed (AG2, AG5); hold rules still apply to it (AG7); stopping the agent ends it for good (AG11); it never reaches what AG3 bans. |
| An agent is steered by what it reads (prompt injection) | It may do at most what its key, itself and its owner allow (AG2); destructive calls and writes outside the owner's own atoms wait (AG7); Waiting tells a held call in Atom's own words, and shows the agent's reason apart, after them (AG14). |
| An agent copies private atoms out (read, then write elsewhere) | A write into a place governed by another grant list than the owner's own directory waits by default (AG7). What a host sends out through its own tools (the web, a shell) is outside Atom (below). |
| An agent goes round a hold through another door | Hold rules are asked on every door: the API, `/mcp`, the gateway's addresses that run a flow, and messages to runs that wait (AG7). |
| An agent deletes the parent of a held folder, moves an atom out of it first, or creates outside and moves in | A hold rule matches the whole subtree a call touches, and both places of a move (AG8). |
| An agent sets off a flow by writing where a trigger listens | A write is held by its own hold rules, never as a run: AG8 says so plainly, and the default hold on writes outside the owner's atoms covers shared places. |
| An administrator's agent does what only administrators may | The asker carries the agent, and every check for an administrator refuses an agent (AG3). An atom an agent wrote gives no authority (AG12). |
| What was allowed is not what runs | A held call keeps what it would touch; allowing it refuses it if a revision, a subtree, a destination or the code of a run changed (AG9, AG10). |
| An agent overwrites the owner's atoms, or writes fast enough to push its trail out of the record | Atom keeps what each agent update replaced, apart from the record, never evicted early: when it is full the agent's writes are refused, and the owner can put any update back (AG13); one rate per agent counts every door (and every Atom on PostgreSQL) (AG17). |
| A runaway agent floods the owner or the store | Caps on waiting held calls, a rate of new ones, a cap on kept ones, and a single rate-capped waiting notification (AG9, AG15, AG17); stopping one agent, or all, is one action (AG11). |
| The owner leaves | An agent has no grants of its own; switching its owner off or removing them stops it (AG1, AG11). |
| **A host that runs as the owner's own account** (for example a coding agent that runs shell commands) | **Not held by these rules.** Such a program can read the owner's key file, speak over the profile's socket and ask for approvals there, as any program of the account can (OW13). Atom says so when such a host is connected (AG16) and recommends a host that runs sandboxed or as another account. |

## What is decided, and why

| | Why |
| --- | --- |
| **An agent is its owner with less, and holds no grants of its own.** | Grants of its own would let an agent outlive a person who left, or reach what its owner cannot. Asking the owner at every call means a change to the owner reaches the agent at once. |
| **The asker carries the agent.** | Some thirty-five checks today (`isAdministrator` and `isActiveAdministrator` in `src/server`) decide "administrator" from the asker's user. If an agent were only a narrower key of its owner, an administrator's agent would pass them all. Checking the asker, not its user, closes every one, and a test can find any check that still reads the user. |
| **A fixed list of permissions an agent may name.** | Atom's other permissions (running versions, the record, the Vault, apps) are an administrator's or a session's. An agent names only what is about atoms and opening addresses. |
| **One human owner, not a group.** | Someone always answers for an agent. A team's shared approvals go through a flow that asks a role (AS3) until a later chapter adds approvers. |
| **Hold rules only add waiting; they never widen.** | Holds sit on top of permissions, never beside them. |
| **Defaults: every delete, move and flow run, and every write outside the owner's own atoms, waits.** | A delete removes whole subtrees (and for agents always goes through the 30-day Bin — pre-checked for eligibility, size, and inner-list readability before holding — so the owner can Undo in a session for 10 minutes or Restore for 30 days, while keeping default delete holds); a move changes where things are; a run reaches outside the tree; a write into a place others read is how data leaves a person's own atoms. A write inside the owner's own atoms does not wait, because Atom keeps what it replaced and the owner can put it back (AG13). |
| **What an agent changed can be put back.** | Atom keeps no earlier doc of an atom (C2, `open-questions.md`), so an update that replaces a doc loses what was there. For an agent's writes, Atom keeps the doc each one replaced, bounded, beside the atoms, so the owner can put an atom back as it was. |
| **A rate on every door.** | An agent that writes fast through the API could push its own trail out of the record (C6). One rate per agent, and one for an owner's agents together, counts every door. |
| **MC8's ban on a move that changes what governs an atom stays.** | Allowing such a move would let an agent, with one Touch ID, make a private atom public. An agent never moves across a grant list. |
| **Held calls live in their own secret folder.** | Not under `runs`, which has its own layout and eviction (RN14, RN16), and not among agents, whose names would collide with it. |
| **Answering is session-only, as asks are.** | A34 stays: no key answers anything. |
| **Fresh proof for allowing a delete, once for up to ten.** | A delete loses data. One proof may allow several held deletes of one agent chosen together, so that cleaning up is not ten Touch IDs. |
| **Stopping ends keys for good, with no proof.** | It is the switch used when a key leaked: it must be fast, and the same keys must never come back (A4 says the same of a user). |
| **Others see the owner, not the agent.** | Which agents a person has, and their names, are the person's. |
| **No log of reads; counts beside the atoms.** | A log of reads would be a log of everything an agent looked at. Counts are kept beside the atoms, not as atoms, so they make no change and cannot push real changes out of the record (C1, C6). |
| **A native notification in fixed words.** | A notification is seen on a locked screen: it says only `"avioos"` and `"1 request is waiting"` / `"N requests are waiting"`, with zero agent names, flow names, atom names, reasons, questions, item IDs, or URLs. |

## The interface

An operation's `by` (C3) is today one user's id. With agents it becomes who asked: a user, or
an agent with the user it acts for and, for a held call, the user who allowed it. The `Model`'s
`create`, `update`, `move` and `remove` take that; an `Atom` gains `created_via` and
`updated_via`, and a `Change` gains `for` and `allowed_by` (C2 and C3, and their tests, gain
them). R1 and R10 stay as they are: `created_by` and `updated_by` name a user, the owner. The
old Atom has no agents, so the oracle maps who asked to its user alone, and the rules taken from
it pass unchanged. This is said here so that the first part of the build carries it whole.

## The rules

Decided for the new Atom (kind new). **Built (Parts 1a, 1b, 2a, 2b, 3a, 3b, 3c, 4a, and 4b):** AG1 to AG17
(store format 11, ST4; seed revision 14, SU5). How each built rule is answered is in "As built (Part 1a)"
through "As built (Part 4b)" below.

### The agent

| Rule | |
| --- | --- |
| AG1 | **An agent is someone of its own, under one person.** The seed makes two secret folders under `system`, as VT1 makes `vault`: `agents` and `held` (W14: no request about atoms reaches them; A35: they leave no snapshot). An agent is an atom of type `atom.agent` at `agents/<owner's id>/<agent's id>`; its type lets it lie nowhere else (T6), and Atom takes for an agent only an atom of that type in that place. Its doc holds `name` (1 to 64 code points, AS1's plain-text restriction, unique among its owner's agents, `409 agent.exists`), `description` (up to 300 code points, the same restriction), the permissions and atoms it names (AG2), its hold rules (AG7), whether it is stopped (AG11), and `until`, at most 365 days after it was made or last widened. When `until` passes, the agent is stopped (AG11). A person has at most 32 agents (`409 agent.too_many`). An agent is not a user: it signs in no way and has no session, password or directory, and is a member of no group. As built: the agent's atom is named by its own id (it is made under a name of its own and named by its id in the same transaction), and the person's name for it is kept as `label` in its doc, which the API calls `name`; uniqueness among its owner's agents is asked of `label`, and they are listed by label in H14's order. |
| AG2 | **What an agent may do is what its key, the agent and its owner allow together.** A call is asked of the key's permissions and atoms, the agent's, and the owner's at that moment (P1 to P23), and is let only where all three allow it. An agent may name only `atom.get`, `atom.list`, `atom.create`, `atom.edit`, `atom.delete`, `system.get`, `system.list` and `address.open`; another permission that exists is `403 permission.denied` naming it, one that does not `400 permission.unknown` (A33). An atom its owner may not read is `404 atom.not_found`. When the agent names atoms, its owner must hold each permission it names on each of them when it is made or widened (`403 permission.denied`); when it names none, every call is asked of the owner then. An agent whose owner no longer holds what it names does at most what its owner may now. When an agent is limited to places (`scope.atoms !== null`), list doors answer those maximal readable places in `(sort_key, name, id)` order (H14, breaking ties by id) without reading roots, and whole-atom responses clip `path` and `parent_id` to those places (`W7`, `A33`). |
| AG3 | **An agent is never an administrator, and never does what MCP never does.** The asker carries the agent (its id and its owner), and a check that asks for a member of the administrators asks it of the asker: an agent is refused, whoever owns it. On every door (the API, `/mcp`, the gateway), an agent is refused everything MC8 refuses on `/mcp`, among them: the Vault (VT1 to VT17); `settings/sign-in` and the ways of signing in; letting a version run (F2); letting an app open atoms (SH6); a write at or below `system`, `gateway`, `triggers`, `registry`, `runs`, `firings`, `vault`, `agents`, `held` or any secret folder, or at `userdirs` itself; a root made or moved to; a user's directory, a system atom or a root as the target; deleting a subtree that holds a user's directory, a kept atom or a system atom; writing `doc.system`; types that are or extend `gateway.host`, `gateway.address`, `trigger`, `atom.user`, `atom.user.directory`, `atom.agent` or `atom.held_call`; a move that changes what governs an atom (P21); reading the record of changes (C8); and asks and held calls, listed or answered (AS5, AS7, AG10). Beyond MC8, it neither withdraws nor takes back a version of the registry (G15). It makes, changes and stops no agent and no key. |
| AG4 | **Only the owner makes, widens and narrows an agent, in a session.** Making an agent and widening it (a permission, an atom, a later `until`, a hold rule removed) need fresh proof (A27). Narrowing it (a permission or an atom taken off, an earlier `until`, a hold rule added) needs a session and no proof. In the shell: You › Agents. From the command line, `avioos agent create <name>` asks for the browser's approval as OW13 does, and the person makes the agent there; the command holds no session. An administrator sees every agent (its name, its owner, when it was last used) and may stop one (AG11), but makes, widens and narrows only their own. Removing an agent (`DELETE /api/v1/me/agents/<id>`) needs a session and no proof, as narrowing does, and takes its keys with it: they are then unknown (`401 token.unknown`). Renaming it or changing its description needs a session and no proof. |
| AG5 | **An agent's keys are asked as the agent.** An agent has at most 8 keys that have not ended (`409 token.too_many`), counted apart from its owner's hundred (A54), each made by its owner in a session with fresh proof, shown once, kept as A31 keeps a token (a digest, never the secret), naming at most what the agent names, and ending no later than the agent's `until` (A32). A request with an agent's key is asked as the agent on every door: the API (`/api/v1`), `/mcp` (MC4) and the gateway's addresses. A key ends when its agent is stopped or removed. At most 8 ended keys are kept for each agent, the one that ended longest ago going first; an ended key answers `401 token.ended`, and `401 token.unknown` once it is no longer kept (A32). |
| AG6 | **Atom holds an agent at its doors, and says where that ends.** These rules bound what an agent does through Atom's doors with an agent's key. A program that runs as its owner's account can do what that account can (OW13): read the owner's key file, speak over the profile's socket, ask for an approval there; such a program is not held by these rules. So the approval page of a key asked for a program (OW13) says, in the person's words, that a key is not an agent: what it does is not held and is recorded as the person; and `avioos agent connect` and `avioos mcp --agent` say where the hold ends (AG16). |

### Hold rules and held calls

| Rule | |
| --- | --- |
| AG7 | **Hold rules make an agent's call wait for its owner.** An agent holds at most 32 hold rules, each `{ action, under?, entry?, outside? }`: `action` one of `create` (which also covers `POST /api/v1/atoms/:id/copy` and MCP `atom_copy`), `update`, `move`, `delete` (of atoms) and `run` (of a flow); `under` the id of an atom the owner may read, with the actions on atoms; `outside: true` with `create`, `update` and `move` only, not with `under`; `entry` an entry of the registry (`@scope/name`), with `run` only. Anything else is `400 input.invalid`. A rule with none of them holds every such call. `outside: true` holds a call whose place (a create's new parent, an updated atom, either place of a move) is not the owner's own: a place is the owner's own when the grant list that governs it (P21) grants no user but the owner and no group but the administrators (who own every directory, A48), asked at the call. A new agent holds `{ delete }`, `{ move }`, `{ run }`, `{ create, outside: true }` and `{ update, outside: true }`; they are hold rules like any other, listed, counted and changed as AG4 says. A copy into the owner's own place stays readable by the administrators, as everything in a directory is (A48). A hold rule never lets through a call that AG2 or AG3 refuses: those are asked first, and a refused call is refused, not held. Hold rules are asked on every door, the same way: the API, `/mcp`, an address of the gateway that runs a flow, and a message to a run that waits (RN6). |
| AG8 | **A hold rule matches every place a call touches.** With `under: X`, a rule holds: a create whose new parent is at or below `X`; an update of an atom at or below `X`; a delete of an atom at or below `X`, or of an atom that `X` lies below (a delete takes its subtree, H12); and, whatever its action, every move whose atom or new parent is at or below `X`, or that `X` lies below. With `entry: E`, a rule holds a run of any version of `E` begun at an address or by `flow_run`, and a message to a run of `E` that waits, but for a run this agent began by a call its owner allowed. A write that sets off a trigger by a change (`the-triggers-by-a-change.md`) is held by the hold rules about writes, never as a run. |
| AG9 | **A held call is kept, and answered at once as waiting.** A held call is not done. Atom keeps it, in the same transaction that asks it, as an atom of type `atom.held_call` at `held/<owner's id>/<its id>`; the type lets it lie nowhere else (T6), Atom takes a held call only from that place and only when the agent it names lies at `agents/<the same owner's id>/…`; its owner is taken from the path and its agent from the agent's atom, and only that owner answers it. It holds: the agent; the owner; the call as it was asked (its door, its action, its arguments, at most 512 KiB, else `413 request.too_large` and nothing is kept); the revision of each atom it names; of a delete, how many atoms its subtree holds (counted to 10,000, "more than 10,000" past that) and the number of the newest change in it (C5; agent deletes always require the Bin and pre-check Bin eligibility, size, and inner-list readability before holding, returning `{ removed, bin }` when allowed); of a copy (held under `action: "create"` with `args.copy_from`), both the destination parent snapshot and the source subtree's revision, path, count, and newest change; of a move, both places; of a run, the version, the digest of its archive, the file and the flow it resolved to, and its params; the agent's reason if it gave one (at most 200 code points, AS1's plain-text restriction, and no character from U+E0000 to U+E007F); `held_at`; and `until`, 24 hours unless the agent asks otherwise, from 5 minutes to 7 days. The call is answered `202 { status: "waiting", held_call: { id, until } }` on the API and the gateway, and with that as the tool's structured result on `/mcp`. In the same transaction, an agent has at most 32 held calls waiting and an owner at most 100 across their agents (`409 held_call.full`, nothing kept), and an agent makes at most 10 a minute (`429 held_call.too_fast`, with `Retry-After`). When its `until` passes, a held call ends `expired`, by nobody (C3), at the next look of held calls (once a minute) or when it is answered or read. A held call that ended is kept 30 days, at most 200 for each agent, the oldest going first. An agent reads its own held calls (`GET /api/v1/held-calls/<id>`, the MCP tool `held_call_get`, the resource `held-call://<id>`) and learns their state and outcome, nothing else; another's answers `404 atom.not_found`, before any other failure. |
| AG10 | **The owner allows or doesn't, in a session, and nothing changed meanwhile.** Only the owner answers, in a session (A34: no key answers): `POST /api/v1/held-calls/<id>/answer` with `allow` or `refuse`. Allowing a delete needs fresh proof (A27); one proof allows up to 10 held deletes of one agent answered together (`POST /api/v1/held-calls/answer` with their ids), each asked and done or refused on its own, and the answer says each one's outcome. `POST /api/v1/me/agents/<id>/refuse-waiting` refuses all of one agent's waiting held calls, with no proof. On allow, one transaction moves the held call from waiting to allowing, and refuses if it is not waiting (`410 held_call.ended`); asks the call again as the agent at that moment (AG2, AG3, the types T1 to T15); and compares what was kept: each atom's revision, a delete's count and newest change, a held copy's destination parent and source subtree snapshot, a move's destination, a run's version, digest, file and flow. Any difference refuses it (`409 held_call.stale`) and nothing is done. A write is done in that transaction. A run is started after it, never inside a write of the store, and only after a second transaction moves the held call from allowing to started, which refuses if it is no longer allowing; so a held call ended `lost` is never started. A held call still allowing five minutes after it was allowed (a run whose start was never recorded) is ended `lost` by the look of held calls, by nobody (C3). The outcome (done, not allowed, stale, failed with its failure's name, expired, lost) is kept on the held call and told to the agent. A held call that ended answers `410 held_call.ended`. |

### Stopping, the record, and what people see

| Rule | |
| --- | --- |
| AG11 | **Stopping an agent ends it at once.** The owner, or an administrator, stops one agent; the owner stops all their agents with one request (`POST /api/v1/me/agents/stop`). Stopping needs a session and no proof. A stopped agent's keys end for good: a request with one is `401 token.ended` (or `token.unknown` once it is no longer kept, AG5), and an open stream of one (MC4, LV2, a held call's subscription) closes within a second, by the same check. Its waiting held calls end not allowed, written by who stopped it. Starting it again needs its owner, a session and fresh proof, and gives it no key: new keys are made (AG5). An agent whose `until` passed is stopped by nobody (C3). An agent whose owner is switched off (A4) is stopped; one whose owner is removed is removed with its keys and held calls. A removed agent's kept changes and read counts go with it. Stopping ends every key of the agent for good, however it stops: by a request, by its owner switched off, or by its `until` passing (written when it is next asked of, by nobody); starting it again never brings a key back. Starting again an agent whose time ended needs a new `until` (`400 input.invalid` without one). A key asked for a stopped agent is `409 agent.stopped`. An open stream of an agent's key (the watch, an MCP session) also closes when the agent is changed (narrowed, widened, renamed), as a stop closes it: it was opened as the agent then was. |
| AG12 | **The record keeps the agent, the person it acted for, and who allowed it; an agent's write carries no authority.** A change made by an agent says `by`: the agent's id; `for`: its owner's id; and, for a held call, `allowed_by` (C2, C3, The interface). An atom's `created_by` and `updated_by` (R1, R10) name the owner, and `created_via` and `updated_via` the agent; the agent's id in them is answered to its owner and the administrators, and to anyone else as `true`. Where Atom takes authority from who last wrote an atom (F1, F4, SH6, GW9, TR16, RN10), an atom whose last writer was an agent gives none. A flow set off by a change (TR22) is given, of a change an agent made, `by` as the agent's id (which is no user, so a check of who wrote fails closed), `for` as its owner's id, and `agent: true`. Who is not the agent's owner or an administrator learns that an agent made a change and whose it was ("Alex's agent"), never which agents exist, which one it was, or their names. |
| AG13 | **Activity › Agents shows what each agent did, within what the viewer may see, and the owner can put it back.** For each agent: when it was last used; what it changed, kept beside the atoms for each agent apart from the record (for 30 days, not pushed out by C6), each update with what it replaced; its held calls with their outcomes; and about how many reads it made each day. Of an update, what is kept is the doc, the config and the urn it replaced. Atom's type system (`T1`–`T15`) has no field-level secret/sealed flag today and all sealed store fields live inside `SECRET_FOLDERS` (hard-banned from agents by `AG3`/`MC8`); as defense-in-depth, trail recording refuses any atom under `SECRET_FOLDERS`, and raw `was_doc`/`was_config`/`was_urn` are never returned over HTTP (only bounded owner-only diff previews when the owner currently holds `atom.get` on the live atom). The owner may put an atom back as it was before one of its agent's updates: a write by the owner, refused `409 atom.changed` only when someone other than that agent changed the atom since (R12). A create or a move by an agent is undone by the owner's own delete or move. What is kept is at most 256 MiB and 10,000 changes for each owner and goes only when it is 30 days old: while it is full, an agent's write that would keep something more is refused `409 agent.trail_full`, and Activity › Agents says why. Every change and held call shown is asked of the viewer (W3): one the viewer may not read is "an atom you can't see", and no path's ids are shown; to anyone but the owner, a held call shows only its action, its atom, its state and its outcome, never its arguments, params, fields or reason. Reads are counted approximately, never listed: counts are kept in memory and written at most once a minute, as additions, beside the atoms (not as atoms, and making no change, C1; on PostgreSQL, flushed outside `STORE_WRITE_LOCK` with each Atom adding its own deltas); unflushed counts are lost when a process stops abruptly, so the rule and shell words always say "about", never an exact count. Both `agent_trail` and `agent_reads` are operational non-atom tables excluded from `ST8` export/import (`CL6`, chapter 3 Backup decides later); a restore starts them empty. The owner sees their agents; an administrator sees every agent; nobody else sees Activity › Agents or an agent's name. |
| AG14 | **Waiting shows held calls beside asks, in Atom's own words.** `GET /api/v1/me/asks` and Waiting in the shell (AS5, AS6, AS11) list the owner's waiting held calls beside the asks of runs, and `watch: { asks: true }` tells of them (AS10). A held call is told from the call itself, by its action: "Code Agent wants to delete “Invoices”", with what follows ("and 3 atoms inside it", "to “Team”", "changes the text" for a file's text edit), naming an atom and its path only where the owner may read them (W3) and counting only what they may read. Opened, it shows who asks, what is done, the atom's name and readable path, a plain-word kind, and for a change the words that change (before and after, with real line breaks). Technical fields (hashes, encoding, sizes, `null` fields, raw fields, and the raw request) move behind a closed **Details** disclosure, complete and unshortened (with `key_digest` and unreadable IDs never exposed). If part of a change cannot be shown as words (binary, too long, or unknown fields), the front says so in one sentence pointing to **Details** so it never looks like nothing else changes. Every name is drawn isolated, as the shell draws what others wrote (`asShown`). The agent's reason is shown after Atom's words, apart, as the agent's; never in a row, a title or a notification. |
| AG15 | **On a Mac, avioos says that something waits.** When an ask or a held call starts to wait for the person who made this local SQLite profile theirs (`the-owner.md`, recorded in profile metadata on initial setup), and this Atom runs on that Mac as `avioos.app` (DI15), a notification of macOS says so, attributed to avioos, even with no shell open, and choosing it opens `<origin>/waiting`. It is shown by a small short-lived helper inside `avioos.app/Contents/Helpers/avioos-notify.app`, signed and notarized with it (no LaunchAgent; registered with LaunchServices alongside `avioos.app` across `install.sh`, `avioos update`, `avioos rollback`, and Homebrew `post_install`), started to show one and gone after (DI14). It uses strictly fixed words — group `"waiting"`, title `"avioos"`, body `"1 request is waiting"` / `"N requests are waiting"` (agents and flow asks counted together) — with zero agent names, flow names, atom names, reasons, questions, item IDs, URLs, or action buttons. Its click payload (`userInfo`) carries only the validated profile slug (`^[a-z][a-z0-9-]{0,31}$`); on click, the helper reads only the user's own non-symlink `<profile>/settings.json`, accepts only `http://127.0.0.1:<port>` or `http://localhost:<port>`, and opens `<origin>/waiting`. Alerting updates are rate-capped to at most 1 every 10 seconds (coalesced; last count wins), while count-lowering updates (`silent: true`) and clears go out at once; logs record count and outcome only, never IDs or names. **Settings › Notifications** offers a `"Notify me on this Mac"` switch (turning it off calls `clear-all` once and spawns nothing further), and macOS permission is asked once in context (from Waiting when an item waits, or from Settings › Notifications). When items wait on an eligible Mac and notifications are turned off in avioos (`enabled: false`) or denied in macOS (`permission: "denied"`), **Waiting** shows a quiet dismissible hint pointing to **Settings › Notifications** or **System Settings › Notifications** respectively (making zero notification-status requests when **Waiting** is empty). When macOS fails to turn on notifications (for example `request_failed`, `timeout`, or `spawn_failed` from `avioos-notify`), the server reverts persisted `enabled` to `false` and returns `{ supported: true, enabled: false, permission, request_failed: true }`, and the shell shows a plain-English error right beside the switch (in **Settings › Notifications**) or as a failure banner with **Try again** (in **Waiting**) instead of snapping back off silently. Tests never register production `com.avioos.avioos*` bundle IDs with LaunchServices (using test-only `com.avioos.test.*` IDs, an injectable `AVIOOS_LSREGISTER`, and `lsregister -u` cleanup); `scripts/macos/clean-launchservices.ts` cleans stale registrations on developer Macs, and `bun run preflight` runs a real macOS helper smoke check with a test-only bundle ID. Never fires for PostgreSQL/cluster stores, remote profiles, another user, or an unrecorded/ambiguous multi-admin profile. |
| AG16 | **An MCP host connects as an agent, and is told where Atom's hold ends.** `avioos mcp --agent <name>` bridges standard input and output to `/mcp` (MC3) with that agent's key, kept in the profile's folder (0600) in a file named by the agent's id: `avioos agent create` waits for the browser's approval as OW13's command does, and the key reaches it the same way, over the profile's socket only. Off the socket, OW14's caps hold for an agent's key as for any key a command asks for (no `system.*`). `avioos agent connect <name> --host <host>` prints the settings a host needs (the command and its arguments, never the key) for the person to paste; Atom never writes another program's settings. When the host runs as the profile's account, both commands say that it can do what that account can (AG6), and how to run it sandboxed or as another account. |
| AG17 | **Limits and failures.** At most 32 agents per owner, 8 keys per agent, 32 hold rules per agent, 32 held calls waiting per agent and 100 per owner, 10 new held calls a minute per agent, 200 ended ones kept per agent, a call of at most 512 KiB, `until` of at most 365 days for an agent and from 5 minutes to 7 days for a held call. An agent's calls are counted on every door together (the API, `/mcp`, the gateway): 120 a minute for each agent and 240 for an owner's agents together, beside the owner's own (`429 agent.too_fast`, with `Retry-After` and `{ error, wait }`). On PostgreSQL, the count is kept atomically across every Atom of the store as an approximate sliding-window counter (the previous and current one-minute windows weighted by how much of the previous window still overlaps the trailing minute) in a small unsealed operational table (`agent_rate`, never taking `STORE_WRITE_LOCK`, with expired windows swept and rows bounded); on SQLite, it is counted in-process per Atom with a sliding window, as MC10 and VT16 are. MC10's per-principal rate is also 120 requests a minute (counted for each agent apart from its owner), and where both are passed, `agent.too_fast` answers; at 120 writes a minute, the 10,000 rows of an owner's 30-day `agent_trail` (AG13) fill in 83 minutes. MCP's sessions and streams (MC10) are at most 4 each for an agent and 16 each for an owner's agents together. New failure names, in `failures.md` and the `Model`'s `ErrorCode` when built: `agent.exists`, `agent.too_many` and `agent.stopped` (409), `agent.too_fast` (429, with `Retry-After` and `{ error, wait }`), `held_call.full` (409), `held_call.too_fast` (429, with `Retry-After` and `{ error, wait }`), `held_call.stale` (409), `held_call.ended` (410), `agent.trail_full` (409); and `token.too_many` (409) for an agent's keys. A call refused because the owner may not reach an atom is answered as the owner would be (W3: `404 atom.not_found`). |

## As built (Part 1a)

| | |
| --- | --- |
| The interface | `contract/model.ts`: `Asked` (a user's id, or `{ agent, for, allowed_by? }`) is what `create`, `update`, `move` and `remove` take; an `Atom` has `created_via` and `updated_via` only where an agent wrote it; a `Change` has `for` and `allowed_by` only where an agent made it. Where an operation says nobody, the atom keeps who wrote it last with a name, the agent with them (R10). The oracle maps `Asked` to its `for` (`oracle/model.ts`). |
| The store | Format 10 (`src/kernel/store.ts`; on PostgreSQL `PG_STEPS[10]` and `PG_CORE_DDL` in `src/kernel/postgres.ts`, tested in `postgres.test.ts`): `atom.created_via`, `atom.updated_via`, `change.for_user`, and `change.allowed_by`, columns only (Part 3a / format 11 later added the operational `agent_trail` and `agent_reads` tables beside the atoms rather than an index on `change`). What was there before is by no agent. |
| The seed | Revision 14: `system/agents` (type `agents`) and `system/held` (type `held`), the per-owner folder types `agent.owner` and `held.owner`, and `atom.agent` and `atom.held_call`, whose `parents` (T6) let them lie only at `agents/<owner>/<agent>` and `held/<owner>/<id>`. Both folders are W14 secret folders (`SECRET_FOLDERS`, `KEPT`), kept out of the index of names and of the ST8 export (CL6). |
| An agent's atom | Its name is its own id (it is made under a name of its own and named by its id in the same transaction). Its doc keeps `label` (what the API calls `name`, AS1's plain text, 1 to 64 code points), `description`, `permissions`, `atoms`, `holds` (defaulting to the five of AG7; editable in Part 2a), `until`, `made`, `widened` and, once stopped, `stopped: { at, by, why }`. |
| An agent's keys | Tokens of its owner (`tokens/<owner>/…`, A31: a digest as the urn) whose doc says `agent`. They are counted apart from the owner's hundred (A54) and from an app's (SH10), left out of `GET /api/v1/me/tokens`, and ended with everything else of the owner by `DELETE /api/v1/me/tokens` and by switching the owner off. A key's `ends` is no later than its agent's `until`. |
| Who asks | `Asker.agent` (`{ id, owner }`): `user` is the owner (the kernel asks the owner's grants at every call) and `scope` is the key's and the agent's together, made anew at every request (`src/server/agents/scope.ts`), also for each request of an MCP session. `isAdministrator` and `isActiveAdministrator` take the asker and refuse an agent; `memberOfAdministrators` is for a user found as such (a writer). |
| Requests, all in a session | `GET`/`POST /api/v1/me/agents` (make: fresh proof); `GET`/`PATCH`/`DELETE /api/v1/me/agents/:id` (widen with fresh proof, narrow and remove without); `POST /api/v1/me/agents/:id/stop`, `POST /api/v1/me/agents/stop` (no proof); `POST /api/v1/me/agents/:id/start` (fresh proof; `until` where its time ended); `GET`/`POST /api/v1/me/agents/:id/keys` (make: fresh proof, shown once) and `DELETE …/keys/:key`; for an administrator, `GET /api/v1/agents` and `POST /api/v1/agents/:id/stop`. Another's agent is `404 atom.not_found`; a non-administrator asking for every agent is `403 permission.denied` (`system.get`, `system.edit` to stop). A key of a stopped agent is not made (`409 agent.stopped`). |
| AG7, AG8 (superseded by Part 2a) | In Part 1a, `src/server/agents/holds.ts` matched hold rules fail-closed and answered `403 permission.denied` on every door until held calls existed. **Part 2a replaced those refusals with kept held calls** (`202 { status: "waiting", held_call }` on API/gateway/runs, structured `{ status: "waiting", held_call }` on `/mcp`) and enabled editing `holds` over the API (see "As built (Part 2a)" below). |
| AG3 on every door | `src/server/mcp/bans.ts` holds MC8's checks, with `agents`, `held`, `atom.agent` and `atom.held_call` added; `/mcp` asks them of everyone, the API's atom writes of an agent (`src/server/changes.ts`), and every write of the registry refuses an agent (`registry/asked.ts`: G15 among them). What else MC8 refuses is refused to an agent by the permissions it cannot name, by A34 (session-only requests), or by the check for an administrator. |
| AG11 | Stopping writes `stopped` and ends every key of the agent (`src/server/agents/stop.ts`); `tokenStandsById` asks the agent too, so open streams close by their one-second check. The owner switched off stops their agents (`endAllOf`); removed, their `agents/<owner>` and `held/<owner>` go (`forgetUser`). An agent whose `until` passed is written stopped, by nobody, when one of its keys is next used. |
| Who asks, recorded | `recordAsker` (`src/server/asker.ts`) records each asker as Atom finds it (a session, a token, an agent's key, the guest; the watch keeps its connection as its asker, `keptAs`) and freezes it; of a token, whether an agent asks is taken from the token's `doc.agent`, and an agent's key recorded as a plain user's is refused. `isAdministrator` asks the record, so a copy, an asker with its agent taken off, or a user's id alone is no administrator. A test checks by file: only `store/users.ts`, setting up and welcome, and the files that take authority from a writer (AG12) import what tells who the administrators are or name their group or its members in a literal; only the finders of who asks record one. |
| Streams and sessions | A watch (`/api/v1/watch`) or an MCP session or SSE stream of an agent's key keeps the agent's revision from when it opened; `tokenStandsById` closes it at its next check once the agent changed (4401 on the watch; the SSE stream ends; an MCP request answers `404 mcp.session_unknown`). MCP sessions and SSE streams: 4 of each per agent, 16 of each for one owner's agents together, apart from the owner's own 16, evicted within one principal only (MC10, AG17). |
| `settings/sign-in` | Not there to an agent on any door: `404 atom.not_found` on the API, in no list, not found by `POST /api/v1/search`, hidden from its watch (`watcher.hidden`, as MCP hides it, MC7), and refused on `/mcp` (MC8). |
| AG12 | The API and `/mcp` (`atom_get`, the results of `atom_create`, `atom_update`, `atom_move`, `atom_list_*`, `resources/read`) answer `created_via` and `updated_via` as the agent's id to the user named beside it and to the administrators, as `true` to anyone else (`src/server/agents/seen.ts`). `authorOf` gives no author where the last writer was an agent, at F1/F4 (`gateway/flow.ts`), SH6 (`apps/marks.ts`), GW9 (`gateway/files.ts`), TR16 (`triggers/follow.ts`), RN10 (`runs/asks.ts`, `runs/open.ts`) and the vault's bindings. TR22's changes carry `agent: true` (`told` in `triggers/follow.ts`). |

## As built (Part 1b)

| | |
| --- | --- |
| AG16: browser-approved `avioos agent create <name>` | `POST /api/v1/approvals` accepts `kind: "agent"` (`name`, optional `description`, `permissions` limited to AG2's `AGENT_PERMISSIONS`, optional `atoms`, `days` 1–365). Off-socket requests enforce OW14's caps (no `system.*`) both on create and on allow. Approving in `/approve` with code + A27 proof creates the agent and its first key in one transaction (`makeAgent` + `makeAgentKey`). `pollApproval` refuses off-socket polls of socket-created approvals (`404 atom.not_found`), so a local profile's key reaches the CLI over the profile's Unix socket only. The CLI stores the key atomically mode `0600` in `<profile>/agents/<agentId>` (never printing the key) alongside a `0600` name→id index (`<profile>/agents/index.json`). |
| AG16: `avioos agent connect <name> [--host <host>]` and `avioos mcp --agent <name>` | `src/cli/agent.ts` and `src/cli/mcp.ts`: resolves `<name>` (or id) from `<profile>/agents/`, validating the `agents/` folder and key file strictly as `src/server/key.ts` does (regular file, no symlinks, owned by the user, `(mode & 0o077) === 0`). `agent connect` prints a pasteable `mcpServers` JSON block (`generic`, `claude-desktop`, or `claude-code`, never printing the key and never writing another program's files); `mcp --agent` bridges stdio JSON-RPC to `/mcp` with that key. Unknown name -> clear plain sentence + exit 1; stopped agent -> `agent.stopped` (exit 1, signaled via `X-Atom-Agent: stopped` while HTTP API/`/mcp` keep `401 { error: "token.ended" }`). |
| AG6: approval page and CLI warnings | `/approve` (`src/shell/views/approve.tsx`, `src/shell/words.ts`) shows `DOOR_WORDS.approveNotAnAgent` on `login` and `key` program-key approvals, and renders `kind: "agent"` approvals with plain-English permissions and default "Asks you first" summary. `agent create` emits `CLI_WORDS.agentHostWarning` on `local` profiles (refusing `unix:` profiles), while `agent connect` and `mcp --agent` (to `stderr`) emit it on both `local` and `unix:` profiles. |
| AG17: unified rate limiting across every door | `recordTokenAsker` in `src/server/signin/who.ts` (shared by `bearer()` for API/gateway/watch and `authenticateMcp()` for `/mcp`) calls `countAgentCall(kernel, asker)` (`src/server/agents/rate.ts`) in one place right after `recordAsker`, before `used` and before MC10's `rate.take(principalOf(auth.asker))`. 120/min per agent and 240/min per owner's agents together (`429 agent.too_fast` with `Retry-After` and `{ error, wait }`), apart from the owner's own requests; where both MC10 and AG17 are passed, `agent.too_fast` answers. On SQLite: in-process sliding window (`AgentRate`); on PostgreSQL: one atomic `WITH … INSERT … ON CONFLICT DO UPDATE … RETURNING` CTE on the unsealed `agent_rate` table (`PG_OPERATIONAL_DDL`, `prev_count` + `count` weighted by remaining overlap as an approximate sliding-window counter, rollback on reject, zero `STORE_WRITE_LOCK`, expired windows swept and rows capped at 50,000, no SQLite format step). |

## As built (Part 2a)

| | |
| --- | --- |
| AG7, AG8: hold rules on every door & API management | `src/server/agents/holds.ts`, `spec.ts`, `agents.ts`, `kept.ts`: hold rules (`holds`) are exposed on `shownAgent`, accepted on `POST /api/v1/me/agents` (defaulting to `NEW_HOLDS`), and editable on `PATCH /api/v1/me/agents/:id` (narrowing without proof, widening requiring A27 fresh proof, fail-closed for AG8's `under`→`move` interaction). `matchesHold` runs after AG2 and AG3 on every door (`changes.ts` for API & `/mcp` writes, `gateway/answers.ts` and `mcp/tools.ts` for flow runs, `runs/message.ts` for messages to runs); any call AG2 or AG3 refuses is refused, never held. Runs begun by an agent via an owner-allowed held call record `allowed_agent` on the `Run` doc so subsequent messages from that agent to that run are not held again (AG8). |
| AG9: held call storage, limits, and agent reads | `src/server/agents/held.ts`, `held-answer.ts`: matched calls are kept as `atom.held_call` at `held/<owner>/<id>` in the same transaction that checked them, storing base64-encoded JSON arguments (`args_b64`, ≤ 512 KiB raw JSON else `413 request.too_large`, stripped once ended so state transitions stay well below `DOC_LIMIT`), touched-atom/ancestor/subtree/move/run/message snapshots, submitting key scope, optional `reason` (≤ 200 code points, AS1 plain text, no `U+E0000..U+E007F`), and `until` (5 min–7 days, default 24 h). In the same transaction: caps of 32 waiting/agent and 100 waiting/owner (`409 held_call.full`), 10 new/min/agent (`429 held_call.too_fast` with `Retry-After` and `{ error, wait }`), and pruning of ended calls (> 30 days or > 200 per agent, oldest first). Answered `202 { status: "waiting", held_call: { id, until } }` on API/gateway/runs and as the structured result on `/mcp`. Agents read their own via `GET /api/v1/held-calls/:id`, MCP tool `held_call_get`, and read-only resource `held-call://<id>` (`resources/templates/list` advertises `held-call://{id}` only to agents; `resources/subscribe` remains `atom://<id>` in Part 2a; state and outcome only; another's answers `404` / `-32002` before any other failure). |
| AG10: owner answers, staleness, two-phase runs, and DI14 sweeper | `src/server/agents/held-answer.ts`, `held.ts`, `asker.ts` (`asAllowedAgent`), `kernel.ts`/`postgres.ts` (`subtreeSummary`): session-only (`withSession`, `Origin: null` refused `403 request.forged` before auth): `POST /api/v1/held-calls/:id/answer`, `POST /api/v1/held-calls/answer` (1–10 ids; one A27 proof allows up to 10 deletes of one agent together, each executed and answered on its own), and `POST /api/v1/me/agents/:id/refuse-waiting` (no proof). Allow runs a single CAS transaction (`waiting → allowing`), re-checks agent/owner/submitting-key standing (`token.ended` if key revoked) and AG2/AG3/T1–T15, compares kept snapshots (revisions, ancestor paths, move places, delete subtree count to 10,000 + newest C5 change via `subtreeSummary`, flow version/digest/file/flow, run leg/revision -> `409 held_call.stale` if anything differs), and executes atom/message writes inside a nested savepoint (`tx.transaction`) recording `by: agent, for: owner, allowed_by: owner` (AG12). Flow runs commit `allowing`, then take a second CAS transaction (`allowing → started`) and start outside any write transaction; if ended `lost` meanwhile, Tx 2 refuses `410 held_call.ended` and never starts the run. `openHeldCalls` arms a single timer only while any call is `waiting`, `allowing`, or `started` (0 timers at idle on SQLite, DI14; quiet 60 s dead-peer sweep on PostgreSQL), CAS-ending expired calls as `expired`, 5-minute `allowing` calls as `lost`, and 10-minute stranded `started` calls as `lost` by nobody (C3). Stopping an agent (`stopAgent`, AG11) ends its already-expired held calls as `expired` by nobody and live `waiting` held calls as `not_allowed` by who stopped it (or nobody on `until` lapse) in the same transaction; an already-done allow stands. No store format bump (`FORMAT` stays 10). |

## As built (Part 2b)

| | |
| --- | --- |
| AG14: `/api/v1/me/asks` and `/api/v1/me/asks/:id` | `src/server/agents/held-asks.ts`, `src/server/runs/asks.ts`: `GET /api/v1/me/asks` interleaves flow asks (`kind: "ask"`) and the owner's waiting held calls (`kind: "held_call"`) in strict `(until ?? Infinity, at, kind, id)` order via a two-pointer merge with a sealed v2 cursor (`atom:asks:v2\0<user>\0<about>`, fixed 41-byte payload; v1 cursors fail `unseal` cleanly with `400 page.invalid`). Header streaming skips `args_b64` until formatting only the returned page, hides calls of stopped or `until`-lapsed agents at 0 seconds, and filters `?about=<id>` to directly touched atoms. `GET /api/v1/me/asks/:id` falls through cleanly to `getWaitingHeldAsk` (zero DB reads for 12-char held-call IDs in `runOf`) and returns unshortened values plus a W3-safe, `key_digest`-stripped `touch.request` (list reads stay bounded to 32 keys / 256 chars and omit `touch.request`). Every touch payload is W3-filtered: readable ancestor paths (`touch.path`, `from_path`, `to_path`) stop at any unreadable step; delete counts only readable descendants via `tx.subtreeAs(..., "atom.get", ...)` and names up to 5; update omits `atom`, `path`, and all `before` values when unreadable; run/message redact unreadable `entry` and never expose `key_digest`; and `touch.request` strips unreadable `id`/`atom_id`/`parent_id`/`from_parent`/`to_parent`/`entry_id` alongside `key_digest`. |
| AG14: `watch: { asks: true }` live updates | `src/server/watch/asks-watch.ts`: seeds `held/<owner>` waiting calls and `agents/<owner>` folders on `0 → 1` watchers and clears on `1 → 0` (LV9/DI14 zero idle reads or timers). Emits bare `{ kind: "changed", asks: true }` strictly to `w.user === ownerId` on `atom.held_call` waiting transitions and on `atom.agent` changes while that owner has waiting held calls — zero cross-owner leaks, zero pruning noise, and `held/` remains excluded from `after` catch-up (W14). |
| AG14: Waiting and Home in the shell | `src/shell/held-copy.ts`, `src/shell/waiting-words.ts`, `src/shell/asks.ts`, `src/shell/asks-more.ts`, `src/shell/ui/components.tsx`, `src/shell/ui/agent-icon.tsx`, `src/shell/views/{ask-row,held-detail,waiting,home}.tsx`, `src/shell/views/waiting.css`, `src/shell/address.ts`: Home's `"Waiting for you"` and `/waiting` show agent requests alongside flow asks with `AgentIcon` (rounded square, distinguishing by shape not color), Atom's own action sentences, subline (`"changes the text"` for a file's text edit, ignoring auto-generated file metadata) + `"Ends …"`, and zero agent `reason` in rows, titles, badges, ⌘K, or `document.title`. More than 3 waiting requests from one agent group into `"<Agent> · N waiting"` with a sibling **Don't Allow All** button (zero nested buttons, ≥ 44 px targets, concurrent `404`/`410` -> calm info banner). Opened requests (`HeldDetail`, lazy in the `waiting` chunk so Home stays under SH4's 150 KiB budget) fetch the full single-item detail when opened from the bounded list and show W3 touch cards with readable paths, plain-word kinds (`Markdown`, `Text`, `JSON`, `YAML`, `Folder`), multiline text diffs/previews with real line breaks, a one-sentence notice pointing to **Details** whenever binary, too-long, or unknown fields are omitted from the front, and a closed **Details** disclosure holding all complete unshortened fields plus **Show raw request**; the 30-day Bin consequence (`"It goes to the Bin for 30 days."` / `"They go to the Bin for 30 days."`, in normal/soft text colour), an isolated RTL-safe `"<Agent> says"` reason block (≤ 200 code points), sticky thumb-reach action buttons in one consistent order (primary act first, then **Don't Allow**, matching Home), one-press passkey-prefetched A27 confirmation on delete (`POST /api/v1/me/proof/passkey/options` prefetched on view open, `navigator.credentials.get()` invoked synchronously before any `await`, falling back cleanly to inline password/TOTP), non-yanking `409 held_call.stale` / `410 held_call.ended` info banners, and a quiet **Stop \<Agent\>…** `Sheet` with `focus="cancel"` (Enter never stops; concurrent `404`/`410` -> calm info banner). Forbidden shell words (`held call`, `hold rule`, `token`, `allowing`, `Touch ID`, `Face ID`, `atom.held_call`, `atom.agent`) are guarded in `src/server/shell-words.test.ts`. |

## As built (Part 3a)

| | |
| --- | --- |
| The store (Format 11) | `src/kernel/store.ts` (`FORMAT = 11`, `STEPS[11]`), `src/kernel/kernel.ts`, `src/kernel/postgres.ts` (`PG_CORE_DDL`, `PG_INDEX_DDL`, `PG_STEPS[11]`), `src/kernel/fixtures/format-10.sqlite`: adds two operational non-atom tables beside the atoms — `agent_trail` (30-day retention, 10,000 entries and 256 MiB per owner, `agent.trail_full` `409` on overflow, zero `C1` changes, indexes `agent_trail_ix_owner_at` on `(owner_id, at_ms)`, `agent_trail_ix_agent_seq` on `(agent_id, seq DESC)`, and `agent_trail_ix_agent_atom_rev` on `(agent_id, atom_id, revision)`) and `agent_reads` (approximate daily UTC counts per agent with index `agent_reads_ix_owner_day` on `(owner_id, day)`, additive upsert skipping removed agents, zero `C1` changes, PostgreSQL flush outside `STORE_WRITE_LOCK`). Both tables are excluded from `ST8` export/import (`CL6`); a restore starts them empty. Seed revision stays `14`. |
| Trail write hooks & secret defense-in-depth | `src/server/agents/trail.ts`, `src/server/changes.ts`, `src/server/agents/held-answer.ts`, `src/server/mcp/tools.ts`: `createAtom`, `updateAtom`, `moveAtom`, and `removeAtom` call `recordAgentWrite` inside the active store transaction (covering REST API, `/mcp`, and held-call allow inside nested savepoints, recording `allowed_by` when allowed). Defense-in-depth refuses any atom whose path intersects `SECRET_FOLDERS`. On `agent.trail_full`, normal writes roll back with `409 agent.trail_full`, and a held-call allow rolls back its nested savepoint and ends the held call `failed: "agent.trail_full"` with nothing written. Deleting an agent (`DELETE /api/v1/me/agents/:id`) or its owner (`forgetAgentsOf`) deletes its `agent_trail` and `agent_reads` rows and drops pending in-memory counts. |
| Approximate daily read counts (`DI14`) | `src/server/agents/reads.ts`: `openAgentReads` batches successful agent reads across REST (`atoms.ts`, `search/find.ts`), `/mcp` read operations (`atom_search`, `atom_get`, `atom_list_roots`, `atom_list_children`, `flow_list`, `resources/list`, and `resources/read` for `atom://` only — excluding write tools, `held_call_get`, and `held-call://`), and gateway file/redirect opens, arming at most one `.unref()`'d 60 s timer only on `0 → 1` dirty entries (`DI14` zero timers at idle), flushing additively without `C1` changes, and merging live unflushed deltas on the same Atom into `Activity › Agents` (`reads_approximate: true`). |
| Put-back (`R12`, `409 atom.changed`) | `src/server/agents/put-back.ts`: `POST /api/v1/me/agents/:id/changes/:changeId/put-back`, owner session-only (no proof, CSRF guard, pre-auth `Origin: null` `403 request.forged`). Exact `canPutBackTrailEntry` check via `live.updated_via` + `countAgentTrailRevisions` allows put-back across multiple consecutive writes by the *same* agent (independent of `C6` 100k `change` pruning) and returns explicit HTTP `409 { error: "atom.changed" }` whenever anyone else modified the atom since (leaving global `412 atom.changed` untouched for `If-Match` `PATCH /atoms/:id`). Restores `was_doc`, `was_config`, and `was_urn` through `updateAtom` as the owner's session. |
| `Activity › Agents` API & `key_name` | `src/server/activity/agents.ts`, `access.ts`, `runs.ts`, `triggers.ts`, `routes.ts`, `src/server/agents/agents.ts`, `src/server/watch/activity-watch.ts`: adds `can_see_agents` to `/activity/runs` and `/activity/triggers`; adds session-only `GET /api/v1/activity/agents` (owner's agents or all agents for active admins; `403` otherwise; pre-auth `Origin: null` `403`) and `GET /api/v1/activity/agents/:id` (cursor-paginated `changes`, `held_calls`, approximate `reads`, owner `trail_usage`). Strictly W3-filtered per viewer: raw `was_doc`/`was_config`/`was_urn` are never returned over HTTP (owner gets bounded diff previews only on readable put-back-eligible updates); non-owner admins never receive held-call arguments, params, fields, touch details, or reasons. `POST /api/v1/me/agents` accepts optional `key_name` (and `key_days`) to create an agent and its first key in one transaction under a single A27 proof. `watch: { activity: true }` notifies the owner and active admins (bare `{ kind: "changed", activity: true }`) on `agents/<owner>`, `held/<owner>`, and agent-authored writes (`change.for`). |

## As built (Part 3b)

| | |
| --- | --- |
| Lazy view CSS (`SH4`, `SH3`) | `src/shell/ui/css.ts` (`ensureCss`), `src/shell/views/shell.tsx`, `src/shell/ui/door.css`, `src/shell/views/{activity,app-view,atoms,changes,consent,find,inspector,proof-fields,sites,vault,waiting,you}.css` (and `agents.css` in Part 3c): splits non-Home view stylesheets out of Home's entry CSS via static `import ... with { type: "file" }` assets loaded on demand with `ensureCss`, keeping `style-src 'self'` CSP, zero orphaned stylesheets, and entry CSS (≤ 32 KiB), per-file lazy CSS (≤ 16 KiB), and per-route incremental JS (≤ 96 KiB) budgets enforced in `src/server/shell.test.ts` and compiled single-binary embedding verified in `src/server/one-program.test.ts`. Reclaimed ~25 KiB from Home's compiled payload under `SH4`'s 150 KiB ceiling. |

## As built (Part 3c)

| | |
| --- | --- |
| `You › Agents` & `/you/agents/<id>` (`AG4`, `AG5`, `AG11`, `AG16`, `OW15`) | `src/shell/views/you.tsx`, `agent-detail.tsx`, `agent-sheets.tsx`, `remove-key-sheet.tsx`, `agents.css`, `src/shell/agents-data.ts`, `src/shell/agent-words.ts`, `src/shell/address.ts`, `src/shell/state.ts`, `src/shell/live.ts`: `You` is organized into three sections (`Signing in`, `Agents`, `Keys for programs`) with zero Home footprint (`SH4`). Each agent row shows status / last used / `Works until`, or `Stops working …` with a ≥ 44 px sibling **Extend** button (zero nested buttons) within 7 days of expiry. **New agent…** walks through name, description, plain-English permissions (`Read only`, `Read and change`, `Read, change and delete`, `Choose…`), scope, five default `Asks you first` switches, duration (default 90 days), optional first key name, and one `A27` proof. `/you/agents/<id>` shows plain-English permissions and hold rules, active keys (**New key…** with proof; **Remove** opens `RemoveKeySheet`, shared with `You › Keys for programs`), **Edit…** (narrowing with no proof; widening with `A27` proof while preserving custom `under`/`entry` hold rules), **Extend** / **Start again** (with proof; never reviving old keys), **What it did ›** → `/activity/agents/<id>`, and **Stop** / **Remove** confirmation sheets (getting focus-on-Cancel and Enter-never-submits automatically from `ui/sheet.tsx`). Live updates subscribe `activity: true` on `/you*` to refresh agent lists/details passively. |
| One-time key reveal & 8-trigger synchronous wipe (`AG5`, `AG16`) | `AgentKeyRevealSheet` (`src/shell/views/agent-sheets.tsx`, `agents.css`): opens with screen-reader-safe focus on **Done** (never selecting the key), never writes browser storage, suppresses printing via `@media print { .agent-revealed-key { display: none !important; visibility: hidden !important; } }`, offers **Copy key** (with manual fallback hint if clipboard is blocked) and **Copy settings for…** (`Claude Desktop`, `Claude Code`, `Other MCP host`) producing the exact `avioos mcp --agent <name>` JSON without ever embedding the key, and arms all wipe triggers synchronously in `useLayoutEffect` (zero-frame gap): 60-second countdown, Done/Close/Esc/scrim, `window.blur`, `visibilitychange` (`document.hidden`), `beforeprint`, `pagehide`/`pageshow(persisted)`, `⌘K` open (`finding.value`), and unmount/route change — setting `textarea.value = ""` synchronously before closing. |
| `Activity › Agents` (`AG13`, `AC8`–`AC12`) | `src/shell/views/activity-agents.tsx`, `activity.tsx`, `src/shell/activity-data.ts`, `src/server/activity/agents.ts`: adds the `Agents` segment after `Triggers` only when `can_see_agents === true` (and returns `can_see_processes` on `GET /api/v1/activity/agents` so direct admin deep links to `/activity/agents/:id` keep the `Processes` tab without extra requests); unauthorized direct visits to `/activity/agents*` resolve silently via `replaceState` to `/activity`. Renders split/stack agent list + detail, `trail_usage.full` banner, quiet `"About N reads in the last 30 days"`, 30-day changes with bounded diff previews + owner **Put back** (`200` `"Put back."` / `409 atom.changed` calm info banner) + `Load more`, requests (`"You didn’t allow it"` for owners, `"Not allowed"` for non-owner admins), `"an atom you can’t see"` for W3-unreadable atoms, strict non-owner admin redaction + **Stop** confirmation sheet, and live removal step-up via `watch: { activity: true }`. |
| Global **Stop all agents** (`AG11`) | `src/shell/views/stop-all-agents.tsx`, `you.tsx`, `find.tsx`, `shell.tsx`: lazily loaded confirmation sheet reachable from the foot of `You › Agents` and from `⌘K` (`Actions` group, fetched passively only when ⌘K opens — zero Home requests). Shows live active count (`"Stop all N agents?"`), requires no proof, inherits focus on **Cancel** and Enter-never-submits from `ui/sheet.tsx`'s `danger` primary guard, and immediately revokes all active agent keys (`401 token.ended`) and refreshes `You` and `Waiting`. |

## As built (Part 4a)

| | |
| --- | --- |
| Nested macOS notification helper (`AG15`, `DI14`, `DI15`) | `packaging/macos/notify/main.swift`, `packaging/macos/notify/Info.plist.in`, `scripts/release/build-macos-bundle.ts`, `src/cli/bundle.ts`, `src/cli/zip.ts`, `src/cli/uninstall.ts`, `install.sh`: zero-dependency Swift helper (`Cocoa` + `UserNotifications`) embedded at `avioos.app/Contents/Helpers/avioos-notify.app` (`com.avioos.avioos.notify`, `CFBundleDisplayName = avioos`, `LSUIElement = true`). `--stdin` JSON mode validates a strict key allowlist (`status`, `request`, `notify`, `clear`, `clear-all`), integer count `1..1_000_000`, and `^[a-z][a-z0-9-]{0,31}$` profile slug; always delivers fixed `"avioos"` / `"1 request is waiting"` / `"N requests are waiting"` under group `"waiting"` with `userInfo: { profile }` only. Cold LaunchServices click-activation mode (`ClickDelegate`, no LaunchAgent, exits immediately after opening or after 2.5 s idle) resolves `<origin>/waiting` strictly from the user's owned, non-symlink `~/Library/Application Support/avioos/profiles/<profile>/settings.json`, accepting only `http://127.0.0.1:<port>` or `http://localhost:<port>` and refusing PostgreSQL/TLS/remote profiles. `registerBundleWithLaunchServices`, `unregisterBundleWithLaunchServices`, and `install.sh` explicitly register/unregister the nested `.app` (verified empirically on macOS: outer `lsregister -f avioos.app` alone does not register nested `.app` helpers). `avioos uninstall` calls `clear-all` before unregistering and deleting `avioos.app`. `build-macos-bundle.ts` accepts `--with-notify-helper` in Part 4a so existing release workflows stay green until Part 4b enables it by default alongside inside-out signing. |
| Server notification controller & routes (`AG15`, `DI14`) | `src/server/notifications/{profile,macos,routes}.ts`, `src/server/runs/asks.ts` (`countWaitingForUser`), `src/server/settings.ts` (`profileDir`), `src/server/signin/{gate,setup,welcome}.ts`, `src/server/start.ts`: records the profile owner on initial setup (`setUp` or `first` welcome) in owner-only `0600` non-symlink `<profileDir>/notifications.json`. Strictly gates delivery to macOS + local SQLite + loopback-only profile + safe helper inside `avioos.app` + active recorded owner + `enabled: true` (unrecorded or ambiguous >1-admin profiles stay silent; upgraded sole-admin local profiles may explicitly opt in via `You › Notifications`). Subscribes to `kernel.onCommit` (zero timers and zero helper spawns at idle, `DI14`), counts waiting held calls and flow asks together via `countWaitingForUser`, enforces a 10 s rate cap on increasing counts (coalesced; last count wins), sends count-lowering updates (`silent: true`) and `clear` immediately, clears all and stops spawning when switched off, uses minimal child env (`A37`) with 5 s timeout + `SIGKILL`, and logs count and fixed outcome enum only (zero IDs or names). Session-only, loopback-only `GET`/`POST /api/v1/system/notifications` enforces pre-auth `Origin: null` `403`, bearer `401`, `W11` guard, strict `{ enabled: boolean }` body, and `Cache-Control: no-store`. |
| Shell `You › Notifications` & `Waiting` prompt (`AG15`, `OW15`, `SH4`) | `src/shell/views/you.tsx`, `src/shell/views/waiting.tsx`, `src/shell/ui/form-controls.tsx`, `src/shell/agent-words.ts`, `src/shell/waiting-words.ts`: adds a lazy `You › Notifications` section (`"Notify me on this Mac"` `<Toggle busy={...}>` retaining keyboard focus and announcing state changes, with a quiet `"Notifications are turned off in System Settings."` hint when enabled while denied) shown only to the eligible local Mac owner, plus a dismissible contextual `Waiting` banner shown only when at least one item waits (keeping zero idle fetches when empty): `"Get a notification on this Mac when something is waiting for you."` (`"Turn on"` / `"Not now"`) when enabled and `not_asked`, `"Notifications are off for this Mac. Turn them on in You › Notifications."` (`"Manage in You"` / `"OK"`) when turned off in avioos, or `"Notifications for avioos are turned off in System Settings › Notifications."` (`"OK"`) when denied in macOS (off and denied hints yielding to any active failure banner; local failure banner on helper error leaving the list intact; UX4 focus recovery on dismissal). Zero Home bytes or Home requests (`SH4`); all copy guarded in `src/server/shell-words.test.ts`. |

## As built (Part 4b)

| | |
| --- | --- |
| Default-on helper bundling & inside-out release signing (`AG15`, `DI6`, `DI15`) | `scripts/release/build-macos-bundle.ts`, `.github/workflows/release.yml`, `.github/workflows/dev-release.yml`, `src/cli/bundle.ts`, `install.sh`, `scripts/ci/workflows.test.ts`: enables `Contents/Helpers/avioos-notify.app` bundling by default on macOS (`--no-notify-helper` opt-out). In `release.yml`, signs nested `avioos-notify.app` FIRST with Developer ID, Hardened Runtime, secure timestamp, and **zero** entitlements (verified via `codesign --verify --strict -R` against pinned `com.avioos.avioos.notify` + `BUILTIN_APPLE_TEAM_ID`, `Identifier=com.avioos.avioos.notify`, `flags=.*(runtime)`, and `0` entitlement `<key>`s), then signs outer `avioos.app` SECOND (`allow-jit` only), re-verifies both, notarizes the whole outer `.zip`, staples and `spctl`-assesses outer `avioos.app` only (preserving the outer seal), and re-verifies both signatures before final zipping. In `dev-release.yml`, signs ad-hoc inside-out (`avioos-notify.app` then `avioos.app`), verifies both bundle IDs, and smoke-tests both binaries. `verifyMacBundleSignature` (`src/cli/bundle.ts`) and `install.sh` verify both `com.avioos.avioos` and nested `com.avioos.avioos.notify` against the pinned Team ID. |

## What people see

What the design director set down for the build, so that people decide in two seconds and
words stay a person's (UX1 to UX23):

| Where | What |
| --- | --- |
| Words | A token is a **key**, a held call a **request**, hold rules **Asks you first**, `until` **Works until…** or **Ends…**, a refusal **You didn't allow it**. "Held call", "hold rule", "token", "allowing", type and folder names never reach the shell (tested with the shell's words). |
| A request in Waiting | Two lines, at least 44 pt: Atom's sentence by action, then what follows and when it ends. Its own sign (`AgentIcon`, a rounded square), so an agent's request is told from a flow's ask by shape, not colour. More than 3 from one agent are one row ("Code Agent · 12 waiting") with **Don't Allow All**. |
| The request opened | Who asks and when; the sentence as the heading; what it touches (readable path, plain-word kind, and multiline text changes with real line breaks); a one-sentence notice if binary, long, or unknown fields are omitted; a closed **Details** disclosure holding hashes, encoding, sizes, `null`/raw fields, and **Show raw request**; the consequence in a line ("It goes to the Bin for 30 days." / "They go to the Bin for 30 days.", in normal text colour); the agent's words apart, marked "Code Agent says"; the actions held at the bottom within the thumb's reach, the primary naming the act ("Delete 4 Atoms"), then **Don't Allow** (same order on Home); a quiet **Stop Code Agent…** at the foot. |
| Confirming it's you | One press: the action calls the passkey at once (its challenge fetched when the view opens), with the password as the fallback. The words don't name Touch ID or Face ID: the system's sheet does. |
| Stopping | **Stop all agents** at the foot of You's Agents and in ⌘K. A sheet: "Stop all 3 agents?", what it does in a sentence, **Stop All** and **Cancel**, the focus on Cancel and Enter not pressing Stop (for every sheet that deletes or stops). |
| Making an agent | A walk-through: a name and what it's for; what it can do as plain choices (Read only; Read and change; Read, change and delete; Choose…) and where; Asks you first, as switches; Works until (90 days unless chosen). The key is shown once, with Copy, wiped from the page after, and "Copy settings for…" for an MCP host. |
| You & Settings | You holds four entries (Who you are · Where you are signed in · Who works for you · What you share, and with whom), while Notifications (on a local Mac for its owner) and Keys for programs live in Settings (`Settings › Notifications`, `Settings › Advanced`). An agent's page says what it can do in sentences, its keys, What it did ›, and Stop at the foot. Seven days before it stops working, its row says so, with Extend. |
| Activity › Agents | A segment after Triggers, shown only to who owns an agent or is an administrator, decided at the first load. Changes and requests in people's words, and one quiet line of reads. |
| The notification | Fixed words (`"avioos"`, `"1 request is waiting"` / `"N requests are waiting"`, zero names); single `"waiting"` group; taken away when answered; no buttons; `Settings › Notifications` switch; permission asked once in context, plus a quiet dismissible hint in Waiting when items wait while notifications are off or denied. |

## What other rules gain

| Rule | Gains |
| --- | --- |
| A1 | A request is asked by one user, or by an agent acting for one (AG1, AG2). |
| A4 | Switching a user off stops their agents; removing a user removes them (AG11). |
| A31, A32 | An agent's keys are kept and end as tokens do, and also end with their agent (AG5). |
| A27 | Making or widening an agent, making its key, starting it again, and allowing a held delete carry proof (AG4, AG5, AG10, AG11). |
| A33 | A key may be an agent's: asked of the key, the agent and its owner (AG2, AG5). |
| A34 | No key answers a held call (AG10). |
| A35 | `agents` and `held` leave no snapshot (AG1). |
| A54 | An agent's keys are counted apart, 8 per agent (AG5). |
| W14 | `agents` and `held` are secret folders (AG1). |
| C2, C3 | `by` is who asked, an agent among them; a change says `for` and `allowed_by`; an atom says `created_via` and `updated_via`, answered as AG12 says (AG12, The interface). R1 and R10 stay. |
| C8 | A switched-off user's agents' keys end as well, and are counted among what is left out (AG11). |
| F1, F4, SH6, GW9, TR16, RN10 | An atom whose last writer was an agent gives no authority (AG12). |
| TR22 | A flow is told of an agent's change with `by` the agent's id, `for` its owner and `agent: true` (AG12). |
| RN6 | A message to a run is held like any call; a held message answers `202` with the held call (AG7, AG9). |
| F9, F13 | An address that runs a flow answers `202` with the held call when an agent's run is held, asked in F13's order where an agent's call is (AG7, AG9). |
| MC3 | `avioos mcp --agent` (AG16). |
| MC4 | `/mcp` takes an agent's key beside a personal one (AG5). |
| MC5, MC6, MC7, MC11 | Changes are by the agent (AG12); the tool `held_call_get` and the resource `held-call://<id>`, whose changes are told to its agent though it lies in a secret folder (AG9). |
| MC8 | Its bans hold for an agent on every door (AG3). |
| MC10 | Its rate, sessions and streams are counted for each agent, and for an owner's agents together (AG17). |
| AS5, AS6, AS10, AS11 | Waiting and `/me/asks` list held calls beside asks (AG14). |
| AC1 to AC6, AC9 | Activity gains an Agents part, and its scope bar a segment (AG13). |
| OW13, OW14, OW15 | `avioos agent create` is approved in the browser and gets its key over the socket (AG4, AG16); a program's key's approval page says that a key is not an agent (AG6); You gains its Agents and (on a local Mac for its owner) Notifications sections. |
| DI1 | The commands `avioos agent create` and `avioos agent connect` (AG4, AG16). |
| DI15 | `avioos.app` carries the notification helper (AG15). |

## What it is not

| | |
| --- | --- |
| A bound on a host that runs as the owner's account | Such a program can do what the account can (AG6, OW13). Hardening the socket's recoveries and approvals with Touch ID is a question for `the-owner.md`, not this chapter. |
| What a host sends out through its own tools | The web, a shell or another server the host reaches is outside Atom. |
| A team's agent owned by a group, and approvers other than the owner | Later. Until then a flow asks a role (AS3). |
| Atom as an MCP client of other MCP servers (an ads or analytics server with its key in the Vault) | An adapter, chapter 7. Until then a flow wraps such a server, and its `run` is held (AG7). |
| Notifications for a remote Atom, on the iPhone, by Web Push | With remote access. |
| A bin, so that a delete could be undone | Built in store format 14 (`the-api.md`, `the-store-and-its-upgrades.md`): agent deletes always require the 30-day Bin (owner Undo in a session for 10 minutes, Restore for 30 days), while default delete holds remain on. |
| Allowing "always" from Waiting | The owner changes the agent's hold rules instead (AG4). |

## Build phasing

1. **The agent and its keys:** AG1 to AG6, AG11, AG12, AG16, AG17, and The interface. The
   `agents` and `held` folders, `by`/`for`/`allowed_by`, the next store format and seed revision.
   Built in two halves: **1a** (built): The interface, format 10 and revision 14, AG1 to AG5,
   AG11, AG12, AG3's bans on the API and `/mcp`, and AG17's limits of agents, keys, and MCP sessions/streams. **1b**
   (built): AG16 (`avioos agent create|connect`, `avioos mcp --agent`), AG6's words on the
   approval page and CLI, and AG17's rates (120 a minute per agent, 240 for an owner's agents, on every
   door; atomic `agent_rate` table on PostgreSQL, in-process per Atom on SQLite).
2. **Hold rules and held calls:** AG7 to AG10, AG14, on every door. Built in two halves: **2a**
   (built): AG7 to AG10 on the server (hold rules on every door and editable over the API, held call
   storage and limits, agent reads over REST and `/mcp`, owner session-only single/batch answers and
   `refuse-waiting`, staleness checks, two-phase flow starts, stop-time cancellation, and DI14
   zero-timer-at-idle expiry/lost look; format stays 10). **2b** (built): AG14 (held calls in
   `/me/asks`, `/me/asks/:id`, `watch: { asks: true }`, and the shell's Waiting and Home views;
   format stays 10, seed rev stays 14).
3. **The shell's You › Agents and Activity › Agents:** AG13 (with putting back) and "What people see". Built in three slices: **3a** (built): store format 11 (`agent_trail` + `agent_reads` on SQLite and PostgreSQL, `format-10.sqlite` fixture, `ST7` upgrade tests), trail hooks, approximate daily reads (`DI14`), exact `R12` put-back (`409 atom.changed`), `Activity › Agents` API with strict owner-vs-admin W3 redaction, `key_name` single-proof agent creation, and `watch: { activity: true }`. **3b** (built): lazy view CSS (`ensureCss`) reclaiming ~25 KiB of Home payload headroom under `SH4`. **3c** (built): shell `You › Agents`, `Activity › Agents`, one-time key reveal & 8-trigger synchronous wipe, global **Stop all agents** (`You › Agents` and `⌘K`), and real-Chrome tests (read by all five roles).
4. **The notification on the Mac:** AG15, built in two halves: **4a** (built): nested Swift helper
   `avioos.app/Contents/Helpers/avioos-notify.app`, LaunchServices helper registration & uninstall
   cleanup, server controller + profile metadata + `/api/v1/system/notifications`, and shell
   `You › Notifications` switch + `Waiting` contextual prompt (read by all five roles; zero
   `.github/` edits). **4b** (built): default-on helper bundling, inside-out Developer ID and
   ad-hoc signing with zero helper entitlements, outer-only notarization stapling, pinned helper
   signature verification in `bundle.ts` and `install.sh`, and `workflows.test.ts` guards (read by
   the platform verifier and security reviewer).

Each part is read by the roles `CLAUDE.md` names: contract, security, kernel (the store and the
interface change), platform (where the bundle or a workflow changes), knowledge, and design
(where the shell changes). On several Atoms of one store (`the-cloud.md`), every cap is counted
in the transaction that keeps a held call, and moving a held call to allowing is that one
transaction, so one Atom alone does it.

## Where it is tested

Built (Part 1a):
- `src/server/agents.test.ts`: AG1 to AG5 (making, widening, narrowing, renaming, removing; keys, their limits, 8 ended kept oldest first, `DELETE /api/v1/me/tokens`); AG3 (never an administrator, the check by file of who knows the administrators, recorded askers and `asAllowedAgent` call-site guard, runtime `isAdministrator(asAllowedAgent)` check, MC8 on the API, `settings/sign-in` on the API, search and the watch, an administrator's agent and activity); AG7/AG8 hold-rule matching (each new agent's rule on the API and `/mcp`, `under` on a create, a delete of a folder's parent, a move out of or into a held place, `outside` with another group); AG11 (stopping, starting again, lapsing then changed, widened or started, the owner switched off or removed, a watch and an MCP session and SSE stream closing on a change); AG12 (the record, `*_via` on the API and on `/mcp` reads, lists and write results, no authority); MC4, MC10 and AG17's caps, and others never locked out;
- `src/server/runs.test.ts`: a message to a run held by `{ run }` (RN6);
- `src/server/mcp.test.ts`: `flow_run` held by `{ run }`;
- `src/server/flows-run.test.ts`: a new agent's `{ run }` on the gateway, after F13;
- `src/cli/export.test.ts`: an agent's writes through ST8; C2 and C3 with agents in `contract/rules/changes.ts`; format 10 in
`src/kernel/store.test.ts` (ST7, from the store of format 9); revision 14 in
`src/server/seed-upgrades.test.ts`.

Built (Part 1b):
- `src/server/agent-rate.test.ts`: AG17 exact 120/min per-agent and 240/min per-owner-agents limits across API, `/mcp`, and gateway together, owner isolation, MC10 vs AG17 precedence (`agent.too_fast` wins when both limits pass), and 60s window reset;
- `src/server/cluster.test.ts`: AG17 two PostgreSQL replicas sharing one atomic approximate sliding-window `agent_rate` count across replicas (120/min per agent, 240/min per owner's agents, owner unaffected, concurrent race rollback, window-edge burst protection across `:59` → `:60` → `:61` for both per-agent and per-owner caps, and idempotent `prev_count` column upgrade on existing format-10 databases);
- `src/server/approvals.test.ts` and `src/server/shell-welcome.test.ts`: AG6 program-key notice on `/approve` in real Chrome, `kind: "agent"` approval end-to-end, socket-only poll enforcement, off-socket OW14 `system.*` caps, AG2 permission enforcement, and duplicate `agent.exists`;
- `src/cli/agent.test.ts`, `src/cli/words.test.ts`, and `src/server/shell-words.test.ts`: AG6/AG16 `avioos agent create`, `avioos agent connect` (`generic`, `claude-desktop`, `claude-code`, never printing keys or writing host files), `avioos mcp --agent`, AG6 warnings, unknown name, wrong key-file permissions / symlinks, and `agent.stopped`.

Built (Part 2a):
- `src/server/held-calls.test.ts`: AG7 to AG10, AG11, DI14 end-to-end held create/update/move/delete/run/message across API, `/mcp`, gateway, and run messages; hold rule API validation and widening A27 proof; AG2/AG3 refusal precedence (never held); exact caps (512 KiB args including quote-heavy payloads under `args_b64`, reason/until validation, 10/min `held_call.too_fast` across API, gateway, and run messages and after `refuse-waiting`, 32/agent and 100/owner `held_call.full`); agent reads (`GET /api/v1/held-calls/:id`, `held_call_get`, `held-call://<id>` with non-agent template omission) and zero-oracle isolation; pre-auth `Origin: null` `403 request.forged` on held-call routes; A27 single and 10-delete batch answers; `refuse-waiting`; revoked submitting key (`token.ended`); staleness (`held_call.stale` on revision, ancestor move, delete count, delete newest change, run digest/version); AG8 owner-allowed-run message exception; expiry-at-answer-time and `Promise.all` concurrency races (two allows, allow vs agent stop, lapsed-agent `by: null` stop, `allowing → lost` never starting its run); and DI14 zero-timer-at-idle verification;
- `src/server/cluster.test.ts`: AG9/AG10 two PostgreSQL replicas serializing allow-on-A vs refuse-on-B, concurrent allows across A & B, and concurrent expiry `look()` via CAS;
- Updated Part 1a hold assertions in `src/server/agents.test.ts`, `src/server/mcp.test.ts`, `src/server/runs.test.ts`, and `src/server/flows-run.test.ts` to verify `202` waiting and structured `status: "waiting"` results on `/mcp`.

Built (Part 2b):
- `src/server/held-asks.test.ts`: AG14 interleaved `/api/v1/me/asks` deadline ordering and v2 cursor pagination, v1 cursor `400 page.invalid` rejection, `?about=<id>` direct-touch filtering, `/api/v1/me/asks/:id` single read, 0-second hiding of stopped/lapsed agents, W3 redaction (readable-only delete descendant count & named items, unreadable update `atom` + `before` omission, unreadable run/message `entry` redaction and zero `key_digest`), and `watch: { asks: true }` strictly owner-only live notifications (zero cross-owner leaks, zero pruning noise, zero `after` catch-up leakage);
- `src/server/shell-asks.test.ts` (`AG14` real Chrome): Home & `/waiting` `AgentIcon` (`<rect rx="4">`), Atom's action sentences, zero `reason` leakage in rows/Home/`document.title`, RTL Arabic reason overflow check across phone (390×844), tablet (820×1180), and desktop (1280×800) in light & dark, delete A27 password fallback, passkey challenge prefetch + synchronous one-press `navigator.credentials.get()` + cancel fallback, live arrival via `watch: { asks: true }`, move refusal announcement, `> 3` agent grouping (`<Agent> · N waiting`) with ≥ 44 px sibling **Don't Allow All** (zero nested buttons), **Stop** sheet (`focus="cancel"`, Enter never stops), `409 held_call.stale` non-yanking info banner, and concurrent `404`/`410` calm info banners on Stop and Don't Allow All;
- `src/server/shell-words.test.ts`, `src/server/shell-design.test.ts`, and `src/server/shell.test.ts`: forbidden-jargon guard (`allowing`, `Touch ID`, `Face ID`, `atom.held_call`, `atom.agent`), token/rem/target/contrast checks, and SH4 ≤ 150 KiB Home payload check.

Built (Part 3a):
- `src/kernel/store.test.ts` and `src/kernel/postgres.test.ts`: `AG13` `ST7` format-10 → format-11 upgrade from `src/kernel/fixtures/format-10.sqlite` on SQLite and `PG_STEPS[11]` on PostgreSQL, `agent_trail` caps/expiry/revision counts, and lock-free additive `agent_reads` with zero `C1` changes;
- `src/server/agent-activity.test.ts`: `POST /me/agents` `key_name` single-proof creation (and pre-proof validation); trail recording across REST API, `/mcp`, and held-call allow (`allowed_by_owner: true`); put-back restoring `doc`/`config`/`urn` as owner across multiple same-agent edits and moves even past `C6` pruning, returning `409 atom.changed` on owner/other-agent/replay conflict (while `If-Match` stays `412`), and working on held-call-allowed updates; `409 agent.trail_full` count and byte caps rolling back REST/MCP writes and rolling back held-call allow nested savepoints (`failed: "agent.trail_full"`) with 30-day expiry freeing capacity; approximate daily read counts across REST, search, `/mcp` (excluding `held_call_get`/`held-call://`), and gateway with `DI14` `timerCount === 0` at idle, zero `C1` changes, and cleanup on agent and owner removal (`AG11`); `can_see_agents`, `GET /api/v1/activity/agents` & `/:id` pagination, pre-auth `Origin: null` `403`, W3 revocation hiding, strict owner-vs-admin held-call redaction, and `watch: { activity: true }` owner/admin-only notices;
- `src/server/activity.test.ts`, `src/server/shell-design.test.ts`, and `src/server/shell-words.test.ts`: `can_see_agents` parity, `UX6` plain-English `SAID["agent.trail_full"]` coverage (`shell-design.test.ts`), and door/waiting jargon guard (`shell-words.test.ts`).

Place-scoped doors:
- `src/server/places.test.ts`, `src/server/agent-door.test.ts`, `src/server/mcp-files.test.ts`, and `src/cli/cli.test.ts`: `AG2`/`A33`/`W7`/`MC5`/`MC6`/`FL11`/`FL12`/`DI8` maximal readable places, whole-atom clipping, `path: string | null` round-trip property, `skipped_places`, and CLI exit `2` on ambiguous names.

Built (Part 3b):
- `src/server/shell.test.ts` and `src/server/one-program.test.ts`: `SH3`/`SH4` lazy view CSS (`ensureCss` path validation, deduplication, listener cleanup, sync/async retry), zero orphaned CSS check, entry CSS (≤ 32 KiB), per-file lazy CSS (≤ 16 KiB), and per-route incremental JS (≤ 96 KiB) budgets, Home compiled payload ≤ 150 KiB, and compiled single-binary embedding of lazy CSS/JS.

Built (Part 3c):
- `src/server/shell-agents.test.ts` (`AG4`, `AG5`, `AG11`, `AG13`, `AG16` real Chrome): `You › Agents` 3 sections (`Signing in`, `Agents`, `Keys for programs`), create walkthrough with single `A27` proof + 5 default `Asks you first` switches, one-time key reveal (`focus` on **Done**, zero browser storage leak, `@media print` suppression, **Copy key** and **Copy settings for Claude Code** without key, synchronous `.value = ""` wipe on Done, `blur`, `beforeprint`, `pagehide`, and `⌘K`), `/you/agents/<id>` narrow-without-proof vs widen-with-proof edit, Stop (`focus="cancel"`, Enter guard) & Start again with proof, 7-day expiring row with ≥ 44 px sibling **Extend** (zero nested buttons), `Activity › Agents` segment gating (0-agent non-admin silent redirect, 3-tab owner, 4-tab admin even on direct `/activity/agents/:id`), approximate reads (`"About 2 reads in the last 30 days"`), bounded diff + owner **Put back** (`200` restore + `409 atom.changed` calm info banner), `"You didn’t allow it"` vs admin `"Not allowed"` + zero reason/Put-back leakage, admin Stop sheet + live removal step-up to `/activity/agents`, global **Stop all agents** from `⌘K` and `You › Agents` (no proof, Enter guard, `401 token.ended`), and 3-viewport (`390×844`, `820×1180`, `1280×800`) × light/dark RTL zero-overflow layout checks;
- `src/server/shell-words.test.ts`, `src/server/shell-design.test.ts`, `src/server/shell-activity.test.ts`, `src/server/shell.test.ts`, and `src/server/one-program.test.ts`: `AGENT_WORDS` forbidden-jargon guard, `agents.css` token/rem-only & WCAG AA contrast checks, 4-tab admin Activity parity, and `SH4` Home/per-route payload budgets.

Built (Part 4a):
- `src/server/notifications.test.ts`: `AG15`, `DI14` `0600` symlink-safe profile metadata, strict recipient boundary (non-Mac, `:memory:`, non-loopback origin, missing helper, unrecorded owner, >1 ambiguous admins, non-owner user), legacy sole-admin opt-in, fixed payload (`{ op, count, profile, silent }` only), agents + flow asks counted together, 10 s rate cap & last-count-wins coalescing, immediate silent count-lowering update, immediate `clear`, `You › Notifications` off switch (`clear-all` + zero subsequent spawns), `request_failed`/`timeout`/`spawn_failed` reverting persisted `enabled: false` and returning `request_failed: true` with clean retry, count+outcome-only logs (zero IDs/names/reasons), and pre-auth `Origin: null` `403`, bearer `401`, missing-guard `403`, and `Cache-Control: no-store`;
- `src/cli/bundle.test.ts`, `src/cli/release.test.ts`, and `scripts/ci/hygiene.test.ts`: `AG15`, `DI15` `renderNotifyInfoPlist`, real macOS `swiftc` compile + embed of `Contents/Helpers/avioos-notify.app`, inside-out `codesign --verify --deep --strict`, ZIP extraction preserving `0755`, real compiled binary stdin rejection of malformed JSON / unknown ops / extra fields / bad profiles / bad counts / bad `silent`, explicit LaunchServices registration of both outer `avioos.app` and nested `avioos-notify.app` across `install.sh` (with injectable `AVIOOS_LSREGISTER`), `avioos update`, and `avioos rollback`, test-only `com.avioos.test.*` bundle ID hygiene with `lsregister -u` cleanup (guarded in `scripts/ci/hygiene.test.ts`), maintainer `scripts/macos/clean-launchservices.ts` dump parser, unsafe helper permission rejection, and `uninstall` `clear-all` before unregistration/removal;
- `src/server/shell-agents.test.ts`, `src/server/shell-words.test.ts`, `src/server/shell-design.test.ts`, and `src/server/shell.test.ts`: real Chrome `Waiting` contextual notification prompt (`"Turn on"`, `request_failed` failure banner with `"Try again"`, and delivery), `Waiting` quiet off hint (`enabled: false` + waiting item -> `"Manage in Settings"` navigates to `/settings/notifications`, `"OK"` dismisses with `UX4` focus recovery to `.top-bar-title`), `Waiting` quiet denied hint (`enabled: true`, `permission: "denied"` + waiting item on phone dark `390×844` -> single banner with zero overflow and `"OK"` focus recovery), empty `Waiting` showing no notification banner and making zero `/api/v1/system/notifications` fetches, `Settings › Notifications` switch (on/off/`clear-all`/`request_failed` inline error keeping focus on `#settings-notify-mac`/denied System Settings note), `OW15` wording guard, and `SH4` zero Home payload growth;
- `scripts/preflight/inner.ts`: real macOS notify helper smoke check assembling a temp bundle with `com.avioos.test.preflight.*`, inside-out ad-hoc signing, `lsregister -f` on both bundles, verifying `{"op":"status"}` returns `{ ok: true, status }`, and unconditionally `lsregister -u` + deleting in `finally`.

Built (Part 4b):
- `scripts/ci/workflows.test.ts`: `AG15`, `DI15` enforces inside-out helper-first signing order in both `release.yml` and `dev-release.yml`, zero entitlements on `avioos-notify.app`, pinned `com.avioos.avioos.notify` verification, and outer-only stapling;
- `src/cli/bundle.test.ts`: inside-out ad-hoc signing in `makeSignedBundleRelease` with default-on nested helper bundling, plus `verifyMacBundleSignature` enforcement of both outer `com.avioos.avioos` and nested `com.avioos.avioos.notify`.

## Related

- `the-mcp-server.md`: MCP today (MC1 to MC12)
- `who-is-asking.md`: keys (A32, A33, A34, A54), proof (A27), switching off (A4)
- `the-owner.md`: the owner of an installation, approvals in the browser (OW13, OW14)
- `the-asks.md`: Waiting (AS1 to AS14)
- `the-activity.md`: Activity (AC1 to AC12)
- `the-record-of-changes.md`: `by` (C2, C3)
- `the-cloud.md`: several Atoms on one store
- `../where-is-atom-today.md`: the chapters, in order
