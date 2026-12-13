---
tags:
  - atom
  - contract
  - interface
  - shell
  - apps

summary: |
  Designed, not built: the first part of step 7, the interface. Atom is a home cloud, a small
  OS of its own: what a person sees when they open it is the shell, Atom's own page at its
  origin, where they find what they keep (Files), what waits for them, and their apps. An
  app is a Flownet app published to the registry and let open atoms by an administrator, for
  the types it says: an atom opens in the app of its type, as a file opens in its app. An app
  runs in a frame of no origin of its own, with no cookie, and is handed a token that reaches
  the atom it opened and does what it was granted, on the user's consent. Rules SH1 to SH18.

queries:
  # Questions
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
  - "Is Atom a home cloud?"

  # Noun/keyword phrases
  - "the shell"
  - "home cloud"
  - "app mark"
  - "doc.app entry opens asks icon"
  - "PUT /api/v1/registry/@scope/name/<version>/app"
  - "GET /api/v1/apps"
  - "POST /api/v1/apps/<id>/open"
  - "createApp run dispose"
  - "sandboxed frame"
  - "app token"

  # Imperative/task forms
  - "Open an order in its app"
  - "Let a Flownet app open atoms of a type"

  # Symptoms
  - "app.refused"
  - "an app cannot read an atom"
---

# The shell and its apps

**Designed, not built.** Nothing of this is in the code: Atom answers its API and the gateway
today, and `GET /` at its own origin is `404`. The rules below say what will be built; "is",
"answers" and "opens" in them are the design's.

It is the first part of step 7 (`../where-is-atom-today.md`). What comes after it: the
screens of the shell (Home, Files and the inspector) drawn to the design of the owner's first
idea; the first start, as one program (`bun build --compile`, which does not start yet); and
the shell kept up to date as the store changes, by the record of changes
(`the-record-of-changes.md`); and Activity, what macOS's Activity Monitor is for what Atom
runs: the processes of the flows, the runs on their way and those that wait, the triggers
and what they last came to, with a way to end what has to stop.

As it will be (designed):

```text
https://atom.example.com/                 the shell: Home, Files, what waits, the apps
  Files › Shop › Orders › #1042           an atom of the type "order", in the inspector
  "Open in Orders"                        Orders is a version of @acme/shop let open "order"
    POST /api/v1/apps/<id>/open           a token that reaches #1042 and does what Orders was granted,
      { atom: "<id of #1042>" }           and a frame address that is good for as long
    <iframe sandbox="allow-scripts">      the frame: no origin of its own, no cookie
      Atom's frame page imports the app's module, and calls
      createApp({ container }).run({ atom, token, api })
```

The words are those of `the-registry.md` (a **scope**, an **entry**, a **version**, its
**archive**), of `who-is-asking.md` (a **session**, a **token**) and of
`the-flows-atom-runs.md` (a version **let run**). The **shell** is Atom's own page, at its
own origin. An **app** is a version that an administrator let open atoms (SH5). An app
**opens** an atom when the shell shows it with that atom; the **frame** is where it runs. To
**grant** is what the administrator says an app may do; to **consent** is what a user says
before an app does it for them.

## What is decided, and why (designed)

| | Why |
| --- | --- |
| **Atom is a home cloud, and the shell is its face.** | What a person keeps, what waits for them, the sites they serve and the apps that open their atoms are one place, theirs, on their own machine or wherever they put it. The shell is that place, served by Atom itself: Atom works with no app at all, and an app is what Atom opens, not what Atom is. |
| **The shell is Atom's own, small and fast.** | It is a few files in Atom (Bun's own bundler at release, no framework, nothing fetched from elsewhere): what a person meets first is not slowed by what they never use, and nothing of it depends on a package that may change. It speaks the API every program speaks: it is a client of Atom, with no door of its own. |
| **An app is a Flownet app, as the CLI builds one.** | The Flownet CLI builds a project's page as a module (`dist/app/esm/index.js`) whose `createApp({ container })` gives a `run(props)`; what it opened, and how it may reach Atom, come in `props` as the params of its flow. Atom takes that shape and adds nothing to the flow language: an app is any version whose archive holds such a module. |
| **What a version asks and what an administrator grants are two things.** | The version says which types it can open and what it would do (`doc.app`); an administrator says which of those it does here, as `runs` is said of a flow beside what the version holds (F2). Code that the registry holds is not run with anyone's power until an administrator says so, with proof. |
| **An app runs with no origin, and holds a token, not a session.** | An app is code of someone else's. In a frame that the browser gives no origin (`sandbox` without `allow-same-origin`), it reads no cookie of Atom's, no storage of the shell's, and nothing of the page around it; what it asks of Atom it asks with a token, which reaches the atom it opened and does no more than it was granted and the user may do (A33). |
| **A user says yes before an app changes something for them.** | The first time an app would do more than read, the shell says what it would do and where, and asks: as a phone asks before an app reads the photos. Once is enough for that app and that place, until the user takes it back. |
| **An atom opens in the app of its type.** | As a file opens in its app. Many apps may open one type: the user's choice, else the administrator's, else the first let; "Open with" shows the others. A type that no app opens opens in the shell's own inspector, which every atom has. |

