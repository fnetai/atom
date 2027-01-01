---
tags:
  - atom
  - status
  - roadmap

summary: |
  Today Atom is its contract (the model as rules with tests, checked against the old Atom),
  the seed, and the kernel: atoms, hierarchy and permissions on a store in the process, which
  passes the contract and meets its speed targets with a million atoms. The server starts,
  keeps the key of its store, answers this machine only, says whether it is up, and answers
  the requests about atoms, reading and changing, as a user signed in with a password or a
  passkey or an OpenID provider, as a program with a token, or as the guest; the settings of
  sign-in, and proof by a passkey or a provider, are built too, so step 2 is done; and a type
  makes its atoms keep what it says, so step 3 is done. The registry is built, scopes,
  publishing, reading, ranges and the archives of a version, and the Flownet CLI publishes
  into it, so step 4 is done. Step 5 is done too, in its three parts. The gateway
  (`contract/the-gateway.md`) is built: a published page opens at an address. Its second part,
  running a flow at an address (`contract/the-flows-atom-runs.md`), is built too: a version is
  let run by an administrator, an address that runs a flow is written, and a request there
  runs the flow in a process of its file. The third, triggers
  (`contract/the-triggers.md`: a flow run by a time), is built too: step 5 is done. Step 6,
  orchestration, is done, in three parts: the store keeping what changed
  (`contract/the-record-of-changes.md`), a flow run by a change
  (`contract/the-triggers-by-a-change.md`), and a run that waits and goes on after a
  restart (`contract/the-runs-that-wait.md`). The interface, step 7, is well under way: the shell
  and its apps (`contract/the-shell-and-its-apps.md`), its screens — addresses, Sites and ⌘K
  (`contract/the-shell-screens.md`), the shell made for people (`contract/the-shell-for-people.md`,
  UX1 to UX19) and its frame on a wide screen with resizable side panes (`contract/the-shell-frame.md`, UX20 to UX23), live updates (`contract/the-live-updates.md`, LV1 to LV10), making, renaming,
  moving and deleting atoms in the shell (`contract/the-shell-changes-atoms.md`, MK1 to MK13),
  and Asks (`contract/the-asks.md`, AS1 to AS14: `context.wait({ ask })`, `/api/v1/me/asks`,
  `/api/v1/runs/<id>/answer`, `watch: { asks: true }`, and Waiting in the shell) and Activity
  (`contract/the-activity.md`, AC1 to AC12: doc-free runs list/detail, cooperative
  admin-only cancellation, batched triggers, local processes, `watch: { activity: true }`, and
  Activity as the shell's fifth place), the Vault (VT1 to VT17, `contract/the-vault.md`,
  store format 7, server and shell), seed upgrades (SU1 to SU9, `contract/the-seed-upgrades.md`,
  bringing stores started on older seeds forward automatically at start), and search made
  excellent, its first part (SR1 to SR17, `contract/the-search.md`, store format 8, kernel,
  server and shell), Distribution Part 1 (DI1 to DI5 and DI8, `contract/the-distribution.md`:
  `avioos` single-program CLI, `AVIOOS_` settings and cookies, local and remote profiles,
  macOS keychain and XDG key separation, Unix socket transport, launchd/systemd user services,
  and daily logs), Distribution Part 2 (DI6, DI7, DI11, DI12: Ed25519 signing/verification,
  `release.json`/`fresh.json`, offline key rotation, `install.sh`, Homebrew formula, distroless
  container, and release workflows, with real keys since 0.1.0-beta.1),
  and Distribution Part 3 + macOS bundle (DI9, DI10, DI13, DI14, DI15: daily installation-wide update check,
  `/api/v1/system/update`, shell update notices, one-step `update`/`rollback`, clean
  `uninstall`, event-driven idle looks with measured CPU/child-process bound, and the minimal
  signed/notarized/stapled `avioos.app` bundle with `AssociatedBundleIdentifiers`, strict in-process
  ZIP extraction, JXA `renamex_np` atomic swap, and Finder/Spotlight launch UX), the
  MCP server (MC1 to MC12 built: read/write tools, `flow_list`, `flow_run`, `atom://<id>`
  resources + LV subscriptions, and `avioos mcp` stdio bridge, `contract/the-mcp-server.md`),
  the release trains (RT1 to RT12, `contract/the-release-trains.md`: tiered CI
  behind `ci`, merge-queue full checks on since 2026-12-17, nightly `dev` builds, cadence-checked beta/stable trains,
  and `CHANGELOG.md`), and The Owner (OW1 to OW16, `contract/the-owner.md`, store format 9,
  seed revision 13: socket-only first-run and recovery welcome links, `Door` and `Command` shell views,
  passkey-first setup and sign-in, `avioos setup` and `avioos recover`, durable `atom.recovery` notices,
  browser-approved `avioos login` and `avioos key create|list|revoke`, and `You › Who you are › Ways to sign in`) are built.
  Next chapters are ordered into two initial tracks: chapter 1, Agents (`contract/the-agents.md`,
  AG1 to AG17, built — Parts 1a, 1b, 2a, 2b, 3a, 3b, 3c, 4a, and 4b: agents and their keys over the API and browser-approved
  `avioos agent create`, `avioos agent connect`, `avioos mcp --agent`, AG6's approval and CLI warnings,
  AG17's rates of 120/min per agent and 240/min per owner's agents across every door — atomic in
  PostgreSQL's `agent_rate` table and in-process on SQLite — Part 2a's server-side held calls on every
  door for AG7 to AG10 with agent reads, owner session-only single/batch answers, `refuse-waiting`,
  staleness checks, two-phase flow starts, and DI14 zero-timer-at-idle expiry/lost sweeping, Part 2b's
  AG14 Waiting integration in `/me/asks`, `/me/asks/:id`, `watch: { asks: true }`, and the shell's Waiting
  and Home views, Part 3a's store format 11 + AG13 server backend: 30-day `agent_trail` with 10,000-change /
  256 MiB cap (`409 agent.trail_full`), exact R12 put-back (`409 atom.changed`), approximate daily `agent_reads`
  with DI14 zero timers at idle, session-only `GET /api/v1/activity/agents` and `/:id` with strict owner-vs-admin
  W3 redaction, `can_see_agents`, `key_name` single-proof creation, and `watch: { activity: true }`, Part 3b's
  lazy view CSS (`ensureCss`) keeping Home under `SH4`'s 150 KiB ceiling, Part 3c's shell `You › Who works for you`
  (create walkthrough, narrow/widen edit, 7-day Extend, one-time key reveal & 8-trigger synchronous wipe +
  MCP host settings copy without key, Stop/Start/Remove), `Activity › Agents` (changes + owner Put back, quiet
  approximate reads, requests, W3/admin redaction, live updates), and global **Stop all agents** from `You › Who works for you`
  and `⌘K`, and Part 4a's AG15 macOS notification helper (`Contents/Helpers/avioos-notify.app`, fixed
  `"avioos"` / `"N requests are waiting"` words with zero names, profile-slug-only click-to-open
  `<origin>/waiting` without a LaunchAgent, local SQLite owner-only controller with 10 s rate cap,
  immediate lower/clear, `Settings › Notifications` switch, and contextual `Waiting` prompt), and Part 4b's
  default-on helper bundling with inside-out signing, zero-entitlement verification, and outer-only stapling
  in `.github/workflows/{release,dev-release}.yml`; store format 11, seed revision 14), and chapter 2, Cloud
  (`contract/the-cloud.md`, CL1 to CL16, built — async `Kernel` on SQLite and PostgreSQL 16+
  via `Bun.SQL`, `R13` no-NUL, `ST8` `avioos export`/`import` + POSIX/object `--archives`, coordinated startup
  upgrades with `AVIOOS_UPGRADE_COPY`, shared archive storage over POSIX/S3/workload-identity HTTPS with
  20-minute grace GC, sealed multi-replica `ephemeral` state, cluster `process_state` Activity view,
  isolated `avioos runner` flow service with mutual WebSocket auth, SHA-256 bundle push, and
  Atom-server-only `legToken` Vault secret callbacks, `/health/live` & `/health/ready` probes with
  `SIGTERM` drain, <= 20 s WebSocket/SSE/runner heartbeats, `AVIOOS_FRONT` CIDRs + direct-peer
  `A39`/`OW3` loopback, split secret vs settings mount permissions, `Dockerfile` `ENTRYPOINT`/`CMD`
  split, and 3-replica local rehearsal under `scripts/cluster/`), followed by Backup, Peers,
  Packages, Services and the first adapter.

