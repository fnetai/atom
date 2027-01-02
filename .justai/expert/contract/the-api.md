---
tags:
  - atom
  - contract
  - api
  - http

summary: |
  The HTTP surface of Atom: each request is one operation, JSON in and JSON out, under
  /api/v1. Before an operation the API asks whether the user holds the permission for it,
  on every atom the operation touches; grant lists keep their names and places; an atom the
  user may not see is answered like one that is not there; a failure is answered with its
  name; every answer of the API is JSON that no cache keeps. Rules W1 to W24: GET /health and how an
  answer and a failure look are built, the requests about atoms, reading and changing,
  setting up and signing in with a password, one's sessions, tokens, password and second
  step, another's for the administrators, the second step of signing in, passkeys, OpenID
  providers (signing in, linking one, and looking after them), proof by a passkey or a provider, other origins let in by the
  start settings, and a token for programs as the one who asks.

queries:
  # Questions
  - "navigator.credentials.get"
  - "navigator.credentials.create"
  - "POST /api/v1/sign-in/passkey/challenge"
  - "/api/v1/me/ways/passkey/options"
  - "POST /api/v1/sign-in/passkey"
  - "/api/v1/me/ways/passkey"
  - "GET /api/v1/sign-in/provider/:id"
  - "/api/v1/sign-in/provider/:id/return"
  - "/api/v1/sign-in/providers"
  - "/api/v1/sign-in/settings"
  - "PUT /api/v1/sign-in/settings input.invalid"
  - "input.invalid when removing a passkey"
  - "Why can't I remove my last way to sign in?"
  - "/api/v1/me/proof/passkey"
  - "/api/v1/me/proof/provider/:id"
  - "#atom-proof"
  - "/api/v1/me/ways/provider/:id"
  - "502 provider.unreachable"
  - "WebAuthn over HTTP"
  - "Let a web app on another origin call Atom"
  - "POST /api/v1/sign-in/step"
  - "401 sign_in.step_required"
  - "/api/v1/me/ways/app"
  - "/api/v1/me/ways/app/confirm"
  - "/api/v1/me/ways/recovery"
  - "DELETE /api/v1/users/:id/ways/:way"
  - "Add an authenticator app over HTTP"
  - "Remove another user's second step"
  - "/api/v1/me/tokens"
  - "POST /api/v1/me/tokens"
  - "DELETE /api/v1/users/:id/tokens"
  - "409 token.too_many"
  - "What is the HTTP API of Atom?"
  - "Which permission does an operation of the API need?"
  - "How does the API of Atom answer a failure?"
  - "Can I find out through the API whether an atom exists that I may not see?"
  - "How do I page through a list in the API of Atom?"
  - "How do I avoid overwriting someone else's change through the API?"
  - "Does the API of Atom allow requests from other origins?"
  - "How large can a request to Atom be?"
  - "Who may change who may do what on an atom?"
  - "What does a move or a remove ask for?"
  - "Can sharing an atom lock the administrators out?"
  - "Does the API of Atom speak HTTP/2?"

  # Noun/keyword phrases
  - "HTTP API"
  - "/api/v1/atoms"
  - "/api/v1/me"
  - "/health"
  - "ETag If-Match revision"
  - "after and limit"
  - "status codes"
  - "CORS"
  - "Access-Control-Allow-Origin"
  - "Access-Control-Allow-Credentials"
  - "OPTIONS preflight"
  - "Vary Origin"
  - "No 'Access-Control-Allow-Origin' header is present on the requested resource"
  - "405 method.unknown for OPTIONS"
  - "rules W1 to W24"
  - "Why does a list answer 503 store.busy?"
  - "/api/v1/roots"
  - "/api/v1/urn"
  - "subtree over HTTP"
  - "closed folders in a subtree"
  - "Which requests does the API answer today?"
  - "Cache-Control no-store nosniff"
  - "Bun.serve"
  - "grant list name"
  - "urns of Atom"

  # Imperative/task forms
  - "Read an atom over HTTP"
  - "Update an atom over HTTP"
  - "PATCH /api/v1/atoms/:id"
  - "Remove an atom over HTTP"
  - "DELETE /api/v1/atoms/:id"
  - "Make a grant list over HTTP"
  - "Make a user over HTTP"
  - "Sign in with a password over HTTP"
  - "X-Atom-Guard"
  - "POST /api/v1/sign-out"
  - "Sign out of Atom"
  - "/api/v1/me/sessions"
  - "Change a password over HTTP"
  - "End another user's sessions"
  - "401 sign_in.again"
  - "429 sign_in.too_many Retry-After"
  - "403 request.forged"
  - "401 session.ended"
  - "src/server/changes.ts"
  - "Read an atom by its urn over HTTP"
  - "Check a permission on an atom over HTTP"
  - "Create an atom over HTTP"
  - "List the children of an atom over HTTP"
  - "Move an atom over HTTP"
  - "Share an atom with a user over HTTP"

  # Symptoms
  - "404 for an atom that is there"
  - "412 atom.changed"
  - "401 token.ended"
  - "401 token.unknown"
  - "403 permission.denied"
  - "413 atom.too_large"
  - "429 sign_in.too_many"
  - "429 watch.too_many"
  - "429 search.too_many"
  - "watch.too_many"
  - "GET /api/v1/watch"
  - "GET /api/v1/me/asks"
  - "GET /api/v1/me/home"
  - "GET /api/v1/me/shares"
  - "GET /api/v1/me/asks/<id>"
  - "POST /api/v1/runs/<id>/answer"
  - "422 ask.invalid"
  - "GET /api/v1/activity/runs"
  - "GET /api/v1/activity/runs/<id>"
  - "POST /api/v1/runs/<id>/cancel"
  - "GET /api/v1/activity/triggers"
  - "GET /api/v1/activity/processes"
  - "POST /api/v1/activity/processes/:id/end"
  - "409 run.over"
  - "409 process.over"
  - "GET /api/v1/vault"
  - "GET /api/v1/vault/targets"
  - "PUT /api/v1/vault/:name"
  - "DELETE /api/v1/vault/:name"
  - "DELETE /api/v1/vault/:name/versions/:n"
  - "POST /api/v1/vault/:name/versions/:n/reveal"
  - "POST /api/v1/welcome"
  - "POST /api/v1/welcome/take"
  - "GET /api/v1/me/recoveries"
  - "DELETE /api/v1/me/tokens"
  - "POST /api/v1/approvals"
  - "409 vault.full"
  - "409 vault.bound"
  - "410 vault.gone"
  - "429 vault.too_many"
  - "409 update.homebrew"
  - "409 update.managed"
  - "409 update.remote"
  - "409 meaning.locked"
  - "409 meaning.needs_consent"
  - "409 meaning.busy"
  - "502 meaning.unavailable"
  - "421 request.misdirected"
  - "400 page.invalid"
  - "413 request.too_large"
  - "413 with an empty body"
  - "409 atom.kept"
  - "409 grant.fixed"
  - "400 atom.urn_invalid"
  - "409 atom.too_many"
  - "404 path.unknown"
  - "405 method.unknown"
  - "500 server.failed"
  - "ambiguous root path; address by id"
  - "place: true in GET /api/v1/roots"
  - "Why is parent_id null for an atom that is not a root?"
  - "PATCH /api/v1/me/ways/:id"
  - "Rename a passkey over HTTP"
---

# The API

The rules are here first, and their tests come with the code. The tests ask a running Atom
by HTTP.

Built so far, in `src/server/`:

- `GET /health` (W19), the failures answered before a request is looked at (W5, below), and
  how every answer looks (W22); other origins let in by the start settings, and never
  with the cookie (W13, `serve.ts`).
- The requests about atoms that read (`atoms.ts`): an atom by its id, a child, a root, by
  its urn; the children, the roots and a subtree as the user; `can` (W1 to W4, W7, W8's
  `ETag`, W14).
- Setting up, signing in with a password, signing out, and who asks by a session
  (`signin/`): W10 to W12, W15 (with a session its `session`, its `guard` and its `directory`, which a token is not
  told, with a token its `token`).
- One's sessions, tokens and ways, a new password, and another user's sign-in for the
  administrators (`yours/`): `/api/v1/me/sessions`, `/me/tokens`, `/me/ways`, the second
  step (`/me/ways/app`, `/me/ways/app/confirm`, `/me/ways/recovery`, `/me/ways/:id`) and
  passkeys (`/me/ways/passkey/options`, `/me/ways/passkey`),
  `/me/password`, `/api/v1/users/:id/sign-in`, `/users/:id/sessions`, `/users/:id/tokens`,
  `/users/:id/password`, `/users/:id/ways/:way`.
- The second step of signing in, `/api/v1/sign-in/step`, and signing in with a passkey,
  `/api/v1/sign-in/passkey/challenge` and `/api/v1/sign-in/passkey` (`signin/`,
  `passkeys.ts`, A18 to A22).
- Who asks by a token (`signin/`, `store/`), and what it may do on every request
  that asks a permission (`asker.ts`, A33).
- Signing in with an OpenID provider, `/api/v1/sign-in/provider/:id` and `/return`
  (`signin/provider.ts`, `oidc.ts`, A23 to A26); linking one, `/me/ways/provider/:id`; the
  providers for the administrators, `/api/v1/sign-in/providers` and `/:id`
  (`yours/providers.ts`).
- The settings of sign-in, `GET` and `PUT /api/v1/sign-in/settings` (`yours/settings.ts`,
  A44); one's last way kept (`yours/kept.ts`, A38, A44).
- Proof by a passkey or a provider, `/me/proof/passkey/options`, `/me/proof/passkey` and
  `/me/proof/provider/:id` (`yours/proof.ts`, `signin/proof.ts`, A27).
- The requests about atoms that change something (`changes.ts`): create, update, move,
  remove, each in one transaction with what it asks (W2 to W6, W8, W9, W14, W16 to W18, W21, and of
  `who-is-asking.md` A3, A5 and A48 to A50 as far as a request makes, changes or removes a
  user), W23.

A request is asked by the user of its token, or of its session, or by the guest, who holds
what is granted to it or to `unauthenticated` (A2).
The tests of the requests about atoms ask as a user they choose, as a program would. A body
over 40 mebibytes (four times the longest archive, G19, and never less than 10) is refused by
Bun itself, before Atom sees the request: `413` with nothing in it, whatever its `Host`; a shorter one that is too long for its request is refused by
name (W9).

