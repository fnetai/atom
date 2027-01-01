---
tags:
  - atom
  - contract
  - errors
  - failures

summary: |
  Every failure of Atom has a name, such as atom.name_taken. Nothing fails by answering null,
  and a read of something that is not there is an answer, not a failure.

queries:
  # Questions
  - "Which errors does Atom have?"
  - "What does atom.name_taken mean?"
  - "What does atom.cycle mean?"
  - "Does Atom return null when something fails?"

  # Noun/keyword phrases
  - "AtomError"
  - "error code"
  - "atom.not_found"
  - "atom.parent_not_found"
  - "atom.name_taken"
  - "atom.name_required"
  - "atom.type_required"
  - "atom.cycle"
  - "permission.unknown"
  - "atom.urn_taken"
  - "atom.name_invalid"
  - "atom.type_invalid"
  - "atom.urn_invalid"
  - "atom.too_large"
  - "atom.too_deep"
  - "atom.too_many"
  - "atom.changed"
  - "grant.fixed"
  - "atom.kept"
  - "input.invalid"
  - "page.invalid"
  - "store.too_new"
  - "store.unsupported"
  - "system.unsupported"
  - "store.busy"
  - "store.closed"
  - "store.failed"
  - "version.exists"
  - "registry.kind_unknown"
  - "registry.kind_mismatch"
  - "registry.runtime_unsupported"
  - "422 registry.runtime_unsupported"
  - "files.unknown"
  - "files.invalid"
  - "files.too_many"
  - "files.too_large"
  - "files.withdrawn"
  - "files.busy"
  - "files.no_space"
  - "file.too_large"
  - "file.blob_unsupported"
  - "file.schema_invalid"
  - "address.refused"
  - "address.unknown"
  - "range.unsatisfiable"
  - "trigger.refused"
  - "400 trigger.refused"
  - "flow.unfit"
  - "flow.unloadable"
  - "flow.failed"
  - "flow.refused"
  - "flow.timeout"
  - "flow.busy"
  - "502 from a flow address"
  - "504 flow.timeout"
  - "429 flow.busy"
  - "run.not_waiting"
  - "409 run.not_waiting"
  - "run.over"
  - "409 run.over"
  - "process.over"
  - "409 process.over"
  - "run.too_many"
  - "507 run.too_many"
  - "ask.invalid"
  - "422 ask.invalid"
  - "app.refused"
  - "403 app.unconsented"
  - "watch.too_many"
  - "429 watch.too_many"
  - "search.too_many"
  - "429 search.too_many"
  - "vault.full"
  - "409 vault.full"
  - "vault.bound"
  - "409 vault.bound"
  - "vault.gone"
  - "410 vault.gone"
  - "vault.too_many"
  - "429 vault.too_many"
  - "mcp.session_unknown"
  - "404 mcp.session_unknown"
  - "mcp.too_many"
  - "429 mcp.too_many"
  - "400 address.refused serves.flow.of"
  - "410 files.withdrawn when letting a version run"
  - "429 files.busy when letting a version run"
  - "my archive is refused"
  - "the store has no registry"
  - "the store has no uploads"
  - "store.key"
  - "settings.invalid"
  - "request.misdirected"
  - "path.unknown"
  - "method.unknown"
  - "server.failed"
  - "permission.denied"
  - "request.too_large"
  - "session.ended"
  - "sign_in.refused"
  - "sign_in.again"
  - "sign_in.step_required"
  - "request.forged"
  - "setup.refused"
  - "session.unknown"
  - "token.ended"
  - "token.unknown"
  - "token.too_many"
  - "agent.exists"
  - "agent.too_many"
  - "agent.stopped"
  - "409 agent.stopped"
  - "agent.too_fast"
  - "429 agent.too_fast"
  - "held_call.full"
  - "409 held_call.full"
  - "held_call.too_fast"
  - "429 held_call.too_fast"
  - "held_call.stale"
  - "409 held_call.stale"
  - "held_call.ended"
  - "410 held_call.ended"
  - "agent.trail_full"
  - "409 agent.trail_full"
  - "404 mcp.session_unknown after I narrowed my agent"
  - "sign_in.too_many"
  - "sign_in.way_off"
  - "provider.unreachable"
  - "type.unknown"
  - "type.refused"
  - "password.invalid"
  - "request.forwarded"
  - "update.homebrew"
  - "update.managed"
  - "update.remote"
  - "update.reinstall"
  - "meaning.locked"
  - "meaning.needs_consent"
  - "meaning.busy"
  - "meaning.unavailable"
  - "profile.invalid"
  - "profile.exists"
  - "profile.not_found"
  - "remote.insecure"
  - "release.unsigned"
  - "release.not_newer"
  - "release.channel"
  - "release.digest"
  - "confirm.missing"
  - "token.missing"
  - "approval.wrong_code"
  - "approval.denied"
  - "approval.ended"
  - "approval.slow_down"
  - "response.invalid"

  # Imperative/task forms
  - "Find the rule behind an error of Atom"
  - "Handle a failure of Atom by its name"

  # Symptoms
  - "atom.not_found"
  - "atom.parent_not_found"
  - "atom.name_taken"
  - "atom.cycle"
  - "permission.unknown"
  - "Atom does not start: store.key"
  - "Atom does not start: settings.invalid"
  - "421 Misdirected Request from Atom"
---

# Failures

Every failure has a name. Nothing fails by answering `null`, and nothing fails without
saying which rule was broken.