queries:
  # Questions
  - "Is Asks built yet?"
  - "Is Activity built yet?"
  - "Is Focus built yet?"
  - "Is the MCP server built yet?"
  - "Can a flow ask a person for approval yet?"
  - "Can a flow in Atom read a secret yet?"
  - "Are seed upgrades built yet?"
  - "Can I sign in to Atom with a passkey yet?"
  - "Can I sign in to Atom with Google yet?"
  - "Has Atom been tried against a real OpenID provider?"
  - "Can a web app on another origin use Atom yet?"
  - "Can a program use Atom yet?"
  - "What exists of Atom today?"
  - "Can I install Atom?"
  - "Is there a server in the Atom repo?"
  - "Can I sign in to Atom yet?"
  - "What is built next in Atom?"
  - "What are the next chapters of avioos?"
  - "Do AI agents get their own identity in Atom?"
  - "Can an agent's action wait for my approval?"
  - "Is there a backup of avioos?"
  - "Can I install a package in avioos?"
  - "Does avioos talk to Home Assistant?"
  - "Can Atom run a flow on a schedule yet?"
  - "Is step 5 of Atom done?"
  - "Can a flow run when an atom changes?"
  - "Is a trigger by a change built?"
  - "Has step 6 of Atom begun?"
  - "Does Atom keep a record of what changed yet?"
  - "Is the record of changes built?"
  - "Can a run of a flow wait for a signal yet?"
  - "Is a run that waits built?"
  - "Where is Atom going?"
  - "Will Atoms talk to each other?"
  - "Is Atom decentralized?"
  - "Is step 6 of Atom done?"
  - "Is step 2 of Atom done?"
  - "Can I publish a version to Atom yet?"
  - "Is the registry of Atom built?"
  - "Is step 4 of Atom done?"
  - "Does the Flownet CLI publish into Atom?"
  - "Can I host a website on Atom yet?"
  - "Can Atom run a flow yet?"
  - "Has step 5 of Atom begun?"
  - "Can Atom serve a page at an address yet?"
  - "Does Atom check atoms against their types yet?"
  - "Is step 3 of Atom done?"
  - "Is the API and sign-in of Atom finished?"
  - "Can I change the settings of sign-in yet?"
  - "In what order is Atom built?"
  - "When does Atom run on PostgreSQL?"
  - "Can Atom run on Kubernetes with multiple replicas?"
  - "Is Cloud chapter 2 designed?"
  - "Is Agents chapter 1 designed?"
  - "Is Agents chapter 1 built?"
  - "Is there a release of Atom?"
  - "Are release trains built yet?"
  - "Is One tree and Files built yet?"
  - "Does Atom have atom.file or built-in Markdown apps yet?"

  # Noun/keyword phrases
  - "Atom status"
  - "Atom roadmap"
  - "phases of Atom"
  - "kernel, API, types, registry, gateway, orchestration, interface"

  # Imperative/task forms
  - "See what is done and what is not in Atom"
  - "Find out which part of Atom to work on next"

  # Symptoms
  - "Every atom answers 404 over HTTP"
  - "Can I read atoms over HTTP yet?"
  - "Can I create atoms over HTTP?"
  - "Can I change atoms over HTTP yet?"
  - "I cannot start Atom"
---

# Where is Atom today?

