---
tags:
  - atom
  - cms
  - index

summary: |
  The index for Atom (`fnetai/atom`): a small content management system with one kind of
  record, written for Bun on its built-in modules. Each line below names one document and
  what it holds.

queries:
  # Questions
  - "What is the fnetai/atom repo?"
  - "Where do I start with Atom?"
  - "Which documents describe Atom CMS?"

  # Noun/keyword phrases
  - "fnetai/atom"
  - "Atom CMS documentation"
  - "Index of the Atom documents"

  # Imperative/task forms
  - "Start learning Atom"
  - "Find the document for a topic of Atom"
  - "List the documents of the Atom repo"
---

# Atom

`fnetai/atom` is the home of Atom, a small content management system: one kind of record,
a hierarchy the user builds, and types, permissions and the system itself kept as records.

## What Atom is

| Document | Holds |
| --- | --- |
| `what-is-atom.md` | the short definition, and the idea it is built on; the layers of avioos and what is built of each; where Flownet stops and Atom starts |
| `how-is-atom-built.md` | Bun on its built-in modules, one repository, one process (and those of the flows it runs); where Flownet meets Atom; the old repositories as the reference |
| `where-is-atom-today.md` | what exists, what does not, the order it is built in, and the proposed next chapters |
| `how-is-the-kernel-made.md` | the kernel: synchronous operations that are whole, atoms/store/changes and search tables, a subtree as a range, permissions in a few searches, sealed marks, the format and how it changes, the measurements |

## The contract

What Atom does, as rules. Each rule has an id, one sentence, and a test with the same id.