The HTTP API of the old Atom is not carried over
(`the-contract-of-atom.md`); this is a new one, made for the model as the contract states
it.

The kernel answers whoever calls it. The API is where a request from outside becomes a call:
it finds out who is asking (`who-is-asking.md`), asks whether they may, calls the kernel,
and decides what of the answer is shown.

## The requests about atoms

| Request | Does | Asks for |
| --- | --- | --- |
| `GET /api/v1/atoms/:id` | `get` | `atom.get` on the atom |
| `GET /api/v1/atoms/:id/child/:name`, `GET /api/v1/roots/:name` | `child` (for a caller limited to places, `:name` resolves among those places, answering `400 input.invalid` with hint `"ambiguous root path; address by id"` when two share the name) | `atom.get` on the atom found |
| `GET /api/v1/urn/:urn` (the urn written with `%2F` for each `/`) | `byUrn` | `atom.get` on the atom found |
| `GET /api/v1/atoms/:id/children` | children as the user | `atom.get` and `atom.list` on the parent; `atom.list` on each child shown |
| `GET /api/v1/roots` | the roots as the user (for a caller limited to places, `{ id, name, type, path: [id], place: true }` for each maximal readable place without reading roots) | `atom.list` on each root shown; for a place-limited caller, `atom.get` on each place named |
| `GET /api/v1/atoms/:id/subtree` | a subtree as the user | `atom.get` and `atom.list` on the atom; `atom.list` on each atom shown |
| `POST /api/v1/atoms` | `create`: `201` with the atom | `atom.create` on the parent; `system.create` on `system` for a root |
| `PATCH /api/v1/atoms/:id` | `update` (when called by an app's own `mode: "edit"` token on that exact `:id` and `doc.text` changed, reconciles that app's draft after commit: deletes it if its text matches what was saved, rebases `(revision, base)` if a newer draft shares the prior `sha256` base, or leaves another-base draft untouched; session/agent updates never touch drafts, `FL15`) | `atom.edit` on the atom; to change a user's name or whether it is off, `system.edit` on `users` (A5) |
| `POST /api/v1/atoms/:id/move` | `move` | `atom.delete` on the atom where it is, `atom.create` on the new parent, and `atom.share` on the atom when what governs it changes |
| `DELETE /api/v1/atoms/:id` | `remove`: `{ "removed": id, "bin": binId \| null }`; moves eligible subtrees (below a user's directory or a non-seed root, <= 5,000 atoms and <= 32 MiB, no system atom, disallowed control-plane type at any depth, user directory, W18 reserved URN, or unreadable grant-listed descendant) to the Bin for 30 days (`?bin=required` refuses `bin.not_allowed` / `bin.too_large` / `bin.full` instead of deleting permanently; without `?bin=required`, an ineligible, oversize, or full-Bin delete deletes permanently with `bin: null`; Bin is always required for agents and over MCP) | `atom.delete` on the atom and on every atom below it that has a grant list of its own (`W23`), plus `atom.get` on every grant-listed atom in the subtree to enter the Bin |
| `POST /api/v1/atoms/:id/copy` | `copy`: `201` with the copied root atom (`{ parent_id, name? }`; without `name`, takes the next free sibling name `"Name 2"`, …); <= 1,000 atoms and <= 16 MiB, 1 at a time per user (`429 copy.busy`), drops URNs, rewrites internal `ref: true` references, applies strict replacement grant lists on every copied atom that had one (root included), and refuses `403 permission.denied` (`atom.get`) before writing if the copier could not read the copy | `atom.get` on every atom in the subtree and `atom.create` on `parent_id` (`system.create` for a root) |
| `GET`/`DELETE /api/v1/me/bin`, `DELETE /api/v1/me/bin/:id`, `POST /api/v1/me/bin/:id/restore`, `GET`/`DELETE /api/v1/bin`, `DELETE /api/v1/bin/:id`, `POST /api/v1/bin/:id/restore`, `POST /api/v1/bin/:id/undo` | session-only Bin doors (`A34`, `W11` CSRF guard on mutations, `Origin: null` refused pre-auth): list, delete for good, empty, Undo (deleter, 10 minutes — `409 bin.undo_over` after, `409 bin.place_gone` when original parent is gone — exact original place & grant lists with gone principals/roles omitted and empty lists kept, T1 + top T6 + T7 only, root revision +1), and Restore (owner or active administrator, same IDs, T1 + top T6 + T7 only, My Atoms fallback on missing/moved/unwritable/T6/H17 parent with `moved_to_my_atoms: true`, free sibling rename, taken URNs dropped, root revision +1, strict replacement grant lists + `former_shares` up to 1,000) | session (`A34`); `/api/v1/bin*` requires an active administrator (`system.get` / `system.edit` / `system.delete`); Undo requires `atom.create` on `from_parent` (`system.create` for a root) |
| `GET /api/v1/atoms/:id/links` | what the atom links to: `?kind=` (`link`, `quote`, `supersedes`, `ref`, `trigger`), no `limit`; returns `{ key, id, name, path, names, kind }` per kind row (`names` clipped to highest readable place like `backlinks`; `GR4`, `GR9`, `GR10` in `the-meaning-and-relations.md`) | `atom.get` on the atom and on each atom shown; no guest, no app token |
| `GET /api/v1/atoms/:id/backlinks` | what links to the atom: `?limit=` 1 to 100 (50), `?kind=` (`link`, `quote`, `supersedes`, `ref`, `trigger`; `GR4`, `GR9`, `GR10`) | the same |
| `GET /api/v1/atoms/:id/related` | related atoms and why: `?limit=` 1 to 50 (20), `?beyond=true` (`GR5`, `GR8`, `GR9`, `GR10`: includes `"mentions"`, `"mentioned by"`, `"takes the place of"`, `"replaced by"`, and `"shares tag"` with visible winning `tag`; `beyond=true` omits all step-1 neighbours) | the same |
| `GET /api/v1/tags` | visible-only tags with visible counts: `?prefix=`, `?limit=` 1 to 100 (50), `?under=` (`GR8` in `the-meaning-and-relations.md`) | `atom.get`; no guest, no app token |
| `GET /api/v1/tags/notes` | visible-only notes carrying a tag: `?tag=` (required), `?limit=` 1 to 100 (50), `?under=` (`GR8`, `SM16`; includes `common: boolean` when on more than half of visible markdown notes within bounds, and `superseded?: true` when a visible non-mutual newer note supersedes a note; sign only, no reorder) | the same |
| `GET /api/v1/system/meaning` | Search by meaning state: non-administrators get `{ enabled, disclosure, notice_pending }`; administrators also get config/status fields (never API keys; `SM11`) | session (`A34`; `Origin: null` refused pre-auth per `W13`) |
| `POST /api/v1/system/meaning/probe` | probes literal `http://127.0.0.1:11434` `/api/tags` and `/api/show` (`SM11`) | active administrator session with guard (`W11`; `Origin: null` refused pre-auth per `W13`) |
| `POST /api/v1/system/meaning` | `enable_local_ollama` (no password), `enable_typed` (`A27` proof), `rebuild`, `retry`, `disable` (no password; `SM11`, `SM12`); single-flight `409 meaning.busy` checked before proof | active administrator session with guard (`W11`; `A27` proof for `enable_typed`; `Origin: null` refused pre-auth per `W13`) |
| `POST /api/v1/system/meaning/notice` | marks the current outside-service notice epoch as seen for this signed-in user (`SM11`) | session with guard (`W11`; `Origin: null` refused pre-auth per `W13`) |
| `GET /api/v1/atoms/:id/can/:permission` | `can`, for the one who asks: `{ "permission", "held" }` | `atom.get` on the atom |
| `GET /api/v1/me` | who is asking (W15): `{ "user": { "id", "name" }, "guest" }`, and with a session its own `directory`, live `admin: boolean`, its `session { began, ends, how }`, `guard`, and `recoveries: true` when an administrator has pending recovery marks (OW9), to the guest `directory: null` (plus `setup: "none" \| "recover" \| "ready"`, `platform`, `local: true` when asked from loopback or the socket, OW1/OW11), with a token its `token { id, name, ends, permissions, atoms, exact? }` | nothing |
| `GET /health`, `/health/live`, `/health/ready` | whether Atom is up and ready (W19, CL14; `/health/live` & `/health/ready` are `Host`-exempt outside gateway hosts; never report a version or update status, DI9) | nothing |

For a system atom (`system: true`) the permission asked for is the `system.*` one of the
same name. Which atom decides is the one the permission is asked on: for a new atom its
parent; a new atom whose doc says `system: true`, or a change that makes `system` true or
false, also asks for `system.create` on its parent.

## The requests of the registry

What they answer and refuse is in `the-registry.md` (G1 to G21); a request that changes
carries the guard when it is asked with a session (W11).

| Request | Does | Asks for |
| --- | --- | --- |
| `PUT /api/v1/registry/@scope` | makes a scope, without a body: `201 { scope }`, or `200` when it is there | `atom.create` and `atom.get` on `registry`, of one who is not the guest; `atom.get` on a scope that is there |
| `PUT /api/v1/registry/@scope/name/<version>` | publishes `{ kind?, doc?, files? }`: `201 { scope, entry, version }`, or `200` when the same was published (G6) | `atom.create` and `atom.get` on the atom the first new one is made in (`registry`, the scope, or the entry), of one who is not the guest |
| `PUT /api/v1/registry/@scope/name/files/sha256-<hex>` | sends an archive, the body its bytes: `201 { digest, size, count }`, or `200` when it was waiting already (G16) | what publishing that name asks, before the body is read |
| `GET /api/v1/registry/@scope/name/<version>/files/build` | the archive of a version, as it was sent (G20) | `atom.get` on the entry |
| `GET /api/v1/registry/@scope/name/can` | `{ publish, runs }`: whether the one who asks could publish there now, and let a version of it run (G11) | nothing |
| `GET /api/v1/registry/@scope/name` | `{ scope, entry, versions, next }`, the highest first; `?limit=`, `?after=` | `atom.get` on the entry |
| `GET /api/v1/registry/@scope/name/<version or range>` | `{ scope, entry, version }`: that version, or the highest a range gives | `atom.get` on the entry |
| `PUT /api/v1/registry/@scope/name/<version>/yanked` | takes a version back, or puts it back, as `{ yanked }` says: `{ scope, entry, version }` | `atom.get` on the entry and `atom.edit` on the version, of one who is not the guest |
| `PUT /api/v1/registry/@scope/name/<version>/withdrawn` | withdraws a version, for good, with `{ withdrawn: true }`: `{ scope, entry, version }` | a member of the administrators; with a token, one that names `atom.delete` and reaches the entry |
| `PUT /api/v1/registry/@scope/name/<version>/runs` | lets a version be run by Atom, with `{ runs: true, file, flows, roles?, direct?, secrets? }` (optional private ask `roles` and `direct`, AS3 in `the-asks.md`; optional vault bindings `secrets`, VT5 in `the-vault.md`), or takes that back with `{ runs: false }`: `{ scope, entry, version }` (F2 in `the-flows-atom-runs.md`) | a member of the administrators: in a session with the proof A27 asks (to let it run), or with a token that names `flow.run` and reaches the entry (plus unbound `vault.write` when `secrets` is said, VT5) |

The gateway (`the-gateway.md`) and the triggers (`the-triggers.md`) have one request of the API each; what comes under a host is no
request of it (GW3):

| Request | Does | Asks for |
| --- | --- | --- |
| `GET /api/v1/gateway/served?at=<host and path>` | what an address of the gateway serves now, or why it gives nothing (GW14 in `the-gateway.md`): `{ address, serves, open }` with `to` and `status`, or `version` (and of a flow, `flow`), or `nothing` | `atom.get` on the address that serves; the version, the flow and why a flow gives nothing are said to who may get its entry |
| `GET /api/v1/gateway/lets?name=<name>` | whether the gateway may answer a name (GW17 in `the-gateway.md`): `{ name, lets }` | nothing |
| `PUT /api/v1/registry/@scope/name/<version>/app` | an administrator lets a version open atoms of its types, with proof (SH6 in `the-shell-and-its-apps.md`) | an administrator; a token naming `app.grant` |
| `GET /api/v1/apps`, `?for=<atom id>` | the apps (each with `entry` and `builtin`), or those that open an atom in their order (SH7, SH12; newest version first per entry) | who has signed in |
| `POST /api/v1/apps/<id>/open` | opens an atom in an app (`{ atom, mode?: "read" \| "edit", consent?, grants?, spare? }`): `{ frame, token, ends, can_edit, builtin, draft }` (`builtin` is server-verified `FL14` status; `draft: { at } \| null` for this user, atom, and app in the same transaction, `FL15`), or `403 app.unconsented` (SH9, SH10, SH13; stores `{ place, grants }` as `pending_consent` on the token when a new consent is given; verified built-ins get single-atom `exact: true` tokens with `mode`, separate 100-token read pool) | a session with its guard (refuses `Origin: null` pre-auth) |
| `POST /api/v1/apps/<id>/spare` | mints an unused spare frame key (`{ frame, ends }`, no token, capped at 8 per user across tabs) for a verified shipped built-in app alone (`404` else; SH9) | a session with its guard (refuses `Origin: null` pre-auth) |
| `POST /api/v1/apps/keep` | writes `app.consent` from a frame token's `pending_consent` and clears it atomically (`{ frame }`). It answers `200` in every case. For another session's frame, or a token that has ended, it changes nothing. Where the app now holds more, or the place can no longer be read, it drops `pending_consent` and writes nothing (SH13) | a session with its guard (refuses `Origin: null` pre-auth, rejects tokens) |
| `POST /api/v1/apps/leave` | clears any `pending_consent` and ends a left frame's token in 10 seconds (`min(ends, now + 10 s)`, zero idle timers, SH10/SH13/DI14) or removes an unused spare immediately (`{ frame }`) | a session with its guard (refuses `Origin: null` pre-auth) |
| `POST /api/v1/search` | finds atoms by name and/or text, best first: `{ atoms: [{ id, name, type, path, names, found, matched, passage?, heading?, heading_matched?, name_matched?, superseded? }], more, partial? }` (or `{ atoms, inside, inside_more, more, partial? }` with `first_in`), from `{ q, limit?, in?, first_in?, under?, type?, updated_since? }` (SC8 to SC11 in `the-shell-screens.md`; SR1 to SR8, SR11 to SR16 in `the-search.md`; `SM16`: `superseded?: true` is sign only, no reorder; `under` with `first_in`, or malformed `first_in`/`under`/`type`/`updated_since` is `400 input.invalid`; missing/unreadable/secret `first_in` or `under` is `404 atom.not_found` before searching; > 10/s per principal per Atom is `429 search.too_many` with `Retry-After` and `wait`) | a session with its guard, or a personal token or agent key naming `atom.get` (unbound or place-scoped); not the guest or an app frame token |
| `POST /api/v1/query` | answers a query in plain words with matching heading passages (works without a model via any-of word passages and local BM25; with an embedding model turned on also finds by meaning): `{ passages: [{ id, path, names, name, type, heading, text, updated_at, score, sure, found_by, related, superseded?, superseded_by? }], meaning, calibrated, more, nothing_sure }` (`names` matches `path` with the same clipping; at most 1 passage per atom, up to 3 visible `related` items per passage; `SM16`: when a visible non-mutual superseding note is also in the answer, it ranks ahead and caps the older note at `"middling"`), from `{ query, limit?, under?, type?, updated_since? }` (`query` 1–1,000 cp, `limit` 1–10 default 5; SM1 to SM17, GR6, GR10 in `the-meaning-and-relations.md`; no `/api/v1/ask` alias; shares `SearchRate` 10/s per principal with `POST /api/v1/search`, `429 search.too_many`; missing/unreadable/secret `under` is `404 atom.not_found`) | a session with its guard, or a personal token or agent key naming `atom.get` (unbound or place-scoped); not the guest or an app frame token |
| `GET /api/v1/watch` | WebSocket live invalidation notices for watched places (`atoms`, `subtrees`, `roots`, `apps`, and session-only `asks`, `activity`) with opaque sealed cursors (LV1 to LV5, LV9, LV10 in `the-live-updates.md`; AS10 in `the-asks.md`; AC6 in `the-activity.md`) | a session (`Origin` Atom's own + first-frame `guard`), or a token naming `atom.get` and `atom.list` and no atoms (not `asks` or `activity`); not the guest or `Origin: null` |
| `GET`, `PUT`, `DELETE` `/api/v1/me/apps…` | a user's own per-app choices (`PUT { default_for: [...] }`, `{ default_for: [] }` clears choices without losing consents or ending tokens and frame keys) and consents (`DELETE`, `Stop allowing` in Settings, takes back choices and consents and ends outside-app tokens and frame keys across every session; a window already open in another tab stays on the screen until it is reloaded, but the app in it can ask Atom for nothing more; `DELETE` by mark or entry id answers `404 atom.not_found` when the entry is missing or cannot be read and the user holds no choices, consents, or tokens for it; `PUT` answers `404 atom.not_found` when the entry cannot be read, except `{ default_for: [] }` when the user holds choices, consents, or tokens for it, SH15) | a session with its guard |
| `GET`, `PUT`, `DELETE` `/api/v1/atoms/:id/draft` (`FL15`, `ST2`) | per-user, per-app unsaved drafts: `GET` answers `{ draft: { atom_id, app, text, revision, base, at } \| null }`; `PUT` (`2.5 MiB` body cap, `1 MiB` UTF-8 text cap, `{ text, revision, base? }`) saves a draft or refuses `409 draft.full` with `{ in_bin, unreadable }`; `DELETE` removes the draft and always answers `200 { ok: true }` | session (`W11` guard on `PUT`/`DELETE`; `GET`/`PUT` ask `atom.get`/`atom.edit`, `DELETE` needs zero atom rights — zero existence oracle), OR an active app token opened with `mode: "edit"` on that exact `:id` alone (never descendants, for outside apps too; `Origin: null` accepted only for such a token) |
| `GET /api/v1/me/drafts` (`FL15`, `ST2`) | lists the signed-in user's own drafts (`{ drafts: [{ atom_id, name, app, at, size, in_bin }] }`, with `name: null` where unreadable; never returns draft text) | session alone (refuses `Origin: null` pre-auth including `OPTIONS`, guest, bearer tokens, agent keys, app tokens, and MCP) |
| `GET`, `PUT` `/api/v1/me/prefs` (`FL2`) | a user's own shell preferences (`{ show_system_atoms, show_properties, atoms_view, atoms_order }`, stored under their `sign-in` folder in `user.prefs`, `W14`/`A35`; `PUT` requires a non-empty JSON object of allowed keys and merges into existing preferences) | a session (with `W11` guard on `PUT`; refuses `Origin: null` pre-auth, guest, bearer tokens, agent keys, app tokens, and MCP) |
| `GET /api/v1/protected/:id/children` (`FL3`) | narrow, locked child listing (`{ locked: true, app, items: [{ id, name, type, created_at, updated_at, locked: true }], next }`) ONLY for `vault`, `agents`, and `held` — never `doc`/`config`/values/versions/arguments; `404` alike for unauthorized, missing, non-protected, or non-app secret folders | a session authorized for that folder's app (`vault`: active admin; `agents`: owner or active admin; `held`: owner alone; refuses `Origin: null` pre-auth, guest, bearer tokens, agent keys, app tokens, and MCP) |
| `GET /api/v1/triggers/<id>/firing` | when a trigger is due next, and what its last firing came to (TR10 in `the-triggers.md`): `{ trigger, off, next, last }`; of a trigger by a change, `next: null`, and in `last` how many changes the firing was given (`count`) and whether it was told `missed` (TR23 in `the-triggers-by-a-change.md`) | `atom.get` on the trigger; why nothing ran, and what a flow's failure said, are told to who may get its entry (but that nothing ran for want of the place, `why: "place"`, which is told to whoever may get the trigger); how many changes a firing was given, to who may get the place |
| `GET /api/v1/changes?after=<number>&limit=<number>` | what changed, from the record the store keeps (C8 in `the-record-of-changes.md`): `{ changes, read, last, missed }`, without the changes of what lies in the secret folders | a member of the administrators, whatever is granted; with a token, one that names `changes.read` and no atoms |
| `GET /api/v1/runs/<id>` | what a run that waits is at (RN15 in `the-runs-that-wait.md`): `{ run, state, leg, began, ends }`, with `waits` where it waits and what it came to where it is over; to who may open what began it, `404` alike else |
| `POST /api/v1/runs/<id>/message` | a message for a run that waits (RN6, RN7): `{ name, key, data? }`; `202` with `{ run, leg }` where the run waits for that name, `409 run.not_waiting` where it does not, `404` where the key is none of the run's |
| `GET /api/v1/me/asks`, `?limit=&after=&about=` | lists waiting asks for the signed-in person (AS5, AS6 in `the-asks.md`): `{ asks, next }` in deadline-first order, honoring `X-Atom-Passive: 1` | a session (not guest, bearer token, app token, or `Origin: null`) |
| `GET /api/v1/me/asks/<id>` | reads one waiting ask for the signed-in person (AS5, AS6 in `the-asks.md`): `{ ask }`, or `404` alike for missing, ended, stopped, or unasked runs; honors `X-Atom-Passive: 1` | a session (not guest, bearer token, app token, or `Origin: null`) |
| `POST /api/v1/runs/<id>/answer` | answers an ask without a wait key (AS7, AS8, AS9 in `the-asks.md`): `{ name, data? }`; `202` with `{ run, leg }`, `422 ask.invalid` with `issues` on form mismatch, `409 run.not_waiting` when no longer waiting, `404` when unasked or unauthorized | a session with its guard (not guest, bearer token, app token, or `Origin: null`) |
| `GET /api/v1/activity/runs`, `?state=&source=&limit=&after=` | doc-free, bucketed list of kept runs the caller may see (`AC1` in `the-activity.md`): `{ runs, next, can_see_processes, can_see_agents }`, honoring `X-Atom-Passive: 1` | a session or unbound token naming `atom.get` and `atom.list` (address-begun runs admin-only; trigger-begun runs require `atom.get`+`atom.list` on `triggers` and `atom.get` on the trigger; not guest or `Origin: null`) |
| `GET /api/v1/activity/runs/<id>` | O(1) detail of one kept run (`AC2` in `the-activity.md`): `{ run }` with `waits`, session-only `waiting_for_you`, and (only for active administrators with full flow authority and `atom.get` on `run.entry`) bounded, redacted `input` & `result` previews, honoring `X-Atom-Passive: 1` | same as `GET /api/v1/activity/runs` (`404` alike when missing or unauthorized) |
| `POST /api/v1/runs/<id>/cancel` | cancels an active run atomically and cooperatively without killing shared processes (`AC3` in `the-activity.md`): `{ run, state: "cancelled", over }`, or `409 run.over` | an active administrator: in a session with its guard, or an admin token naming `flow.run` reaching `run.source` (no `A27` proof; not `Origin: null`) |
| `GET /api/v1/activity/triggers`, `?limit=&after=`, `/triggers/<id>` | batched, budgeted trigger summaries with last firing parity (`AC4` in `the-activity.md`): `{ triggers, next, can_see_processes, can_see_agents }` / `{ trigger }`, honoring `X-Atom-Passive: 1` | a session or unbound token naming `atom.get` and `atom.list` (and `atom.get`+`atom.list` on `triggers`, `atom.get` on each trigger; not guest or `Origin: null`) |
| `GET /api/v1/activity/processes` | read-only snapshot of live flow process trees, active cooldowns, and local recent ended processes (`AC5`, `PT7` in `the-activity.md` & `the-processes.md`): `{ scope, limits, replicas?, processes, held, ended }`, honoring `X-Atom-Passive: 1` | an active administrator: in a session, or an unbound admin token naming `system.get` (not guest, non-admin, bound token, or `Origin: null`) |
| `POST /api/v1/activity/processes/:id/end` | ends a live flow process and its whole tree on this Atom or its connected runner (`PT7` in `the-processes.md`): `{ id, state: "ending", why: "person", ended_by, affected_runs }`, or `409 process.over` | an active administrator in a session with its guard (session-only, never a token or agent, `A34`; no `A27` proof; refused over non-loopback plain HTTP before `askerOf`, `A43`; not `Origin: null`) |
| `GET /api/v1/vault`, `?limit=&after=` | lists secrets in the vault a page at a time (`VT3`, `VT15` in `the-vault.md`): `{ secrets: [{ name, description, kind, current, versions: [{ version, created_at, created_by, revealed_at, revealed_by, reveal_count }], bindings }], next }`; never a value | a member of the administrators: in a session, or an unbound admin token naming `vault.read` (not guest, non-admin, app token, or `Origin: null`) |
| `GET /api/v1/vault/targets` | lists runnable non-withdrawn registry package versions that declare flow secrets (`VT11` in `the-vault.md`): `{ targets: [{ scope, entry_name, entry, entry_id, version, file, flows, declared, secrets_said, secrets }], truncated }` (bounded to 200 targets / 2,000 scanned entries); never a value | a member of the administrators: in a session, or an unbound admin token naming `vault.read`, plus `atom.get` on each entry (`W3`; not guest, non-admin, app token, or `Origin: null`) |
| `PUT /api/v1/vault/:name` | writes a new version of a secret (`VT2`, `VT3`, `VT9` in `the-vault.md`): `{ value, description?, current?, code?, proof? }`; `201` creating, `200` rotating (with `holding_older`), `409 vault.full` when all ten versions are pinned | a member of the administrators: in a session with its guard and A27 proof, or an unbound admin token naming `vault.write` (not `Origin: null`) |
| `DELETE /api/v1/vault/:name`, `DELETE /api/v1/vault/:name/versions/:n` | removes a secret or one version (`VT3`, `VT5` in `the-vault.md`): `409 vault.bound` (naming `secret` alone) while bound or while an unpinned binding follows the current version; removing the only version removes the secret | a member of the administrators: in a session with its guard and A27 proof, or an unbound admin token naming `vault.write` (not `Origin: null`) |
| `POST /api/v1/vault/:name/versions/:n/reveal` | deliberately reveals one version of a secret (`VT14` to `VT16` in `the-vault.md`): `{ current?, code?, proof? }`; `200 { name, version, value, revealed_at, revealed_by: { id, name }, reveal_count }` after atomically committing the reveal audit record, `410 vault.gone` if a surviving version's ciphertext cannot be opened, `429 vault.too_many` with `Retry-After` and `{ error, wait }` past 10/min per user per Atom | an active administrator in a session with its guard and fresh A27 proof (session-only, never a token or guest, A34; refused over non-loopback plain HTTP before `askerOf`, A43; not `Origin: null`) |
| `GET /api/v1/system/update` | returns `{ current, can_update, available: { version, channel, changes } \| null, checked_at: string \| null, updates_off?: true, managed?: "homebrew" }` (plus optional `notice: "release.expired"` when freshness lapsed, or `notice: "system.too_old"` + `message` when `min_os` is unmet) to active administrators from the installation's daily signed update check (`DI9` in `the-distribution.md`), or strictly `{ current, can_update: false }` without triggering a feed check to signed-in non-administrator sessions; honors `X-Atom-Passive: 1` | signed-in session (non-admin sees `{ current, can_update: false }` only), or an unbound active-admin token naming `system.get` (not guest, bound/other token, or `Origin: null`) |
| `POST /api/v1/system/update` | downloads, verifies, keeps the previous version (`avioos.previous` on Linux, hidden `<bundleDir>/.avioos.previous` on macOS, DI15), atomically replaces the program or bundle, and schedules async profile restarts (`DI10`, `DI15` in `the-distribution.md`): `202 { updated, from, to }`, or `409 update.homebrew` / `update.managed` / `update.remote` / `update.reinstall` checked before consuming proof | an active administrator in a session with its guard and A27 proof, on a local-only profile (no token, A34; not `Origin: null`) |

## The requests of signing in

| Request | Does | Rule |
| --- | --- | --- |
| `POST /api/v1/sign-in/password` | `{ name, password }`; a session as the cookie and the browser's mark (A16), and `{ user, guard, ends }`, or, for a user with a second step, `401 sign_in.step_required` with `{ handle }` and the step's cookie | A11 to A17, A21 |
| `POST /api/v1/sign-in/step` | `{ handle, code }`, in the browser that has the step's cookie, within five minutes of the password: a session as signing in gives | A16, A21, A22 |
| `POST /api/v1/sign-in/passkey/challenge`, `POST /api/v1/sign-in/passkey` | a challenge, `{ challenge, rpId, userVerification, timeout, allowCredentials: [] }` with its fields in base64url (as `PublicKeyCredential.parseRequestOptionsFromJSON` takes them), and its cookie; then the device's answer as `navigator.credentials.get` gives it, in base64url (`{ id, rawId, response: { clientDataJSON, authenticatorData, signature, userHandle } }`): a session as signing in gives | A15, A16, A18 to A21, A43, A44 |
| `GET /api/v1/sign-in/provider/:id`, `GET /api/v1/sign-in/provider/:id/return` | where a browser goes itself, by a link: `303` to the provider's authorization endpoint, with the cookie of A23; back from the provider with `?code&state`, in the browser that left: a session as signing in gives (or a link, A24), and `303` to Atom's origin; a failure is answered as every failure is | A15, A16, A21, A23 to A26, A43, A44 |
| `POST /api/v1/sign-out` | ends this session, and clears the cookie; with the guard (W11) | A7 |
| `POST /api/v1/setup` | `{ code, name, password }`: the first user, or a password again; with a code that lets one administrator back in (`AVIOOS_RECOVER`), that administrator's new password, its second step removed and its sessions ended, its tokens and passkeys listed as `stays`, and another's name refused; a session as signing in does, `201` | A38, A39, A55 |
| `GET /api/v1/me/sessions`, `DELETE /api/v1/me/sessions/:id`, `DELETE /api/v1/me/sessions` | one's sessions on: `{ sessions: [{ id, began, used, ends, how, label, this }] }` (`label` is a short browser family and OS captured at sign-in — e.g. `"Chrome on Mac"`, `"Safari on a Mac or iPad"` since iPadOS Safari sends a Macintosh header, defaulting older sessions to `"A browser"`, never raw `User-Agent`, version, IP, or location); one ended, or every one but this; with `?everywhere=yes`, every one and every token, answered `{ ended, tokens }` (A29); with a session, and to end one, its guard | A29, A30, A34 |
| `GET /api/v1/me/shares` | atoms under the caller's own directory shared with another user or group (`{ shares: [{ id, name, type, is_directory, with: [{ kind, name, builtin?, role }] }], total, truncated, limit }`): looks at 10,000 atoms the caller may see, the directory among them, and at most 2,000 it may not (`scanPlacesAs`), requires live `atom.get` and `atom.share` on each atom, omits the caller's own grant and `group/administrators`, resolves only readable non-built-in recipients (`name: null` otherwise, `W3`), sorts (the directory first, then H14, then id) before slicing to at most 200 entries with `total` reporting the full count found within the scan bound; session-only (refuses guests, tokens, and `Origin: null` pre-auth including `OPTIONS`) | A34, W3, W13, W14, W16 |
| `GET /api/v1/me/home` | session-only single-request Home payload (`?since=<epoch_ms>` optional, clamped to `[now - 50h, now]`, defaulting to start of previous UTC day): `{ waiting: { asks, more, count, count_more }, carry_on: { items, more }, away: { groups, more }, start: { can_create, has_agent }, first_day }`. Runs in one `kernel.reading` transaction with zero user-atom `doc` reads: `waiting` returns up to 3 asks/held calls with `count` up to 50 and `count_more` for the Waiting badge; `carry_on` merges `listDraftMetas` and `listOpened` (up to 6, unsaved draft winning); `away` groups the caller's own agents' trail since `since` by agent and 30-minute proximity (up to 5 groups, live agent names). Every named atom is checked against live existence (excluding Bin and permanent deletes), live `atom.get`, and W14 secret-folder exclusions, silently omitting unreadable atoms. Refuses guests (`401 session.unknown`), personal/agent/app keys (`403 permission.denied`), and pre-auth `Origin: null` (`403 request.forged`). | A34, W3, W13, W14, W16, UX12 |
| `GET /api/v1/me/tokens`, `POST /api/v1/me/tokens`, `DELETE /api/v1/me/tokens/:id`, `DELETE /api/v1/me/tokens` | one's program tokens on: `{ tokens: [{ id, name, permissions, atoms, made, used, ends }] }` (omitting internal app opening tokens, which remain visible to administrators via `GET /api/v1/users/:id/sign-in` and are still revoked by `DELETE /api/v1/me/tokens` and `DELETE /api/v1/users/:id/tokens`); a new one, `{ name, permissions, atoms?, days?, current }` (a name of 1 to 100 characters; permissions and atoms as lists of 1 to 100, counted as sent, a repeated one kept once; days a whole number from 1 to 365, 90 unless said), answered `201` with the token, shown once, and the rest; one ended, `{ ended }`, or all ended (`DELETE /api/v1/me/tokens`, no A27 proof, OW9); with a session, and to make or end one, its guard | A27, A30 to A34, A54, OW9 |
| `GET`/`POST /api/v1/me/agents`, `GET`/`PATCH`/`DELETE /api/v1/me/agents/:id`, `POST /api/v1/me/agents/:id/stop`, `POST /api/v1/me/agents/stop`, `POST /api/v1/me/agents/:id/start`, `GET`/`POST /api/v1/me/agents/:id/keys`, `DELETE /api/v1/me/agents/:id/keys/:key` | one's agents (`{ agents: [{ id, name, description, permissions, atoms, places, until, made, stopped, used }] }`, with `places: { shown: [{ id, name, type }], hidden } \| null` naming readable scoped places only); a new one, `{ name, description?, permissions, atoms?, until?, current }`, answered `201` with its keys (none yet); one with its keys; one changed (`name`, `description`, `permissions`, `atoms`, `until`: widening it needs the proof); one removed with its keys; one, or all, stopped; one started again (with the proof); its keys, a new one (`{ name, permissions?, atoms?, days?, current }`, answered `201` with the key, shown once) and one ended. In a session, with its guard to change anything | AG1 to AG5, AG11, A27 |
| `GET /api/v1/agents`, `POST /api/v1/agents/:id/stop` | for an administrator: every agent, `{ agents: [{ id, name, owner: { id, name }, stopped, used }] }`, and one stopped. In a session | AG4, AG11 |
| `GET /api/v1/me/ways`, `PATCH /api/v1/me/ways/:id`, `PUT /api/v1/me/password` | one's ways to sign in: `{ ways: [{ id, kind, at, this?, active, removable }], can_add_passkey, can_set_password }`, the kind `password`, `app`, `recovery` (with how many are `left`), `passkey` (with its `name` and when it was `used`) or `provider` (with the provider's label as its `name`, and the `email` it vouched for), with `this: true` on the way this session began with (owner-only, never in `seeTheirSignIn`), `active` (`true` or `false`) on every password, passkey and provider, and `removable` computed in one pass; rename one's passkey (`{ name, current, code?, proof? }`, A27 proof, `1..100` trimmed well-formed visible chars, no control/bidi/line-sep/BOM, re-reads inside write tx, `404` for other user/`apps`/`prefs`, `400` for own non-passkey, `401` token/agent), answered `200 { id, kind, name }`, with a session and its guard; a new password, `{ password, current, code?, proof? }`, answered with how many sessions it ended, and the tokens and the passkeys since the password before (`403 sign_in.way_off` while passwords are off, A44) | A16, A18, A27, A28, A30, A44 |
| `POST /api/v1/me/ways/passkey/options`, `POST /api/v1/me/ways/passkey` | a passkey: the options for `navigator.credentials.create`, with their fields in base64url (as `PublicKeyCredential.parseCreationOptionsFromJSON` takes them; sign-in and proof options use `parseRequestOptionsFromJSON`), with proof, `{ name?, current, code?, proof? }` (checking `name` before proof so no device makes one avioos refuses); then the device's answer, in base64url (`{ name?, authenticatorAttachment?, response: { clientDataJSON, attestationObject } }`; the id is read from what the device signed), answered `201 { id, kind, name }` (missing `name` gets a numbered browser/OS or `"Phone or security key"` default inside the write tx); each with a session and its guard | A18 to A20, A27, A44 |
| `POST /api/v1/me/ways/provider/:id` | a provider linked: with proof, `{ current, code? }`, answered `{ location }`, the provider's authorization endpoint for the browser to go to, and the cookie of A23; the link is made when the browser comes back (A24); with a session and its guard | A24, A27, A44 |
| `POST /api/v1/me/proof/passkey/options`, `POST /api/v1/me/proof/passkey`, `POST /api/v1/me/proof/provider/:id` | a proof given ahead of the request it proves (A27): a challenge for a passkey of one's own (as for signing in, with `allowCredentials` naming one's passkeys), then the device's answer, answered `{ proof, until }` (`until` the time the ticket is good to, as every time is answered); or off to a provider one is linked to, answered `{ location }`, coming back to Atom's origin with `#atom-proof=<ticket>` (so `/` of the origin is to be the interface one trusts, and it takes the ticket out of the address at once, with `history.replaceState`: a duty of the shell in `src/shell/`, though provider-proof `#atom-proof=` consumption is not wired there yet); the ticket goes as `proof` in the body of the request it proves, in place of `current` and `code`; each with a session and its guard | A18 to A21, A23, A24, A27 |
| `POST /api/v1/me/ways/app`, `POST /api/v1/me/ways/app/confirm`, `POST /api/v1/me/ways/recovery`, `DELETE /api/v1/me/ways/:id` | the second step: an app added with proof, `{ current, code? }`, answered `201 { secret, uri }`; confirmed by a code of it, `{ code }`, answered `{ recovery }`, ten codes shown once; new recovery codes with proof; the app removed with proof, and its recovery codes with it, or a passkey, password (when another way stays, OW14), or a provider's link alone, `{ removed }`, but not one's last way to sign in alone with the ways that are on (`input.invalid`, A44); `{ recovery: true }` omits A27 proof ONLY within 60 seconds of a `recover` welcome take, for that session, and only for ways in its `stays` list (OW9); each with a session and its guard | A16, A21, A22, A27, A44, OW9, OW14 |
| `POST /api/v1/welcome`, `/welcome/check`, `/welcome/passkey/options`, `/welcome/take` | one-time, 10-minute welcome and recovery links (`the-owner.md`, OW1 to OW3, OW9): `POST /api/v1/welcome` is profile Unix socket only (TCP loopback answers `404 atom.not_found`); `/check`, `/passkey/options`, and `/take` are loopback + loopback `Host` with `W12`; all refuse `Origin: null` pre-auth (including `OPTIONS`) and bearer tokens (`401 session.unknown`, A34) | OW1 to OW3, OW9, A18, A34, A38, A39, A44 |
| `GET /api/v1/me/recoveries`, `POST /api/v1/me/recoveries/:id/dismiss`, `POST /api/v1/me/recoveries/:id/revoke` | lists durable `atom.recovery` notices for administrators (`[]` for non-admins), dismisses per-way/per-admin (pre-existing ways only for the recovered user until 30 days), or revokes a recovery-made way and ends its sessions ("This wasn't me"); session-only (`W11` guard on `POST`, refuses `Origin: null` pre-auth) | OW9, A34, W11, W17 |
| `POST /api/v1/approvals`, `GET /api/v1/approvals/:id`, `POST /api/v1/approvals/:id/allow`, `/deny`, `/poll` | browser-approved keys for the CLI and agents (`the-owner.md`, OW13, OW14): `POST` creates a 10-minute request `{ id, secret, code, until }` (refusing OW14 forbidden permissions off-socket with `403 permission.denied`); `GET` shows the source as Atom saw it (`socket` / `loopback_tcp` / `same_network` / `other_network`); `/allow` verifies `code` (5 wrong codes -> `410 approval.ended`) and A27 proof; `/deny` refuses; `/poll` checks `secret` with a 5-second interval (`429 approval.slow_down`) and returns the result once; all refuse `Origin: null` pre-auth and bearer tokens | OW13, OW14, A15, A27, A33, A34, W11 |

