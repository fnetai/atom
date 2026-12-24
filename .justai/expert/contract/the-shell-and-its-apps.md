---
tags:
  - atom
  - contract
  - interface
  - shell
  - apps

summary: |
  The first part of step 7, the interface, built. Atom is a home cloud, a small OS of its
  own: what a person sees when they open it is the shell, Atom's own page at its origin,
  where they sign in, find what they keep (Home, Atoms) and open it. An app is a Flownet app
  published to the registry and let open atoms by an administrator — or one of Atom's own built-in
  `@avioos/*` apps carried inside `avioos` (`the-files.md`, FL13–FL16) — for the types it says:
  an atom opens in the app of its type, as a file opens in its app. Each opening runs in its own
  origin-less `<iframe>` inside a permanent `.frame-host` with no cookie and a scoped token
  (read-first `mode: "read" | "edit"` with an outer shell Edit button; single-atom `exact: true`
  tokens without consent prompts and pre-warmed spare frames with `modulepreload` for verified
  shipped built-ins; consent-backed tokens for outside apps; 10-second `leave` expiry and
  per-app choices surviving version upgrades). Atom built as one program, with the seed, the
  shell, and the built-in apps inside it. Rules SH1 to SH21.

queries:
  # Questions
  - "How is Atom built as one program?"
  - "How is the shell built?"
  - "Where do I add a view to the shell?"
  - "JSX in Atom"
  - "src/shell/views"
  - "bun check -p src/shell"
  - "What is Atom's interface?"
  - "What is the shell of Atom?"
  - "Is Atom's interface built?"
  - "What does Atom show when I open it in a browser?"
  - "How does an atom open in an app?"
  - "What is an app in Atom?"
  - "How do I install an app in Atom?"
  - "Which app opens an atom of a type?"
  - "Can an app read all my atoms?"
  - "What can an app do with the atom it opened?"
  - "How is an app kept apart from my session?"
  - "Why does Atom ask whether an app may change something?"
  - "How does a Flownet app run inside Atom?"
  - "What is Open with in Atom?"
  - "Which apps come with Atom?"
  - "Is Atom a home cloud?"

  # Noun/keyword phrases
  - "the shell"
  - "app mark"
  - "doc.app entry opens asks icon"
  - "PUT /api/v1/registry/@scope/name/<version>/app"
  - "GET /api/v1/apps"
  - "POST /api/v1/apps/<id>/open"
  - "POST /api/v1/apps/<id>/spare"
  - "POST /api/v1/apps/leave"
  - "PUT /api/v1/me/apps/<id>"
  - "default_for: []"
  - "mode read edit can_edit"
  - "exact: true app token"
  - "frame-host"
  - "spare frame"
  - "modulepreload"
  - "The app left its page."
  - "createApp run dispose"
  - "sandboxed frame"
  - "app token"

  # Imperative/task forms
  - "Open an order in its app"
  - "Let a Flownet app open atoms of a type"

  # Symptoms
  - "app.refused"
  - "403 app.unconsented"
  - "Origin: null"
  - "Can an app send my data elsewhere?"
  - "an app cannot read an atom"
---

# The shell and its apps

It is the first part of step 7 (`../where-is-atom-today.md`). The parts that followed it in step 7
are now built too: the screens of the shell (addresses, Sites, ⌘K search, `the-shell-screens.md`),
live updates by the record of changes (`the-live-updates.md`), making, renaming, moving and deleting
atoms (`the-shell-changes-atoms.md`), Waiting for people's asks (`the-asks.md`), Activity for runs,
triggers and live processes (`the-activity.md`), and the Vault for sealed flow secrets (`the-vault.md`).


```text
https://atom.example.com/                 the shell: Home, Atoms, what waits, the apps
  Atoms › Shop › Orders › #1042           an atom of the type "order", in the inspector
  "Open in Orders"                        Orders is a version of @acme/shop let open "order"
    POST /api/v1/apps/<id>/open           a token for #1042 (read-first mode, can_edit),
      { atom: "<id of #1042>", mode }     and a frame address that is good for as long
    <iframe sandbox="allow-scripts allow-downloads">
                                          one frame per opening, no origin, no cookie
      Atom's frame page says it is ready, with a port of its own;
      the shell sends the props once, over that port;
      the frame page imports the app's module, and calls
      createApp({ container }).run({ atom, mode, token, api })
```

The words are those of `the-registry.md` (a **scope**, an **entry**, a **version**, its
**archive**), of `who-is-asking.md` (a **session**, a **token**) and of
`the-flows-atom-runs.md` (a version **let run**). The **shell** is Atom's own page, at its
own origin. An **app** is a version that an administrator let open atoms (SH6), or one of Atom's own built-in apps (`@avioos/*`, `the-files.md`, FL14). An app
**opens** an atom when the shell shows it with that atom; the **frame** is where it runs. To
**grant** is what the administrator says an app may do; to **consent** is what a user says
before an app does it for them, for a **place**: an atom and what lies below it.

## What is decided, and why