| Name | When | Rule |
| --- | --- | --- |
| `atom.not_found` | a change to an atom that is not there; over HTTP also a read of one, or of one the user may not read, or of one a token may not reach (A33), and an atom a new token names that its user may not read (`404`); an app to confirm when none is being added or it was added more than ten minutes ago, recovery codes of a user with no second step, a way that is not the user's (A21, A22), and an id that is no provider's, to go to, to link, to change or to remove, or no provider the user is linked to, to prove by (A23, A24, A27); in the registry, a scope, an entry or a version that is not there or may not be got, and a range that no version the user may get satisfies; in Activity, a run, trigger, process, or agent that is not there, belongs to another cluster replica, whose source is gone, or that the caller may not see or reach (AC2, AC3, AC4, PT7, AG13); for agents and held calls, an atom named by a hold rule's `under` that the owner may not read (AG7), a held call that does not exist or belongs to another agent or owner (`GET /api/v1/held-calls/:id`, `POST /api/v1/held-calls/:id/answer`, `POST /api/v1/held-calls/answer`, AG9, AG10), or an agent trail change or live atom that is missing, expired, foreign, or unreadable on put-back (`POST /api/v1/me/agents/:id/changes/:changeId/put-back`, AG13) | R9, W3, A21, A22, A23, A24, A27, A33, G8, G11, G14, G15, AC2, AC3, AC4, PT7, AG7, AG9, AG10, AG13 |
| `atom.parent_not_found` | a parent that is not there | H1, H10 |
| `atom.name_taken` | a name that a sibling has; in the registry, a scope that is another's without its `-`, `.` and `_`, and a scope or an entry of the name that is there and that the one who would make it may not get | H2, H9, H13, G1, G7 |
| `atom.urn_taken` | a urn that another atom has | R11 |
| `atom.name_required` | a doc without a name | R3 |
| `atom.type_required` | a doc without a type | R3 |
| `atom.name_invalid` | a name of more than 255 bytes, or that is not well-formed text | R13 |
| `atom.type_invalid` | a type of more than 255 bytes, or that is not well-formed text | R13 |
| `atom.urn_invalid` | a urn of more than 255 bytes, or that is not well-formed text; over HTTP also a urn without a slash or one that begins as the urns of the seed do | R13, W18 |
| `atom.too_large` | a doc or a config of more than a mebibyte, or nested more than 64 levels; a grant of more than a kibibyte; over HTTP a body about an atom, or of a publish into the registry, of more than 2.5 mebibytes (`413`) | R13, P15, W9, G4 |
| `atom.too_deep` | a create or a move that would put an atom below level 64 | H17 |
| `atom.too_many` | one more grant to a group in a grant list that holds a thousand; over HTTP a remove with ten thousand atoms or more at or below it that have a grant list of their own, and one version more in an entry of the registry that has ten thousand | P13, W23, G5 |
| `atom.cycle` | a move under itself | H11 |
| `atom.kept` | the urn, name, type, system mark or place of `rbac`, `roles`, `groups`, `permissions` or the root `system` that holds them changed, or one of them moved or removed; over HTTP also a folder of the seed (including `recoveries` and any `atom.recovery` atom, OW9), `group/administrators`, its members, `role/owner` or `settings/sign-in` renamed, moved, removed, or its urn, type, system mark or doc changed (its doc is changed by `PUT /api/v1/sign-in/settings`); a user's directory, or its grant list, or the user's own grant in it, by anyone but the administrators; any grant in the list of a directory put away, made, changed or removed by anyone but the administrators; an atom of `atom.user.directory` made by a request, or a type changed to it or from it, by anyone; a directory named for a user by a rename or a move without that user's own grant as owner in its list, by anyone; the urn of the directory of `user/root` by anyone; a member of `authenticated` changed, moved or removed, the guest made one, or anything moved in; `user/guest`, `user/root` or the groups of who is signed in removed, renamed or moved; a urn that is Atom's taken off or changed; the grant list the seed gives one of those folders removed; a user made elsewhere than in `users`, moved, or made or unmade by a change of type; a type atom of Atom's (a urn of `type/`) renamed, moved, given another type or removed, or the type `atom` or `atom.type` changed, by a request; and anything made, changed, moved or removed at or below `registry` by a request about atoms, or moved there, and making, publishing to, sending an archive for, taking back, withdrawing or letting run anything under `@avioos` or a look-alike | P17, W17, W18, A3, A48, A49, T11, G22, OW9, FL14 |
| `grant.fixed` | a grant list made elsewhere than under `rbac`, a grant made elsewhere than in a grant list, a grant list renamed, either moved, or an atom made one or unmade one by a change of its type; over HTTP also the grant to the administrators in a grant list changed, moved or removed, and anything but a grant list made or moved under `rbac`; the grant list of a scope of the registry removed, the grant in it of the user who made the scope changed or removed by anyone but the administrators, and a grant list made for a version of the registry or for a mark beside it | P16, W16, W21, G9 |
| `atom.changed` | an update that expected a revision the atom does not have (`412` on `PATCH /api/v1/atoms/:id` with `If-Match`), or putting back an agent's update (`POST /api/v1/me/agents/:id/changes/:changeId/put-back`) when anyone other than that agent changed the atom since (`409`, AG13) | R12, AG13 |
| `input.invalid` | something in a shape it cannot have, or that JSON could not hold as it is: a doc that is not an object, an id that is not text or is longer than a name can be, a date in a doc, a doc that is not what was written down of it when the two are compared; also a `wait` that is not a time, a store file that is not a path, options that are not an object or name a `durability` there is not, closing an Atom in the middle of a transaction, a write inside a reading, a reader's number or limit of the record of changes that is not one (C7: `after` from 0 to 2^53 − 1, `limit` from 1 to 1,000; over HTTP, C8, also one that is not written in digits alone), `changes` inside a transaction, the user a transaction is said to be by that is not text a name could be (as the user of an operation: empty, or longer than a name), and atoms to close in a subtree that are not a list of ids, or more than a hundred different ones; a new token's name (1 to 100 characters), permissions or atoms (lists of 1 to 100), or days (a whole number from 1 to 365); a way removed that is not an app, a passkey, a password (when another way stays, OW14), or a provider's link (recovery codes come anew); a way renamed that is not a passkey; a passkey's answer that is not base64url (of at most 22,000 characters) or cannot be read as CBOR as WebAuthn writes it (what reads but is not an answer to this challenge is `sign_in.refused`), of an algorithm Atom does not take, an RS256 key of fewer than 2048 or more than 8192 bits or of another exponent than 65537, whose key cannot be read, or of an id Atom keeps already; a passkey's name that is not 1 to 100 well-formed visible characters (or holds a control, bidirectional, line-separator, or BOM character); a provider's name, label or client id that is not 1 to 100 (a client id 255) characters, a client secret of more than 1000, an issuer A26 does not take, a new issuer without its client secret, or `admits` that is not one A25 knows; settings of sign-in that are not settings, out of their ranges, with the first wait longer than the longest, or that would leave the one who changes them no way of their own to sign in, and taking away one's own last way to sign in alone: removing it, removing its provider, or giving its provider another issuer (A44); how many atoms of a type, or of a parent's children, or how many types of children, are asked, when it is not a whole number from 1 to 1,000 (T14), and so how many names of children, or a name to go on after that is empty, not well formed or longer than a name (H20); in the registry, a scope, a name, a version or a range that is none, a publish whose body holds more than `kind`, `doc` and `files`, whose `doc` holds what Atom sets, or that says no kind for a new name, a `limit` or an `after` of a list of versions that is none, and a `yanked` or a `withdrawn` that is not what G15 takes; what is said to let a version run that is not `{ runs, file, flows, roles?, direct?, secrets? }` as F2, AS3, and VT5 say it (or unknown/forbidden ask-role targets, undeclared secret names, or missing vault secrets/versions after proof); an invalid vault secret name, version number, value, or description (`VT1`, `VT2`, `VT3`); an invalid `?about=` on `GET /api/v1/me/asks` (AS5) or invalid body on `POST /api/v1/runs/<id>/answer` (AS7); `POST /api/v1/apps/<id>/open` carrying `consent` or `grants` without the other, or non-array/duplicate/unknown app permissions in `grants` (`SH13`), or a `frame` on `POST /api/v1/apps/keep` or `POST /api/v1/apps/leave` that is no frame's address (`SH10`, `SH13`); an invalid `?state=` or `?source=` on `GET /api/v1/activity/runs` (AC1) or invalid body/`Content-Type` on `POST /api/v1/runs/<id>/cancel` (AC3) or invalid `:id`/body/`Content-Type` on `POST /api/v1/activity/processes/:id/end` (PT7); of a request to an address that runs a flow, a body that is no JSON object said as `application/json`, or a query of more than 64 names, a name twice, or a name or a value too long; a `GET` or `HEAD` on `/api/v1/watch` without valid WebSocket upgrade headers (`LV1`); on `/mcp`, an unsupported `MCP-Protocol-Version` header, invalid `Content-Type`/`Accept`, missing `Mcp-Session-Id` on `GET`/`DELETE`/post-init `POST`, or `initialize` with an existing `Mcp-Session-Id` (`MC1`, `MC2`, `MC4`); of an agent (AG1, AG2, AG5, AG7, AG9, AG10, AG11): a name or a description that is not AS1's plain text of its length, permissions or atoms that are not lists of names or ids, an `until` that is not after now or is more than 365 days on, `days` of a key outside 1 to 365, starting again an agent whose time ended without a new `until`, hold rules exceeding 32 or with invalid `action`/`under`/`outside`/`entry` combinations (AG7), a held-call `reason` exceeding 200 code points or containing control/tag characters or `until` outside 5 minutes to 7 days (AG9), or a held-call answer body that is not `allow`/`refuse` or a batch answer with empty/duplicate/>10 ids or deletes from more than one agent (AG10), or `key_name`/`key_days` on `POST /api/v1/me/agents` outside their bounds (`key_days` requires `key_name`), or putting back a non-update trail entry (AG13) | R14, ST11, ST13, ST17, ST18, P23, A18, A19, A21, A25, A26, A44, T14, H20, G1, G3, G4, G5, G13, G14, G15, F2, F7, C3, C7, C8, SC8, SC12, SR6, SR7, LV1, AS3, AS5, AS7, AC1, AC3, PT7, VT1, VT2, VT3, VT5, MC1, MC2, MC4, AG1, AG2, AG5, AG7, AG9, AG10, AG11, AG13, SH10, SH13 |
| `page.invalid` | a page size that is not a whole number from 1 to 1,000 (1 to 50 on `GET /api/v1/me/asks` and `GET /api/v1/activity/runs`, 1 to 100 on `GET /api/v1/activity/triggers` and `GET /api/v1/activity/agents/:id`), or a mark/cursor that Atom did not give for that list | H15, H18, AS5, AC1, AC4, AG13 |
| `permission.unknown` | a permission that does not exist; over HTTP also one a new token names (A33) | P8, A33 |
| `store.too_new` | a store written by a newer Atom, also when it became newer while this Atom had it open | ST4, ST12 |
| `store.unsupported` | a SQLite without the FTS5 full-text indexes (`trigram` and `unicode61` with `prefix='3'`, SQLite 3.43 or later: tables that delete without their content), which search needs: no store is opened or made, and Atom does not start | SC13, SR10, ST4 |
| `system.unsupported` | a system Atom does not run on: not Linux, nor macOS 26 (Tahoe) or later on Apple silicon (Atom does not start); also `409` on `POST /api/v1/system/update` when a newer signed release's `min_os` exceeds the running OS; and `avioos start` on a Linux without systemd, which points to `avioos serve --profile <name>` | A56, DI5, DI10 |
| `store.busy` | another Atom is writing to the same store and did not finish in the time this one waits, or has the store for itself alone when it is opened; or more than a hundred lists or searches of one person wait (or 20 for an agent or token): `503` with `Retry-After: 1` | ST11, ST4, SU6, W24 |
| `store.closed` | an operation on an Atom that was closed | ST13 |
| `store.failed` | the store, or the system about one of its files, could not do what it was asked: a file that is not a store, a folder that is not there, a full disk, an upgrade step or seed upgrade that failed, a copy that could not be written, an older store that holds what this Atom does not allow, a path the system cannot take; over HTTP also a store whose needed seed folders (`registry`, `uploads` and `archives`, `runs`, or `vault`, `500`, VT13) are absent or removed, and an archive that the disk would not take as it was written, for another reason than being full. What it said is in the failure | ST4, ST5, ST16, ST17, A52, SU6, VT13 |