## The requests of looking after sign-in

They answer only what A35 allows, as the requests of `/me` do. Setting a password, and what changes another's ways, tokens or providers, carry proof as A27 says, of the one who asks, for a session alone is not enough to let in a provider or to change another's ways; ending another's sessions or tokens takes none.

| Request | Does | Asks for |
| --- | --- | --- |
| `GET`, `PUT /api/v1/sign-in/settings` | the settings of sign-in as they are in effect (a number not set, or not one the change takes, is its default; a way is on only when it is said to be, whether or not it can be offered here, A20, A43): `{ ways: { password, passkey, totp, provider }, session: { idle_days, latest_days }, tries: { free, first_wait_seconds, longest_wait_seconds } }`; changed by `{ ways?, session?, tries?, current, code? }`, what is said replacing and what is not staying (days whole numbers from 1 to 3650; `free` from 0 to 100, the first wait from 1 to 3600 seconds and not longer than the longest, from 1 to 86400), refused when it would leave the one who changes them no way of their own to sign in alone (A44), and answered as seen; seeing them with a session, changing them with a session, its guard and proof (A27); never a start setting (A47) | `system.get`, `system.edit` on `settings/sign-in` |
| `GET`, `POST /api/v1/sign-in/providers`, `PUT`, `DELETE /api/v1/sign-in/providers/:id` | the providers, `{ providers: [{ id, name, label, issuer, client_id, admits, secret }] }`, `secret` saying only whether one is kept (A35); one made, `{ name, label, issuer, client_id, client_secret?, admits?, current, code? }` (each text trimmed; a name and a label of 1 to 100 characters, a client id of 1 to 255, a client secret of at most 1000; an issuer A26 takes and that says it is that issuer; `admits` `"nobody"` unless said, `"anyone"` or `{ "domains": [1 to 100] }`, each domain of letters, digits, hyphens and dots, kept in lower case and once), answered `201`; one changed, with the same fields (a `client_secret` not said keeps the one kept, but a new issuer comes with its own, `""` for none; `""` takes it away), but not a new issuer for the provider of the last way of the one who asks (A44); one removed, `{ removed }`, its users' links kept (A24), but not the provider of the last way of the one who asks (A44); seeing them with a session, the rest with a session, its guard and proof | `system.get`, `system.create`, `system.edit`, `system.delete` on `idps` |
| `GET /api/v1/users/:id/sign-in`, `DELETE /api/v1/users/:id/sessions`, `DELETE /api/v1/users/:id/tokens`, `DELETE /api/v1/users/:id/ways/:way`, `PUT /api/v1/users/:id/password` | another user's sessions, tokens and ways: seen, ended, removed, a password set; with a session (A34) | seeing asks `system.get` on `sign-in`, `sessions` and `tokens`; ending sessions `system.edit` on `sessions`, ending tokens `system.edit` on `tokens`, setting a password or removing another's app, passkey or provider's link `system.edit` on `sign-in` (an administrator acting on itself keeps its last way to sign in alone, A44), with proof as A27 asks, of the one who asks |