| | Why |
| --- | --- |
| **Atom is a home cloud, and the shell is its face.** | What a person keeps, what waits for them, the sites they serve and the apps that open their atoms are one place, theirs, on their own machine or wherever they put it. The shell is that place, served by Atom itself: Atom works with no app at all, and an app is what Atom opens, not what Atom is. |
| **The shell is Atom's own, small and fast.** | It is a few files in Atom, built by Bun's own bundler from modules of TypeScript and JSX, one for each view with its stylesheet beside it, on Preact and its signals, about ten kilobytes compressed, bundled into the program (nothing fetched from elsewhere): what a person meets first is not slowed by what they never use, and the few packages it stands on are chosen with care and kept at exact versions (`the-shell-for-people.md`). It speaks the API every program speaks: it is a client of Atom, with no door of its own. |
| **An app is a Flownet app, as the CLI builds one.** | The Flownet CLI builds a project's page as a module (`dist/app/esm/index.js`) whose `createApp({ container })` gives a `run(props)`; what it opened, and how it may reach Atom, come in `props` as the params of its flow. Atom takes that shape and adds nothing to the flow language. |
| **What a version asks and what an administrator grants are two things.** | The version says which types it can open and what it would do (`doc.app`); an administrator says which of those it does here, as `runs` is said beside what the version holds (F2). What a publisher writes means nothing by itself: code the registry holds is not run with anyone's power until an administrator says so, with proof (except Atom's own compiled-in `@avioos/*` apps verified against the running binary's manifest, which administrators may still turn off, FL14). |
| **An app runs with no origin, and holds a token, not a session.** | An app is code of someone else's. In a frame that the browser gives no origin (`sandbox` without `allow-same-origin`), it reads no cookie of Atom's, no storage of the shell's, and nothing of the page around it; what it asks of Atom it asks with a token, which reaches the place it opened and does no more than it was granted and the user may do (A33). The API answers a page of no origin for such a token alone: never for the guest, so that no page elsewhere reads, through a visitor's browser, what an Atom on their home network shows the guest. |
| **An app is trusted as far as it was let, and no further.** | A frame can always send what it reads elsewhere: it may navigate itself anywhere, and no policy of a page stops that. So the sandbox keeps an app from what it was not given, not from leaking what it was: what keeps a user's atoms is the administrator's let (SH6), the place the user opened, and the user's consent. |
| **A built-in app opens without a prompt; an app from outside asks first.** | A verified shipped built-in opened with `mode: "read" \| "edit"` gets a single-atom `exact: true` token (`atom.get`, plus `atom.edit` only when the user clicks the shell's outer Edit button) with no consent prompt. An outside app opened with `mode` always requires a consent on record, even on a read-only leaf (`SH10`, `SH13`). Once is enough for that app and that place, until the user takes it back; and no app can say yes for them, because the consents lie where no token reaches. |
| **An atom opens in the app of its type.** | As a file opens in its app. Many apps may open one type: the user's choice (kept per app entry so it survives version upgrades, with the newest allowed version of an app first, `SH12`, `SH15`), else the administrator's, else the built-in default (FL14), else the one let first; "Open with" shows the others, from the marks alone. A type that no app opens opens in the shell's inspector, which every atom has. |

## The rules

### The shell

| Rule | |
| --- | --- |
| SH1 | **The shell is Atom's own page at its origin.** At Atom's own names, a path that is `/api` or begins `/api/`, `/health`, and `/mcp` or beginning `/mcp/` (MC2) are the API's and MCP's, as before (W10). The shell's files, its script, its stylesheet and its pictures, are at Atom's root under the names Bun's bundler gave them, each of which holds a digest of what it holds (`/chunk-<digest>.js`, `/atom-mark-<digest>.svg`), so that a file whose content changed has another name, answered to a `GET` or a `HEAD` with `Cache-Control: public, max-age=31536000, immutable` and no policy of their own (SH3 is the page's) but for a picture, which, opened by itself, is answered as an app's icon is, `sandbox; default-src 'none'; style-src 'unsafe-inline'` (SH7). Run from its code and built as one program, Atom may name them differently, and run from its code, from one folder it is started in to another: the page names the files it has. Any other path answers a `GET` or a `HEAD` with the shell's page (`text/html`, `Cache-Control: no-cache`), whatever `Accept` says, and every path of the shell answers another method with `405 method.unknown` (`Allow: GET, HEAD`). The page and its files are in Atom, as its caller is (F5): built by Bun's bundler from `src/shell/` when Atom is built as one program (SH21), or when Atom starts from its code, and not read from the store or the registry. Nothing of it is answered under a host of the gateway (GW3). |
| SH2 | **The shell is a client of the API.** It asks Atom only what any program may, with the session of who signed in (W10, W11) and the guard a change carries (and on the first frame of `GET /api/v1/watch`, LV2); the requests it alone makes are those of SH10 and SH15, which are the API's too. Who has not signed in sees the shell's way to sign in (A1 to A28), and nothing else. |
| SH3 | **The shell keeps to itself.** Its page says `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, with `nosniff` and `Referrer-Policy: no-referrer`: it runs no script but its own files, is framed by nobody, and frames only Atom's own addresses (SH8); `connect-src 'self'` also permits same-origin `ws:`/`wss:` for `GET /api/v1/watch` (LV1). What an app says of itself (its name, its words) is shown as text, and its icon as an `<img>` alone. |
| SH4 | **What the shell costs is bounded.** Its page and the files it needs to show Home are at most 150 KiB as they are sent; it asks Atom at most four requests before Home is shown; a list it shows is read a page at a time (H15). How fast it is shown is to be measured as the kernel is (`how-is-the-kernel-made.md`); it is not yet. |

### An app

| Rule | |
| --- | --- |
| SH5 | **A version says what it would be as an app.** Its doc may hold `app`: `{ entry, opens, asks, icon? }`, and nothing else. `entry` is the path of a module in its archive, written as the doc's `entries` are, without `package/` (`dist/app/esm/index.js`); `opens` a list of 1 to 64 type names, each once; `asks` a list, each once, of `atom.get`, `atom.list`, `atom.create`, `atom.edit`, `atom.delete`; `icon` the path of a picture in its archive (`.svg` or `.png`). Publishing asks only that shape, after the kind and the type (G2, G7), and refuses another with `400 app.refused`, with `field` one of `app`, `app.entry`, `app.opens`, `app.asks`, `app.icon`; whether the archive holds them is asked when the version is let open atoms (SH6). The Flownet CLI writes it from the project's file. |
| SH6 | **An administrator lets a version open atoms, with proof.** `PUT /api/v1/registry/@scope/name/<version>/app` with `{ app: true, opens, grants, defaults? }` says it, and with `{ app: false }` takes it back, as F2 says `runs`: asked of a member of the administrators alone (a token: one that names `app.grant` and reaches the version), in a session with what signs that user in (A27), in F2's order of answers. `opens` is types that are there (T1), each among what the version's `doc.app.opens` names; `grants` permissions, each among its `asks`; `defaults` types among `opens` for which it is the administrator's choice (SH12), taken from any other app that was it, in the same transaction. The archive is read then, as F3 reads it: `entry` a file of it, `icon` a picture of at most 256 KiB. Anything else is `400 app.refused` with its `field`. The mark is `app:<version>` beside the version, and says who said it. A version taken back or withdrawn (G15), or whose mark was said by who is no administrator any more, is no app. AG12: a mark an agent wrote last makes no app. Per `the-files.md` (`FL14`), `SH6` refuses `"builtin"` in request bodies with `400 app.refused`; a system-written `builtin: true` mark is honored only when every condition of `FL14` holds (genuine seed `registry/avioos` scope, `created_by === null` and `updated_by === null`, no entry-level `builtin:disabled` mark, the version's `(entry, version, digest, doc.app)` matching the running binary's compiled manifest, and the mark's `opens`, `grants` and `defaults` among what it says and within any entry-level `builtin:grants` narrowing); an active administrator turns a built-in app off with `{ app: false }` (persisted at the **entry level** across restarts, upgrades, and `avioos rollback`) and on again with `{ app: true, ... }`, each with A27's proof (for any other app, `{ app: false }` carries none). Narrowing a built-in app's `grants` below the manifest's `asks` persists an entry-level `builtin:grants` mark (revoking prior consents and tokens via `forgetApp` on an active mark) that carries across upgrades and `avioos rollback` (new manifest permissions stay out until an administrator allows them; un-narrowed apps take the manifest's `asks`, and allowing every ask clears `builtin:grants`). |
| SH7 | **The apps can be listed.** `GET /api/v1/apps` answers, to who has signed in, the apps whose entry the one who asks may get (`atom.get`), each `{ id, entry, name, scope, version, opens, grants, icon, builtin }`, `id` being the id of its mark, `entry` the id of its registry entry (used for per-app choices, SH12/SH15), `builtin` whether it is a verified shipped built-in app (`FL14`), and `icon` an address under `/api/v1/apps/<id>/icon`, answered with the picture's type, `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'` and `Cache-Control: private, max-age=3600`. `GET /api/v1/apps?for=<atom id>` answers those that open that atom's type or a type it extends (T2), in SH12's order, to who may get the atom (`404` alike else, W3, W14). Seed revision 17 (`the-files.md`, `FL14`) grants `group/authenticated` `role/builtin-app-reader` (`atom.get`, `atom.list`) on `registry/avioos` so signed-in users see built-in `@avioos` apps through `SH7` without bypassing `atom.get` (if a pre-existing role named `builtin-app-reader` blocked that seed grant or an administrator removed the role or grant, Atom logs a metadata-only startup warning until an administrator grants `group/authenticated` a read role in `rbac/registry/avioos`). |