| | Today |
| --- | --- |
| The contract: record, hierarchy, permissions, snapshot, types, the record of changes, as rules with tests | exists: 69 rules; the 29 taken from the old Atom pass against it |
| The seed: the atoms every Atom starts with (`seed/system.yaml`) | exists: taken from the old Atom, with what step 2 rests on (the folders and settings of signing in), step 4 (the root of the registry, its types, `role/publisher`, the folders of uploads and archives), step 5 (the root of the gateway, its types, `address.open`, `role/visitor`, `flow.run`, the root `triggers`, the secret folder `firings`, and trigger types), step 6 (`changes.read`, the secret folder `runs`, and run types), and step 7 (`app.grant`, `app.choice`, `app.consent`, `atom.user.frame`, `run.entry`, `run.roles`, the secret folder `vault` under `system`, the types `vault`, `vault.secret`, `vault.version`, `run.secrets`, `run.secret`, `vault.read`, and `vault.write`, and the kept folder `recoveries` under `system` with `type/atom.recovery` in revision 13, OW9), and without the old layouts of the registry and of the gateway |
| The oracle: the old Atom, to ask what it did | exists |
| The kernel: atoms, hierarchy, move, the seed, permissions, on a store in the process (`src/kernel/`) | exists; all 69 rules pass on it, on macOS and on Linux, and the targets are met with a million atoms (`how-is-the-kernel-made.md`) |
| The server: start settings, the key of the installation, where it listens and whom it answers, `/health` (`src/server/`) | exists: A37, A40, A41, A45, A47, A52, W5, W13, W19 and W22 pass on it, and A42 and A43 as far as the server alone goes (the rest in the rows of sign-in below), on macOS and on Linux (`how-do-i-start-atom.md`) |
| The requests about atoms: an atom, its children, the roots, a subtree, `can`; create, update, move, remove (`src/server/atoms.ts`, `changes.ts`) | exist, asked by the user of a token or of a session, or by the guest (`contract/the-api.md`) |
| Sign-in: setting up, passwords, sessions, signing out, forged requests, a browser's mark against a name held out, seeing and ending what is yours (`src/server/signin/`, `yours/`) | exists (`contract/who-is-asking.md`) |
| Tokens for programs: made with proof, seen, ended, and limited to the permissions and atoms they name (`src/server/store/`, `asker.ts`, `yours/`) | exists (`contract/who-is-asking.md`, A31 to A34, A54) |
| Sign-in: the second step, an authenticator app and recovery codes (`src/server/steps.ts`, `signin/`, `yours/`) | exists (`contract/who-is-asking.md`, A21, A22; an administrator who lost it is let back in from this machine, A55) |
| Sign-in: passkeys, ES256, EdDSA and RS256, without a name and without a password (`src/server/passkeys.ts`, `cbor.ts`, `signin/`, `yours/`) | exists (`contract/who-is-asking.md`, A18 to A20) |
| Sign-in: OpenID providers, by the authorization-code flow with PKCE, looked after by the administrators, linked from a session, letting in nobody new, anyone, or named domains (`src/server/oidc.ts`, `signin/provider.ts`, `store/providers.ts`, `yours/`) | exists (`contract/who-is-asking.md`, A23 to A26); tried against a provider made in the tests, and against Google on 2026-12-10: a user of a named domain came in new, to an Atom on `http://localhost`; proof by a provider (`prompt=login`, `max_age=0`, `auth_time`) only against the provider in the tests |
| Sign-in: the settings (which ways are on, sessions, tries), a user's last way kept, and proof of who asks by a passkey or a provider in place of a password (`src/server/yours/settings.ts`, `kept.ts`, `proof.ts`, `signin/proof.ts`) | exists (`contract/who-is-asking.md`, A7, A15, A27, A38, A44) |
| Types: what a type makes its atoms keep: fields, references, where they lie, how many (`src/server/types/`, and the kernel's reads in `src/kernel/`) | exists (`contract/the-types.md`, T1 to T15) |
| The registry: scopes, publishing a version whole and once, reading by a number or a range, taking back and withdrawing (`src/server/registry/`) | exists (`contract/the-registry.md`, G1 to G15, G22, G23) |
| The registry: the files of a version, one archive by its digest, sent before it, read as it comes, kept beside the store, read back as it was sent (`src/server/registry/upload.ts`, `download.ts`, `files/`) | exists (`contract/the-registry.md`, G16 to G21) |
| The registry, tried: the Flownet CLI 1.37.0 (`type: atom`) publishing a flow project and a node project into a local Atom, each read back | done on 2026-12-12 (`contract/the-registry.md`, "Tried with the Flownet CLI") |
| The gateway, its atoms: the root and its types in the seed; hosts and addresses as the requests about atoms leave them; the names the start settings let; what an address serves, read and refused by its field; files only of an entry the writer may get (`src/server/gateway/`) | exists (`contract/the-gateway.md`, GW1, GW2, GW5, GW6, GW8, GW16, and what GW9, GW10 and GW13 ask of a write) |
| The gateway, answering: a request under a host is the gateway's, asked by its token or the guest; the deepest address that serves and may be opened; redirects (`src/server/gateway/answers.ts`, `walk.ts`, `redirect.ts`) | exists (GW3, GW4, GW7, GW13, GW15 as far as a redirect) |
| The gateway, the files of a version: which archive an address gives now, a file read out of it where it lies, its type, `ETag` and ranges; what is unpacked, and its limit; `served` (`src/server/gateway/files.ts`, `sent.ts`, `media.ts`, `unpacked.ts`, `served.ts`) | exists (GW9 at a request, GW10 to GW12, GW14, GW15) |
| Running a flow at an address, what may run: the request that lets a version run with proof and looks at its file, the mark beside the version, the address an administrator writes, which version it runs now, `served` (`src/server/flows/`, `src/server/gateway/flow.ts`, `src/server/registry/runs.ts`; the permission `flow.run` in the seed) | exists (F1 to F4, and what F13 says of `served`) |
| Running a flow at an address, the process and a run: one file of a version in a process of its own, started with `bun` and none of Atom's environment and ended whole; a request as a run, where it may come from, what it is answered, its time and its bounds; the two settings (`src/server/flows/`: `caller.mjs`, `process.ts`, `pool.ts`, `request.ts`, `origin.ts`, `answer.ts`) | exists (F5 to F14); tried on this machine with a packed archive and `curl` on 2026-12-13: the first request, which starts the process, took 7 ms, the next half a millisecond |
| Triggers: a flow run by a time, every so many seconds, once whichever Atom on the store sees it; written by an administrator; the last firing kept and asked (`src/server/triggers/`; the root `triggers`, the folder `firings` and three types in the seed) | exists (TR1 to TR14); tried by hand on this machine on 2026-12-13, with the commands of "Trying a trigger" in `how-do-i-start-atom.md`: a trigger written at 06:47:47 for every minute fired at 06:48:00.175 and its run took 28 ms |
| The gateway, tried: the Flownet CLI 1.38.1 publishing four flow projects into a local Atom, their pages opened by name in Chrome under hosts of the gateway | done on 2026-12-13, from the CLI's side (`contract/the-gateway.md`, "Tried with the Flownet CLI") |
| Running a flow, tried: the Flownet CLI 1.39.0 publishing four projects with the one file it builds for Atom, let run and asked at their addresses, one from its own page in Chrome | done on 2026-12-13, from the CLI's side (`contract/the-flows-atom-runs.md`, "Tried with the Flownet CLI") |
| Triggers, tried: the Flownet CLI 1.40.0 publishing a flow project whose flow writes down what it was run with, five triggers for every minute, and what `firing` said of each | done on 2026-12-13, from the CLI's side (`contract/the-triggers.md`, "Tried with the Flownet CLI") |
| Atom built as one program: `bun run build` makes one file, `avioos`, that starts in any folder with no Bun installed; `avioos serve` runs Atom with the seed and shell inside it, and starts flow processes as itself | exists (`contract/the-shell-and-its-apps.md`, SH21; `contract/the-distribution.md`, DI1; `src/server/one-program.test.ts`); tried on 2026-12-13 with Bun 1.4.5: about 90 MB on macOS, started, the seed loaded, a flow run in its process |
| The record of changes: one change for each operation that makes, changes, moves or removes an atom, numbered by the store, with who asked, the last hundred thousand kept, read by the administrators; format 3 of the store (`src/kernel/`, `src/server/record/`; the permission `changes.read` in the seed) | exists (`contract/the-record-of-changes.md`, C1 to C9); tried by hand on this machine on 2026-12-13, with the commands of "Trying the record of changes" in `how-do-i-start-atom.md` |
| A trigger by a change: a flow run when atoms of a place change, given the changes, each once, a hundred at a time and one run at a time, and told when it may have missed some | exists (`contract/the-triggers-by-a-change.md`, TR15 to TR24; `src/server/triggers/follow.ts`); tried by hand on this machine on 2026-12-13, with the commands of "Trying a trigger by a change" in `how-do-i-start-atom.md`: a trigger written at 14:46:27.842 on what is published under an entry fired at 14:46:28.857 for two versions made in between, in one run of 10 ms |
| A run of a flow that waits, for a message or a time, kept as an atom between its legs, and goes on after a restart in whichever Atom is there: `context.run` and `context.wait` for every flow, `POST /api/v1/runs/<id>/message`, `GET /api/v1/runs/<id>` | exists (`contract/the-runs-that-wait.md`, RN1 to RN19; `src/server/runs/`); tried by hand on this machine on 2026-12-13: a run that waited was stopped with its Atom, and went on with the message that came after the restart |
| The shell and its apps: Atom's own page at its origin (signing in, Home, Atoms and the inspector, a folder made and an atom renamed, moved and deleted in sheets, Sites and each host's addresses, ⌘K search, on Preact, a stack on a phone and columns wider, with URL addresses; on a wide screen a frame the window's height, each pane scrolling on its own, a side bar that becomes a rail, the way read from the leading edge, UX20 to UX22), and Flownet apps that open atoms of their types, each in a frame of no origin with a token for one place, on the user's consent | exists (`contract/the-shell-and-its-apps.md`, SH1 to SH20; `contract/the-shell-screens.md`, SC1 to SC13; `src/server/apps/`, `src/shell/`, TypeScript and JSX built by Bun's bundler); tried in a browser with no window on 2026-12-13, from its code and as one program: an app opened on a folder read it with its token |
| Live updates: one WebSocket (`GET /api/v1/watch`) with opaque sealed cursors, strict Origin + guard checks, `X-Atom-Passive: 1`, independent store follower, cost bounds, and the shell's quiet in-place updates, reconnect catch-up, and hidden-tab pause | exists (`contract/the-live-updates.md`, LV1 to LV10; `src/server/watch/`, `src/shell/live.ts`, `src/shell/live-transport.ts`, `src/shell/watch-budget.ts`, `src/shell/live-sync.ts`, `src/server/watch.test.ts`, `src/server/one-program.test.ts`, `src/server/shell-live.test.ts`, `src/server/shell-live-lazy.test.ts`) |
| What waits for a person (Asks): `context.wait({ ..., ask })` with MCP elicitation flat forms, private `run.roles` via `PUT .../runs`, decoupled multi-Atom `runs.sync()`, session-only `GET /api/v1/me/asks`, `GET /api/v1/me/asks/<id>`, `POST /api/v1/runs/<id>/answer` (`422 ask.invalid`, `{ name, data?, by, asked: true }`), target-filtered `watch: { asks: true }`, and the shell's Waiting place (`/waiting`, `/waiting/<id>`), count badge, ⌘K entry, MCP forms, and conditional Home `"Waiting for you"` section | exists (`contract/the-asks.md`, AS1 to AS14; `src/server/runs/asks.ts`, `roles.ts`, `ask-schema.ts`, `src/server/watch/asks-watch.ts`, `src/shell/asks.ts`, `src/shell/views/waiting.tsx`, `src/server/asks.test.ts`, `src/server/shell-asks.test.ts`) |
| Activity: doc-free bucketed runs list (`GET /api/v1/activity/runs`) and O(1) detail (`/runs/<id>`, address runs admin-only, trigger runs for `triggers` viewers), administrator-only cooperative cancellation (`POST /api/v1/runs/<id>/cancel`, `409 run.over`), batched trigger firing summaries (`GET /api/v1/activity/triggers*`), read-only local flow processes (`GET /api/v1/activity/processes`, admin `system.get`), throttled session-only `watch: { activity: true }`, and Activity as the fifth wide-screen place (`Home · Waiting · Atoms · Sites · Activity`; on phones `TabBar` holds `Home · Waiting · Atoms · Sites · You` with Activity reached from Home's `"All activity"` and Phone You, `SegmentedControl` for Runs/Triggers/Agents/Processes, Filter & Cancel sheets, and scoped passive live updates) | exists (`contract/the-activity.md`, AC1 to AC12; `src/server/activity/`, `src/server/watch/activity-watch.ts`, `src/server/flows/pool.ts`, `src/server/runs/open.ts`, `memory.ts`, `src/shell/views/activity.tsx`, `activity-data.ts`, `activity-words.ts`, `ui/segmented.tsx`, `ui/empty-view.tsx`, `src/server/activity.test.ts`, `src/server/shell-activity.test.ts`, `src/server/one-program.test.ts`) |
| The vault: sealed secrets under `vault` (AES-256-GCM with `HMAC-SHA-256(key, "atom vault\n")` and per-secret/version AAD), 10-version rotation (`409 vault.full`, `409 vault.bound`), admin + proof & unbound `vault.read`/`vault.write` token routes (`GET /api/v1/vault`, `PUT /api/v1/vault/:name`, `DELETE /api/v1/vault/:name`, `DELETE /api/v1/vault/:name/versions/:n`), deliberate session-only secret reveal (`POST /api/v1/vault/:name/versions/:n/reveal`, VT14 to VT17: fresh A27 proof, per-user 10/min `RevealRate` with one-shot `reserve`/`commit`/`release` -> `429 vault.too_many`, fail-closed atomic `revealed_at`/`revealed_by`/`reveal_count` audit + metadata-only `log.info`, `410 vault.gone` on unopenable version, and auto-hiding `"Show"`/`"Copy"` shell sheets), private bindings under `runs/<entry>/secrets:<version>` via `PUT .../runs` `secrets`, `context.secret(name)` over IPC with per-version process isolation, throttled last-read recording (`tryTransaction`), out-of-process leak guard (4 forms, ≥ 8 chars), A45 key replacement, store format 7, and the shell's Vault under System (`/vault`, `/vault/<name>`, masked multiline value field, rotation/delete/reveal sheets with A27 proof) plus registry version `Flow runs` & MK13-isolated `secretsSaid` binding sheets | exists (`contract/the-vault.md`, VT1 to VT17; `src/server/vault/`, `src/server/flows/pool.ts`, `caller.mjs`, `let.ts`, `src/kernel/store.ts`, `src/shell/vault-data.ts`, `src/shell/views/vault.tsx`, `src/shell/views/vault-sheets.tsx`, `version-runs.tsx`, `proof-fields.tsx`, `src/server/vault.test.ts`, `src/server/shell-vault.test.ts`) |
| Search made excellent, its first part: optional Latin/Greek/Cyrillic accent stripping for names (one-way per whole `q`), own directory first per tier, `search: true` paths on types (`string`/`list` without `ref`, T10), kernel-maintained contentless FTS5 word index (`unicode61 remove_diacritics 0 categories 'L* N* Co M*'`, `prefix='3'`, `contentless_delete=1`, no BM25), caller-safe local 5-band text ranking and Markdown heading passages (`SR16`, capped at 100 docs / 2 MiB shared across `first_in`), bounded chunked post-commit & startup sweeps (`type_search`), one-edit Damerau-Levenshtein near tier via `name_del` (single-word and 2..8-word queries with one edited word), `POST /api/v1/search` `in` / `found` / UTF-16 `matched` / section-following heading-free `passage` / optional `heading` and HTTP-only `heading_matched` and `429 search.too_many` (10/s per principal per Atom), `first_in` (`SR13`), place-scoped search (`SR14`), strict `under` / `type` / `updated_since` filters (`SR15`), English word-form matching (`SR17`, query-time Porter2), name separator normalization and fifth `words` name tier (`SR1`), English function-word reduction and ignoring words beyond eight (`SR7`), store format 8, and ⌘K MK13-isolated `Mark` highlights, optional Markdown headings, passages and screen-reader reasons | exists (`contract/the-search.md`, SR1 to SR17; `src/kernel/fold.ts`, `text.ts`, `english.ts`, `search-rank.ts`, `search/*.ts`, `store.ts`, `kernel.ts`, `postgres.ts`, `src/server/types/`, `src/server/search/`, `src/shell/ui/components.tsx`, `src/shell/ui/row.tsx`, `tokens.css`, `src/shell/views/find.tsx`, `src/kernel/fold.test.ts`, `find.test.ts`, `text.test.ts`, `english.test.ts`, `store.test.ts`, `src/server/search.test.ts`, `shell-find.test.ts`, `shell-design.test.ts`) |
| The seed's upgrades: versioned `seed/system.yaml` (`revision: 17`, `since`/`changed`, type `dependsOn`), `seed/widenings.yaml`, `src/server/fixtures/seed-revision.json`, `seed_revision` in the store table with `SU3` inference for older stores, one-transaction forward upgrade after key check (`SU4`–`SU7`), and `SU8` seed-change validation test | exists (`contract/the-seed-upgrades.md`, SU1 to SU9; `src/server/seed/upgrade.ts`, `check.ts`, `src/server/seed-upgrades.test.ts`) |
| Distribution — Part 1 (the program and its profiles): one program `avioos` (`avioos serve`, profiles, services, API commands, exit codes and `--json`), `AVIOOS_` settings and `avioos-*` cookies with old `ATOM_` start settings refused, local profiles with separate keychain / XDG keys, remote HTTPS / `unix:` profiles with redirect refusal, Unix socket transport (`AVIOOS_SOCKET`), launchd and systemd user services, daily rotated logs (`AVIOOS_LOGS`), and `login` / `token` / `ls` / `get` / `search` / `vault set` | exists (`contract/the-distribution.md`, DI1 to DI5, DI8; `src/cli/`, `src/server/keychain.ts`, `src/server/logs.ts`, `src/cli/cli.test.ts`) |
| Distribution — Part 2 (releases, installer, Homebrew, container): Ed25519 `release.json` + `fresh.json` signing/verification, offline key rotation, channel isolation (`stable`/`beta` vs `dev`), bounded HTTPS downloads, `install.sh` (one-function `main()`, SHA-256 verification, Rosetta & musl detection), Homebrew formula (`fnetai/tap/avioos`), distroless `nonroot` `Dockerfile`, and tag/dev/freshness GitHub Actions workflows | exists (`contract/the-distribution.md`, DI6, DI7, DI11, DI12; `src/cli/keys.ts`, `src/cli/release.ts`, `src/cli/release.test.ts`, `scripts/release/`, `install.sh`, `packaging/homebrew/avioos.rb`, `Dockerfile`, `.github/workflows/{release,dev-release,refresh-freshness}.yml`; tested with ephemeral keys, awaiting real signing keys & Developer ID setup) |
| Distribution — Part 3 (updates, rollback, uninstall, idle bound): daily installation-wide update check (`User-Agent: avioos`, shared `0600` cache re-verified on every read, `avioos updates on\|off`, `avioos feed`), `GET`/`POST /api/v1/system/update` (admin + proof + deployment guards `update.homebrew`/`update.managed`/`update.remote`/`update.reinstall`), `Settings › Updates` and admin-only sidebar update dot, one-step atomic `avioos update` & `avioos rollback [--store]`, clean symlink-safe `avioos uninstall [--remove-data]`, and event-driven idle looks (`F6`, `RN16`, `TR`, `TR15`) with measured idle CPU/child-process bound (`scripts/check-idle.ts`) | exists (`contract/the-distribution.md`, DI9, DI10, DI13, DI14; `src/cli/{updates,update,uninstall}.ts`, `src/cli/update.test.ts`, `src/server/updates.ts`, `src/server/updates.test.ts`, `src/shell/update-data.tsx`, `scripts/check-idle.ts`) |
| Distribution — Part 4 (macOS app bundle & background identity): minimal `avioos.app` bundle (`packaging/macos/{Info.plist.in,avioos.icon,Assets.car,avioos.icns}`, `scripts/release/build-macos-bundle.ts`), macOS `.zip` signing/notarization/stapling/attestation in `release.yml` & `dev-release.yml`, strict in-process ZIP extractor (`src/cli/zip.ts`), designated `/usr/bin/codesign -R` & JXA `renamex_np` atomic bundle update/idempotent rollback + cross-process `update.lock` (`src/cli/bundle.ts`), `AssociatedBundleIdentifiers` launchd attribution, `409 update.reinstall` pre-proof refusal on unbundled macOS binaries, macOS `install.sh` & Homebrew Formula `.zip` support, symlink-safe bundle uninstall, and strictly gated Finder/Spotlight LaunchServices UX | exists (`contract/the-distribution.md`, DI15; `packaging/macos/`, `scripts/release/build-macos-bundle.ts`, `src/cli/{bundle,zip,testing-zip}.ts`, `src/cli/bundle.test.ts`, `install.sh`, `packaging/homebrew/avioos.rb`; macOS 26 Liquid Glass `avioos.icon` + `Assets.car` checked in with `avioos.icns` fallback) |
| The MCP server: MCP `2025-11-25` Streamable HTTP at `/mcp` (origin + Unix socket) and `avioos mcp [--profile]` stdio bridge, bearer keys only, a person's own token or an agent's key (`A33`, `AG5`), pre-auth `Origin` validation, read tools (`atom_search`, `atom_get`, `atom_backlinks`, `atom_related`, `atom_list_roots`, `atom_list_children`), write tools (`atom_create`, `atom_update`, `atom_move`, `atom_delete`), gateway flow tools (`flow_list`, `flow_run`), `atom://<id>` resources + `LV` subscriptions (`watch/match.ts` `scope.atoms`/`getOnly`/`selfOnly`/`settings/sign-in`), hard bans on Vault/`settings/sign-in`/secret folders/protected subtrees/control-plane types/cross-governance moves (`MC8`), prompt-injection framing + zero-dep `plainShown`/Unicode-Tag escaping (`MC9`), and `429 mcp.too_many` rate/size/session bounds (`MC10`) | exists (`contract/the-mcp-server.md`, MC1–MC12; `src/server/mcp/`, `src/cli/mcp.ts`, `src/shared/{mcp,shown,words}.ts`, `src/server/mcp.test.ts`, `src/cli/mcp.test.ts`) |
| The owner: socket-only first-run and recovery welcome links (`POST /api/v1/welcome*`), `avioos start`/`open`/`setup`/`recover`/`login`/`key create\|list\|revoke` (macOS `/usr/bin/osascript` over stdin, never argv; Linux TTY print), passkey-first setup and sign-in, `Door` and `Command` shell views (`/welcome`, `/approve`), durable `atom.recovery` notices under `system/recoveries` (store format 9, seed revision 13) with 60-second recovery removals and "This wasn't me", browser-approved keys with OW14 off-socket permission caps, and `You › Who you are › Ways to sign in` | exists (`contract/the-owner.md`, OW1 to OW16; `src/server/signin/{welcome,approvals}.ts`, `src/server/yours/recoveries.ts`, `src/cli/{owner,words}.ts`, `src/shell/{door-token,webauthn,words}.ts`, `src/shell/ui/door.tsx`, `src/shell/views/{welcome,approve,sign-in,home,you}.tsx`, `src/server/{welcome,approvals,shell-welcome,shell-words}.test.ts`, `src/cli/{owner,words}.test.ts`) |
| Agents (chapter 1): an AI agent as someone of its own under one owner, never an administrator, held to MC8 on every door; hold rules and held calls allowed by the owner in a session (fresh proof for a delete) and refused if anything changed; stopping for good, one switch for all; `by`, `for` and `allowed_by` in the record; Activity › Agents; Waiting in Atom's own words; a notification on the Mac | exists (`contract/the-agents.md`, AG1 to AG17, Parts 1a–4b built: The interface, store format 11, seed revision 14 with `system/agents` and `system/held`, agents and their keys over the API, CLI, and shell `You › Who works for you` + `Activity › Agents`, browser-approved `avioos agent create`, `avioos agent connect`, `avioos mcp --agent`, AG6's words on `/approve` and CLI account-boundary warnings, AG3 the asker carries the agent and MC8 on the API and `/mcp`, AG7 to AG10 editable hold rules and server-side held calls on every door with agent reads, owner session-only single/10-delete batch answers and `refuse-waiting`, staleness checks, two-phase flow starts, and DI14 zero-timer-at-idle sweeping, AG11 stopping and global **Stop all agents** in `You › Who works for you` & `⌘K`, AG12 the record and no authority from an agent's write, AG13 store format 11 `agent_trail` + approximate `agent_reads` (`DI14`), exact R12 put-back (`409 atom.changed`), `409 agent.trail_full`, session-only `GET /api/v1/activity/agents*` with strict owner-vs-admin W3 redaction, `can_see_agents`, `key_name` single-proof creation, `watch: { activity: true }`, lazy view CSS (`ensureCss`), one-time key reveal & 8-trigger synchronous wipe + MCP host settings copy without key, and full shell `You › Who works for you` & `Activity › Agents`, AG14 Waiting & Home shell integration, AG15 default-on nested macOS `avioos-notify.app` helper with inside-out Developer ID/ad-hoc signing & zero-entitlement verification in `release.yml`/`dev-release.yml`, fixed wording, profile-slug-only click-to-open `/waiting`, local SQLite owner-only server controller with 10 s rate cap & immediate lower/clear, `Settings › Notifications` switch, and contextual `Waiting` prompt, and AG17's rates across every door; `src/server/agents/`, `src/server/notifications/`, `src/server/activity/agents.ts`, `packaging/macos/notify/`, `src/shell/views/{you,waiting,agent-detail,agent-sheets,activity-agents,stop-all-agents}.tsx`, `src/shell/{agents-data,agent-words,waiting-words}.ts`, `.github/workflows/{release,dev-release}.yml`, `src/server/{agents,agent-rate,agent-activity,approvals,held-calls,held-asks,notifications,shell-asks,shell-agents,shell-words,cluster}.test.ts`, `src/cli/{agent,bundle}.test.ts`, `scripts/ci/workflows.test.ts`) |
| The cloud (chapter 2): async kernel shared by SQLite and PostgreSQL 16+ (`Bun.SQL`, `ST9`, `COLLATE "C"` UTF-8, kernel-computed exact trigrams + bounded `array_to_tsvector`), `ST8` streaming NDJSON export/import + archive transfer, shared storage (shared POSIX volume, `Bun.S3Client`, or workload-identity HTTPS with no long-lived key required), coordinated multi-replica upgrades (`AVIOOS_UPGRADE_COPY`), sealed multi-replica ephemeral state (`src/server/signin/gate.ts`, `MC2`), cluster-wide Activity processes, isolated `avioos runner` flow workload (`F5`, `A37`, Atom-server-only signed `legToken`), `/health/live` & `/health/ready` with `SIGTERM` drain, <= 20 s stream heartbeats, `AVIOOS_FRONT` CIDRs + direct-peer `A39`/`OW3` loopback, and read-only mounted secret file permissions | exists (`contract/the-cloud.md`, CL1–CL16, Parts 1–4 built; `src/kernel/{postgres,pg-url,operational}.ts`, `src/server/{ephemeral,network,activity/process-state,registry/files/object}.ts`, `src/server/runner/{protocol,settings,server,client}.ts`, `src/cli/{export,runner}.ts`, `scripts/test-cluster.ts`, `scripts/cluster/{front.ts,rehearsal.test.ts,README.md}`, `src/kernel/postgres.test.ts`, `src/server/{cluster,files-object,probes,runner,serve,settings,watch}.test.ts`, `src/cli/{export,release}.test.ts`) |
| One tree and Files (`#193`, `#195`, `#297`): inspector Info vs Content (`FL1`), hidden system roots with per-user `⌘⇧.` / `user.prefs` toggle plus `atoms_view` and `atoms_order` (`FL2`), session-only locked listings for `system/vault`, `system/agents`, and `system/held` opening their apps (`FL3`, `FL4`), `atom.file` + `markdown`/`text`/`json`/`yaml` types with byte-exact UTF-8 text, bounded `Bun.YAML` frontmatter/schema parsing, and `W3`/`W14`-safe search indexing (`FL5`–`FL10`, store formats 12–13), MCP file tools (`FL11`, `FL12`), consolidated read-first built-in `@avioos/editor` with per-user/per-app Drafts HTTP API and Format 15 `base` conflict detection (`FL13`–`FL16`), the four desktop/tablet Atoms views (Explorer default, Columns, List, Tiles), Open reading surface, and `PhoneRead` backed by `?fields=light`, fixed-height virtualization, and live reading reloads (`UX1`–`UX23`), Part 5b unified Atoms actions menu (right click, touch long press, row `"…"`), `+ New` (`New file` with shared `inferFileType` opening in Edit with caret focused, `New folder`), floating multi-select bar & batch move, platform shortcuts (`F2`, `⌘⌫` / `Delete` with 500 ms guard), Move to Bin (`?bin=required`) + Undo toast + permanent-delete fallback, and `/atoms/bin` (`MK1`–`MK13`), plus Part 6a You & Settings shared List-Detail (`/you/<entry>`, `/settings/<entry>`, sidebar `Settings` with admin-only update dot, privacy-preserving browser session labels, bounded `GET /api/v1/me/shares`, live `/api/v1/me` `admin` flag, and `DI9` non-admin running version), and Part 6b Home (`GET /api/v1/me/home` in one reading tx with zero user-atom `doc` reads, SQLite/PostgreSQL `listOwnerAgentTrailSince` using `agent_trail_ix_owner_at`, Review/Don't Allow for agent held calls with `binLimits` enforcement, Carry on fed by real session openings per `SH22` with draft-wins opening in Edit at end, While you were away grouped summaries, lazy First day welcome, pointer-down refresh deferral, stale-build safe reload prompt `SH22`, Apps in `/settings/apps`, Storage `Carry on`, and phone `TabBar` `Home · Waiting · Atoms · Sites · You`), and shared Markdown **Properties** (`FL19`, `show_properties` persisted per user in `user.prefs`, Info file sizes and metadata under `More`) | built (`FL1`–`FL16`, `FL19`, `MK1`–`MK13`, `DI9`, `UX12`, `AG14`, `SH22`, seed revision 17, store format 15: `apps/editor`, `apps/editor/properties.ts`, `src/shared/file-type.ts`, `src/server/drafts.ts`, `src/server/apps/{builtin,builtin-macro,builtin-pack,marks,mark,list,open,opened}.ts`, `src/server/yours/{prefs,shares,sessions,tokens,home}.ts`, `src/server/agents/held-answer.ts`, `src/server/signin/{session-label,who}.ts`, `src/server/updates.ts`, `src/server/protected.ts`, `src/server/files/{prepare,yaml,schema,refusal}.ts`, `src/server/mcp/files.ts`, `src/kernel/{kernel,postgres,text}.ts`, `src/shell/{atoms-store,atoms-actions,bytes,prefs,protected,kinds,wording,opening,frame-host,held-answer,held-title,held-copy,stale-build}.ts`, `src/shell/ui/{virtual-list,action-menu,undo-toast,selection-bar,split,list-detail}.tsx`, `src/shell/views/{inspector,inspector-properties,atoms,atoms-chrome,atoms-content,atoms-explorer,atoms-columns,atoms-list,atoms-tiles,atoms-phone,atoms-menu,atoms-selection-bar,atoms-bin,find,you,settings,shell,changes,app-view,home,home-first,home-waiting,home-away,home-sheets,new-file-sheet}.tsx`, `src/server/{prefs,protected,files-type,mcp-files,builtin-apps,drafts,opened,part6a-server,part6b-home,shell-markdown,shell-editor,shell-properties,shell-properties-switch,shell-properties-e2e,shell-atoms-views,shell-atoms-actions,shell-you-settings,shell-home,shell-proof-fixes}.test.ts`, `src/kernel/surface-usage.test.ts`; `FL17` wiki-links: see `contract/the-meaning-and-relations.md`) |
| The shell for people, second epic (`#309`): one set of shared parts and answers, panes one can resize, Focus on a folder, a note's properties above its text, one title bar and one main button, the natural order of names, and an agent's own folders as its top level | built (`contract/the-shell-for-people.md`, `contract/the-shell-frame.md`, `contract/the-patterns.md`, `H14`, `SR13`; store format 16) |
| A light touch (`#343`): flat buttons, chosen rows from edge to edge, one switch for Atoms and Activity, the door in two halves, ways to sign in with names and a password, commands in Search, the Editor in the shell's look | built (`contract/the-shell-for-people.md`, `contract/the-owner.md` OW10 and OW16, `contract/the-shell-screens.md` SC7, `contract/the-live-updates.md`, `contract/the-search.md` SR11) |
| Meaning, relations, and `ask` (`#233`, `#237`, `#238`) | built (`SM1`–`SM12`, `GR1`–`GR8`): write-time edges (format 18), waking, resumable sweep, daily round, outgoing `links`/`backlinks`/`related` HTTP routes, MCP `atom_backlinks`/`atom_related`, Info sections (`"Links to"`, `"Linked from"`, `"Related"`), pressable note links in the reader (`d7`), vector storage (format 19), `VectorIndex`/`vec-scan`/`embedder`/`passages`, background `VecFiller`/`VecSync`, server `VecRuntime` (`needs_consent`, outage backoff, question path), `POST /api/v1/ask`, MCP `ask` (works without a model via any-of word passages and local BM25, or with one by meaning; calibrated `qwen3-embedding:0.6b` thresholds `0.60`/`0.55` with short-note margin lift `0.35`/`0.15`), **Settings › Search by meaning** (`/api/v1/system/meaning*`, atomic `store['vec_endpoint']`/`store['vec_audit']`, Vault origin-bound API keys, `AVIOOS_MEANING_*` start settings, and the shell-wide one-time outside-service notice banner), `⌘K` "Close in meaning" (two-request flow reading `meaningStatus`, 500 ms debounce, 5 s timeout, calibrated `high`/`middling` only, max 5 rows), and format 20 `atom_tag` with visible-only `GET /api/v1/tags`, `GET /api/v1/tags/notes`, rarest shared tag in `Related`, and `folder_tags` in MCP `tree` (`contract/the-meaning-and-relations.md`, `plan/find-anything.md`; `src/kernel/{tags,ask-words}.ts`, `src/kernel/vec/`, `src/server/vec/{runtime,meaning}.ts`, `src/server/links/tags.ts`, `src/server/search/ask.ts`, `apps/editor/wiki-links.ts`, `src/shell/{frame-wiki-links.ts,find-meaning.ts,meaning-data.ts,views/find.tsx,views/wiki-link-host.tsx,views/meaning-settings.tsx,views/meaning-sheets.tsx,views/meaning-notice.tsx}`) |
| Everything after | not yet — step 7 continues with the next chapters below |

## Where it goes

Atom is to be a small home cloud OS (`what-is-atom.md`): on top of the system one already has,
the one place where what a person keeps, the programs that work on it, the apps that open
it and the sites they serve live, on their own machine first, and anywhere else as well.
The steps below build it one layer at a time: the store, who asks, types, the registry,
hosting, orchestration, then the interface that makes it a place a person opens. After
that, Atoms that speak to each other: a home cloud of many, with no one in the middle.

## The order

| Step | Gives | Done when |
| --- | --- | --- |
| 1. Kernel (done) | atoms, hierarchy, move, the seed, permissions, on a store in the process | the contract passes on it |
| 2. API and sign-in (done) | an HTTP surface, sessions, failures with names; several ways to sign in | someone signs in and manages atoms with nothing else installed |
| 3. Types (done) | a type makes its atoms keep its rules | an atom that breaks them is refused |
| 4. Registry (done) | publishing and reading versions, keeping their files | the Flownet CLI publishes into Atom |
| 5. Gateway and hosting (done) | addresses served by atoms; flows run by Atom, each file in a process of its own; triggers. In three parts: the gateway (hosts, addresses, the files of a version, redirects: built, `contract/the-gateway.md`), running a flow at an address (built, `contract/the-flows-atom-runs.md`), triggers (a flow run by a time: built, `contract/the-triggers.md`) | a published flow opens at an address |
| 6. Orchestration (done) | a run of a flow, where it waits and the message it got, as atoms; what changed, kept by the store, and with it a flow run by a change. In three parts: the record of changes (`contract/the-record-of-changes.md`), a flow run by a change (`contract/the-triggers-by-a-change.md`), a run that waits (`contract/the-runs-that-wait.md`) | a run goes on after a restart |
| 7. Interface (begun) | Atom as a home cloud: the shell, Atom's own page at its origin (Home, Waiting, Atoms, Sites, Activity), and apps, Flownet apps let open atoms of their types, each in a frame of no origin with a token for the atom it opened. In parts: the shell and its apps (built, `contract/the-shell-and-its-apps.md`); Atom as one program (built, SH21); the screens of the shell (addresses, Sites, ⌘K and search by name: `contract/the-shell-screens.md`; the addresses built (a view is an address: back, forward, a reload and a link show it, and signing in keeps it); Sites built (hosts one may get under `gateway`, a page at a time, an open host's addresses as a tree with what each serves now and a new-tab link, SC4, SC5); ⌘K built (one search box over any view, places and apps instant, atoms via `POST /api/v1/search` after 120 ms, SC6, SC7); the index of names, the kernel's `findAs` and `POST /api/v1/search` built (Turkish's I, ı, İ and i one letter), formats 4 to 6 of the store, macOS 26 (Tahoe) or later on Apple silicon; what waits for a person: `contract/the-asks.md`, AS1 to AS14 built (server, API, `watch: { asks: true }`, Waiting view, MCP elicitation forms, and Home `"Waiting for you"` section); the shell made for people, on a phone first, on Preact (built, `contract/the-shell-for-people.md`, UX1 to UX19, and `contract/the-shell-frame.md`, UX20 to UX23: Files named Atoms; Atoms opens at the person's own atoms, My Atoms first, and rows say what a person reads; the second reading built, UX12 to UX19; the frame on a wide screen built, UX20 to UX22; resizable tree, columns, Info side panes, and master-detail lists across You, Settings, Sites, Waiting, Activity, and Vault built, UX23; Atoms child-list paging with `Load more`, Sites nested cards in people's words, and Atoms roving arrow-key navigation); live updates, keeping the shell up to date by the record of changes (built, `contract/the-live-updates.md`, LV1 to LV10: `GET /api/v1/watch`, kernel helpers, and shell client); the shell changes atoms: a folder made, an atom renamed, moved and deleted in the shell (`contract/the-shell-changes-atoms.md`, MK1 to MK13, built); the vault, secrets Atom keeps for the flows it runs (built: VT1 to VT17, store format 7, server, shell, and audited session-only secret reveal, `contract/the-vault.md`); search made excellent, its first part: accents optional, text found by its words, a near tier (built: `contract/the-search.md`, SR1 to SR17, store format 8); Activity (`contract/the-activity.md`, AC1 to AC12 built: runs, cancel, triggers, processes, `watch: { activity: true }`, and Activity in the shell); the MCP server (`contract/the-mcp-server.md`, MC1 to MC12 built: Streamable HTTP `/mcp`, `avioos mcp` stdio bridge, read & write tools, `flow_list`, `flow_run`, `atom://<id>` resources + `LV` subscriptions). Next: the user's choice | a person opens Atom, finds what they keep, and opens an atom in the app of its type |
| 8. Atoms together (not designed) | one Atom speaking to another: sharing a place with someone else's Atom, a message to a run on another Atom, knowing who is who without anyone in the middle; the decentralized home cloud. Infrastructure for identity (decentralized identifiers, DIDs) is to be looked at when it is designed | two people, each with their own Atom, share a folder |

### The next chapters

Read against the layers in `what-is-atom.md`, avioos is meant to be self-hosted both locally
on a person's own machine and in the cloud (a team's Atom running as a cluster of replicas on
PostgreSQL while each team member reaches it as a remote profile, `DI4`). Each chapter is
designed first:

