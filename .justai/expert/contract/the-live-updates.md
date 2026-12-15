---
tags:
  - atom
  - contract
  - interface
  - shell
  - live-updates
  - changes
  - websocket

summary: |
  Part of step 7: keeping the shell up to date as the store changes, by the record of changes
  (`the-record-of-changes.md`). Built and tested in full (rules LV1 to LV10): server and kernel
  (`GET /api/v1/watch`, `X-Atom-Passive: 1`, opaque sealed cursors, permission-aware matching,
  independent follower, and server cost bounds) and the shell's WebSocket client (quiet in-place
  view updates, reconnect with backoff and cursor catch-up, hidden-tab pause, and calm
  removal/revocation/sign-out handling).

queries:
  # Questions
  - "How does the shell stay up to date when atoms change?"
  - "Does Atom have live updates or real-time updates?"
  - "Why does Atom use WebSocket instead of SSE or polling?"
  - "Does Atom support Server-Sent Events or WebSockets?"
  - "Can a non-administrator subscribe to changes in Atom?"
  - "Can a program or bearer token watch changes over WebSocket?"
  - "Can an app in a sandboxed frame use live updates?"
  - "Can live updates leak atoms or secret folders I may not see?"
  - "What happens when an atom I am viewing is deleted or moved?"
  - "What happens when my permissions are revoked while I have Atom open?"
  - "Does keeping a tab open stop my Atom session from expiring?"
  - "How does the shell reconnect after going offline or sleeping?"
  - "What happens to live updates in a background tab?"
  - "How do live updates work with several Atoms on one store?"
  - "How many live connections can one user or Atom hold?"
  - "What happens to an open app when its atom changes, disappears, or the app is revoked?"
  - "Why did /api/v1/watch send reset?"
  - "Is live updates built yet?"

  # Noun/keyword phrases
  - "GET /api/v1/watch"
  - "live updates"
  - "rules LV1 to LV10"
  - "watch.too_many"
  - "429 watch.too_many"
  - "watch atoms subtrees roots apps asks activity"
  - "ready changed reset"
  - "sealed cursor"
  - "X-Atom-Passive"
  - "WebSocket origin guard"
  - "4400 4401 4403 4429"
  - "invalidation notices"
  - "SSE vs WebSocket vs polling"

  # Imperative/task forms
  - "Keep the shell views up to date"
  - "Watch an atom or folder for changes over WebSocket"
  - "Reconnect a live watch stream after disconnect"

  # Symptoms
  - "a folder I am viewing does not show new atoms until I reload"
  - "six open tabs freeze Atom on HTTP/1.1"
  - "403 request.forged on /api/v1/watch"
  - "WebSocket closed with 1001 or 1006"
  - "WebSocket closed with 1009"
  - "WebSocket closed with 4401 or 4403"
  - "WebSocket closed with 4429"
  - "What you were viewing is no longer available."
  - "Live updates paused — Atom can’t be reached."
---

# Live updates

Built and tested in full (rules LV1 to LV10): Part 1 (server and kernel: `GET /api/v1/watch`,
`src/server/watch/`, rules LV1 to LV5, LV9, LV10) and Part 2 (the shell's WebSocket client and
quiet in-place view updates: `src/shell/live.ts`, `src/shell/live-sync.ts`, rules LV6 to LV8).
Activity (what macOS's Activity Monitor is for what Atom runs: the processes of flows, the runs
on their way and those that wait, the triggers and what they last came to) has Part 1 (`AC1` to
`AC7`, including `watch: { activity: true }`) built in `the-activity.md`; Part 2 (`AC8` to `AC12`,
Activity in the shell) is designed, next (`../where-is-atom-today.md`).

Before live updates, a view of the shell only asked the API when it opened (SC2 in
`the-shell-screens.md`) and did not hear of a change made elsewhere — in another tab, by an app,
by the Flownet CLI, by a flow or a trigger, or on another Atom sharing the store — until the
person navigated or reloaded. These rules settle how a view learns of a change, what it does
with it, how it reconnects, and what watching may cost.

```text
the shell (one WebSocket per visible tab)              Atom (one shared follower of the record)
  GET /api/v1/watch (Upgrade: websocket)   ─────────▶   checks Host, method, Origin: null, A43,
                                                        session (without writing used), Origin,
                                                        permissions, upgrade, and limits
  { "guard": "…",
    "watch": { "atoms": [dir, work, doc],
               "roots": true, "apps": true } } ─────▶   reads paths once (ST18), seals cursor
                                           ◀─────────   { "kind": "ready", "cursor": "…" }

  ... someone renames or creates under work ...
                                                        follower reads kernel.changes (ST18),
                                                        matches watched paths, checks can(),
                                                        batches for 100 ms, re-checks session
                                           ◀─────────   { "kind": "changed",
                                                          "atoms": [work], "cursor": "…" }
  GET /api/v1/atoms/<work>/children
    (X-Atom-Passive: 1)                    ─────────▶   normal API read (W2, W7, P10; no used)
  updates the open column in place (keeps scroll, focus, typed text)
```

The words are those of `the-record-of-changes.md` (a **change**, its **number**, the **record**),
of `permissions.md` (a **grant list**, **listing** and **getting**, what **governs** an atom),
of `who-is-asking.md` (a **session**, a **token**, its **guard**), and of `the-shell-screens.md`
(a **view**, its **address**). A **watcher** is an open WebSocket connection on `GET /api/v1/watch`.
Its **watched set** is the places it last told Atom it is showing (`atoms`, `subtrees`, `roots`,
`apps`, and session-only `asks` for AS10 and `activity` for AC6). A **notice** is the message Atom sends to say that one or more watched places may need
to be read anew (`changed` or `reset`). A **cursor** is the opaque sealed token Atom sends with
a notice so a watcher that reconnects can catch up without re-reading everything.