### Opening an atom in an app

| Rule | |
| --- | --- |
| SH8 | **An app runs in a frame of no origin, one element per opening.** The shell frames `/api/v1/apps/<id>/frames/<key>/` in an `<iframe sandbox="allow-scripts allow-downloads">`: no `allow-same-origin`, no forms, no popups, no `allow-top-navigation`. Every opening gets its own `<iframe>` element inside one permanent `.frame-host` container outside Preact's children (elements are only appended — after attaching the `load` listener and setting `src` — and only removed, never moved in the DOM). A second `load` inside a frame closes any held port, removes the `<iframe>`, calls `POST /api/v1/apps/leave`, and shows plain words (`"The app left its page."`) with an `"Open again"` button in the shell. Leaving a frame opened in `mode: "edit"` keeps it hidden and `inert` (`aria-hidden="true"`) inside `.frame-host` for 1 second (at most one retiring frame at a time) so a last write on blur can finish before the element is removed and `leave` is called; sign-out, switching users, app revocation (SH16), and atom removal on standalone or embedded reading frames (LV7) tear down active/retiring frames immediately (while an embedded Atoms `mode: "edit"` frame stays open with a copy-your-text banner on remote atom deletion so typed edits are never lost, SH17); on a page that is really leaving (`pagehide` with `event.persisted === false`, leaving back/forward-cached pages intact), the shell sends `leave` for every frame (clamping tokens to 10 s), closes ports, and removes spares and reading frames while leaving active/retiring editing frames attached for the browser to unload after their own `pagehide` flush (`FL15`). Opening in `mode: "read"` never steals keyboard focus into the `<iframe>`. The browser gives the frame no origin, sends no cookie with what it asks after its first page, and lets it touch nothing of the shell. Every answer under that address says `Content-Security-Policy: sandbox allow-scripts allow-downloads; default-src 'none'; script-src <the frame's address> <Atom's origin>/api/v1/apps/frame.js; style-src <the frame's address> 'unsafe-inline'; img-src <the frame's address> blob: data:; connect-src <Atom's origin>; form-action 'none'; base-uri 'none'; frame-ancestors <Atom's origin>`, `Referrer-Policy: no-referrer` and `Access-Control-Allow-Origin: *` without credentials (a module is fetched across origins, even from its own frame), so that the frame is sandboxed whoever opens it, framed by Atom alone, and loads its own files. What the frame sends elsewhere by navigating itself no policy stops: an app may send away what it reads and its token (SH14). |
| SH9 | **The frame's address is a key, serves the app's archive, and may be pre-warmed as a spare for verified built-in apps.** `POST /api/v1/apps/<id>/open` makes a key of 22 characters by chance (as RN1), kept as its digest with the session that asked for it, for as long as that session and at most twelve hours; under `/api/v1/apps/<id>/frames/<key>/` the app's archive is answered with the types the gateway gives the files of a version (GW10), `nosniff`, no listing and `Cache-Control: no-store`, `package/` before the path; a refusal there says a fixed policy of its own (`sandbox; default-src 'none'; frame-ancestors 'none'`), with nothing of the path in it; and the frame page at the address itself (emitting `<link rel="modulepreload" href="<entry>" crossorigin="anonymous">` for verified shipped built-in apps alone, so the module graph loads without running any app code before `props` arrive). `POST /api/v1/apps/<id>/spare` (session with guard, refusing `Origin: null` pre-auth; `404` for non-built-in apps) mints an unused spare frame key (no token; capped at 8 unused spares per user across tabs, oldest evicted). `POST /api/v1/apps/<id>/open` accepts an optional `spare` frame URL and atomically binds that key in the same transaction when still valid (same session, same app mark, unused, unexpired), returning that exact `frame` URL, or transparently mints a fresh key without failing if the spare is stale or gone. The shell keeps at most one spare loaded inside `.frame-host` for a verified built-in app, never warms a spare on Home (`SH4`) or while `document.hidden` is true (keeping an existing spare untouched on hide), adopts the spare only when `open` returns `frame === spare.frame`, and discards it on sign-out, user switch, app revocation/version change, second load, or fallback to a fresh frame. A key that is not known, has ended, or is of an app that is no app any more, is `404 address.unknown`. The frame's requests after its first page carry no cookie: the key alone answers them, so whoever holds it reads the app's archive while it lasts, and a front server that logs paths logs it. |
| SH10 | **Opening hands the app a token for the place, with read-first modes and separate walking pool.** `POST /api/v1/apps/<id>/open` with `{ atom, mode?: "read" \| "edit", consent?, spare? }` (`consent` the id of the atom or of its parent, which the one who asks may get, SH13), in a session with its guard (W11, refusing `Origin: null` pre-auth) and nothing more (an exception to A27: the token gives no more than the session, ends with it, and is made at every opening), answers `{ frame, token, ends, can_edit, builtin, draft }`: `token` a token of the one who asks (A31), ending with the session or in twelve hours, whichever is first; `frame` the address of SH9; `builtin` whether the server verified this app as a shipped built-in (`FL14`, `true` or `false`); `draft` `{ at } | null` telling whether this user holds an unsaved draft of this atom in this app (read in the same transaction, FL15); `can_edit` whether an edit opening could act beyond reading on the atom (for a verified built-in, holding `atom.edit` — and `atom.get` when `exact` — checked against the token's actual scope via `within` and the user's live permission; for an outside app, holding any grant beyond reading such as `atom.create`, `atom.edit`, or `atom.delete` that `within` and the user's live permissions allow on that atom; `system: true` atoms always report `can_edit: false`, and reading a `system: true` atom with `mode` refuses `403 permission.denied`). When `mode` is omitted, opening preserves the exact legacy subtree+consent rules (including for built-in apps). When `mode` is given for a verified shipped built-in app (`FL14`), no consent is asked and the minted token is `exact: true` (naming that single atom alone, never its descendants — enforced in `within`, `createAtom`, and `watch/match.ts`), holding `["atom.get"]` for `"read"` or `["atom.get", "atom.edit"]` for `"edit"` (refusing `"edit"` with `403 permission.denied` when `can_edit` is false). When `mode` is given for an outside app, consent on record is always required (even for read-only leaves); `"read"` grants only the reading permissions (`atom.get`, `atom.list`) of the consent, and `"edit"` grants all of its consented permissions (refusing `"edit"` with `403 permission.denied` whenever `can_edit` is false). It is refused, `404` alike, where the one who asks may not get the atom (W14 too: an atom of a secret folder is no atom to open), where the app opens neither its type nor one it extends, or is no app (SH6). App tokens are counted apart from the user's hundred (A54) in two separate pools of at most 100 each: `mode: "read"` walking tokens (never evicting an edit token) and edit/legacy tokens. For `mode` tokens, opening the same app on the same atom in another tab does not replace the earlier tab's token (the two 100-token pools are the bound); omitted-`mode` tokens keep the legacy same-`(app, atom)` replacement rule. `POST /api/v1/apps/leave` with `{ frame }` (session with guard, refusing `Origin: null` pre-auth) removes an unused spare immediately or clamps a bound token and frame's `ends` to `min(ends, now + 10 s)` (for both read and edit modes, with zero server timers per `DI14`) without touching any other opening; expired app tokens are removed and never kept ended. In the shell, a monotonic opening sequence number ensures the latest opening wins and any late `/open` answer is immediately dropped and passed to `leave`. |
| SH11 | **The frame page gives the app what it opened, once.** Atom's frame page, its own script after the element the app draws in (`/api/v1/apps/frame.js`, the same for every app, reached from no origin as the frame's files are), makes a `MessageChannel`, and sends one message to `window.parent` with one of its ports. The shell takes it only once per `<iframe>` where `event.source` is the frame's window and `event.origin` is `"null"`, sends the props once over that port, closes it when the frame page says it took them (closed at once, a browser may drop what was sent on it), and acts on no other message of the frame; it posts nothing to the frame itself. The frame page takes them only on its own port; a page that the frame navigates to never holds that port. It then imports `entry` from the frame's address, calls `createApp({ container })` (its export `createApp`, or its default export) with an element of its own, and `run(props)` (what `createApp` gave back, or its `run`), with `props` = `{ atom: { id, type }, mode?, token, api }`, `api` being Atom's origin. Where `run` gives back a plain cleanup function OR an object with `dispose()`, closing the app calls it on `pagehide` when the page is really leaving (`!event.persisted`, keeping bfcache-persisted frames alive on Back). The frame page says no `color-scheme` of its own: it is in the light unless the app's own stylesheet says `color-scheme: light dark` or `dark`, and then in the dark where it is asked (UX19 in `the-shell-for-people.md`); an app that draws in the dark says so. |