| Chapter | Gives | Needs |
| --- | --- | --- |
| 1. Agents (`contract/the-agents.md`, AG1 to AG17, built) | each AI agent as someone of its own under one owner, never more than its owner and never an administrator; hold rules that make a delete, a move, a flow run and a write outside the owner's own atoms wait in Waiting, on every door; held calls allowed only by the owner in a session, refused if anything changed; one switch that stops all agents; what agents did in Activity; a notification on the Mac | MCP, Waiting, Activity (built); it changes A1, A4, A27, A31 to A35, A54, W14, C2, C3, C8, RN6, F9, F13, MC3 to MC8, MC10, MC11, AS5, AS6, AS10, AS11, AC1 to AC6, AC9, OW13 to OW15, DI1, DI15, and where authority is taken from an atom's last writer (F1, F4, SH6, GW9, TR16, RN10, TR22) |
| 2. Cloud (`contract/the-cloud.md`, CL1 to CL16, built) | what a team's Atom needs to run as several Atoms on one PostgreSQL 16+ store (`ST9`, `Bun.SQL`), behind a front, with secrets as mounted files, while staying one program with SQLite locally: async `Kernel` and PostgreSQL 16+ store, `ST8` streaming export/import across SQLite and PostgreSQL + POSIX/object archives, single-winner cluster upgrades (`AVIOOS_UPGRADE_COPY`), sealed multi-replica ephemeral state (`src/server/signin/gate.ts`, `MC2`), cluster-wide Activity processes, shared storage (shared POSIX volume, `Bun.S3Client`, workload-identity HTTPS + 20-min grace GC), isolated `avioos runner` flow service (`CL11`–`CL13`, mutual auth, SHA-256 bundle push, Atom-server-only `legToken` Vault secret callbacks, `{ evict }`, cooperative `AC3` cancel, `runner:<id>` cluster process reporting), `/health/live` & `/health/ready` probes with `SIGTERM` drain, <= 20 s WebSocket/SSE/runner heartbeats, `AVIOOS_FRONT` CIDRs + direct-peer `A39`/`OW3` loopback, split secret vs settings mount permissions, `Dockerfile` `ENTRYPOINT`/`CMD` split, and 3-replica local cluster rehearsal (`scripts/cluster/`) | `ST1`–`ST7`, `ST9` (SQLite), `ST10`–`ST19`, `SU1`–`SU9`, `C1`–`C9`, `SR1`–`SR12`, `G15`–`G21`, `F5`–`F14`, `AC5`, `LV1`, `MC2`, `OW13`, `DI4`, `DI12` (built); Chapter 2 delivers `ST8`, PostgreSQL `ST9`, shared/object storage, isolated `avioos runner`, drain, heartbeats, and container hardening |
| 3. Backup | everything out, sealed, and back in on another machine after the first one is lost, the Vault and the archives of versions included, with a recovery key the person keeps. Today there is the copy kept before the store's format changes, and `avioos rollback --store` (`contract/the-store-and-its-upgrades.md`) | `ST8` (`CL6`, `CL7`), and new rules that change A35, VT4 and VT10, which keep the Vault and sign-in out of a snapshot |
| 4. Peers (step 8) | one Atom speaking to another (local ↔ team and person ↔ person): sharing a place with another Atom, a message to a run on another Atom, knowing who is who without anyone in the middle | Cloud (remote profiles `DI4` are the precursor) |
| 5. Packages | one manifest of what a package brings and needs; one consent; the installed package as an atom that knows what it made, so an upgrade asks only for what is new and taking it away leaves the person's own atoms; signed packages; installing one by its name. A package here is the unit of install, not the registry's `fnet.package` kind | the registry, letting a version run, triggers, apps that say which types they open (built) |
| 6. Services | (designed and kept by the owner on 2026-12-22: `plan/processes.md`) a service that keeps running, with consent, its cost in Activity, stopped by hand and started again when it fails; with none installed, no process waits; a way for flows and apps to ask for a model by what it does, with models' backends as packages | Packages; it changes DI14 (no service running joins what idle means) and F6, which ends a process after five minutes with no run, or makes a service a process of another kind |
| 7. The first adapter | Home Assistant's devices as atoms, through its local API; a lock, the heating or an alarm asks first | Services |