## The rules (designed)

### The shell (designed)

| Rule | |
| --- | --- |
| SH1 | **The shell is Atom's own page at its origin.** `GET /`, and a `GET` of any path at Atom's own names that is no path of the API (`/api/v1/…`, `/health`), answers the shell's page; its files are at `/shell/<name>`, under names that hold their digest, answered with `Cache-Control: public, max-age=31536000, immutable`; the page itself with `no-cache`. The page and its files are in Atom, as its caller is (F5): built when Atom is, not read from the store or the registry. Nothing of it is answered under a host of the gateway (GW3). |
| SH2 | **The shell is a client of the API.** It asks Atom only what any program may, with the session of who signed in (W10, W11) and the guard a change carries; it has no request of its own. Who has not signed in sees the shell's way to sign in (A1 to A28), and the guest nothing else. |
| SH3 | **The shell keeps to itself.** Its page says `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, with `nosniff` and `Referrer-Policy: no-referrer`: it runs no script but its own files, is framed by nobody, and frames only Atom's own addresses (the apps, SH8). |
| SH4 | **What the shell costs is bounded.** Its page and the files it needs to show Home are at most 150 KiB as they are sent; it asks Atom at most four requests before Home is shown; a list it shows is read a page at a time (H15). How fast it is shown is measured as the kernel is (`how-is-the-kernel-made.md`) and said there. |

### An app (designed)

| Rule | |
| --- | --- |
| SH5 | **A version says what it would be as an app.** Its doc may hold `app`: `{ entry, opens, asks, icon? }`. `entry` is the path of a module in its archive (G18) whose default export, or export `createApp`, is a function that takes `{ container }` and gives back `run`; `opens` is a list of 1 to 64 type names; `asks` a list of permissions among `atom.get`, `atom.list`, `atom.create`, `atom.edit`, `atom.delete`; `icon` the path of a picture in its archive (`.svg`, `.png`, at most 256 KiB). A doc that says `app` otherwise is `400 app.refused`, with the `field`. The Flownet CLI writes it from the project's file. |
| SH6 | **An administrator lets a version open atoms, with proof.** `PUT /api/v1/registry/@scope/name/<version>/app` with `{ app: true, opens, grants }` says it, and with `{ app: false }` takes it back, as F2 says `runs`: asked of a member of the administrators alone (a token: one that names `app.grant` and reaches the version), in a session with what signs that user in (A27). `opens` is the types, of those the version's `doc.app` names, that it opens here; `grants` the permissions, of those it `asks`, that it is given. The mark lies beside the version and says who said it. A version taken back or withdrawn (G15), or whose mark was said by who is no administrator any more, is no app. |
| SH7 | **The apps can be listed.** `GET /api/v1/apps` answers, to who has signed in, the apps the one who asks may get (`atom.get` on the entry), each `{ id, name, scope, version, opens, grants, icon }`; `GET /api/v1/apps?for=<atom id>` those that open that atom's type or a type it extends (T2), in the order SH12 says, to who may get the atom (else `404`, W3). The id of an app is the id of its version's mark. |

### Opening an atom in an app (designed)

| Rule | |
| --- | --- |
| SH8 | **An app runs in a frame of no origin.** The shell frames `/api/v1/apps/<id>/frames/<key>/` in an `<iframe sandbox="allow-scripts allow-forms allow-popups allow-downloads">`, with no `allow-same-origin` and no `allow-top-navigation`: the browser gives it no origin, sends no cookie with what it asks after its first page, and lets it touch nothing of the shell. That address answers Atom's frame page, which says `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-downloads; default-src 'none'; script-src <the frame's address>; style-src <the frame's address> 'unsafe-inline'; img-src <the frame's address> blob: data:; connect-src <Atom's origin>; base-uri 'none'`: the frame is sandboxed whoever opens it, and reaches no server but Atom. |
| SH9 | **The frame's address is a key, and serves the app's archive.** `POST /api/v1/apps/<id>/open` makes a key of 22 characters by chance (as RN1), good for that session and for at most twelve hours, kept as its digest; under `/api/v1/apps/<id>/frames/<key>/` the app's archive is answered as the gateway answers the files of a version (GW10, GW11: their types, `nosniff`, and no listing), with the frame's policy on every answer. A key that is not known, ended, or of an app that is no app any more, is `404 address.unknown`. So the app's own files, which a frame of no origin fetches without a cookie, are reached by who opened it and nobody else. |
| SH10 | **Opening hands the app a token for the atom.** `POST /api/v1/apps/<id>/open` with `{ atom }`, in a session with its guard (W11), answers `{ frame, token, ends }`: `token` a token of the one who asks (A31), naming the permissions the app was granted and the atom alone (A33), ending with the session or in twelve hours, whichever is first; `frame` the address of SH9. It is refused, `404` alike, where the one who asks may not get the atom, the app does not open its type, or is no app (SH6). The token is listed among the user's (A30) as the app's, and ends when the user ends it, signs out, or the mark is taken back. |
| SH11 | **The frame page gives the app what it opened.** Atom's frame page imports `entry` from the frame's address, calls `createApp({ container })` with an element of its own, and then `run(props)` with `props` = `{ atom: { id, type }, token, api }`, `api` being Atom's origin; it takes them from one message of the shell (`postMessage`), the first that comes after the page loaded, from the window that framed it, and none after. Where `run` gives back a `dispose`, closing the app calls it before the frame goes. |

### What an app may do (designed)

| Rule | |
| --- | --- |
| SH12 | **An atom opens in the app of its type.** Of the apps that open an atom's type or a type it extends: the one the user chose for that type, else the one an administrator chose, else the one let first; the others are offered as "Open with". The user's choice is kept in their own directory (A48); an administrator's in the mark (`default: true`, one for a type, SH6). A type no app opens opens in the shell's inspector. |
| SH13 | **A user consents before an app does more than read.** Where an app was granted more than `atom.get` and `atom.list`, the first opening of it on an atom asks the user, in the shell, what it may do and where (the app's name, the atom's path, the permissions in words); `open` carries `consent: true` then. Consent is kept for that user, that app and that atom, in their directory, and taken back there; without it the token names `atom.get` and `atom.list` alone. |
| SH14 | **An app does what its token lets, and no more.** Each request it makes is a request of the API with a token (W10): its user's grants, the permissions it names and the atom it reaches (A33). What it writes is in that user's name (C3). It reads no session, sets no cookie, and asks nothing of signing in (A34). |
| SH15 | **Taking an app back ends what it holds.** Taking the mark back (`app: false`), withdrawing or taking back its version, or its marker no longer being an administrator, ends its keys (SH9) and its tokens (SH10) at once; an app that is open sees its next request refused (`401 token.ended`), and the shell closes it. |

### The seed, the failures, and what is said (designed)

| Rule | |
| --- | --- |
| SH16 | **The seed and the failures.** The seed has the permission `app.grant`, which no role holds: it is what a token names to let an app open atoms. The failure is `app.refused` (`400`, with `field`). |
| SH17 | **What an app is told is its own.** Nothing of the shell's session, of the user's other atoms, or of other apps reaches an app: its `props`, its frame and its token are all it has. An app may keep what it likes in the atoms its token reaches, and nowhere else of Atom's. |
| SH18 | **A store started before this has no app.** Where the seed has no `app.grant`, no version can be let open atoms, `GET /api/v1/apps` answers none, and every atom opens in the inspector. |

## What an app has to know (designed)

| | |
| --- | --- |
| It is a module, not a page | Atom imports `entry` and calls `createApp({ container })`, then `run({ atom, token, api })`. The page the CLI builds beside it is not used. |
| It has no origin and no cookie | `fetch` to Atom with `Authorization: Bearer <token>`. `localStorage`, `IndexedDB` and cookies are not there: what it keeps, it keeps in atoms. |
| Its token reaches one atom | And what lies below it, with what it was granted and the user consented to, never more than the user may do. A request elsewhere is `403` or `404`. |
| Every address is relative | Its own files are under the frame's address; nothing is fetched from another server (`connect-src` is Atom alone). |
| It may be closed at any time | `run` should give back `dispose`. A token that ended means the app was taken back or the user signed out. |

## What it is not

| | Why not |
| --- | --- |
| An app with an origin of its own (a host of the gateway, a subdomain) | It would need a name in the settings for each app, and a session there, which GW3 does not have. A frame of no origin keeps an app apart with no setting at all. |
| An app that runs where nobody opened it | An app runs in a frame of the shell, for the user who opened it. What runs by itself is a flow (`the-flows-atom-runs.md`, `the-triggers.md`). |
| A token for all of a user's atoms | An app is handed the atom it opened. An app that is to see a whole folder is opened on the folder. |
| Apps for some users and not others | Every app is the installation's, as every flow is. Which apps a person sees comes when it is asked for. |
| What one Atom says to another | A home cloud of many Atoms, sharing and messages between them, is its own step. |

## What other rules will say (when this is built)

Until then they say what is built, and are right.

| Rule | Will say |
| --- | --- |
| W1, `the-api.md` | the requests of SH6, SH7, SH9, SH10, and what is not the API at Atom's names (SH1) |
| W22 | the shell's page and files, and the frame's, which are not JSON |
| A30, A32, A33 | an app's token: listed as the app's, ending with the session, and naming one atom |
| A48 | that a user's choices of apps and consents lie in their directory |
| G12, G15 | the `app` mark beside a version, and that taking a version back ends its app |
| GW3 | that the shell is not answered under a host |
| `failures.md` | `app.refused` |

## Related

- `the-registry.md`: a version, its archive, its marks (G15, G22)
- `the-flows-atom-runs.md`: a version let run (F2), as a version is let open atoms
- `who-is-asking.md`: sessions, tokens and what a token may do (A27, A30 to A34)
- `the-gateway.md`: how the files of a version are answered (GW10, GW11)
- `../where-is-atom-today.md`: the parts of step 7