### What an app may do

| Rule | |
| --- | --- |
| SH12 | **An atom opens in the app of its type.** Of the apps that open an atom's type or a type it extends, those of the nearest type come first (the atom's own, then the one it extends, and so on); among those of one type: the one the user chose for that type (keyed by app `entry` id, not version mark), else the administrator's (SH6), else a system-marked built-in `@avioos` default (`the-files.md`, `FL14`), else the one let first, by the time of its mark and then by its id. When two allowed versions of the same app (`entry`) are active at once, the newest version comes first. The others are offered as "Open with", from the marks alone. A type no app opens opens in the shell's inspector. Pressing a file on a phone or opening a direct file link `/atoms/<fileId>` opens it in the first app of this order in the Open reading surface / `PhoneRead` (UX1, UX13, SC1). |
| SH13 | **A user consents before an outside app opens with `mode`, or before a legacy opening reaches more than a read-only leaf.** For a verified shipped built-in app (`FL14`) opened with `mode: "read" \| "edit"`, the single-atom `exact: true` token needs no consent (SH10). For an outside app opened with `mode`, a consent on record is always required (even on a leaf). When `mode` is omitted, an opening needs consent where the app was granted more than `atom.get` and `atom.list`, or where the atom has atoms below it. The shell then asks, naming the app (its scope, name and version), the place (the atom's path) and what it may do, in words; the user consents for the atom, or for its parent, and `open` carries that place's id as `consent`. A consent covers its place and what lies below it, for that user, that app version mark and the permissions it was given for: an opening that would name more (the mark said again with more `grants`) asks again. Where consent is needed and none covers the atom, and `open` carries none, `open` is refused, `403 app.unconsented`, and no token is made. |
| SH14 | **An app does what its token lets, and no more.** Each request it makes is a request of the API with a token (W10): its user's grants, the permissions it names and the place it reaches (A33; single atom alone when `exact: true`). What it writes is in that user's name (C3). It reads no session, sets no cookie, and asks nothing of signing in (A34). A request whose `Origin` is `null` is refused, before anything else is asked or done and whatever its method, unless it is asked with an app's token (SH10): `403 request.forged`, as F8 and W11 refuse, so that no page elsewhere, of whatever origin, makes the guest or anyone write through a visitor's browser. Session-only app lifecycle endpoints (`POST /api/v1/apps/<id>/open`, `/spare`, and `/api/v1/apps/leave`) refuse `Origin: null` pre-auth including `OPTIONS` (never setting `ACAO: null`). A browser's question before an allowed app-token request (W13), which carries no token, is answered saying `Authorization` and `Content-Type`; the answer to the request itself says `Access-Control-Allow-Origin: null` and `Vary: Origin`, never with credentials. A program's token sent from `null` is refused with the rest. `/mcp` and `/mcp/*` refuse `Origin: null` before authentication even for an app's token, and refuse app tokens altogether (`MC4` in `the-mcp-server.md`). |
| SH15 | **What the user chose and consented to lies where no app reaches.** In the user's folder of signing in (`sign-in`, W14, A35), under an atom `apps` of its own: one atom of the type `app.choice` for each type the user chose an app for, named by the type, `{ app: <entry id> }` (kept per app rather than per version mark, so choices survive version upgrades and revoking one version while another stands); one of the type `app.consent` for each consent, named `<app mark id>:<place id>`, `{ app, place, grants, at }`. `open` writes a consent; `PUT /api/v1/me/apps/<id>` (`<id>` either an active mark id or entry id) with `{ default_for: [types] }` replaces that app's choices for those types (each one the app opens, else `400 app.refused`, `field: "default_for"`) without touching any consent — passing `{ default_for: [] }` takes back every choice of the app while keeping its consents intact; `DELETE /api/v1/me/apps/<id>` takes back both that app's choices and its consents; an app that is no app is `404 atom.not_found`. Each is asked in a session with its guard and nothing else: no token, an app's least of all, writes them (A34). `GET /api/v1/me/apps` lists them to their user (`{ chosen, consents }`), a consent whose place is gone with `place: null`: it covers nothing, and stays until it is taken back. |
| SH16 | **Taking an app back ends what it holds.** Taking the mark back (`app: false`), withdrawing or taking back its version, or its marker no longer being an administrator, ends its keys (SH9) and its tokens (SH10), each refused from its next use, and removes every user's consents to that version mark (SH15) — and removes per-app choices for its entry once no allowed version of that app remains (keeping choices intact when another allowed version stands or during a built-in version upgrade); its marker no longer being an administrator ends its keys and tokens alike and leaves the consents (they cover nothing while it is no app); an app that is open sees its next request refused (`401 token.ended`), and the shell closes and disposes its frame (and any warm spare for that app) immediately when live updates reports the change (LV7 in `the-live-updates.md`). Per `the-files.md` (`FL14`), built-in `@avioos` apps version independently so unrelated `avioos` updates preserve user consents; upgrading or rolling back `avioos` reconciles `builtin: true` marks bidirectionally and retires any other `builtin: true` or invalid mark under `registry/avioos` via `SH16` so superseded versions can no longer be opened. |

### The shell around an app, the seed, the failures

| Rule | |
| --- | --- |
| SH17 | **The shell says whose the frame is, and owns the Edit and Done buttons.** Around an app's frame, outside it, the shell draws a band (shared across Explorer's right pane, the Open reading surface, PhoneRead, and standalone app views). For every outside app, the band shows the app's icon, scope, name and version, the place it opened, and the trust note explaining that Atom never asks to sign in, for proof, or for consent inside an app's frame. Solely when the server's `/open` answer verifies the app as a shipped built-in (`builtin === true`, verified against the running binary's manifest and mark per `FL14`, never inferred from scope or name), the band shows the opened atom's name as the title (with the parent folder on Back in Open/PhoneRead/standalone) and omits the outside-app trust note. In both cases, when opened in `mode: "read"` the band owns an `Edit` button (when `can_edit: true`) that opens a new frame in `mode: "edit"`, plus a `.draft-bar` notice (`"You have a draft that is not saved"` with a `"Continue"` button) when `open` reports a standing draft (`FL15`) that opens editing directly; while editing (`mode: "edit"`), the shell shows `Done` in place of `Edit` to return to a reading frame (leaving the edit frame retiring for 1 s, `SH8`), preserves an embedded Atoms edit frame with a warning banner (`"This file was deleted. Copy your text before leaving."`) if the underlying atom is deleted elsewhere so typed text is never discarded, and on phones hides the bottom reading/tab bars so writing keeps full vertical room (with `Done` and `Back` in the top bar); while reading in an embedded Atoms frame (`mode: "read"`), when the underlying file receives a new revision, the shell silently swaps in the fresh revision via the spare frame (at most once per 2 s) if uninteracted and shown `<= 10 s`, else shows `"This file has changed"` with a `"Show"` button in the bar (`LV7`); an `ⓘ` button toggles the atom's inspector (`UX13` in `the-shell-for-people.md`). Atom never asks to sign in, for proof or for a consent inside an app's frame: what an app draws that asks for a password is not Atom's, and the shell says so for every outside app. |
| SH18 | **What an app is told is its own.** Nothing of the shell's session, of the user's other atoms, or of other apps reaches an app: its `props`, its frame and its token are all it has. An app keeps what it likes in the atoms its token reaches, and nowhere else of Atom's. |
| SH19 | **The seed and the failures.** The seed has the permission `app.grant`, which no role holds: it is what a token names to let an app open atoms. The types `app.choice`, `app.consent` and `atom.user.frame` are Atom's own (T11), written by the server (T15) under a user's `apps` in `sign-in` and beside their tokens, where no request about atoms reaches (W14); `frame/` is among the urns that are Atom's (W18). The types say no `parents`: an atom of one that a user makes where it may make atoms means nothing, as choices and consents are read from the user's `apps` alone, and a frame is one only beside its token. The failures are `app.refused` (`400`, with `field`) and `app.unconsented` (`403`). *(Built in `the-files.md`, Part 1 `FL2`: `user.prefs` is Atom's own type under each user's `sign-in` folder beside `apps`.)* |
| SH20 | **A store started before this gains apps on upgrade.** A store started before the seed had `app.grant`, `app.choice`, `app.consent`, and `atom.user.frame` (revision 10) gains them at the next start of an Atom whose seed has them (`the-seed-upgrades.md`, SU5, SU9). Where `app.grant` is absent, no token can name it to let an app open atoms (`400 permission.unknown`), while an administrator in a session (SH6) and the built-in `@avioos/*` apps (FL14, synced once revision 17 adds `registry/avioos`) do not depend on `app.grant`; until an administrator lets an app open atoms or revision 17 adds `registry/avioos` for built-in sync, `GET /api/v1/apps` answers none and every atom opens in the inspector. |