A mounted file system (FSKit, FUSE) needs none of 5 to 7 and can come alongside them.

Beside these and the chapters above:

| | Gives | Rule |
| --- | --- | --- |
| Export and import of everything | all atoms out of a store and into another — built in chapter 2, Cloud Parts 1–3 (`contract/the-cloud.md`, CL6, CL7; SQLite ↔ PostgreSQL + POSIX/object archives), extended by chapter 3, Backup | ST8, CL6, CL7 |
| The PostgreSQL store | several Atoms as a cluster on PostgreSQL 16+ — built in chapter 2, Cloud Part 2 (`contract/the-cloud.md`, CL1 to CL5, CL9, CL10) | ST9, CL1 to CL5 |
| The first release | `contract/the-distribution.md` (DI1 to DI15, built): `avioos` program, `AVIOOS_` settings, local/remote profiles, Unix socket, launchd (`avioos.app` + `AssociatedBundleIdentifiers`) / systemd user services, daily logs, Ed25519 release/freshness signing & verification, key rotation, minimal signed/notarized/stapled `avioos.app` bundle + macOS 26 Liquid Glass icon (`packaging/macos/{avioos.icon,Assets.car}` with `avioos.icns` fallback), strict in-process ZIP extractor & designated `/usr/bin/codesign -R`, `install.sh`, Homebrew formula, distroless `nonroot` container, GitHub Actions workflows, daily update check, `/api/v1/system/update` (`409 update.reinstall` pre-proof), shell notices, atomic `update`/`rollback`, clean `uninstall`, Finder/Spotlight LaunchServices UX, and event-driven idle bound (live: signed, notarized releases since 0.1.0-beta.1; the `avioos.app` bundle since 0.1.0-beta.4; the Apple Team ID pinned in `install.sh` and `src/cli/keys.ts` since 0.1.0-beta.5 (#153), from which macOS installs and updates work) | DI1 to DI15 |
| The release trains | `contract/the-release-trains.md` (RT1 to RT12): built (merge queue on since 2026-12-17; `scripts/ci/{tier,changelog}.ts`, `scripts/release/{dev-due,train}.ts`, `scripts/ci/workflows.test.ts`, fast/full test tiers in `kernel.test.ts` and `chrome.ts`, per-PR `changes/*.md` fragments folded into `CHANGELOG.md`, `bun run test:fast`, tiered `test.yml` with `ci`/`main-red`/`dev-release` caller, `workflow_call`-only `dev-release.yml`, and train-gated `release.yml`) | RT1 to RT12 |
| The owner | `contract/the-owner.md` (OW1 to OW16): built (store format 9, seed revision 13; socket-only welcome/recovery links, passkey-first `Door` views, `avioos setup`/`recover`/`login`/`key`, durable `atom.recovery` marks, browser-approved keys, `You › Who you are › Ways to sign in`) | OW1 to OW16 |

The same measurements are taken at the end of each step; their numbers are in
`how-is-the-kernel-made.md` ("How fast").

## Related

- `contract/open-questions.md`: what has to be decided on the way