## What is decided, and why

| | Why |
| --- | --- |
| **WebSocket, not SSE and not polling `GET /api/v1/changes`.** | `GET /api/v1/changes` is the administrators' alone (C8: a change tells of an atom that may be gone, so anyone else gets `403`), and short-polling adds seconds of lag when active and drains phone batteries when idle. Atom serves HTTP/1.1 (`the-api.md`), where browsers cap an origin at six concurrent connections: Server-Sent Events and long-polling each hold one slot per open tab, freezing API requests once six tabs are open unless tabs share one stream through a leader (which breaks easily when mobile browsers freeze tabs); an upgraded WebSocket does not use the HTTP/1.1 pool. As a person walks folders in Atoms or switches views, the watched set changes on every click: WebSocket updates it with one small JSON frame on the same connection, whereas `EventSource` is one-way, cannot send `X-Atom-Guard` or `Authorization`, forces a reconnect (or a second endpoint) on every click, and is often buffered by front servers. Bun has native `Bun.serve` WebSockets (`maxPayloadLength`, `idleTimeout`, pings), Chrome allows same-origin `ws:`/`wss:` under SH3's existing `connect-src 'self'` (verified on Bun 1.4.5 and Chrome), and close codes (`4401`, `1001`) tell an ended session from a restart. |
| **Notices name only watched places — never raw changes.** | The record of changes tells of removed atoms whose grant lists are gone (P9, C8), carries paths across moves (`from`), names, types, `by`, child counts, and global change numbers. Sending raw changes to every user would leak what they may not see. Sending only invalidations — "re-read this watched place" — lets the view ask the normal API (W2, W7, P10), which keeps every permission and shape check in one place. Creates, updates, moves into a place, moves of an already-closed child out of a place, and removals inside a surviving hidden folder check permissions before emitting anything, so they cause zero notices. The sole single-bit edge case is when an atom whose own closing grant list made it hidden (P4) is removed directly under a watched folder or as a root (its grant list gone with it, P9): the watched parent or `roots` gets one bare invalidation with zero fields of what went, like the coarse signals listing's empty pages and search's bound already give (P11, SC11). |
| **A client watches only what it is showing, not the whole store.** | A write into a busy folder nobody is viewing does zero permission checks and sends nothing: one shared map by atom id (as `the-triggers-by-a-change.md` measured at 4 ms for 10,000 changes against 1,000 triggers) skips unrelated writes with one lookup per atom on the change's path (at most 64, H17). Watching an id the watcher may not see is accepted silently and reveals nothing (W3). Once a watched atom loses access, Atom drops its recorded path after one final notice so future moves, removals, or grant changes on it never notify that watcher again. |
| **Cursors are opaque and sealed with the installation's key.** | Change numbers are the administrators' alone (C8, TR23): raw numbers would let any user count writes in other users' folders and in secret folders from the gaps. Sealing a fixed-size payload (`number` and a small per-cursor randomized catch-up cap, with the user id bound as associated data) with the installation's key (A36, A37, A45; fixed length, as P11's page marks are with `mark_key`) hides the number, eliminates a single-change boundary oracle on the catch-up window, and works across several Atoms sharing a store. Cursors are sent only inside `ready`, `changed`, and `reset`, never on unrelated writes. |
| **Strict `Origin` plus first-frame `guard` stops cross-site WebSocket hijacking.** | Browsers send the session cookie on `new WebSocket(...)` from any site and cannot attach `X-Atom-Guard` to the upgrade request. Requiring `Origin` to match Atom's own origin on a session upgrade (W11, W13) stops cross-site upgrades at the door, and requiring the session's `guard` in the first JSON frame adds a second check even behind a misconfigured front server. |
| **Watching and passive refreshes never advance a session's `used` time.** | `askerOf` updates `used` at most once a minute (A30), which extends idle expiry (`idle_days`, A7). If an unattended open tab kept refreshing `used` — either by holding `/api/v1/watch` open or by running automatic `GET` refreshes when a shared folder changes — sessions would stay alive past `idle_days` and churn the 100,000-entry record of changes. Checking the session without writing `used` on `/api/v1/watch` and on read-only `GET` requests marked `X-Atom-Passive: 1` lets idle sessions end on schedule and close their WebSockets cleanly (`4401`). |
| **No new store table or format.** | Atom already keeps the record of changes (C1 to C9). One dedicated in-process follower reads it on a post-commit local-write nudge (batched over 100 ms) and once a second while watchers are open (for other Atoms on the same store). Writes pay zero extra store cost, and zero live-update store reads happen when no watcher is open. |
| **Quiet in-place updates; never disrupt what a person is doing.** | Refreshing a view must not flash a spinner (UX5), jump scroll, drop keyboard focus to `document.body` (UX4), clear typed text (⌘K), yank an inspector away mid-read on a phone (UX11), or reload an open app frame that is itself editing the atom. When what a person is viewing disappears or loses access, the view steps up cleanly with one calm notice using the same words for both (W3, SC2). |

## The rules

Decided for the new Atom (kind new). All rules LV1 to LV10 are built and tested
(`src/server/watch.test.ts`, `src/server/one-program.test.ts`, `src/server/shell-live.test.ts`).

### The connection and who may watch

| Rule | |
| --- | --- |
| LV1 | **One WebSocket keeps a client up to date.** `GET /api/v1/watch` at Atom's own names upgrades to a WebSocket (nothing under a host of the gateway, GW3). Requests are checked in this order: `Host` (A41: `421 request.misdirected`, or gateway GW3), forwarded address (A17: `400 request.forwarded`), `Origin: null` for any method other than `OPTIONS` (`403 request.forged`, SH14 — refused before authentication even for an app's token, never setting `Access-Control-Allow-Origin: null`), `OPTIONS` for a named origin or `Origin: null` (`204`, W13) or another method (`405 method.unknown`, `Allow: GET, HEAD` as `serve.ts` answers; `HEAD` is refused `400 input.invalid` below as no upgrade), plain HTTP from another machine with a session cookie (`403 sign_in.way_off`, A43), who asks (W10, LV2: `401` on unknown or ended session/token, clearing an ended or unknown session cookie, A8), `Origin` (LV2: `403 request.forged`), permissions (LV2: `403 permission.denied`), WebSocket upgrade headers (`Upgrade: websocket`, `Sec-WebSocket-Key`, `Sec-WebSocket-Version: 13`; `400 input.invalid` where absent), and connection and upgrade rate limits (LV10: `429 watch.too_many`). Every WebSocket message in either direction is a JSON text frame; a binary frame closes the connection with `4400`. It is the one way the shell hears of changes; the shell never polls `GET /api/v1/changes` (C8). |
| LV2 | **Only a person signed in, or a token that may read and list, may watch; watching does not keep an idle session alive.** Asked by a session, or by a token that names both `atom.get` and `atom.list` and names no atoms (A33). The guest, an atom-bound token (an app's among them, SH10), and a token missing `atom.get` are refused `403 permission.denied` naming `atom.get`; a token with `atom.get` missing `atom.list` is refused `403 permission.denied` naming `atom.list`. A session upgrade must carry `Origin` equal to Atom's own origin (W11, W13: missing, another origin even in `ATOM_ORIGINS`, or `null` is `403 request.forged`). A bearer-token upgrade refuses `Origin: null` (`403 request.forged`) and any `Origin` that is neither Atom's own nor in `ATOM_ORIGINS` (`403 request.forged`). After upgrading, a session connection must send its session guard (W11: `{ guard, ... }`) as its first message within five seconds; before a valid guard (compared in constant time), Atom accepts no watch and sends nothing, and malformed JSON, a binary frame, a missing or wrong `guard`, or five seconds passing closes the connection with `4403`. Checking the session or token at upgrade and while open — and answering read-only `GET` requests that carry `X-Atom-Passive: 1` (used by the shell's automatic refreshes, LV6) — never writes when it was last used (A30), so an open tab never keeps an idle session alive (A7). Atom re-checks session and token liveness (read-only, without retaining raw tokens in memory) immediately before sending any notice and on every 1-second tick even when the store is quiet; local session/token revocation or switching off/removing a user drops queued notices and closes matching connections immediately, and cross-Atom revocation or wall-clock lapse closes them within one second, with `4401` and no further notice. |