### One program

| Rule | |
| --- | --- |
| SH21 | **Atom built as one program starts with nothing beside it.** `bun run build` makes one file, `avioos`, of Atom (`bun build --compile`, DI1). `avioos serve` starts an Atom; started in any folder, it needs nothing of the repository and no Bun installed: the seed (A52), the shell's page, stylesheet, script, mark and icons (SH1), and the byte-deterministic built-in `@avioos` app archives from `apps/<name>` (`the-files.md`, `FL13`–`FL16`) are inside it, taken in when it is built, and a flow's process (F5), which Atom starts as `bun`, is the program itself, made to start as `bun` by `BUN_BE_BUN`. It is set as `bun src/cli/main.ts serve` (or `bun src/server/main.ts`) is, by its `AVIOOS_` environment (A47, DI2), and by nothing of the folder it starts in: it reads no `.env`, `bunfig.toml`, `tsconfig.json` or `package.json` there, which a program Bun builds reads unless it is built not to, so that whoever may write into that folder can neither set Atom nor run code in it. `bun run start` reads no `.env` either (`--no-env-file`). Where it runs is A56. |

## What an app has to know

| | |
| --- | --- |
| It is a module, not a page | Atom imports `entry` and calls `createApp({ container })`, then `run({ atom, mode?, token, api })`. The page the CLI builds beside it is not used. `run` may return either a plain cleanup function or an object with `dispose()`. |
| It has no origin and no cookie | `fetch(api + '/api/v1/…', { headers: { Authorization: 'Bearer ' + token } })`. `localStorage`, `IndexedDB`, cookies and history are not there: what it keeps, it keeps in atoms. |
| Its token reaches one place | For a verified built-in opened with `mode`, the single atom alone (`exact: true`, never its descendants); for an outside or legacy opening, the atom and what lies below it, with what it was granted and the user consented to, never more than the user may do. A request elsewhere is `403` or `404`. |
| Every address is relative | Its own files are under the frame's address; it fetches from no server but Atom (`connect-src`), and posts no form. |
| It is trusted as far as it was let | It could send away what it reads; the administrator who let it and the user who consented are trusting it with that. |