The server's own, of how Atom starts and of what it answers about a request:

| Name | When | Rule |
| --- | --- | --- |
| `settings.invalid` | a start setting that cannot be: no store, a port that is not one or is taken on an address, an address that is not an IP address, a host not as `Host` carries it, an origin that is not one or is `*`, `null` or Atom's own among the others, a certificate without its key, a replaced key not said as A45 says, a file of settings that others can write or that names what is not a setting; another address than this machine's without a certificate, a front server or plain `http` said, or without an origin; an old `ATOM_` start-setting name in the environment (DI2); a `socket` path that exceeds the system's Unix socket path limit (in start settings or when creating a local profile), whose parent folder is missing or writable by others, or where another Atom is already listening (DI8); a `logs` folder that is not a folder, is another user's, or is accessible to others (DI5); `AVIOOS_KEY` when `AVIOOS_KEY_IN_ENVIRONMENT=no` (DI12); `AVIOOS_RECOVER` said by a name alone, of an administrator (the refusal says the value to start with) or of none; Atom does not start; a folder of archives that is not a folder, is another user's, or that others can open or write (G21); `AVIOOS_FLOWS` or `AVIOOS_FLOW_SECONDS` that is no whole number in its range | A40 to A43, A45, A47, W13, A55, G21, F14, DI2, DI5, DI8, DI12 |
| `store.key` | the key of the installation cannot be found or read, is not 64 hex digits, can be read by others than its owner, or is not the key of the store; a replacement that names a fingerprint the store does not have: said for another store, or left behind when the key is lost again. Atom does not start | A37, A45 |
| `request.misdirected` | a request whose `Host` is not one Atom answers to, nor a name the start settings let the gateway answer: `421` | A41, GW3 |
| `path.unknown` | a path Atom has nothing at: `404` | W5 |
| `method.unknown` | a method the path does not take, one an address that runs a flow does not say, or on `/mcp` `OPTIONS` with no `Origin` or `HEAD`/unsupported methods (with `Allow: GET, POST, DELETE`, `MC2`, `MC4`): `405` | W5, GW10, F7, MC2, MC4 |
| `permission.denied` | a request about an atom the user may see and may not do: `403`, with the permission that was asked for; in the registry also the guest publishing or making a scope, whatever it is granted (`atom.create`), anyone but a member of the administrators withdrawing a version (`atom.delete`), and anyone but one letting a version run, leaving an address that serves a flow or leaving a trigger (`flow.run`; a token of an administrator that does not name it among them), and anyone but a member of the administrators reading the record of changes (`changes.read`; a token of an administrator that does not name it, or that names atoms, among them); watching live updates as the guest, with an atom-bound token, or with a token missing `atom.get` or `atom.list` (`LV2`); reading Activity runs or triggers as the guest, with a bound token, or missing `atom.get`/`atom.list` (AC1, AC2, AC4); cancelling a run without being an active administrator or with a token missing `flow.run` (AC3); reading Activity processes without being an active administrator or with a bound token or token missing `system.get` (AC5), or ending a process without being an active administrator (`system.get`, PT7); reading, writing, removing, binding, or revealing vault secrets without being an active administrator or with a bound token or token missing `vault.read` / `vault.write` (VT3, VT5, VT14); reading system updates (`GET /api/v1/system/update`) as the guest or with a bound, non-administrator, or non-`system.get` token, or applying system updates (`POST /api/v1/system/update`) without being an active administrator (DI9, DI10); calling `/mcp` with a live app frame token (refused naming `atom.get` before writing `used`, MC4) or calling `POST /api/v1/search` or `atom_search` with an app frame token (SH10, SH18, MC5); an agent naming a permission that is not about atoms or opening addresses, or a key naming more than its agent (AG2, AG5), and an agent's key asking what MCP never does, on any door, or what only an administrator may (AG3); and seeing every agent or stopping another's for anyone but an active administrator (`system.get`, `system.edit`, AG4, AG11), or listing `GET /api/v1/activity/agents` as a non-administrator who owns no agents (`atom.get`, AG13); accessing the administrators' Bin (`/api/v1/bin*`) without being an active administrator (`system.get`, `system.edit`, `system.delete`); or copying a restricted subtree (or an unrestricted root to `parent_id: null`) where the copier would not be able to read the copy (`atom.get`, refused before writing); or calling `/api/v1/atoms/:id/draft` with a non-edit app token or an app token opened on another atom (`atom.edit`, `FL15`); or calling session-only `GET /api/v1/me/home` with a personal, agent, or app bearer token (`session`, `UX12`) | W4, G8, G15, F1, F2, TR4, C8, SC8, LV2, AC1, AC2, AC3, AC4, AC5, PT7, VT3, VT5, VT14, DI9, DI10, MC4, MC5, AG2, AG3, AG5, AG4, AG11, AG13, FL15, UX12 |
| `request.too_large` | a body that is not about an atom, of more than 64 kibibytes (or 1 kibibyte on `POST /api/v1/runs/<id>/cancel`, AC3, and `POST /api/v1/activity/processes/:id/end`, PT7), a held call's arguments exceeding 512 kibibytes (AG9), `PUT /api/v1/atoms/:id/draft` exceeding 2.5 mebibytes (`FL15`), or `POST /mcp` exceeding 64 kibibytes (pre-session or non-write methods) or 2.5 mebibytes (`MC4`, `MC10`): `413` | W9, AC3, PT7, MC4, MC10, AG9, FL15 |
| `session.ended` | a session cookie of a session that was ended, idle, past its latest end, or of a user switched off: `401`, and the cookie is cleared | A7, A8, A28 |
| `session.unknown` | a session cookie Atom never gave, no longer remembers, or of a user removed, and, without a session, signing out, asking about one's sessions, tokens and ways, making or ending a token, setting one's password, looking after the providers or the settings of sign-in, or linking a provider, or seeing another's sign-in, ending another's sessions or tokens or setting their password, or listing/reading/answering asks (`GET /api/v1/me/asks`, `/me/asks/<id>`, `POST /api/v1/runs/<id>/answer`, AS5, AS7), or answering/refusing held calls (`POST /api/v1/held-calls/:id/answer`, `POST /api/v1/held-calls/answer`, `POST /api/v1/me/agents/:id/refuse-waiting`, AG10), or reading Activity › Agents or putting back an agent's update (`GET /api/v1/activity/agents`, `/activity/agents/:id`, `POST /api/v1/me/agents/:id/changes/:changeId/put-back`, AG13), or ending a process (`POST /api/v1/activity/processes/:id/end`, PT7), or revealing a vault secret version (`POST /api/v1/vault/:name/versions/:n/reveal`, VT14), or applying system updates (`POST /api/v1/system/update`, DI10), or listing, undoing, restoring, deleting for good, or emptying the Bin (`/api/v1/me/bin*`, `/api/v1/bin*`, `/api/v1/bin/:id/undo`), or listing one's drafts (`/api/v1/me/drafts`, FL15), shared atoms (`/api/v1/me/shares`), or Home summary (`/api/v1/me/home` as a guest, UX12), or calling `/api/v1/atoms/:id/draft` as a guest or with a personal/agent bearer token (rather than a session or an active `mode: "edit"` app token on `:id`, FL15); and those requests asked with a token; with a token also switching a user off or on, renaming or removing it, or changing or removing `settings/sign-in`: `401`, and the cookie is cleared | A8, A34, AS5, AS7, PT7, VT14, DI10, AG10, AG13, FL15 |
| `token.ended` | a bearer token that was ended, is past its end, or whose user is switched off, or an agent's key whose agent was stopped or whose `until` passed (AG11) (on `/mcp`, also carrying `WWW-Authenticate: Bearer realm="atom"`, ended app tokens included, MC4): `401`; an agent's key ended with its agent, by a stop, its time ending, its owner switched off, or by `DELETE /api/v1/me/tokens`, for good: starting the agent again does not bring it back (AG5, AG11); one that ends while a tool of `/mcp` works is that tool's error, and the next request is refused | A1, A32, A4, A28, MC4, AG5, AG11 |
| `token.unknown` | a bearer token Atom never gave, no longer remembers, of a user removed, or whose shape or check fails (on `/mcp`, also missing or malformed `Authorization: Bearer` — cookies ignored and guest refused — carrying `WWW-Authenticate: Bearer realm="atom"`, MC4): `401`; a key of an agent that was removed, with its agent (AG4) | A1, A31, A32, MC4, AG4 |
| `token.too_many` | making a token when its user has a hundred on, or a key of an agent when it has eight on: `409` | A54, AG5 |
| `agent.exists` | making an agent, or renaming one, to a name another of its owner's agents has: `409` | AG1 |
| `agent.too_many` | making an agent when its owner has 32: `409` | AG1, AG17 |
| `agent.stopped` | making a key for an agent that is stopped (by a request, by its owner switched off, or its time having ended): `409`; it is started again first. Also reported by `avioos agent connect` and `avioos mcp --agent` when connecting a stopped agent | AG5, AG11, AG16 |
| `agent.too_fast` | an agent exceeding 120 calls a minute, or an owner's agents together exceeding 240 calls a minute, counted across every door (API, `/mcp`, gateway; atomic approximate sliding-window counter across PostgreSQL replicas in `agent_rate`, in-process sliding window per Atom on SQLite): `429`, with `Retry-After` and `{ error, wait }` in seconds, not logged (W5); takes precedence over `mcp.too_many` where both are passed | AG17 |
| `held_call.full` | keeping a held call when the agent already has 32 waiting or its owner already has 100 waiting across their agents: `409`, nothing kept | AG9, AG17 |
| `held_call.too_fast` | an agent creating more than 10 held calls in a minute: `429`, with `Retry-After` and `{ error, wait }` in seconds, not logged (W5), nothing kept | AG9, AG17 |
| `held_call.stale` | allowing a held call when anything it kept changed meanwhile (atom revision, move places, delete or move subtree count or newest C5 change, flow version/digest/file/flow, or run leg/revision): `409`, nothing done, outcome recorded as `stale` | AG10, AG17 |
| `held_call.ended` | answering a held call that already ended (`done`, `not_allowed`, `stale`, `failed`, `expired`, or `lost`), is no longer waiting, or is no longer allowing when starting its run: `410` | AG10, AG17 |
| `agent.trail_full` | an agent write (direct over API/`/mcp` → HTTP `409` rolling back the write; or inside a held-call allow → rolling back the nested savepoint and answering `200` on `/answer` with `outcome: "failed", failure: "agent.trail_full"`, AG10) when the owner's 30-day `agent_trail` would exceed 10,000 entries or 256 MiB, until older entries expire at 30 days | AG10, AG13, AG17 |
| `sign_in.refused` | a wrong password, a name that is no user's, a user without a password or switched off, a wrong setup code, a password changed while it was checked; a step with a wrong code, a handle that is not there, of another browser or late, or a password changed or a user switched off since the password; a wrong code confirming an app; a provider's return without the browser's cookie, late, used before, for another provider, with an error, with a code the provider refuses, or with a token that is not what A23 asks, of a user switched off, of an address that is an existing user's without a link, of an address the provider does not let in or does not say is verified, to link or to prove while the session that asked is no longer on, or for a provider removed while the browser was away; to prove by another identity than the user's own or by a sign-in the provider did not make after the browser left; a passkey's answer to prove that is not for a challenge to prove of this user and session, or by another's passkey; a passkey's answer for a challenge not given, of another browser or late, for another origin, relying party or type, without the user present and verified, not signed by the key Atom keeps, of another user or of none (no `userHandle`), of a passkey Atom does not keep, or with a counter that does not grow: one answer, `401` | A13, A18, A19, A21, A22, A23 to A25, A27, A28, A46 |
| `sign_in.again` | a change of how one signs in (a new password, one set for another, renaming a passkey, a new token), letting a version be run by Atom in a session (F2), writing, removing, or revealing a vault secret or version in a session (VT3, VT14), or applying a system update from the shell (`POST /api/v1/system/update`, DI10), without the proof of the one who asks, or with a wrong one, or, for a user with a second step, without a code of it; a ticket of proof (`proof`) that is not one, was used, is late, or is another session's: `401`; making an agent, widening it (including removing or relaxing a hold rule), making its key, starting it again, or allowing a held delete (single or batch) without fresh proof (AG4, AG5, AG7, AG10, AG11) | A27, F2, VT3, VT14, DI10, AG4, AG5, AG7, AG10, AG11 |
| `sign_in.step_required` | a password that holds, for a user with a second step: `401`, with the handle of the step | A21 |
| `sign_in.too_many` | a try of a name or from an address that waits, a sign-in, a proof, a step or the confirmation of an app (A15, A21, A22, A27), or a password check beyond as many as the machine has cores (A14): `429`, with how many seconds to wait as `wait` and `Retry-After` | A14, A15, A21, A22, A27 |
| `sign_in.way_off` | a way to sign in that `settings/sign-in` turns off (including `PUT /api/v1/me/password` while passwords are off), and a password, the setup code or a session's cookie over plain `http` from elsewhere; passkeys and providers where they are off, passkeys where Atom's origin is not a name (A20), either over plain `http` from elsewhere (including a session upgrade on `GET /api/v1/watch`, LV1, LV2, Activity/cancel/end routes, AC1 to AC5, PT7, and `POST /api/v1/vault/:name/versions/:n/reveal`, VT14): `403` | A20, A43, A44, LV1, LV2, AC1, AC2, AC3, AC4, AC5, PT7, VT14 |
| `provider.unreachable` | an OpenID provider that cannot be reached within ten seconds, answers with a failure of its own (`5xx`, and `4xx` but from its token endpoint), answers what is not JSON or more than a mebibyte (read as it comes, and given up past that), sends Atom elsewhere, does not say it is its issuer exactly, or names endpoints Atom would not take as an issuer, or of another scheme than its issuer's: `502` | A23, A26 |
| `version.exists` | publishing a version of the registry that is there, when it is not the same publish (G6) and nothing before it in G7's order refuses: with another doc, or with other files that are waiting: `409`. Another kind is `registry.kind_mismatch`, and files that are not waiting `files.unknown` | G6, G7 |
| `registry.kind_unknown` | publishing as a kind that is none: no type that extends `registry.entry` with a `<kind>.version` that extends `registry.version`; or into an entry whose kind is none any more: `400` | G2, G5, G23 |
| `registry.kind_mismatch` | publishing into an entry as another kind than it is of: `409` | G5 |
| `registry.runtime_unsupported` | publishing a version whose `doc.runtime` is present and neither `"bun"` nor `"rust"` (including `"node"`, omitted means `"bun"`): `422`, with a fixed `hint` to rebuild on Bun, checked in G7's request-shape stage before store lookups | G4, G7 |
| `files.unknown` | publishing a new version that names an archive the same user did not send for that name within the hour: `400` | G17 |
| `files.invalid` | an archive sent under a digest it is not; one that is not gzip of one tar, one whose headers are not those of POSIX (GNU tar's own among them), one with something after the gzip that is no gzip, or that holds what an archive may not (a link, a device, a path out of it or that a system would not take, two paths that are one, a pax header that names a link, another size, or a key that is not taken, something after the tar's end); an upload that did not end within ten minutes: `400` | G16, G17, G18 |
| `files.too_many` | an archive of more than ten thousand entries, headers among them, or whose paths, with the folders they lie in, are more than 4 MiB together: `400` | G18 |
| `files.too_large` | an archive longer than the start settings allow (10 MiB unless said), or that unpacks to more than they allow (128 MiB unless said): `413` | G18, G19 |
| `files.withdrawn` | reading the files of a withdrawn version, or letting it run: `410` | G15, G20, F2 |
| `files.busy` | sending an archive while eight of the same user are on their way to the same Atom (`Retry-After: 1` and `{ error, wait: 1 }`); a request under a host of the gateway for a file of an archive that cannot be unpacked now (two are being unpacked, or it does not fit beside what was unpacked within ten minutes), letting a version run or open atoms, serving an app frame's files, or a request to an address that runs a flow (over HTTP or MCP `flow_run`) whose file would have to be unpacked then: `429`, with `Retry-After` and `{ error, wait }` in seconds | G17, GW12, F3, F13, SH6, SH8, MC5 |
| `files.no_space` | sending an archive when the disk of the archives has less room left than the start settings say (1 GiB unless said), or when it fills while the archive is written; a request under a host of the gateway for a file of an archive that would have to be unpacked then, and letting a version run whose file would have to be: `507`, not logged; a request to an address that runs a flow whose file would have to be unpacked then | G21, GW12, F3, F13 |
| `address.unknown` | a request under a host of the gateway where no address serves that the one who asks may open, a name without a host among them; a redirect that what is left of the path would lead away from where it names; files that give nothing now (who wrote the address may no more get the entry, no version satisfies, the version has no archive or is withdrawn), or no file for the path; an address that runs a flow whose writer does not answer for it, that has no version that may run, or is asked a path that is none (F1, F4, F7); `served` asked where no address is that the one who asks may get: `404` | GW4, GW7, GW9, GW10, GW13, GW14, F1, F4, F7 |
| `range.unsatisfiable` | a part of a file of the gateway asked for that begins past its end: `416`, with `Content-Range: bytes */<length>` | GW11 |
| `address.refused` | a request about atoms that leaves a host of the gateway with a name that is no name, or one the start settings do not let; an address with a name that is no part of a path; either with a `serves` that is not one; or serving the files or a flow of an entry that is not there or that the one who asks may not get: `400`, with the `field` that is wrong: `name`, `serves`, or a path below `serves` (`serves.files`, `serves.files.of`, `.version`, `.folder`, `.index`, `.fallback`; `serves.flow`, `serves.flow.of`, `.version`, `.flow`, `.methods`; `serves.redirect`, `serves.redirect.to`, `.status`, `.rest`) | GW2, GW5, GW6, GW9, GW10, GW13, F1 |
| `flow.unfit` | saying that a version may run (`PUT …/<version>/runs`), of a `file` that is none of its archive, is longer than 16 MiB, is no module, or imports what is not one of Bun's own modules: `400`, with `field` (`file`, or `imports` and then `import`, the first such name) | F3 in `the-flows-atom-runs.md` |
| `trigger.refused` | a request about atoms that leaves a trigger with a `runs`, an `every`, an `at`, an `on` or an `off` that is none, with a time and a place both or neither, that runs a flow of an entry that is not there or that the one who asks may not get, or whose place is: `400`, with the `field` that is wrong (`runs`, `runs.of`, `.version`, `.flow`, `.params`, `every`, `at`, `on`, `on.under`, `.kinds`, `.types`, `off`) | TR2, TR3, TR4 in `the-triggers.md`; TR15, TR16 in `the-triggers-by-a-change.md` |
| `flow.unloadable` | a request to an address that runs a flow whose file does not load, whose default export is nothing `new` makes, or that did not say within ten seconds that it loaded; whose process is not started again yet (a minute after it did not load, or ended by itself three times within a minute); or that has no flow of the name asked: `502`, not logged | F6, F9, F11 in `the-flows-atom-runs.md` |
| `flow.failed` | a run that failed without one of the statuses F9 takes, returned what JSON cannot write or more than 1 MiB of it, read secrets more than 64 times in one leg (VT6), sent out a vault secret given to that leg (VT8: logged as Atom's own failure with the secret's name, never its value), or ended with its process: `502`, not logged (except VT8), and with nothing of what the failure said | F9, F10, F11, VT6, VT8 |
| `flow.refused` | a run whose failure says a `status` of 400, 403, 404, 409, 410 or 422: answered with that status, and with the failure's own `name` where that is 1 to 64 of `a` to `z`, digits, `.`, `_` and `-` | F9 |
| `flow.timeout` | a run that had not ended in its time (thirty seconds unless `AVIOOS_FLOW_SECONDS` says another): `504`, not logged | F10 |
| `flow.busy` | one more run than a process has places (sixteen), or one more process than Atom keeps (`AVIOOS_FLOWS`) while each has a run on its way: `429`, with `Retry-After: 1` and `{ error, wait: 1 }` (and `{ error, wait: 1 }` over MCP `flow_run`) | F6, F11, MC5 |
| `run.not_waiting` | a message or ask answer for a run that does not wait for its name: it waits for others or for a time alone, its time has come, a leg of it is owed or on its way, or it is over: `409`. The message or answer is not kept for later | RN6, AS7 |
| `run.over` | cancelling a run (`POST /api/v1/runs/<id>/cancel`) that is already over or past its `ends`: `409`, not logged (W5) | AC3, AC7 |
| `process.over` | ending a flow process (`POST /api/v1/activity/processes/:id/end`) that is already ending or has ended: `409`, not logged (W5) | PT7 |
| `run.too_many` | a first leg that waits where as many runs are kept as may be (`AVIOOS_RUNS`, and a tenth of it for one address or trigger) and none that is over makes room: `507`, without `Retry-After`, not logged. The leg ran: asking again runs it again | RN5, RN14 |
| `ask.invalid` | an answer to a waiting ask (`POST /api/v1/runs/<id>/answer`) whose `data` does not satisfy `ask.form` (or supplies `data` where `ask.form` is absent or the answer sets `form: false`): `422`, with `issues: [{ path, code }]`, writing nothing | AS8 |
| `app.refused` | a version's `doc.app`, a mark that lets it open atoms, or a user's choice of it, that is not as it may be: `400`, with the `field` (`app`, `app.entry`, `app.opens`, `app.asks`, `app.icon`, `opens`, `grants`, `defaults`, `default_for`, `builtin`) | SH5, SH6, SH15, FL14 |
| `app.unconsented` | opening an atom in an app that needs the user's consent when none covers it and `open` carries none, when `consent` is given and the app holds any grant beyond `grants`, or when a new consent is needed and its place is neither the atom nor its parent or cannot be read: `403`, and no consent or token is made | SH13 |
| `watch.too_many` | upgrading `GET /api/v1/watch` when the user already holds 16 open connections (including pre-guard sockets), Atom holds 256 in all, or the user exceeded 30 upgrades in 10 seconds: `429`, with `Retry-After: 5` and `{ error, wait: 5 }` | LV10 |
| `search.too_many` | more than ten `POST /api/v1/search` requests a second — or more than ten `/api/v1/atoms/:id/{links,backlinks,related}` and MCP `atom_backlinks`/`atom_related` requests a second on the separate `LinksRate` bucket (`GR4`, `GR5`) — by one principal (a user's sessions and personal tokens share; each agent counted apart) to one Atom: `429`, with `Retry-After` and `{ error, wait }` in seconds | SR11, GR4, GR5 |
| `vault.full` | writing a new version of a vault secret (`PUT /api/v1/vault/:name`) that already holds ten versions, all ten pinned by flow bindings: `409`, not logged (W5) | VT2, VT13 |
| `vault.bound` | removing a vault secret (`DELETE /api/v1/vault/:name`), its only version, a version held by a pinned binding, or its current version while an unpinned binding follows it (`DELETE /api/v1/vault/:name/versions/:n`): `409`, naming `secret` alone (never who binds it), not logged (W5) | VT3, VT5, VT13 |
| `vault.gone` | revealing a surviving vault secret version (`POST /api/v1/vault/:name/versions/:n/reveal`) whose `doc.sealed` is missing, corrupt, or cannot be opened with the current installation key: `410`, not logged (W5), leaking no cryptographic details and writing no reveal audit record | VT15 |
| `vault.too_many` | more than ten `POST /api/v1/vault/:name/versions/:n/reveal` requests a minute by one administrator (across all their sessions) to one Atom: `429`, with `Retry-After` and `{ error, wait }` in seconds, not logged (W5) | VT16 |
| `mcp.session_unknown` | an unknown, expired, or another token's `Mcp-Session-Id` on `POST`, `GET`, or `DELETE /mcp`: `404`, verified in constant time against the caller's token digest, not logged (W5); a session of an agent's key whose agent changed since it began (narrowed, widened, renamed, stopped): it was the agent as it then was, and a new one is begun (AG11) | MC2, MC4, AG11 |
| `mcp.too_many` | exceeding 120 `/mcp` requests a minute per user (across all their tokens; at 120 writes a minute, the 10,000 rows of an owner's `agent_trail` fill in 83 minutes), 16 active sessions per user (after dead-token reaping & idle non-SSE LRU eviction), 256 sessions per Atom, 1 `GET /mcp` SSE stream per session, 16 SSE streams per user, or 256 SSE streams per Atom: `429`, with `Retry-After` and `{ error, wait }` in seconds, not logged (W5); and, of agents (AG17), more than 4 sessions or 4 SSE streams of one agent, or 16 sessions or 16 SSE streams of one owner's agents together, counted apart from the owner's own 16 of each, so that a user and all its agents hold at most 32 of the Atom's 256; an agent's new session evicts only that agent's own oldest idle one, never its owner's or another agent's | MC10, AG17 |
| `type.unknown` | a request about atoms that makes an atom, or changes the doc or the config of one, of a type that is not a well-formed `atom.type` right under `types`: `400`, with the type the atom would be of | T1, T13 |
| `type.refused` | a request about atoms, or a publish into the registry (of the fields of the version's doc, G2), that breaks what a type says: a field it names missing or of another kind, a reference to no atom or to one of another type, a place its type or its parent does not allow, one more than its count, a type change of an atom with children of more than a hundred types, or a type atom, or an atom's own `config.paths` or `config.validations`, that is not well formed, a change that would make a type's chain longer than eight `extends`, or a type atom renamed, moved, given another type or removed while atoms are of it or another type names it: `400`, with the `rule`, and the `field` or the `type` when they are what refused | T2 to T7, T10, T13, G2, SR4 |
| `password.invalid` | a password shorter than 10 characters or longer than 1,024 bytes: `400` | A12 |
| `setup.refused` | no setup code now, one taken already, one asked from elsewhere than this machine, a name of a user who is not an administrator, or, for a code that lets one administrator back in, another's name: `403` | A38, A39, A55 |
| `request.forged` | a request from a browser that is not Atom's own, a change with a session without its guard, or a provider's start a browser says comes from another site; a browser's request to an address that runs a flow from another origin than the host it asks; a `GET /api/v1/watch` WebSocket upgrade from `Origin: null` or a disallowed `Origin`; or an ask, Activity/cancel/end, Vault, system update, held-call, agent put-back, or Bin route (`GET /api/v1/me/asks`, `/me/asks/<id>`, `POST /api/v1/runs/<id>/answer`, `GET /api/v1/activity/*`, `POST /api/v1/runs/<id>/cancel`, `POST /api/v1/activity/processes/:id/end`, `/api/v1/vault*`, `/api/v1/system/update`, `/api/v1/held-calls/*`, `/api/v1/me/agents/:id/refuse-waiting`, `/api/v1/me/agents/:id/changes/:changeId/put-back`, `/api/v1/me/bin*`, `/api/v1/bin*`, `/api/v1/me/drafts`, `/api/v1/me/shares`, `/api/v1/me/home`) from `Origin: null` (including `OPTIONS`), or `/api/v1/atoms/:id/draft` from `Origin: null` without an active `mode: "edit"` app token opened on that exact `:id` (`FL15`), or `/mcp` / `/mcp/*` from `Origin: null` or any non-allowed `Origin` before authentication (including `OPTIONS`, MC4): `403` | W11, W12, A23, F8, LV1, LV2, AS5, AS7, AC1, AC2, AC3, AC4, AC5, PT7, VT3, VT14, DI9, DI10, MC4, AG9, AG10, AG13 |
| `request.forwarded` | a request that says it was forwarded, on a connection from no front server the settings name: `400` | A17 |
| `update.homebrew` | asking an Atom installed through Homebrew to update itself (`POST /api/v1/system/update` or `avioos update`): `409` | DI10 |
| `update.managed` | asking a managed Atom (such as the container) to update itself: `409` | DI10, DI12 |
| `update.remote` | asking an Atom reached from elsewhere to update itself through the shell (`POST /api/v1/system/update`): `409` | DI10 |
| `update.reinstall` | asking an unbundled macOS binary outside `avioos.app` to update or roll back (`POST /api/v1/system/update`, `avioos update`, `avioos rollback`): `409` | DI15 |
| `meaning.locked` | trying to change Search by meaning while it is set in start settings (`POST /api/v1/system/meaning`): `409` | SM11, A47 |
| `meaning.needs_consent` | turning on or rebuilding a local Ollama model that now reports `remote_host` or `remote_model` without fresh `A27` confirmation: `409` | SM9, SM11, A27 |
| `meaning.busy` | starting a Search by meaning configuration change while another is already running (checked before consuming `A27` proof): `409` | SM11 |
| `meaning.unavailable` | probing or calibrating a chosen embedding endpoint that failed, timed out, redirected, or returned an invalid answer (`about` carries status and kind only, never response bodies): `502` | SM9, SM11 |
| `approval.wrong_code` | allowing a browser approval (`POST /api/v1/approvals/:id/allow`) with a code that does not match (counted under A15; the fifth wrong code ends the request with `410 approval.ended`): `400` | OW13 |
| `approval.denied` | polling a browser approval (`POST /api/v1/approvals/:id/poll`) that the person explicitly refused (`Don't Allow`): `403` | OW13 |
| `approval.ended` | allowing, denying, or polling a browser approval that expired, was already taken/resolved, or ended after five wrong codes: `410` | OW13 |
| `approval.slow_down` | polling a browser approval (`POST /api/v1/approvals/:id/poll`) sooner than five seconds after the previous poll: `429`, with `Retry-After: 5` and `{ error, wait: 5 }` | OW13 |
| `file.too_large` | writing an inline `atom.file` (or subtype) whose serialized `doc` exceeds `DOC_LIMIT` (`1 MiB`), or saving a draft (`PUT /api/v1/atoms/:id/draft`) whose UTF-8 `text` exceeds `1 MiB`: `413` | FL6, FL15 |
| `file.blob_unsupported` | writing an `atom.file` (or subtype) with `doc.blob` before content-addressed file blobs are built: `400` | FL6 |
| `file.schema_invalid` | writing an invalid or unsupported `config.schema`, or writing an `atom.file.json` or `atom.file.yaml` with an attached `config.schema` that fails parsing or schema validation (never when `config.schema` is absent): `400`, with safe `path` and `rule` | FL8 |
| `bin.full` | deleting with `?bin=required`, as an agent, or over MCP when the target Bin already holds 10,000 entries or 256 MiB (until entries expire at 30 days, are deleted for good, or the Bin is emptied; a plain REST delete without `?bin=required` deletes permanently and answers `bin: null`): `409` | W1, ST2 |
| `bin.too_large` | deleting with `?bin=required`, as an agent, or over MCP (where Bin is always required) a subtree exceeding 5,000 atoms or 32 MiB: `413` | W1 |
| `bin.not_allowed` | deleting with `?bin=required`, as an agent, or over MCP an atom ineligible for the Bin (system atom, disallowed control-plane type at any depth in the subtree, user directory, secret folder, reserved URN, or unreadable grant-listed descendant): `409` | W1 |
| `bin.id_taken` | undoing or restoring a Bin entry when any atom ID in the entry is already held by a live atom: `409` | W1 |
| `bin.undo_over` | calling Undo (`POST /api/v1/bin/:id/undo`) after the 10-minute undo window has passed (the entry stays in the Bin and can still be restored): `409` | W1 |
| `bin.place_gone` | calling Undo (`POST /api/v1/bin/:id/undo`) when the original parent folder is gone, unreadable, or no longer eligible (the entry stays in the Bin and can still be restored): `409` | W1 |
| `draft.full` | saving a new draft (`PUT /api/v1/atoms/:id/draft`) for a user who already holds 50 drafts (updating an existing draft still succeeds): `409`, with `{ in_bin, unreadable }` counts of the user's 50 drafts lying in the Bin or on atoms no longer readable | ST2, FL15 |
| `copy.too_large` | copying (`POST /api/v1/atoms/:id/copy` or MCP `atom_copy`) a subtree exceeding 1,000 atoms or 16 MiB: `413` | W1, MC5 |
| `copy.busy` | starting a second concurrent copy for the same user while one is already in flight: `429`, with `Retry-After: 1` and `{ error, wait: 1 }`, not logged (W5) | W1, MC5 |
| `server.failed` | something without a name of its own failed while a request was answered: `500`; what it was is in the log | W5 |

A read of something that is not there is `null` in the kernel: that is an answer, not a
failure. Over HTTP it is `404 atom.not_found`, as a read of something the user may not
read is (W3).

A failure carries its name and what it was about: `atom.name_taken: notes`. When it came
from below the model, what the store said is kept with it as its cause.

What a failure is about is for the one who runs Atom: it can hold the path of the store
file or the name of an atom. What is shown to someone who asks from outside is the name of
the failure; what else is shown is decided where the request is answered.

The list grows (not permitted, a type that refuses its atom). A name, once given, is not reused for something else.

## The command line

The `avioos` command (`src/cli/`, DI1) has failures of its own that are not in the `Model`'s `ErrorCode`. On a failure nothing is written to standard output, the failure's name is written to standard error (as `{ "error": <name>, ... }` with `--json`), and the command exits `1` (`2` for `input.invalid`, including an ambiguous place name `"ambiguous root path; address by id"` on `avioos get` / `ls`, matching `GET /api/v1/roots/:name` and MCP file tools):

| Name | When | Rule |
| --- | --- | --- |
| `profile.invalid` | a profile name that does not match `^[a-z][a-z0-9-]{0,31}$` | DI3 |
| `profile.exists` | creating or adding a profile whose name is already taken | DI3, DI4 |
| `profile.not_found` | naming a profile (other than auto-created `default`) that does not exist | DI3 |
| `remote.insecure` | adding a remote profile over plain `http`, an unsafe `unix:` socket, or receiving a `3xx` redirect from a remote Atom | DI4 |
| `release.unsigned` | a `release.json` whose signature does not verify against the program's release key, or a macOS `avioos.app` bundle failing its designated `/usr/bin/codesign -R` check | DI7, DI15 |
| `release.not_newer` | a `release.json` whose version is not newer than the running program | DI7 |
| `release.channel` | a `release.json` for another channel, or switching to or from `dev` with `avioos channel` | DI7, DI9 |
| `release.digest` | a downloaded archive whose SHA-256 does not match the verified `release.json`, or a macOS `.zip` failing structural safety or exact `unpacked_size` checks | DI7, DI15 |
| `confirm.missing` | a destructive command (`profile remove --remove-data`, `rollback --store`, `uninstall --remove-data`) without the typed confirmation (or `--yes` with `--json`), or a `rollback --store` whose data or copy is no longer what the question showed | DI3, DI10, DI13 |
| `token.missing` | a command that speaks to an Atom (including `avioos mcp`, MC3) when the profile has no stored token yet (`avioos login`) | DI8, MC3 |
| `response.invalid` | a malformed or hostile welcome token, approval id, approval code, or returned key answered by a server (`avioos start`, `open`, `recover`, `login`, `key create`) | OW5, OW6, OW13 |