### Watching and what Atom sends

| Rule | |
| --- | --- |
| LV3 | **A client says what it is showing, and replaces that set in place.** A client sends `{ watch: { atoms?, subtrees?, roots?, apps?, asks?, activity? }, after? }` (a session's first message carries `guard` beside it, LV2; sending `guard` on a later session message or on a bearer-token connection closes with `4400`): `atoms` is a list of at most 32 atom ids as sent (watching each atom itself and its direct children), `subtrees` a list of at most 4 atom ids as sent (watching each atom and what lies below it), `roots` a boolean (Atoms' first level, including the watcher's own directory appearing or going), `apps` a boolean (the apps of SH7), `asks` a session-only boolean (waiting asks targeted to the signed-in user, AS10; a bearer-token connection sending `asks` closes with `4400`), and `activity` a session-only boolean (Activity runs, triggers, and local admin-only process lifecycle transitions, AC6; a bearer-token connection sending `activity` closes with `4400`). Each `watch` message replaces the previous watched set on the same connection without reconnecting; an omitted field is empty or false; duplicate ids are counted as sent against the limits and then kept once. `after` is permitted only on the first `watch` message of a connection (a later message carrying `after`, or a non-string `after`, closes with `4400`). Malformed JSON, non-object messages, unknown fields, non-string ids (or ids outside 1 to 255 well-formed bytes), non-boolean flags, or more than 32 `atoms` or 4 `subtrees` close the connection with `4400`. Watching an atom id that does not exist, lies in a secret folder (W14), or that the watcher may not see (`atom.get` or `atom.list`) is accepted silently and reveals nothing (W3). In one reading of the store (ST18), Atom records the current path of each existing watched atom the watcher holds `atom.get` or `atom.list` on (for a watched `subtrees` atom under `gateway`, also collecting served entry names from at most 256 readable addresses found via P20 `subtreeAs` checks, refreshing that set whenever addresses under that host change), evaluates `after` if given, seals `last` as `cursor`, and answers once: if `after` was given and any watched `atoms`/`subtrees` id is not currently readable, or `after` cannot be caught up (LV4, LV10), `{ kind: "reset", cursor }`; else `{ kind: "changed", ..., cursor }` if matching changes occurred since `after`; else `{ kind: "ready", cursor }`. |
| LV4 | **Atom sends only which watched places changed, never what changed or who changed it.** A notice is `{ kind: "changed", atoms?, subtrees?, roots?, apps?, asks?, activity?, cursor }` naming only the targets from the current watched set that may need to be read anew (omitting empty lists and false flags), or `{ kind: "reset", cursor }` telling the client to re-read everything it watches. No message ever carries an atom's name, type, doc, `by`, `atoms` count, `from`, or change number (C2, C8). `cursor` is an opaque fixed-length base64url string sealed with the installation's key (A36, A37, A45, with fixed-length encoding as P11's page marks use), sealing the 8-byte store change number and a per-cursor random catch-up limit between 750 and 1,000, with the watcher's user id bound as associated data: it never reveals the change number (C8, TR23), has no exact single-change catch-up boundary, works across Atoms sharing a store, and is sent only inside `ready`, `changed`, and `reset` (never solely because unrelated places changed). As in C7, restoring a store from a copy that later passes `after` cannot be detected from a cursor alone. An `after` string that fails to unseal, belongs to another user, was sealed with a replaced key (A45), is `missed` in the record (C7), or lies further behind `last` than its sealed limit (750 to 1,000 changes, LV10) is never an error: Atom answers `{ kind: "reset", cursor }`. (Because anyone who may write can advance `last`, the catch-up window reveals at most coarse store activity within that randomized range, like the bounds of P11 and SC11.) |
| LV5 | **Only what the watcher may see triggers a notice, and nothing in the secret folders ever does (except target-filtered live `asks: true` under AS10 and `activity: true` under AC6).** No change whose atom or `from` path lies at or below a secret folder, or is a grant list named for one (W14: `sign-in`, `sessions`, `tokens`, `idps`, `uploads`, `archives`, `firings`, `runs`), ever produces a `changed` notice for `atoms`, `subtrees`, `roots`, `apps`, or `after` catch-up, for anyone (administrators included). The only explicit carve-outs are session-only live target-filtered `watch: { asks: true }` (`the-asks.md`, AS10, tracking active waiting asks under `runs` via a pre-change routing snapshot and emitting bare `{ kind: "changed", asks: true, cursor }` strictly to `oldTargets ∪ newTargets`) and session-only live target-filtered `watch: { activity: true }` (`the-activity.md`, AC6, partitioning touched run/firing sources into trigger vs address, skipping `run.entry`/`run.roles`, gating address sources and local process lifecycle nudges strictly to active administrators, throttling separately to ≥ 1,000 ms per connection, and never replaying `runs`/`firings` during `after`). Outside secret folders, evaluated inside one reading (ST18) with the watcher's permissions (P2 to P4, P18; for a token, also its `system.*` permissions, A33): |
| | - **`created` or `updated`**: notifies a watched `atoms` entry for the atom itself where the watcher holds `atom.get` on it (or `atom.list` where its name or type changed, or where `updated` flipped `system` to `true` and the watcher previously held access on its recorded path — then dropping that path if no longer readable); notifies a watched `atoms` entry for its parent where the watcher holds `atom.get` and `atom.list` on the parent and `atom.list` on the atom (or previously held access on a `system` flip); notifies a watched `subtrees` entry `T` (itself or an ancestor) where the watcher holds `atom.get` on `T` (for `T` itself) or `atom.get` and `atom.list` on `T`, `atom.list` on every atom between `T` and the atom, and `atom.list` on the atom itself (P20); notifies `roots` where `parent_id` is null and the watcher holds `atom.list` on it (or where the watcher's own `atom.user.directory` directly under `user.directories` is created, updated, or renamed/retyped away via `was`). |
| | - **`moved`**: notifies the atom's new watched `atoms` parent, `subtrees` entry, or `roots` by the same rule as `created`; notifies its old watched `from` parent (where the watcher holds `atom.get` and `atom.list` on that parent) or watched `subtrees` ancestor (where the watcher holds `atom.get` and `atom.list` on `T` and `atom.list` on every surviving atom down to `from.parent_id`) or `roots` (where `from.parent_id` was null) — **except** when the moved atom has its own closing grant list (`governing(id) === id`, P21) and the watcher does not hold `atom.list` on it (it was already hidden before the move); also notifies `roots` if the watcher's own `atom.user.directory` moved into or out of `user.directories`, and notifies any watched `atoms`/`subtrees` entry whose recorded path lay at or below the moved atom (updating its recorded path if still readable, or dropping its recorded path after that one notice if no longer readable). Never names where the atom moved to. |
| | - **`removed`**: notifies a watched `atoms` parent (where the watcher holds `atom.get` and `atom.list` on that parent), any watched `subtrees` ancestor `T` where the watcher holds `atom.get` and `atom.list` on `T` and `atom.list` on every surviving atom down to the removed atom's parent, any watched `atoms`/`subtrees` entry whose recorded path lay at or below the removed atom (then dropping its recorded path), and `roots` where a root or the watcher's own directory was removed — naming only those watched places and nothing of what went. |
| | - **Permissions (`rbac`, `groups`, `roles`)**: a change to a grant list `rbac/<target>` or a grant inside it notifies a watched `atoms`/`subtrees` entry `W` at or below `<target>` (by `W`'s recorded path) only when no intervening closing grant list lies between `<target>` and `W` (P4, P21) and either the list itself was created or removed or the grant's `name` or `was.name` names the watcher or a group the watcher belongs to (dropping `W`'s recorded path after that one notice if `W` is no longer readable); notifies a watched `atoms` parent or `subtrees` ancestor `T` holding `<target>` (where the watcher holds `atom.get` and `atom.list` on `T` and `atom.list` down to `<target>`'s parent, P20) only when the watcher can now list `<target>`, the grant list itself was created or removed, or the grant's `name` or `was.name` names the watcher or a group they belong to; notifies `roots` for a root `<target>` when the watcher can now list `<target>`, the list was removed, or the grant names the watcher or their group; notifies `apps: true` when an `rbac` change alters access on `registry`, a scope, or an entry (with the same grant filter). A change to `groups/<g>/members/<user>` (including `was.name` or `from.path`) sends `reset` to the affected user(s) alone; removing, moving, or renaming a group or its `members` folder sends `reset` to open watchers with non-empty watched sets; a change to `group/administrators` members or switching off/removing a user also notifies `apps: true` (and watched gateway `subtrees` hosts) only for watchers who hold `atom.get` on an entry with an `app:*` or `runs:*` mark (or a served flow address) written by that user (SH6, SH16, F4). A change to `roles` sends `reset` to open watchers with non-empty watched sets. |
| | - **Apps and Sites (`registry`)**: a change to an `app:*`, `yanked:*`, or `withdrawn:*` mark, a version, or removing an entry/scope notifies `apps: true` only where the watcher holds `atom.get` on that entry (SH7, SH16). A change to a version or a `runs:*`, `yanked:*`, or `withdrawn:*` mark under an entry (or removing the entry) notifies a watched `subtrees` host under `gateway` only where the watcher holds `atom.get` on both the host and that entry (matching GW14) and the host's tracked addresses serve that entry (or the host's scan reached its 256-address cap, LV3). |

### What the shell does with a change

| Rule | |
| --- | --- |
| LV6 | **Views update quietly in place without disrupting what a person is doing.** On `changed` or `reset`, the shell re-reads only the affected resources through the normal API (SH2, W2), sending `X-Atom-Passive: 1` on passive `GET` refreshes (LV2), and updates Preact state in place: no `Waiting` spinner replaces an already-shown view (UX5), scroll position and keyboard focus stay where they are (UX4, UX5), the Inspector preserves its open/closed `"Show source"` state (UX17) without disturbing text selection when `doc` did not change, nothing typed (in ⌘K or future forms) is cleared, and open ⌘K search results and apps stay frozen until ⌘K is closed so items never shift under the cursor. Quiet in-place refreshes are silent to screen readers (no `aria-live` on lists, columns, or fields); only the disruptive notices of LV7 are announced politely (`role="status"`). If the currently focused row or control in a surviving list is removed, focus moves to the next surviving row, else the previous surviving row, else the parent's chosen row (in columns) or the view's title (in a stack or empty list) — never to `document.body` (UX4). Paginated lists (Sites hosts and host address trees, H15) re-read up to the pages already loaded (at most 5 pages) rather than truncating back to page 1, and keep existing rows and Sites' `served` summaries visible while fresh answers are in flight. A failed background refresh never wipes an already-shown view or raises a failure banner (UX5 failure banners stay for user-initiated actions). At most one refresh is in flight per resource (further notices while one is on its way combine into a single follow-up), with at least 250 ms between refreshes of the same resource. |
| LV7 | **Each view handles edits, moves, and removals in people's words.** Home refreshes `"In My Atoms"` (`atoms: [directory]`, UX12) and its apps list (`apps`); Atoms refreshes first-level groups (`roots` or `My Atoms`), affected open columns (`atoms`), and the chosen atom's inspector and apps (`atoms` / `apps`); Sites refreshes its host list (`gateway`) and an open host's tree and `served` answers (`subtrees`). Renaming the viewed atom or open host updates `document.title` (UX4) alongside the top bar and crumbs. If a user viewing `My Atoms` alone at `/atoms` (`mineOnly`, UX9) gains another root, they stay inside `My Atoms` (updating the address to `/atoms/<directory>` with `replaceState`). On a phone or tablet stack, if a document currently shown by its inspector gains its first child (UX11, UX13), the inspector stays open (updating its `"Inside"` row in place rather than snapping away mid-read, with `"Inside"` opening the list and Back returning to the inspector); if a document's `{ inside: true }` list loses its last child, it transitions calmly to its inspector. When the chosen atom in Atoms moves to another parent and both it and every ancestor on its new way (up to `My Atoms` where inside one's own directory, SC2, UX9) remain readable, its crumbs and columns update to its new way while keeping it chosen at `/atoms/<id>` (SC1), scrolling the rightmost column into view on a wide screen if its depth grew (UX1); if it moves under an ancestor the user may not get, SC2 treats it as unavailable. When the atom being viewed in Atoms, or the host open in Sites, is removed or becomes unreadable (`404` on refresh, or unreadable ancestor per SC2), the shell clears any phone inspector (`about`), document list (`inside`), or open app state, steps up to the nearest surviving readable parent (or `/atoms` / `/sites`) without leaving the missing atom or an overlay over it one step behind in Back history (stepping back to the surviving parent where arrived from it, else replacing the history entry), moves focus to the view's title, and shows one polite status notice in the same words for both removal and lost access (W3, SC2: `"What you were viewing is no longer available."`), cleared on the next navigation. While an app is open in its frame (SH8), editing its atom updates the atom's name in the band and frame title (SH17, UX9) without reloading or disposing the frame; if the atom is removed or becomes unreadable (`404`), the shell disposes and closes the frame (SH11) and steps up with `"What you were viewing is no longer available."`; if the app is taken back or no longer opens that atom (SH16, absent from `GET /api/v1/apps?for=<atom>`), the shell disposes and closes the frame (SH11), returns to the atom's view without leaving the app step in Back history, focuses the view's title, and shows `“<app name>” is no longer available.` If a consent sheet (SH13) is open when its atom or app disappears, the shell closes the sheet, restores focus, and handles the removal as above; if the atom is renamed or moved or the app's grants change, the sheet updates its wording in place (or closes if grants expanded so the user reviews the new permissions). When Atom closes the connection with `4401` (or `GET /api/v1/me` returns `401` after `1006`, LV8), the shell forgets everything (SC3), closes any open app, shows sign-in at `/`, and displays `"You were signed out. Sign in again."` (UX6). |

### Reconnecting, background tabs, and several Atoms

| Rule | |
| --- | --- |
| LV8 | **The shell reconnects with backoff, pauses when hidden, and catches up on return.** After an unexpected close (a network drop, `1001` when Atom stops, or `4429`), the shell reconnects with exponential backoff and ±25% jitter (1 s, 2 s, 4 s, 8 s, 16 s, capped at 30 s, resetting the backoff only once `ready`, `changed`, or `reset` is received), sending its last `cursor` as `after` on the first `watch` message; it never reconnects after `4401` (signs out), `4403`, `4400`, or `1009`. Because browsers report a `401` upgrade refusal as close code `1006`, on a `1006` close the shell checks `GET /api/v1/me` (with `X-Atom-Passive: 1`): if `401`, it signs out as for `4401` (LV7) instead of retrying; otherwise it retries with backoff. Returning online (`online` event) or returning to a hidden tab (`visibilitychange` to visible) cancels any backoff wait and reconnects at once. When a tab stays hidden for 30 seconds, the shell closes its WebSocket (`1000`) and stops any pending reconnect timer so background tabs hold no connection and spend no battery; on becoming visible again it reconnects with its last `cursor` (catching up via `changed` or refreshing cleanly on `reset`). A brief disconnect (up to 30 seconds) stays completely silent and never wipes what a view already shows; if a visible tab remains disconnected past 30 seconds (or stopped permanently on `4400`, `4403`, or `1009`), it shows one calm info banner (`"Live updates paused — Atom can’t be reached."` with `"Try again"`, yielding to any active UX5 failure banner and clearing automatically on reconnect). |
| LV9 | **Several Atoms on one store stay in step without extra polling.** Live updates runs its own dedicated in-process follower of the record of changes (C7) — independent of `triggers/follow.ts`, so it works even on stores without `triggers` or `firings` and starts at `last` rather than `first - 1`. When the first watcher registers (`0 -> 1` watchers), the follower initializes its position from that `watch`'s reading (`L_watch`), and each watcher records `since = L_watch` so follower passes skip `change.number <= watcher.since`; when the last watcher closes (`1 -> 0`), the follower clears its position and performs zero store reads until a new watcher opens. While at least one watcher is open, the follower reads inside one `kernel.reading` (ST18): nudged after an outermost local write transaction commits (never inside a transaction and never on rollback, batched over 100 ms), and looking once a second so writes made by another Atom on the same store (C5) arrive within about a second and lapsed sessions/tokens are reaped on a quiet store (LV2). On `store.busy` (ST11), the follower retries on the next tick; on `store.too_new` (ST12), it stops following, logs once, and closes open watchers with `1001`. No store table or format is added, and writing an atom does zero extra store work. When Atom stops, it closes every open WebSocket with `1001` before stopping its HTTP server. |

### Cost bounds

| Rule | |
| --- | --- |
| LV10 | **What watching costs is bounded on the server.** Atom holds at most 16 open connections per user (across all of that user's sessions and tokens, including upgraded sockets still inside LV2's 5-second guard window) and at most 256 open connections in all; it also limits WebSocket upgrades to at most 30 per 10 seconds per user across reconnects. Past any of these limits, the HTTP upgrade is refused with `429 watch.too_many`, `Retry-After: 5`, and `{ error: "watch.too_many", wait: 5 }` (not logged, W5). Inbound frames are at most 4 KiB (`maxPayloadLength`; larger closes with `1009`), hold at most 32 `atoms` and 4 `subtrees` (`4400`), and are accepted at most 20 `watch` messages per 10 seconds per connection and 30 per 10 seconds per user (`4429`). Outbound notices per connection are batched over 100 ms; if a slow client's buffered outbound bytes exceed 64 KiB, pending notices collapse to a single `reset`, and if the socket remains above 64 KiB or cannot drain for 5 seconds, Atom closes it with `4429`. WebSocket protocol pings reap dead connections after 60 seconds idle (`idleTimeout`). Each follower pass reads at most 10,000 changes (as TR24); falling behind (`missed: true`) broadcasts `reset` to all watchers with non-empty watched sets and resumes at `last`. Each `watch` with `after` reads at most 1,000 changes (capped by the cursor's randomized 750 to 1,000 limit, LV4) and runs at most 100 permission checks (`can`) and 1,000 group-grant lookups (P13, P14), answering `reset` if exceeded. Across all open connections in one follower pass, Atom caches `(user, governing_list, permission)` verdicts, skips targets already marked changed for a connection, and enforces both per-connection caps (100 `can` / 1,000 group-grant lookups) and a global per-pass cap (1,000 `can` / 10,000 group-grant lookups across all connections); any connection that hits either cap receives `reset` instead of more checks. Every store read finishes inside `kernel.reading` before any socket write begins, so network I/O never holds a store snapshot. |

## What it is not

| | Why not |
| --- | --- |
| Activity (live processes, runs, triggers) | Part 1 built in `the-activity.md` (`AC6` in `src/server/watch/activity-watch.ts` and `hub.ts`: session-only, target-filtered, ≥ 1 s throttled `watch: { activity: true }`); Part 2 shell integration (`AC12`) designed, next. |
| Live updates inside an app's sandboxed frame | An app's token is bound to one place (SH10, SH14) and LV2 refuses atom-bound tokens and `Origin: null`. Live updates for apps can be designed when an app needs them. |
| Raw change stream for non-administrators | `GET /api/v1/changes` stays the administrators' alone (C8). Others receive only invalidation notices for places they watch, never raw `Change` rows. |
| Changes to a user's own app choices or consents (SH15) | Those lie under `sign-in`, a secret folder (W14). Keeping W14 absolute — no secret-folder change ever emits a notice — avoids any exception in the security boundary; the tab that made the choice already knows, and other tabs pick it up on next open. |
| Live keystroke merging in documents | Live updates refreshes atom lists and inspector views when an atom changes; simultaneous text merging is not part of Atom. |
| Push notifications when Atom is closed | Watching runs while a tab is open and visible (LV8). System push notifications when the browser is closed are not here. |

## In the code

No new store table, index, or store format was added.

| | |
| --- | --- |
| `src/kernel/kernel.ts` | doc-free `place(id)`, `placeByUrn(urn)`, `isMember(user, group)`, budgeted `canBudgeted(...)` with shared verdict cache and P14-style group-grant counter, and post-commit `onCommit(...)` hook (fired only after the outermost write transaction that recorded a change commits) |
| `src/server/store/sessions.ts`, `tokens.ts`, `signin/who.ts` | read-only `sessionStandsByDigest`, `tokenStandsById`, and `X-Atom-Passive: 1` / passive `askerOf` opt-out that never writes `used` (A30, LV2) |
| `src/server/serve.ts`, `start.ts` | `Bun.serve({ websocket })` alongside `routes` and `fetch`, `429 watch.too_many` (`Retry-After: 5`), and closing all open WebSockets with `1001` before `server.stop()` |
| `src/server/watch/cursor.ts` | fixed-length opaque base64url cursor sealed with the installation's key (`A36`, `A37`, `A45`), 8-byte change number + 2-byte random catch-up cap (750–1,000) |
| `src/server/watch/match.ts`, `asks-watch.ts`, `activity-watch.ts` | permission-aware change matcher inside one `kernel.reading` (ST18): secret-folder exclusion (W14), post-revocation path drop, P4/P18/P20/P21 RBAC rules, gateway 256-address scan + registry marks (`app:*`, `yanked:*`, `withdrawn:*`, `runs:*`), per-connection and global budgets, session-only live target-filtered `asks: true` matching with pre-change routing snapshot (AS10), and session-only live target-filtered `activity: true` matching with trigger/address partitioning and cache-miss accounting (AC6) |
| `src/server/watch/hub.ts` | `GET /api/v1/watch` upgrade order (LV1), guard/frame/rate/connection/backpressure bounds (LV2, LV3, LV10), independent follower with 0→1 seeding and 0 reads at idle, post-commit 100 ms local nudge, separate ≥ 1,000 ms `activity` throttle slot with admin-only `flows.onLifecycle` nudges (AC6), 1 s cross-Atom & lapse tick, and immediate local revocation reap (LV9) |
| `src/shell/live.ts`, `live-sync.ts` | the shell's single WebSocket client (`GET /api/v1/watch`), reactive watched-set sync, `Coalescer` (at most one in flight, ≥ 250 ms gap), backoff with jitter, 30 s hidden-tab pause, 30 s silent disconnect grace period + calm paused banner, `useListFocus` focus recovery, and global `apps`/`roots`/`way`/`opened`/`asking` in-place reactions (LV6 to LV8) |
| `src/shell/api.ts`, `address.ts`, `session.ts`, `first-level.ts`, `names.ts`, `opening.ts`, `state.ts`, `ui/components.tsx`, `views/*` | `X-Atom-Passive: 1` passive GETs, `stepUpFromGone`/`leaveRevokedApp`/`leaveEmptyDocumentList` history cleanup, fresh grant verification before consent, `LiveBanner` yielding to active UX5 failure banners, quiet in-place refreshes in Home/Atoms/Inspector/Sites, frozen ⌘K apps snapshot, and remote sign-out notice on SignIn |
| `contract/model.ts`, `src/shell/words.ts` | `watch.too_many` (`429`) in `ErrorCode` and people's words (UX6), plus `VIEW_GONE`, `appGone`, and `LIVE_PAUSED` |

## What other rules gained

Part 1 landed the server-side updates in `the-api.md` (W1, W11, W13, W22, `429 watch.too_many`),
`who-is-asking.md` (A30, A33), `failures.md`, `the-record-of-changes.md`, and
`the-shell-and-its-apps.md` (SH3). Part 2 landed the shell-side updates in
`the-shell-and-its-apps.md` (SH2, SH16), `the-shell-screens.md` (SC2), and
`the-shell-for-people.md` (UX5, UX17).

## Where it is tested

Rules LV1 to LV5, LV9, and LV10 are tested in `src/server/watch.test.ts` and
`src/server/one-program.test.ts` (compiled binary); rules LV6 to LV8 are tested in
`src/server/shell-live.test.ts` (headless Chrome with real password sign-in sessions):

| Rule | What the tests prove |
| --- | --- |
| LV1, LV2 | `watch.test.ts`: upgrade check order (`421` wrong Host, gateway host non-upgrade, `400` bad forwarded, `403 request.forged` on `Origin: null` including with an app token and no `ACAO: null`, `204` `OPTIONS`, `405` `POST` with `Allow: GET, HEAD`, `403 sign_in.way_off` plain HTTP from another host, `401` unknown/ended session clearing cookie and unknown/ended token, `403 request.forged` missing/other `Origin`, `403 permission.denied` guest/bound/missing `atom.get` or `atom.list`, `400` plain `GET`/`HEAD`/incomplete upgrade); session guard (`4403` wrong guard, binary/malformed first frame, timeout); watching and `X-Atom-Passive: 1` `GET`s never advance `session.doc.used` while non-passive `GET` and non-`GET` do; immediate `4401` on local sign-out (dropping queued notices), token end, and user off/remove (including multi-change transactions); wall-clock idle lapse closing `4401` on a quiet store. `one-program.test.ts`: `GET /api/v1/watch` end-to-end in the compiled binary |
| LV3, LV4 | `watch.test.ts`: `watch` replacing previous set on the same socket; `4400` on `guard` on bearer token or later session frame, `after` on later frame, binary frame, > 32 `atoms` (counted as sent), > 4 `subtrees`, unknown field; silent `ready` for nonexistent/forbidden/secret-folder ids; 51-char fixed-length opaque `cursor` with no raw `Change` fields; `after` catch-up (`changed`), `after` on removed/revoked atom (`reset`), tampered/cross-user/`missed`/>1,000-behind `after` (`reset`); cursor valid across a second Atom on the same store |
| LV5 | `watch.test.ts`: secret-folder writes (and secret-folder grant lists) emit nothing even to root; hidden sibling/subfolder creates, updates, deep removes, and moves of already-closed children emit nothing; hidden `system: true` updates and unshared-root moves emit nothing to non-admins; visible child move out notifies old parent without destination; watched ancestor remove notifies descendant; post-revocation path drop prevents future moves/removals/`rbac` edits from notifying Eve; `P4` ancestor `rbac` isolation; private `registry` `rbac` creation emits nothing to unauthorized `apps` watchers; renamed grant (`was.name`), `roles` reset (skipping empty `watch: {}`), `groups` member reset (user-scoped), `My Atoms` create/rename/move/remove, direct `rbac`/`groups` watchers, `doc.system` flip on `atoms` and `subtrees` (including simultaneous rename), and `app:*`/`yanked:*`/`withdrawn:*`/`runs:*` + `group/administrators` marker/flow-writer loss (`GW14`, `F4`, including entry with > 200 versions) |
| LV6, LV7, LV8 | `shell-live.test.ts`: `Coalescer` single-in-flight & ≥ 250 ms gap; quiet in-place updates with zero `.waiting` flashes, zero `/api/v1/changes` polls, `X-Atom-Passive: 1` leaving `session.doc.used` untouched, focus recovery (next row → previous row → parent column row, never `document.body`), Inspector `"Show source"` + text selection preserved when `doc` unchanged, ⌘K typed text & apps list frozen while open, failed background refresh never wiping view or raising a failure banner; Home (`In My Atoms` + `Apps`), Atoms rename (`document.title`), move (crumbs & columns, plus move under unreadable ancestor stepping up with `VIEW_GONE`), delete (step up with `VIEW_GONE`, focus on title, clean Back history including from app overlay), `mineOnly` → `/atoms/<dir>` `replaceState`, phone stack document inspector staying open on first child & `{ inside: true }` transitioning calmly to inspector on last child removed, Sites live host/address/served version/rename/removal; open app frame updating band & title without iframe reload, closing cleanly on revocation (`appGone`) and atom removal (`VIEW_GONE`), Consent sheet live rename & closing on grant expansion; real `4401` remote sign-out (`Sign in again`), 30 s hidden-tab pause & `after` cursor catch-up on return, 30 s disconnect banner (`LIVE_PAUSED`) + `"Try again"`, permanent `4403` stop, and `1006` + `401 /api/v1/me` sign-out |
| LV9 | `watch.test.ts`: nested savepoint rollback does not fire `onCommit`; zero live-update store reads before first watcher and after `1 -> 0` close; two Atoms sharing one SQLite file deliver cross-Atom writes within ~1 s and cross-Atom cursor catches up; independent follower works on a store without `triggers`/`firings`; `server.stop()` closes open sockets with `1001` promptly |
| LV10 | `watch.test.ts`: per-user cap (counting pre-guard sockets), global cap, and 31st upgrade in 10 s refused `429 watch.too_many` (`Retry-After: 5`, `{ error, wait: 5 }`); > 4 KiB frame closes `1009`; > 20 `watch` frames in 10 s closes `4429`; 50-write burst batches into one notice; 1,000-group grant list budget triggers `reset` without blocking; RBAC `(a)` loop respects `governing`/`isMember` budget |

Not shown by a test: `store.busy` / `store.too_new` follower handling (follows `triggers/follow.ts`'s `TR13` pattern); slow-client > 64 KiB socket-buffer backpressure collapse and 5 s stall `4429` close (probed against Bun 1.4.5's `getBufferedAmount` and `drain`); 256-address gateway `subtrees` scan cap; replaced installation key (A45) cursor reset; multi-page (> 1 page, up to 5) Sites passive refresh pagination; `LiveBanner` yielding to an active UX5 failure banner; `online` event immediate reconnect; Consent sheet closing on atom/app disappearance; rightmost-column scroll-into-view when depth grows on a move.

## Related

- `the-record-of-changes.md`: the record of changes that live updates follows (C1 to C9)
- `the-triggers-by-a-change.md`: how Atom follows the record of changes for triggers (`src/server/triggers/follow.ts`, TR15 to TR24)
- `permissions.md`: who may list and get atoms, sealed page marks, subtrees, governing lists (P1 to P23)
- `who-is-asking.md`: sessions, `idle_days`, `used`, tokens, and the installation's key (A1 to A56)
- `the-api.md`: `Origin`, `X-Atom-Guard`, `ATOM_ORIGINS`, and the secret folders (W10 to W14)
- `the-shell-and-its-apps.md`: the shell's CSP, apps, consent, and sandboxed frames (SH1 to SH20)
- `the-shell-screens.md`: addresses, Sites, and ⌘K (SC1 to SC13)
- `the-shell-for-people.md`: quiet updates, focus, phone stack, and people's words (UX1 to UX19)
- `the-asks.md`: target-filtered `watch: { asks: true }` (AS10 built in `src/server/watch/asks-watch.ts`; AS14 shell reconnect next)
- `the-activity.md`: session-only, target-filtered, ≥ 1 s throttled `watch: { activity: true }` (`AC6` built in `src/server/watch/activity-watch.ts`; `AC12` shell integration designed, next)
- `../where-is-atom-today.md`: step 7 and what is built or designed