| Document | Holds |
| --- | --- |
| `contract/the-contract-of-atom.md` | how the rules are kept and run; old and new; where the old Atom differs |
| `contract/the-record.md` | the atom: its fields, name and type in the doc, the urn, the count of its changes (R1 to R14) |
| `contract/the-hierarchy.md` | parents, names, the path, move and remove, lists in pages, how deep (H1 to H20) |
| `contract/permissions.md` | users, groups, roles and grants as atoms; the nearest grant list decides; what one answer costs, grant lists and the folders of permissions that stay what they are; a subtree as a user; what governs an atom (P1 to P23) |
| `contract/the-snapshot.md` | the file format of a set of atoms, references, the seed, loading (S1 to S5) |
| `contract/the-seed-upgrades.md` | how a store started with an older seed gains a newer seed's atoms (built, SU1 to SU9): seed revisions with `since` and `changed` per atom; the store's `seed_revision`, inferred for older stores from what no request removes; a seed atom found by urn or place and of the seed's type; what is new made unless what it depends on is gone, Atom's own definitions put back (never renamed or retyped), settings given the keys they lack (off), nothing added to grant lists or groups people had, what people own or removed never changed or made again; once, forward, after the key matches, with several Atoms; a later seed change held to rules by a test |
| `contract/the-search.md` | search made excellent, its first part (built, SR1 to SR12): accents optional for names where not typed (Latin, Greek, Cyrillic), one's own atoms first; what atoms hold found by the fields their types mark `search: true`, in a word index the kernel writes, the last written first, never ranked by numbers from atoms one may not see; a near tier, last, forgiving one typo; a passage and matched ranges, shown isolated; format 8; bounded in rows, words and ten searches a second |
| `contract/the-distribution.md` | installing, updating and removing avioos (DI1 to DI15, built): one program `avioos` (`avioos serve` is an Atom; other commands manage or speak to one, with exit codes and `--json` for agents); `AVIOOS_` settings, old names refused; profiles as whole Atoms with their keys apart (keychain, XDG config, a mounted secret), spoken to over a Unix socket, and remote ones by token over HTTPS; launchd (attributed via `avioos.app` + `AssociatedBundleIdentifiers`) and systemd user services; GitHub Releases (`.gz` on Linux, signed/notarized/stapled `avioos.app` `.zip` on macOS), stable and beta signed only from a tag a person approves, dev by its own key; a daily update check for the installation that sends nothing; one-step update with rollback that keeps revocations unless asked; `install.sh`, Homebrew, a distroless container; clean uninstall; light as a measured bound |
| `contract/the-release-trains.md` | how a change reaches main and how main reaches people (RT1 to RT12, built; merge queue on since 2026-12-17): one required check `ci`, fast on a pull request (under five minutes, widened for the kernel and the store, skipped for documents), the whole suite in the merge queue and nightly, `gh pr merge --auto`, dev as a nightly, beta when decided and at most weekly, stable from a beta that stood a week (aiming at four to six weeks), release notes under `## Unreleased` in `CHANGELOG.md`, the same principles in the Flownet CLI |
| `contract/the-owner.md` | how a person becomes the owner of their avioos, signs in and gets back in (OW1 to OW15, built; store format 9, seed revision 13): on a desktop a welcome link asked for over the profile's socket, good once for ten minutes, never in a process's arguments; "Make avioos yours" with a passkey first and a password if wished; one door (`Door`, `Command`) for every way in; `avioos recover` from the machine, removing the password and second step, showing every other way in that stays with 60-second removals, and leaving an `atom.recovery` mark under `system/recoveries` administrators see; a server set up at its terminal (`avioos setup`); the command line and agents approved in the browser with a secret only they hold and the least they need; `You › Signing in` |
| `contract/the-cloud.md` | running a team's Atom as several Atoms on one PostgreSQL store, behind a front, with secrets as files (CL1 to CL16, designed, not yet built): one async kernel contract for SQLite and PostgreSQL 16+ (`Bun.SQL`, `COLLATE "C"` UTF-8 with `text` docs, `REPEATABLE READ` readings, serialized write lock with gap-free `C5` change numbers, tier-for-tier search via kernel-computed exact trigrams and bounded `array_to_tsvector`, single-winner cluster upgrades with `AVIOOS_UPGRADE_COPY`), streaming NDJSON `ST8` export/import preserving atom IDs and empty secret-folder shells plus archive transfer, shared storage (shared POSIX volume, `Bun.S3Client`, or workload-identity HTTPS with no long-lived storage key required), sealed multi-replica ephemeral state (`src/server/signin/gate.ts`, `MC2`), cluster-wide Activity processes, isolated `avioos runner` flow workload (credential wall, `F5`, `A37`, Atom-server-only signed `legToken`), `Host`-exempt `/health/live` and `/health/ready` with graceful drain, <= 20 s WebSocket/SSE/runner heartbeats, and front-agnostic container settings (`AVIOOS_FRONT` CIDRs, direct-peer `A39`/`OW3` loopback, read-only mounted secret file permissions) |
| `contract/the-store-and-its-upgrades.md` | upgrades without a schema to think about; the files beside the store, who can read it, upgrading an Atom that is running, going back; SQLite and PostgreSQL (ST1 to ST18) |
| `contract/who-is-asking.md` | how Atom starts and whom it answers, setting up, signing in with a password, sessions, tokens for programs, a second step, passkeys, OpenID providers, proof by a passkey or a provider (A1 to A56) |
| `contract/the-api.md` | the HTTP requests, the permission each asks for, how a failure is answered (W1 to W23); built: `/health`, how an answer looks, the failures answered before anything else, the requests about atoms, setting up, signing in and out with a password, one's sessions, tokens, password and second step, another's for the administrators, the second step of signing in, passkeys, OpenID providers (signing in, linking, looking after them), the settings of sign-in, proof by a passkey or a provider, a token for programs as the one who asks, other origins (CORS); the requests of the registry |
| `contract/the-types.md` | what a type makes its atoms keep: fields, references, where they lie, how many (T1 to T15) |
| `contract/the-registry.md` | flows, nodes, forms, packages and resources with their versions: names, kinds as types, publishing whole and once, ranges, files as one archive by its digest (G1 to G23); step 4, done: the Flownet CLI publishes into it |
| `contract/the-gateway.md` | addresses as atoms: hosts, a path as the place of an atom, serving the files of a version out of its archive, redirects, who may open and who answers for an address (GW1 to GW17); the first part of step 5, built |
| `contract/the-flows-atom-runs.md` | an address that runs a flow: one file of a version, in a process of its own; a version runs only when an administrator said so (F1 to F14); the second part of step 5, built |
| `contract/the-triggers.md` | a trigger: an atom that says when Atom runs a flow by itself, every so many seconds, once whichever Atom sees it (TR1 to TR14); the third part of step 5, built |
| `contract/the-triggers-by-a-change.md` | a trigger that says a place in the place of a time: its flow is run when atoms there change, and given the changes, each once, a hundred at a time, one run at a time, and told when it may have missed some (TR15 to TR24); the second part of step 6, built |
| `contract/the-runs-that-wait.md` | a run of a flow that waits, for a message or a time: kept as an atom between its legs, gone on with in whichever Atom is there, also after a restart; asked by its id, sent a message with the key of its wait (RN1 to RN19); the third part of step 6, built |
| `contract/the-shell-and-its-apps.md` | the shell, Atom's own page at its origin, and apps: Flownet apps let open atoms of their types, in a frame of no origin with a token for the place they opened, on the user's consent (SH1 to SH20); Atom built as one program (SH21); the first part of step 7, built |
| `contract/the-shell-screens.md` | the shell's addresses (a view is an address), Sites (the hosts and addresses Atom serves, and what each serves now), ⌘K (a place, an app or an atom found by its name and text), and search over what one may see (`POST /api/v1/search`, the kernel's `findAs`, search indexes in the store, formats 4 to 6 and extended to format 8 in `contract/the-search.md`) (SC1 to SC13, all built); what waits for a person is in `contract/the-asks.md` |
| `contract/the-live-updates.md` | keeping the shell up to date as the store changes, by the record of changes: one WebSocket (`GET /api/v1/watch`) with watched places, invalidation notices only (never raw changes or secret folders), opaque sealed cursors, quiet in-place view updates, reconnect and hidden-tab pause, and server cost bounds (LV1 to LV10, built) |
| `contract/the-shell-changes-atoms.md` | the shell makes a folder, renames, moves and deletes atoms (built, MK1 to MK13): below one's own directory and others' roots one is let change, never System nor a person's own directory; each action drawn only where `can` says its permission is held, what it cannot tell said when the API answers; a name asked in a sheet, its failures under the field; a rename with `If-Match`; a delete said first and permanent (no Bin yet); a phone's folder ⓘ becomes More; the view shows the change from the answer and says it |
| `contract/the-asks.md` | what waits for a person (AS1 to AS14, built): `context.wait({ ..., ask })` with private role mapping under `runs` (F2), MCP elicitation's flat primitive schema (no `writeOnly`, `password` format, or `pattern`), `GET /api/v1/me/asks` and `/me/asks/<id>`, session-only `POST /api/v1/runs/<id>/answer` validating data in the transaction (`422 ask.invalid`) and delivering `{ name, data?, by, asked: true }`, target-filtered `watch: { asks: true }`, and the shell's Waiting place (`/waiting`, `/waiting/<id>`), MCP elicitation forms, and conditional Home `"Waiting for you"` section |
| `contract/the-activity.md` | Activity — what runs, waits, and failed, for the people who may see it (AC1 to AC12, built): doc-free runs list/detail (`GET /api/v1/activity/runs*`, address runs admin-only, trigger runs for callers with `atom.get`+`atom.list` on `triggers` and `atom.get` on the trigger), cooperative admin-only run cancellation (`POST /api/v1/runs/<id>/cancel` → `cancelled`, `409 run.over`), batched trigger firing summaries (`GET /api/v1/activity/triggers*`), this Atom's live flow processes (`GET /api/v1/activity/processes`, admin `system.get`), throttled session-only `watch: { activity: true }`, and Activity as the shell's fifth place (`Home · Waiting · Atoms · Sites · Activity`) |
| `contract/the-vault.md` | the vault (VT1 to VT17 built, store format 7): secrets Atom keeps sealed with the installation's key, under a secret folder; written by an administrator with proof, kept out of lists, search, tokens, snapshots, logs, and the record of changes; versions and rotation; bound to a flow's declared names where its version is let run (F2 `secrets`); read by `context.secret(name)`; every read said, never the value; deliberate session-only reveal of one version at a time with fresh A27 proof, per-user rate limit (`429 vault.too_many`), fail-closed audit (`revealed_by`/`revealed_at`/`reveal_count` + metadata-only log line), `410 vault.gone` on an unopenable version, and auto-hiding shell presentation (VT14 to VT17); the shell's Vault under System (`/vault`, `/vault/<name>`) and registry version `Flow runs` & secret binding sheets with MK13-isolated `secretsSaid`; a snapshot without the vault or its bindings; a leg that would send a value it was given back out through Atom fails, as a guard against a mistake, not a bound on a flow's code (which runs as Atom's account) |
| `contract/the-mcp-server.md` | the MCP server (MC1 to MC12 built: Streamable HTTP `/mcp`, `avioos mcp [--profile]`, read/write tools, `flow_list`, `flow_run`, `atom://<id>` resources & LV subscriptions): exposes Atom to AI agents over MCP `2025-11-25` Streamable HTTP at `/mcp` (on Atom's origin and Unix socket) and `avioos mcp [--profile]` stdio bridge, on Bun built-ins alone; strictly personal-token-only (A33, never cookie, guest, or app token) with pre-auth `Origin` validation (W13, DNS rebinding protection); thin tools over search, atom reads/writes, and gateway flow runs; `atom://<id>` resources and live subscriptions backed by LV; hard bans on vault secrets, `settings/sign-in`, `system`/RBAC/roles/users/`types`/`settings`/`gateway`/`triggers`/`registry`/roots writes, `doc.system` flips, updates, and A27/A34 operations (MC8); prompt-injection framing & zero-dep `plainShown`/Unicode-Tag escaping (MC9); per-user rate limit (`429 mcp.too_many`) and size/session bounds (MC10) |
| `contract/the-shell-for-people.md` | the shell made for people, on a phone first: a stack on a phone and columns on a wide screen, text read without zooming (17 px on a phone, in rem), 44 by 44 to touch, contrast, dark mode, less motion, keyboard and readers of the screen, what one was doing kept, people's words; Atoms opening at the person's own atoms (My Atoms, then System), rows in people's words, a folder a list (UX9 to UX11); Preact and its signals with a small design system; checked in a browser at a phone's size and a desktop's (UX1 to UX8); built, UX1 to UX22, with the second reading: Home's "In My Atoms", designed empty views, one Section, a designed dark, a document opened at itself (in its app, or at its inspector with "Inside"), the time in full, the source asked for and "Open with" a sheet, going down and up a stack seen as a slide (View Transitions); and UX20 to UX22, the frame on a wide screen (fits the window, panes scroll on their own, a side bar that becomes a rail, crumbs from the leading edge) |
| `contract/the-record-of-changes.md` | what changed, kept by the store: one change for each operation, numbered, with who asked and without what the atom holds, the last hundred thousand, read by the administrators (C1 to C9); the first part of step 6, built |
| `contract/failures.md` | the names of the failures |
| `contract/open-questions.md` | what is not decided |

## Working on Atom

| Document | Holds |
| --- | --- |
| `how-do-i-start-atom.md` | the server: the start settings in the environment or a file (AVIOOS_ORIGINS among them), the key of the installation, where Atom listens and whom it answers, the first administrator and the setup code, signing in, the second step and passkeys, the settings of sign-in, adding an OpenID provider and linking one, what is yours (sessions, tokens, a new password, an authenticator app, a passkey, proof without a password), what it answers today, `/health`, where the server's code is (`signin/`, `yours/`, `store/`, `types/`); an Atom to try things against (`try/local.ts`), publishing into the registry with a token and sending the files of a version, the settings of the archives, and `src/server/registry/` |
| `how-do-i-ask-the-old-atom-what-it-did.md` | the oracle: the old Atom's database in a container, and the contract run against it |
| `how-is-a-change-made.md` | a rule first, the roles that read a change before it reaches `main`, `bun run test:fast`, `CHANGELOG.md` `## Unreleased`, tiered `ci` and merge queue (`gh pr merge --auto --squash`) |
| `how/set-up-releases.md` | maintainer checklist for generating release signing keys (`scripts/release/make-keys.ts`), creating GitHub environments and secrets, configuring Apple Developer ID/notarization, committing public keys and `BUILTIN_APPLE_TEAM_ID` / `APPLE_TEAM_ID` (plus macOS 26 Icon Composer `Assets.car` recompilation), enabling release workflows, and cutting beta/stable releases on the release trains (DI6, DI7, DI11, DI12, DI15, RT7 to RT10) |