## What it is not

| | Why not |
| --- | --- |
| An app with an origin of its own (a host of the gateway, a subdomain) | It would need a name in the settings for each app, and a session there, which GW3 does not have. A frame of no origin keeps an app apart with no setting at all. |
| A sandbox that keeps an app from leaking | A frame may navigate itself anywhere, and CSP no longer has a rule over that. The sandbox keeps an app from what it was not given. |
| An app that runs where nobody opened it | An app runs in a frame of the shell, for the user who opened it. What runs by itself is a flow (`the-flows-atom-runs.md`, `the-triggers.md`). |
| A token for all of a user's atoms | An app is handed the place it opened. An app that is to see a whole folder is opened on the folder, with the user's consent. |
| Apps for some users and not others | Every app is the installation's, as every flow is. Which apps a person sees comes when it is asked for. |
| What one Atom says to another | A home cloud of many Atoms, sharing and messages between them, is its own step. |

## What other rules gained

| Rule | Gained |
| --- | --- |
| W1, W10, W13, W18 | the requests of the apps and of a user's own apps; that a path at Atom's names outside `/api` and `/health`, which no route takes, is the shell's; that a page of no origin is answered for an app's token alone, and the frame's files and script for anyone; `frame/` among Atom's urns |
| A27, A54 | an app's token is made without proof, and counted apart |
| G15 | a version taken back or withdrawn is no app, and its consents go |
| T11, `permissions.md` | the types of apps, Atom's own, and the seed's `app.grant` |
| `failures.md` | `app.refused` and its fields, `app.unconsented` |
| `the-files.md` (`FL13`–`FL16` built in Parts 5–6) | built-in `@avioos` apps (`apps/<name>`) carried inside `avioos` (`SH21`), reserved `@avioos` scope (`W17`), system-only manifest-verified `builtin: true` mark (unforgeable via `SH6`), `group/authenticated` read on `registry/avioos` (`SH7`), and zero shortcuts on `SH8`–`SH18` |

The other rules an app's token and the shell rest on (A30 to A35, W14, W22, F2's order, G2 to G12, GW3) hold as they are written: an app's token is a token of its user (A33), the shell a client of the API.

## How it is done