## The rules

| Rule | |
| --- | --- |
| W1 | **Each request is one operation.** Of the model, of signing in, of the registry (`the-registry.md`, which says what its requests answer), the gateway's two (`served`, GW14, and `lets`, GW17), the triggers' one (`firing`, TR10 in `the-triggers.md`), the one of the record of changes (`changes`, C8 in `the-record-of-changes.md`), those of a run that waits (asking what it is at, sending a keyed message, listing/reading asks, answering an ask, and Activity/cancellation: RN15, RN6 in `the-runs-that-wait.md`, AS5, AS7 in `the-asks.md`, AC1 to AC5 in `the-activity.md`), or those of the apps (letting a version open atoms, the list and an icon, opening an atom in an app, pre-warming a built-in spare frame, keeping a pending consent, leaving a frame, a user's own choices and consents: SH6, SH7, SH9, SH10, SH13, SH15 in `the-shell-and-its-apps.md`), or the search by name and text (SC8 in `the-shell-screens.md`, SR6 in `the-search.md`), or the live-updates WebSocket (`GET /api/v1/watch`, LV1 in `the-live-updates.md`), or the vault (`GET`/`PUT`/`DELETE /api/v1/vault*`, `POST /api/v1/vault/:name/versions/:n/reveal`, VT3, VT14 in `the-vault.md`), or system updates (`GET`/`POST /api/v1/system/update`, DI9, DI10 in `the-distribution.md`), or the MCP server (`GET`/`POST`/`DELETE /mcp`, Streamable HTTP JSON-RPC 2.0 + SSE, MC1 to MC4 in `the-mcp-server.md`), or a user's own shell preferences (`GET`/`PUT /api/v1/me/prefs`, `FL2` in `the-files.md`), the narrow session-only protected-folder listing (`GET /api/v1/protected/:id/children`, `FL3` in `the-files.md`), per-user per-app drafts (`GET`/`PUT`/`DELETE /api/v1/atoms/:id/draft`, `GET /api/v1/me/drafts`, `FL15` in `the-files.md`), the session-only Home summary (`GET /api/v1/me/home`, `UX12` in `the-shell-for-people.md`), and read-only relations (`GET /api/v1/atoms/:id/links`, `/backlinks`, `/related`, `GR4`–`GR5` in `the-meaning-and-relations.md`); a request that comes under a host of the gateway is none of these, whatever its path, and is answered as `the-gateway.md` says (GW3): a file, a redirect, what a flow returned (`the-flows-atom-runs.md`) or a failure. JSON in, JSON out, under `/api/v1`, but for an archive of the registry, which is sent and answered as the bytes it is (G16, G20), and `GET /api/v1/watch`, which upgrades to a WebSocket of JSON text frames (LV1). A path is taken as a browser makes it plain: `/x/../health` is `/health`. A create answers `201` with the atom; a copy (`POST /api/v1/atoms/:id/copy`) answers `201` with the copied root atom (eligible non-seed/userdir subtrees without W18 reserved URNs, at most 1,000 atoms and 16 MiB, one at a time per person, `429 copy.busy`, auto-naming `"Name 2"` when `name` is omitted, requiring `atom.get` on every atom in the subtree, rewriting internal `ref: true` references, dropping URNs, creating strict replacement grant lists on every copied atom that had one — root included — and refusing `403 permission.denied` before writing if the copier would not be able to read the copy); a remove (`DELETE /api/v1/atoms/:id[?bin=required]`) moves eligible subtrees (strictly below a user's directory or at/below a non-seed root, <= 5,000 atoms and <= 32 MiB, with no system atom, disallowed control-plane type at any depth, user directory, W18 reserved URN, or unreadable grant-listed descendant) to the Bin (user directory owner's Bin, else administrators' Bin; without `?bin=required`, ineligible, oversize, or full-Bin deletes delete permanently with `bin: null`; for agents and over MCP, Bin is always required) and answers `{ "removed": id, "bin": binId | null }`; session-only Bin doors (`/api/v1/me/bin*`, `/api/v1/bin*`, `POST /api/v1/bin/:id/undo`) list, undo (deleter, 10 minutes — `409 bin.undo_over` after, `409 bin.place_gone` when original parent is gone — exact original place & grant lists with gone users/groups/roles omitted and empty lists kept, T1 + top T6 + T7 only, root revision +1), restore (owner or active admin, same IDs, T1 + top T6 + T7 only, My Atoms fallback on missing/moved/unwritable/T6/H17 parent with `moved_to_my_atoms: true`, sibling rename `"Name 2"`, taken URNs dropped, root revision +1, strict replacement grant lists on every atom that had one — root included — plus `former_shares` up to 1,000), delete for good, and empty the Bin; any other change answers the atom. |
| W2 | **The API asks before it calls.** Each request asks the kernel whether the user holds the permission the tables name, on every atom they name, and calls the operation only when all of them are held. What it asks and what it answers come from one state of the store. What a request is (its body as JSON and an object, `If-Match`, the shape of its doc, its urn and its parent) is asked first; then whether what it names can be seen (W3); then what Atom keeps (W16 to W18, W21, A3, A49, T11, G9, G22); then the permissions (W4); then file-atom integrity and bounded frontmatter/schema checks (`FL6`–`FL8` in `the-files.md`), a doc's name and type (R3, R13, R14), and what the types say (T12 in `the-types.md`), then what the gateway asks of a host or an address (GW6 in `the-gateway.md`: `address.refused`), which is asked of a move too; what the kernel asks of an atom (the rest of the model's rules) comes last, as it makes or changes it. The registry's requests ask in this order too, with their own failures placed as G7 says; its `can` asks no permission (G11). |
| W3 | **What the user may not see is not there.** A request about an atom on which the user does not hold `atom.get` (as its atom, the parent of a new atom or the place of a move; a child is asked about as the atom found; in a change, a grant list and a grant are asked about as the atom of the list, W16) is answered like one about an atom that does not exist: `404 atom.not_found`. |
| W4 | **What the user may see and may not do is refused by name.** `403 permission.denied`, with the permission that was asked for. |
| W5 | **A failure is answered with its name.** `{ "error": "atom.name_taken" }` and the status that goes with it. What a failure was about is sent only where it is something the request itself said, or something of an atom the request named and the one who asks may see (the type a type refused, T13). Nothing of the store, of a path or of a stack is sent. A failure of Atom's own (`server.failed`, `store.failed` and what else has a status of 500 or more) goes to the log, on one line, with what it was about; what a request did wrong (a status below 500), including a client that disconnects while sending a request body, is its answer alone and goes to no log. Some answers of 500 or more are no failure of Atom's and go to no log either, so that asking often does not fill it: `files.no_space` (G21, GW12), and what a flow that Atom runs came to (`flow.unloadable`, `flow.failed`, `flow.timeout`: F14 in `the-flows-atom-runs.md`). `run.too_many` (`507`, RN5) is one of those: it goes to no log. |
| W6 | **A taken name or urn is said without what it was about.** `409 atom.name_taken` and `409 atom.urn_taken` carry nothing more. Who may make atoms in a folder learns by them which names are taken in it, also by atoms they may not see; who may give urns learns which urns are taken anywhere. That is known and accepted: names and urns are not secrets. |
| W7 | **A list comes in pages, and shows only what may be shown.** `?limit=` and `?after=` are the page request of the model, `limit` written in digits and nothing else (the first of each is taken); the answer is `{ "atoms": [...], "next": ... }`. `GET /api/v1/atoms/:id/children?fields=light` and `GET /api/v1/roots?fields=light` return `{ id, name, type, system, urn, updated_at, updated_by, updated_via? }` without reading `doc` or `config` from the store (`updated_via` follows `AG12` visibility: exact agent ID for the non-agent owner or an active administrator, `true` for everyone else including agents; any other `?fields=` value is `400 input.invalid`). For a caller limited to places (`scope.atoms !== null`, `A33`), a place needs `atom.get` to be named and `atom.list` before anything below it is shown; so a place it may list and not read is not in the list of its places, unlike an atom in any other list; `GET /api/v1/roots` (full and `?fields=light`) lists those maximal readable places in `(sort_key, name, id)` order (H14, breaking ties by id) as `{ id, name, type, path: [id], place: true }` without reading roots, `next` comes from those places alone, `GET /api/v1/roots/:name` resolves `:name` among those places (answering the clipped whole atom with its `ETag`, `atom.not_found` for none, or `400 input.invalid` with hint `"ambiguous root path; address by id"` when ambiguous), and every whole-atom response clips `path` to begin at the highest readable place and sets `parent_id: null` when the atom is a place itself, lies below no readable place, or is read with an `exact: true` token (`null` means nothing above it that the asker is told of). An atom on which the user holds `atom.list` and not `atom.get` is shown as its id, its name and its type. In a subtree, an atom that is not shown hides what is below it, and one answer looks at as many atoms as listing children does (P11). The folders of signing in are closed in a subtree (P23): they are shown where they lie, and nothing in them is read, so the length of a page says nothing of what is there. No list and no subtree shows what is in `sign-in`, `sessions`, `tokens`, `idps`, `uploads`, `archives`, `firings`, `runs` or `vault`, nor a grant list named for one of those folders or for what is in them, whoever asks. |
| W8 | **A change can say what it expects.** An answer with an atom carries its revision as `ETag` (`"<revision>"`). An update with `If-Match` is the update that expects that revision: `412 atom.changed` when the atom has been changed since. `If-Match` is one revision in quotes; anything else is `400 input.invalid`. |
| W9 | **A request has a size.** A body about an atom is at most 2.5 mebibytes (`413 atom.too_large`), any other body at most 64 kibibytes (`413 request.too_large`); a body is cut off when it is longer, whether or not it said its length. A request that is not JSON (whose `Content-Type` is not `application/json`), or JSON in a shape it cannot have, is `400 input.invalid`. A body that says it is longer is refused before it is read. Bun itself refuses a body longer than 10 mebibytes, or than four times the longest archive where that is more (G19: 40 mebibytes unless the start settings say otherwise), before Atom sees the request: `413` with nothing in it. An archive has its own size (`413 files.too_large`, G19). `POST /mcp` applies the same 64 kibibyte cap (pre-session and non-write methods) and 2.5 mebibyte cap (`413 request.too_large`, MC4, MC10), and `PUT /api/v1/atoms/:id/draft` applies the 2.5 mebibyte body cap (`413 request.too_large`) with a 1 mebibyte UTF-8 text cap (`413 file.too_large`, FL15). |
| W10 | **Who asks is found first.** A request with a session or a token that ended or is unknown is answered so (`401 session.ended`, `session.unknown`, `token.ended`, `token.unknown`), whatever request of the API it asks (a path under `/api` that is no request is `404 path.unknown`); none of them is answered as the guest. The requests that make a session (password, step, passkey, a provider's return, setup), and a provider's start, do not read the session cookie, nor a token: a browser goes to a provider whatever it held. At Atom's own names, a path that no route takes and that is not the API's or MCP's (`/api`, `/api/…`, `/health`, `/mcp`, `/mcp/…`) is the shell's page or one of its files (`the-shell-and-its-apps.md`, SH1; `/mcp/*` answers `404 path.unknown` JSON, MC2), not `path.unknown`. |
| W11 | **A browser's change asked with a session is Atom's own.** A request that changes something with a session cookie, and says where it comes from (`Origin`, or when it has none `Sec-Fetch-Site`), has to say Atom's origin from the settings (`same-origin`); one that says neither is a program's, as a browser says it of every request that changes something across sites. It also has to carry the guard Atom gave that session (`X-Atom-Guard`); otherwise `403 request.forged`. A request on the profile's Unix socket (`AVIOOS_SOCKET`, DI8) carries `Host: localhost:<port>` and Atom's own `Origin` and follows the same guard check. A request without a session (the guest, a bearer token) needs neither: it carries nothing of anyone's to forge. A request to an address of the gateway that runs a flow carries no session, and is asked where it comes from all the same, against the host it asks: F8 in `the-flows-atom-runs.md`. A `GET /api/v1/watch` WebSocket upgrade with a session requires `Origin` equal to Atom's own origin and carries the session guard in its first JSON frame (LV1, LV2). |
| W12 | **A request that makes a session is Atom's own too.** The requests of signing in check the origin as W11 does, take only `Content-Type: application/json`, and a provider's return is taken only by the browser that left. A provider's start and return are the exception to the first two: a browser goes to them itself, by a link, and the cookie of A23 binds them instead; a start a browser says comes from another site is still refused, and the return, which comes from the provider's, is not. A request that says neither `Origin` nor `Sec-Fetch-Site` is taken as a program's: this weakens the first sentence on purpose, so that a program on this machine can set up Atom, and costs nothing from a browser, which says one of them of every request it sends across sites, and which cannot send JSON across sites without asking first. |
| W13 | **Other origins are let in by the start settings.** No other origin may read an answer unless the start settings name it (A47); `*`, `null` and Atom's own origin are never named: Atom does not start with one of them named, its own origin included when it is made of the port. A named origin never gets to send the cookie. An answer to a request whose `Origin` the settings name says so by that name (`Access-Control-Allow-Origin`, never `*`), with `ETag` and `Retry-After` readable, and never `Access-Control-Allow-Credentials`, so that a browser lets no page there read an answer to a request sent with the cookie, nor send one that it has to ask about first; a change sent with it is refused as W11 says. Every answer Atom makes says it differs by `Origin` (`Vary`); the answers to a request Atom does not look at (`421 request.misdirected`, `400 request.forwarded`) tell no origin anything else, and Bun's own `413` (W9) says nothing at all. A browser's question before a request (`OPTIONS`) is answered for a named origin and a path that is a request: `204`, the methods of that path, the headers `authorization`, `content-type` and `if-match`, for ten minutes. For an origin the settings do not name, it is answered as a method the path does not take (`405 method.unknown`), and no answer to such an origin carries `Access-Control-*`. All of this is of the API: under a host of the gateway no origin is answered about, an `OPTIONS` is a method as any other, and no answer says `Access-Control-*` or that it differs by `Origin` (GW3). A page of no origin (`Origin: null`, a sandboxed frame) is answered for an app's token alone, never with the cookie, and refused before anything else otherwise (`403 request.forged`); `GET /api/v1/watch` (LV1, LV2), the ask routes (`GET /api/v1/me/asks`, `GET /api/v1/me/asks/<id>`, `POST /api/v1/runs/<id>/answer`, AS5, AS7), the Activity/cancel/end routes (`GET /api/v1/activity/*`, `POST /api/v1/runs/<id>/cancel`, `POST /api/v1/activity/processes/:id/end`, AC1 to AC5, PT7), the Vault routes (`/api/v1/vault*`, VT3, VT14), and the system update routes (`/api/v1/system/update`, DI9, DI10), the Search by meaning routes (`/api/v1/system/meaning*`, SM11, SM12), `/api/v1/me/prefs` (`FL2`), `/api/v1/protected/:id/children` (`FL3`), `/api/v1/me/drafts` (`FL15`), `/api/v1/me/shares`, `/api/v1/me/home` (`UX12`), the Bin routes (`/api/v1/me/bin*`, `/api/v1/bin*`), and the session-only app lifecycle routes (`POST /api/v1/apps/<id>/open`, `POST /api/v1/apps/<id>/spare`, `POST /api/v1/apps/keep`, `POST /api/v1/apps/leave`, `SH9`, `SH10`, `SH13`, `SH14`) refuse `Origin: null` before authentication even on `OPTIONS` (never setting `Access-Control-Allow-Origin: null`); `/api/v1/atoms/:id/draft` (`FL15`) accepts `Origin: null` only with an active `mode: "edit"` app token opened on that exact `:id` alone; `/mcp` and `/mcp/*` further refuse both `Origin: null` and any non-allowed `Origin` before authentication on every method including `OPTIONS` (`403 request.forged`, no `ACAO`), answer allowed origins' `OPTIONS /mcp` with `204`, `Access-Control-Allow-Methods: GET, POST, DELETE`, and `Access-Control-Allow-Headers: authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id`, and expose `Mcp-Session-Id` in `Access-Control-Expose-Headers` (`ETag, Retry-After, Mcp-Session-Id`, MC2, MC4); the files and the script of an app's frame are answered to it with `Access-Control-Allow-Origin: *` (`the-shell-and-its-apps.md`, SH8, SH14). |
| W14 | **The secret folders are out of reach.** No request about atoms names an atom at or below `sign-in`, `sessions`, `tokens` or `idps`, or at or below `uploads` or `archives`, where the registry keeps who sent which archive and which are kept (G17, G21), or `firings`, where Atom keeps what each trigger's last firing came to (TR9), or `runs`, where it keeps the runs that wait and private `run.entry`/`run.roles`/`run.secrets`/`run.secret` mappings (RN3 in `the-runs-that-wait.md`, AS3 in `the-asks.md`, VT5 in `the-vault.md`), or `agents` and `held`, where Atom keeps the agents and their held calls (AG1, AG9 in `the-agents.md`), or `vault`, where Atom keeps sealed secrets for flows (VT1 in `the-vault.md`), as its atom, its parent or the place of a move, nor a grant list named for one; what is in them is reached only by the requests of signing in and of looking after it, which answer what A35 allows; a run, by the requests of runs, asks, and Activity alone (RN6, RN15, AS5, AS7, AC1 to AC3); and the vault, by the vault's requests alone (VT3, VT14). (`the-files.md`, `FL3`: `W14` does not loosen; one narrow session-only endpoint `GET /api/v1/protected/:id/children` returns `{ id, name, type, created_at, updated_at, locked: true }` alone for `vault`, `agents`, and `held` to sessions authorized for their apps, never to agents, app tokens, program tokens, or MCP.) |
| W15 | **A request can ask who it is.** `GET /api/v1/me` answers the user, and, to a session, `directory` (the id of the atom of type `atom.user.directory` directly under `user.directories` named by the user's id, or null where there is none; the guest has none, and is told null) and live `admin: boolean` (`isActiveAdministrator`, never cached, omitted for guests and tokens). Neither is said to a token: an app's token is told nothing of the user's other atoms (SH18). For a token also its id, its name, its end, its permissions, and the atoms it is bound to, by id, and by name only where the user may read them now (plus `exact: true` when the token is restricted to those exact atoms alone without descendants, SH10). For the guest it says so. |
| W16 | **A grant list keeps its name and its place.** The kernel keeps it (P16): a grant list is made only under `rbac` and a grant only in a list, a list keeps its name, neither is moved or made by a change of type. Making a grant list asks for `atom.share` on the atom it is named for; making, changing or removing a grant asks for `atom.share` on the atom of its list. Removing a grant list asks for `atom.share` on the atom it is named for. Who may read the atom of a list is answered about the list and its grants, in a change, as about that atom; reading them is asked of themselves. A grant gives no more than the one who makes or changes it holds on the atom of its list: whoever makes it, gives it another role, or points it at another user or group, is asked for every permission of that role there, and only then; so sharing an atom is not owning it. Under `rbac` there are grant lists and nothing else, made there and never moved there (`409 grant.fixed`). The grant list of a scope of the registry is not removed while the scope is there, and the grant in it of the user who made the scope is changed or removed only by a member of the administrators, and no grant list is made for a version of the registry or for a mark beside it: `409 grant.fixed` (G9). `role/owner` holds `address.open` (GW7) with the permissions about atoms, so that an owner can grant `role/visitor`; who grants `role/owner` is asked for it too. |
| W17 | **The folders of the seed stay as the seed makes them.** The atoms of the seed that hold others (`system`, `users`, `groups`, `roles`, `permissions`, `rbac`, `types`, `services`, `apps`, `userdirs`, `settings`, the folders of A35, `uploads` and `archives`, `registry`, G22, `registry/avioos`, `FL10`/`FL14`, store format 13, `gateway`, GW16, `triggers` and `firings`, TR1, TR14, `runs`, RN19, `vault`, VT1, VT13, and `recoveries` with its `atom.recovery` marks, OW9) are not moved, renamed or removed by a request, nor is their urn, type or system mark changed. For `rbac`, `roles`, `groups` and `permissions` the kernel keeps it too (P17). `group/administrators`, its `members` and `role/owner` are kept the same way, and so are what A1 to A3 rest on: `user/guest`, `user/root`, `group/authenticated` and `group/unauthenticated` with their `members`. `settings/sign-in` is kept the same way, and its doc too: it is changed by `PUT /api/v1/sign-in/settings` alone, with proof and the checks of A44 (a request about atoms that would change it asks for a session first, A34). Nor is the grant list the seed gives one of them removed or renamed: it is what gives the administrators what lies below; a list the administrators make beside it later is theirs to remove. A request that would is refused with `atom.kept`. |
| W18 | **Some urns are Atom's.** A request cannot give an atom a urn without a slash, or one that begins as the urns of the seed do (`type/`, `role/`, `group/`, `user/`, `permission/`, `rbac/`, `service/`, `app/`, `userdir/`, `settings/`, and `session/`, `token/`, `passkey/` and `idp/`, by which Atom finds a session, a token, a passkey or a provider's link, `registry/`, by which it finds a scope of the registry whatever its `-`, `.` and `_`, G1, `run/`, by which it finds a run that waits, RN3, and `frame/`, by which it finds the frame of an app, SH9): those name what Atom finds by them. This is asked before whether the urn is taken. Such a urn that an atom has is not taken off or changed by a request either (`409 atom.kept`). |
| W19 | **Atom says that it is up without being asked who asks.** `GET /health` answers whether the process is up and whether its store answers, and nothing else (never version or update status, DI9): `200` when ready and the store answers, `503` while starting, draining (`CL14`), or when the store does not answer. Dedicated `Host`-exempt `GET`/`HEAD` `/health/live` and `/health/ready` probes sit beside it (`the-cloud.md`, `CL14`). |
| W20 | **The API answers a version of itself.** A change that would break a client of `/api/v1` is a new `/api/v2` beside it. Recorded requests and their answers hold `/api/v1`: a test that may not be changed to let a change through. |
| W21 | **The administrators are in every grant list that a request or Atom makes.** Making a grant list, by a request or by Atom for a directory (A48), makes in the same transaction a grant to `group/administrators` with `role/owner`. That grant keeps its name, its type and its role, and goes only with its list: a request that would change or remove it is refused with `grant.fixed`. So sharing an atom with someone never takes it away from the administrators, as the nearest list decides alone (P4). |
| W22 | **An answer is JSON that nothing keeps.** Every answer Atom gives of the API, a failure too, is `application/json`, with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; the `101 Switching Protocols` upgrade of `GET /api/v1/watch` (LV1) switches to WebSocket JSON text frames; the `204` to a browser's question before a request (W13) has no body, and so no type; nor have the `303`s of a provider's start and return (A23), where a browser goes itself. An archive of the registry is answered as the bytes it is, with the headers G20 says: `private, no-cache`, which lets the one who asked keep it and ask whether it changed, and a `304` without a body or a type. Under a host of the gateway a failure is answered the same; a redirect there has no body and no type, and says `no-cache` (GW13); a file is answered as what its name says it is, and may be kept and asked again (GW11); what a flow returned is JSON that nothing keeps, as an answer of the API is, and `204` without a body or a type where it returned nothing (F9). On `/mcp`, `GET /mcp` streams `text/event-stream` with `X-Accel-Buffering: no`, JSON-RPC notifications answer `202` with an empty body, and `DELETE /mcp` answers `204` with an empty body (MC2). |
| W23 | **A remove has a limit.** A remove is asked of every atom at or below the one removed that has a grant list of its own (P22), the atom itself among them; with ten thousand of those or more it is refused with `409 atom.too_many`, and nothing is removed; this is asked with the permissions, after `atom.delete` on the atom itself. Ten thousand is as many as one such question looks at (`LOOK_AT_MOST`, 10,000): it cannot tell ten thousand from more. A remove refused with `permission.denied` for `atom.delete` on an atom below tells who asks that an atom with a grant list of its own lies there, whether or not they may see it; as W6 accepts of a name, this is accepted. |
| W24 | **One person's lists do not hold up another's.** The lists and searches of one person (children, roots, a subtree, search, `/me/shares`, an atom's `links`, `backlinks` and `related`, and the same over `/mcp` including `tree` and `grep`) are taken one at a time on SQLite and three at a time on PostgreSQL, and others have their turn between them. A hundred may wait (at most 20 of them for an agent or token; guests are keyed by user and client address, so guests behind an untrusted proxy share one queue key); one more is `503 store.busy` with `Retry-After: 1`. One who goes away while waiting is taken out. |

## Failures and statuses

| Status | Failures |
| --- | --- |
| 400 | `input.invalid`, `page.invalid`, `atom.name_required`, `atom.type_required`, `atom.name_invalid`, `atom.type_invalid`, `atom.urn_invalid`, `permission.unknown`, `password.invalid`, `request.forwarded`, `approval.wrong_code` |
| 401 | `session.ended`, `session.unknown` (both clear the cookie), `token.ended`, `token.unknown`, `sign_in.refused`, `sign_in.step_required`, `sign_in.again` |
| 403 | `permission.denied`, `request.forged`, `sign_in.way_off`, `setup.refused`, `approval.denied` |
| 404 | `atom.not_found` (and what W3 turns into it, a parent that is not there too), `path.unknown`, `mcp.session_unknown` (MC2, MC4) |
| 405 | `method.unknown`, with the methods the path takes in `Allow` |
| 409 | `atom.name_taken`, `atom.urn_taken`, `atom.cycle`, `atom.too_deep`, `atom.too_many`, `grant.fixed`, `atom.kept`, `token.too_many`, `run.not_waiting`, `run.over`, `process.over`, `vault.full`, `vault.bound`, `update.homebrew`, `update.managed`, `update.remote`, `meaning.locked`, `meaning.needs_consent`, `meaning.busy`, `bin.full`, `bin.not_allowed`, `bin.id_taken`, `bin.undo_over`, `bin.place_gone`, `draft.full` |
| 410 | `files.withdrawn`, `vault.gone`, `approval.ended` |
| 412 | `atom.changed` |
| 413 | `atom.too_large`, `request.too_large`, `bin.too_large`, `copy.too_large` |
| 421 | `request.misdirected`: a `Host` Atom does not answer to (A41), before anything Atom answers |
| 422 | `ask.invalid`, with `issues` (AS8) |
| 429 | `sign_in.too_many`, `watch.too_many`, `search.too_many`, `vault.too_many`, `mcp.too_many` (MC10), `approval.slow_down` (OW13), `copy.busy` |
| 502 | `meaning.unavailable` (SM9, SM11), `provider.unreachable` |
| 503 | `store.busy`, `store.too_new`, `store.closed` |
| 500 | `store.failed`, and anything without a name of its own as `server.failed`; the name is sent, what it was about is not |

`store.key` and `settings.invalid` are not answers: with them Atom does not start (A45, A47).

Every new name, of this chapter and of `who-is-asking.md`, is listed at the end of
`who-is-asking.md` and, once it is built, in `failures.md` with when it comes.

## What the kernel has to give for this

Each is a rule of its own, with its test, before the API is written:

- **A grant list keeps its name and its place** (W16), as a rule of the kernel and not only
  of the API: done, as P16 (`permissions.md`). Renaming a grant list after another atom's
  id would have put that list over the other atom, which is how a user who may share their
  own folder could have made themselves an administrator.
- **Listing as a user with a second permission:** done, as P19 and P20 (`permissions.md`).
- **A permission on a system atom:** done, as P18.
- **Removing as a user:** whether the user holds `atom.delete` on every atom below that has
  a grant list of its own, asked in the same transaction that removes: done, as P22, with
  P21 for what a move asks.

`Model` changes with these, and the old Atom's `Model` (`oracle/`) carries them or names
them as not kept.

## Where it is tested

- `src/server/places.test.ts` and `src/server/agent-door.test.ts`: `W7` place-scoped `GET /api/v1/roots` (`{ id, name, type, path: [id], place: true }`, doc-free, no root count), `GET /api/v1/roots/:name` (clipped whole atom, `400 input.invalid` ambiguous hint), and whole-atom clipping across reads, pages, and writes.
- `src/server/serve.test.ts`: `W5` client disconnect while reading a request body (`readBodyStep` shared across `bodyOf`, cancel, processes, and Vault delete) is never logged as a server failure.

## What it is built with

`Bun.serve` with its `routes`, on HTTP/1.1; HTTP/2 (`http2: true`) when Bun no longer calls
it experimental. `req.cookies`, `Response.json`. One process. No package is added.

## Related

- `who-is-asking.md`: sign-in, sessions and tokens
- `permissions.md`: the permission rule, and what whoever answers requests has to mind
- `failures.md`: the names