`src/server/apps/`: `said.ts` (`doc.app`), `marks.ts` (the marks, read by scanning each
entry for the names that begin `app:`: a home cloud has few entries), `mark.ts` (letting),
`builtin.ts`, `builtin-macro.ts` and `builtin-pack.ts` (built-in `@avioos/*` apps: compile-time macro bundling, deterministic `.tgz` packing, manifest verification, and bidirectional startup sync, FL13–FL14),
`list.ts` (the list, per-entry newest-version-first order, the icon), `open.ts` (opening with `mode`/`can_edit`, `/spare`, and `/leave`), `tokens.ts` (an app's tokens in two separate 100-token pools — walking read vs edit/legacy — single-pass folder scan, 8 unused spares, atomic spare binding, and 10-second `leave` clamping with zero idle timers), `consent.ts` and `mine.ts` (consents and entry-keyed choices, including `{ default_for: [] }`),
`frames.ts` and `frame-script.ts` (the frame page with `modulepreload` for verified built-ins, its script supporting both plain-function and `{ dispose() }` cleanups, and the app's files).
`src/shell/`, on Preact and its signals: the page (`index.html`), `main.tsx` (renders the
shell), `session.ts` (who is signed in, signing out), `api.ts` (the API, with the guard),
`state.ts` (what the shell shows, as signals), `asks.ts` and `asks-more.ts` (shared `/api/v1/me/asks` signal, plus lazy pagination, drafts, and passive live refresh: AS11 to AS14 in `the-asks.md`), `announce.ts` (shared live status announcements and BiDi text helpers: MK6, MK9, MK13), `changing.ts` (folder/rename/move/delete sheets: MK1 to MK13), `coalesce.ts` (live refresh coalescing), `address.ts` and `address-routes.ts` (a view's address, the
browser's history, and lazy non-Home route loaders: SC1 to SC3 in `the-shell-screens.md`), `first-level.ts`, `names.ts`, `kinds.ts`
and `when.ts` (Atoms' first level, what an atom is called, its kind and when it changed: UX9 to
UX11, AS12), `opening.ts` (opening an atom in an app with monotonic `openSeq` cancellation), `frame-host.ts` (permanent `.frame-host` outside Preact's children, spare warming/adoption, second-load teardown, 1-second retiring grace for edit frames, and immediate sign-out/pagehide/revocation cleanup), `live.ts`, `live-sync.ts` and `live-sync-apps.ts` (live updates over `GET /api/v1/watch`, LV6 to LV8 in `the-live-updates.md`; the last for an open app or consent sheet), `wording.ts` (a name as words, UX6 and UX17), `motion.ts` (the slides of a stack, UX18), `panes.ts` (where each pane was scrolled, and the keys that scroll the main pane: UX5, UX20),
`words.ts` (a sentence for every failure, UX6), `activity-data.ts` and `activity-words.ts` (Activity's store and plain-English vocabulary, AC8 to AC12), `vault-data.ts` (Vault's store and requests, VT9, VT11, VT17), `ui/` (the design system: `tokens.css`,
`base.css`, `components.tsx`, `css.ts`, `sheet.tsx`, `field.tsx`, `empty-view.tsx`, `icons.tsx`, `segmented.tsx`, `form-controls.tsx`, `crumbs.tsx`, `virtual-list.tsx`, `layout.ts`), `atoms-store.ts` (shared `?fields=light` folder store, sorting, and live sync), `atoms-actions.ts` (unified permission-checked action resolver, multi-select, long press, keyboard shortcuts, and Bin/Undo executors), and modules for the views under `views/` with
their stylesheets beside them (`shell` the frame, `sign-in`, `home`, `home-first`, `home-waiting`, `home-away`, `home-sheets`, `new-file-sheet`, `waiting`, `ask-row`, `atoms`, `atoms-chrome`, `atoms-content`, `atoms-explorer`, `atoms-columns`, `atoms-list`, `atoms-tiles`, `atoms-phone`, `atoms-menu`, `atoms-selection-bar`, `atoms-bin`, `atom-row`, `changes`, `sites`, `activity`, `vault`, `version-runs`, `proof-fields`, `find`,
`inspector`, `consent`, `app-view`, `list-detail`, `you`, `settings`). Non-Home views and Home's conditional sections/sheets (`sign-in`, `home-first`, `home-waiting`, `home-away`, `home-sheets`, `new-file-sheet`, `waiting`, `atoms`, `atoms-chrome`, `atoms-content`, `atoms-explorer`, `atoms-columns`, `atoms-list`, `atoms-tiles`, `atoms-phone`, `atoms-menu`, `atoms-selection-bar`, `atoms-bin`, `sites`, `activity`, `vault`, `version-runs`, `proof-fields`, `list-detail`, `you`, `settings`, `app-view`, `find`, and the consent sheet `consent`), and what Home does not need for first paint (`ui/sheet.tsx`, `ui/field.tsx`, `ui/form-controls.tsx`, `ui/crumbs.tsx`, `ui/empty-view.tsx`, `ui/icons.tsx`, `ui/segmented.tsx`, `ui/virtual-list.tsx`, `atoms-store.ts`, `atoms-actions.ts`, `address-routes.ts`, `first-level.ts`, `asks-more.ts`, `held-answer.ts`, `held-copy.ts`, `opening.ts`, `frame-host.ts`, `when-fully.ts`, `ask-words.ts`, `activity-data.ts`, `activity-words.ts`, `vault-data.ts`, `live-sync.ts`, `live-sync-apps.ts`; lightweight `held-title.ts` stays tiny for `address.ts`), are loaded only with what uses them (the views by dynamic `import()` in `views/shell.tsx`, `views/atoms.tsx`, and `views/home.tsx`, `views/version-runs.tsx` by `views/inspector.tsx`, `address-routes.ts` by `address.ts`, `opening.ts` by `address-routes.ts`, `live-sync.ts` by `session.ts`, `live-sync-apps.ts` by `live-sync.ts`). Non-Home and conditional Home stylesheets (`ui/door.css`, `views/{activity,app-view,ask-row,atoms,atoms-bin,atoms-menu,atoms-views,changes,consent,find,home-away,home-first,home-waiting,inspector,list-detail,proof-fields,settings,sites,vault,waiting,you}.css`) are imported `with { type: "file" }` so Bun emits each as a content-hashed CSS asset outside `index.html`, and `ensureCss` (`src/shell/ui/css.ts`) links and awaits them in parallel with each view's JS chunk before mount (zero FOUC, `style-src 'self'` compliant, deduplicated, retry-safe on network errors), leaving only shared tokens/base/components/motion/frame/Home CSS in Home's entry stylesheet. `SHELL_BUILD` enables `splitting: true` and `bun run build` (`SH21`) uses `--splitting --minify-whitespace --minify-syntax --public-path /` so both dev mode and the compiled single binary embed and serve the entry bundle, all lazy view JS chunks, and all lazy view CSS assets under their content digests while keeping what Home needs well within SH4's 150 KiB budget and keeping server function names readable in error stack traces; its own
`tsconfig.json` says the DOM and Preact's JSX, and `bun run typecheck` checks it as a project of
its own. `src/server/shell/files.ts` imports the page: built as one program, the import is
the list of what Bun's bundler made of it, inside the program; run from its code, Atom has
Bun build the page once when it starts (a few milliseconds), as `SHELL_BUILD` says. Atom answers those files
itself, rather than by Bun.serve's routes for a page, which answer whatever the `Host`. The seed is taken in as text (`start.ts`,
`snapshotOf` in `contract/snapshot.ts`), so that one program holds all it reads. `serve.ts` answers a page of no origin, the frame's paths and
the shell's. A version taken back, withdrawn or no longer let open atoms forgets its
consents by reading every user's `apps` in the transaction that marks it: as many reads as
users have signed in, which a home cloud keeps few.

## Where it is tested

`src/server/apps.test.ts`, `src/server/apps-opening.test.ts`, `src/server/builtin-apps.test.ts`, `src/server/drafts.test.ts`, `src/server/part6b-home.test.ts`, `src/server/shell.test.ts` and `src/server/one-program.test.ts`; what the shell does with SH12 and SH17 in a browser, `src/server/shell-reading.test.ts`, `src/server/shell-home.test.ts`, `src/server/shell-editor.test.ts`, `src/server/shell-atoms-views.test.ts`, `src/server/shell-atoms-actions.test.ts`, and `src/server/shell-you-settings.test.ts`; SH8–SH11 permanent frame host, spare adoption, second-load, retiring, `openSeq`, and `modulepreload` in real Chrome, `src/server/shell-opening.test.ts`; and SH11, SH13, SH16, SH17 live behavior in a browser, `src/server/shell-live.test.ts`.

| Rule | The test shows |
| --- | --- |
| SH1, SH3, SH4 | the page for any path that is not the API's (including `/waiting*`, `/activity*`, `/vault*`, `/welcome`, and `/approve`), whatever `Accept` says, with its policy; the API's paths `404`; `405` for another method; the script, the entry stylesheet, lazy view stylesheets (`ensureCss`, zero orphaned CSS files, immutable `text/css` headers, bounded per-file and per-route budgets), and the icons under the bundler's names, kept for good, with no policy of their own but a picture's sandbox; a file's name the same for the same content built in one place and another when it changes (a page built twice); a name that is none of them, or one below Atom's root, the page; what Home needs at most 150 KiB (with base CSS ≤ 32 KiB) |
| SH5, SH6, SH19 | each shape `doc.app` refuses, by field; letting by an administrator, with `app.grant` on a token; what is let among what the version says; a version that says no app; an archive without the entry; the mark, and taking it back |
| SH7, SH12 | the list to who signed in; the nearest type first, the administrator's choice, the one let first; a choice taken from another app; a version taken back; an atom not got, or secret, `404`; the icon as a picture alone |
| SH8, SH9, SH11 | the frame page and its policy, no `color-scheme` of its own, the script after the element, the module to a page of no origin with `ACAO: *`, an unknown key and file `404`, the frame script from no origin |
| SH10, SH13 | a session with its guard; a reader on a leaf without consent, its token reaching that atom alone; consent needed for more than reading or for a folder; for the atom or its parent and nothing else; a consent covering what is made below after |
| SH14 | an app's token answered from no origin with `ACAO: null`; the guest, a change and a program's token refused; the question before a request answered |
| SH8 | the whole policy of the frame; a refusal's fixed policy, with nothing of the path |
| SH10 | twelve hours; two separate 100-token pools (walking read vs edit/legacy), walking 150 atoms never evicts an edit token; multi-tab coexistence on the same `(app, atom)` in all 4 read/edit orders for `mode` tokens (legacy omitted-`mode` replacement preserved); `exact: true` enforced in `within`, `createAtom`, `copyAtom`, and `watch/match.ts`; `POST /api/v1/apps/leave` 10-second expiry for both modes with zero idle timers (`apps-opening.test.ts`) |
| SH8, SH9, SH11 (`shell-opening.test.ts`) | permanent `.frame-host` outside Preact children with `load` count === 1 through `spare -> shown -> retiring`, `modulepreload` single-fetch cache hit with zero pre-prop execution, second-load teardown + `leave` + `"The app left its page."` / `"Open again"`, plain-function `run()` cleanup on `pagehide`, distinct `<iframe>` per opening with unsolicited handshakes rejected, monotonic `openSeq` dropping late `/open` answers, 1-second retiring grace for edit writes with immediate sign-out teardown, and hidden-tab spare retention without new spare creation |
| SH12, SH17 (the shell) | `shell-reading.test.ts`: where Atoms is a stack, a document an app opens pressed in a list opened in the first app, the band's ⓘ its inspector as a step whose way back opens the app again; linked to, at its inspector; `builtin-apps.test.ts` & `shell-markdown.test.ts`: verified built-ins open read-first without consent and switch to edit via the shell's outer `Edit` button |
| SH13 | consent asked again when the mark is said again with more; verified shipped built-in `mode` openings need no consent while outside apps (including look-alike names) always require consent on `mode`, and omitted `mode` preserves legacy rules (`apps-opening.test.ts`) |
| SH15, SH16 | the user's choice first (entry-keyed, newest semver version first, surviving version upgrades and single-version revocation while another version stands); `PUT /me/apps/:id { default_for: [] }` clears choices without losing consents; its refusals; `DELETE /me/apps/:id` takes back choices and consents; a consent whose place is gone; taking back the last version ends its tokens, frames, spares, choices, and consents; the user's ways show none of it; `frame/` refused as a urn |
| SH21 | the program built, started in a folder that holds only a `.env` that would stop it and a `bunfig.toml` that would run a file of the folder before it, with nothing of the repository's environment, no `bun` on its path among it: neither read; the seed loaded, `/health`, the shell and each of its files answered; the program started as a flow's process is, as `bun`, running a file it is given; a version published to it, let run and given an address, asked as a visitor asks: its flow answers from a process that is the program |

Tried again on 2026-12-13 after the shell was rebuilt as modules on Bun's bundler, the same way, from its code and as one program: signing in, Home, Files, the inspector, and the folder opened in the app, which read it with its token.

Tried in a browser on 2026-12-13 (a Chrome with no window, driven over its debugging
protocol, against a try Atom): signed in through the shell, went through Files (since named Atoms) to a folder,
opened it in an app published for it; the app read the folder with its token (`200`), and
its request without the token was refused by the browser. That found two faults the tests
did not: the frame script ran before the element it draws in, and a page of no origin was
refused the frame script itself. Not shown by a test: the shell's speed, which is not yet measured; the tie of two marks let at one time; consents left when an app's marker is no administrator any more.

## Related

- `the-registry.md`: a version, its archive, its marks (G15, G22)
- `the-flows-atom-runs.md`: a version let run (F2, F3), as a version is let open atoms
- `who-is-asking.md`: sessions, tokens and what a token may do (A27, A30 to A35, A54)
- `the-api.md`: other origins (W13), the secret folders (W14)
- `the-gateway.md`: how the files of a version are answered (GW10, GW11)
- `the-live-updates.md`: live updates in the shell and proactive app closing on revocation (LV1 to LV10)
- `the-asks.md`: Waiting in the shell, Home's shared `/api/v1/me/asks` budget, and code-split lazy views (AS11 to AS14, SH4)
- `the-activity.md`: Activity in the shell, lazy-loaded within SH4's 150 KiB budget (AC8 to AC12, built)
- `the-vault.md`: Vault under System (`/vault`, `/vault/<name>`), audited auto-hiding reveal/copy sheets, and registry version secret bindings, lazy-loaded within SH4's 150 KiB budget (VT9, VT11, VT17, built)
- `../where-is-atom-today.md`: the parts of step 7
