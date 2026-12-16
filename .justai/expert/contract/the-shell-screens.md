---
tags:
  - atom
  - contract
  - interface
  - shell
  - sites
  - search

summary: |
  The second part of step 7's shell: the shell's addresses (a view
  has an address, so that back, forward, a reload and a link show it again), Sites (the
  hosts and addresses Atom serves, and what each serves now), and ⌘K (one box that finds a
  place, an app or an atom by its name). Finding an atom by its name is new to the API and
  the kernel: `POST /api/v1/search` and `findAs`, over an index of names the store keeps
  (formats 4 to 6), outside the secret folders, and it shows only what the one who asks may see.
  Rules SC1 to SC13 are all built: the request, the index of names and the kernel's `findAs`
  (SC8 to SC13), the addresses (SC1 to SC3), Sites (SC4, SC5), and ⌘K (SC6, SC7). What waits for a person
  is in `the-asks.md` (AS1 to AS14, built).

queries:
  # Questions
  - "How do I search in Atom?"
  - "What is ⌘K in Atom?"
  - "How do I find an atom by its name?"
  - "Does search show atoms I may not see?"
  - "What are the shell's addresses?"
  - "Can I link to a folder in the shell?"
  - "Where do I see the sites Atom serves?"
  - "Can I bookmark a view of the shell?"
  - "Does the back button work in the shell?"
  - "Can I search what atoms hold?"
  - "Does search ignore case and accents?"
  - "Does searching istanbul find İstanbul?"
  - "Turkish i in search"
  - "Why does strasse not find Straße?"
  - "What is the Sites view?"
  - "Can I create or edit a site in Sites?"
  - "Does the shell frame sites?"
  - "Why does a site open in a new tab?"
  - "How do I open ⌘K on a phone?"
  - "Does ⌘K keep search history?"
  - "Why does ⌘K not work inside an app?"
  # Words
  - "POST /api/v1/search"
  - "GET /api/v1/gateway/served"
  - "Ctrl+K"
  - "Cmd+K"
  - "⌘K"
  - "full-text search"
  - "findAs"
  - "command palette"
  - "FTS5 trigram"
  - "/atoms/<id>"
  - "/sites"
  - "/sites/<id>"
  - "src/shell/views/sites.tsx"
  - "src/shell/views/find.tsx"
  - "Atom serves no site to you"
  - "This host serves nothing yet"
  - "More matches exist — type a longer name to narrow it down."
---

# The shell's screens

The first part of step 7 built the shell: signing in, Home, Atoms (then named Files) and the inspector, and
apps that open atoms (`the-shell-and-its-apps.md`). This part draws the shell whole, as
far as Atom has what it shows:

- **Addresses.** Every view of the shell has an address at Atom's origin. Back and forward
  go between views, a reload shows the same view, and an address sent to someone shows
  them that view (as far as they may see it).
- **Sites.** The hosts Atom answers as a gateway, the addresses under each, what each
  serves now and why, and a way to open it.
- **⌘K.** One box, from anywhere in the shell, that finds a place, an app, or an atom by
  its name, and goes there.

What waits for a person (an approval, a form a run asks someone to fill) is the second top-level
place of the shell: `the-asks.md` (`AS1` to `AS14`, built), coordinated with the Flownet
CLI's durable `wait:` / `receive: { ask }` step.
Live updates (the shell kept up to date by the record of changes, LV1 to LV10, built in
`the-live-updates.md`) and Activity (`the-activity.md`, AC1 to AC12, built) are the parts after.

```text
https://atom.example.com/                             Home
https://atom.example.com/waiting                      Waiting (AS11, AS12)
https://atom.example.com/waiting/<run id>             Waiting, that ask open (AS13)
https://atom.example.com/atoms                        Atoms: My Atoms, then System (UX9)
https://atom.example.com/atoms/<atom id>              Atoms, that atom chosen, its way drawn
https://atom.example.com/sites                        Sites
https://atom.example.com/sites/<host id>              Sites, that host open
https://atom.example.com/activity                     Activity: Runs (AC8 to AC10)
https://atom.example.com/activity/runs/<run id>       Activity, that run open (AC10)
https://atom.example.com/activity/triggers            Activity: Triggers (AC11)
https://atom.example.com/activity/triggers/<id>       Activity, that trigger open (AC11)
https://atom.example.com/activity/processes           Activity: Processes (admin, AC11)
https://atom.example.com/vault                        Vault under System (admin, VT11)
https://atom.example.com/vault/<name>                 Vault, that secret open (admin, VT11)
https://atom.example.com/you                          You (phone Home avatar, wide rail avatar)

⌘K  "quart"  →  Atoms    Quarterly Report    Document · My Atoms › Work › 2026
                         Quarter Plans       Folder · My Atoms › Work
```

## What is decided, and why

| | Why |
| --- | --- |
| **A view is an address.** | A home cloud is used as a place is: one goes back, keeps a tab, sends a link to the folder. The shell already answers every path that is not the API's or one of its own files with its page (SH1); now it reads the path. An address says only ids, never names, for atoms, asks, sites, runs, and triggers: a link says nothing of what it leads to to whoever reads it, and a renamed atom keeps its links (Vault's `/vault/<name>` addresses a secret by its secret name, VT1, VT3, VT11). |
| **Search is by name, and over what one may see.** | What a person looks for first is a thing they know the name of. Names are short, so an index of them is small and quick; what atoms hold is not searched in this part (that is larger, and wants to know types). A search answers only atoms the one who asks may see as Atoms shows them: the atom and every atom above it may be got. What lies in a secret folder is not even in the index: what no search may answer, no search can probe, by its time or otherwise. Search is a person's, in their session: not the guest's, and not an app's, whose token reaches one place and is told nothing above it (SH18). |
| **The store keeps the index, in the same transaction as the names, and it is a format.** | An index the server kept beside the store would be wrong after a crash, and on another Atom of the same store. Two indexes: one ordered by the folded name, and by each word of it, which gives the best matches first and finds one or two characters; and SQLite's full-text index, FTS5, with its trigram tokenizer, for a name that holds three characters or more anywhere. Both were tried in Bun's SQLite on macOS (3.54.0) and on Linux (3.54.1, Debian and Alpine), on a million names: a prefix in 0.2 ms, the trigram index built in 1.5 s. The trigram tokenizer came with SQLite 3.34, and a full-text table that deletes a row without reading its name back with 3.43; Atom runs on macOS 15 (Sequoia, SQLite 3.43.2) or later and on Linux, and does not start elsewhere (A56): an old system is not let hold Atom back. The kernel writes them, as it folds the name itself: an Atom that did not know them would write names without them, so they are a format of the store (ST3 says why such an index is one, ST12 stops the older Atom). The PostgreSQL store would find the same matches by its own index (`pg_trgm`): the matching is said of the folded name, not of an index. |
| **What a search costs is bounded, and says when it stopped.** | One search reads at most so many names and asks permission of at most so many atoms, whatever the store holds and however many of them the one who asks may not see, as a subtree is bounded (P20). Names are read best first, so what is cut is the worst. Where it stopped before the end it says so, and the box says that a longer name finds better. The bound is counted over what the index holds, hidden atoms among it, and so a search's time and where it stops tell roughly how many names hold a text, up to the bound, as a list's time does (`open-questions.md`): never which, nor what they hold. |
| **⌘K is the shell's, and keeps nothing.** | It finds places and apps by what the shell already has, and atoms by search. It keeps no history of what was looked for: what one typed is no one's to keep. So it is sent in the body of a request, not in an address that a front server may write down. |
| **Sites shows what the gateway would do, not a copy of it.** | What an address serves now is asked of Atom (`served`, GW14), not worked out in the browser: the view and the gateway cannot disagree. |

## The rules

### Addresses

| Rule | |
| --- | --- |
| SC1 | **The shell's address says what it shows.** `/` is Home; `/waiting` and `/waiting/<id>` are Waiting and an open ask (AS11 to AS14 in `the-asks.md`); `/atoms` is Atoms' first level (UX9 in `the-shell-for-people.md`), or what is in My Atoms where that is all it holds; then `/atoms/<their directory>`, gone to or opened from a link, shows the same and is written as `/atoms`, in the same step of the history; `/atoms/<id>` is Atoms with that atom chosen, its way drawn from a root, or from My Atoms for an atom in one's own directory (as columns on a wide screen, as a stack on a phone: UX1 in `the-shell-for-people.md`) and the atom in the inspector; `/sites` and `/sites/<id>` are Sites, and Sites with that host open (SC4, SC5); `/activity`, `/activity/runs/<id>`, `/activity/triggers`, `/activity/triggers/<id>`, and `/activity/processes` are Activity (AC8 to AC12 in `the-activity.md`); `/vault` and `/vault/<name>` are Vault under System and an open secret inspector for administrators who may list the vault (VT11 in `the-vault.md`); `/you` is You at every width: opened on a phone from the avatar in Home's top bar (AC8 in `the-activity.md`), and on a wide screen from the avatar at the foot of the side bar or the rail (UX21). An address says ids, never names, for atoms, asks, sites, runs, and triggers (Vault uses its secret name per VT1/VT3/VT11). Going to another view writes its address into the browser's history; back and forward show the view their address says. An atom opened in an app, and where Atoms is a stack the inspector of a folder, the inspector an app's band's ⓘ shows, and the list inside a document (UX13 in `the-shell-for-people.md`), keep the atom's address and are each a step of the history: back, or the shell's own way back, closes them; going up a stack by its way back takes the step the browser's back would, and never adds one; and forward or a reload shows them again (the app asked for anew, and the atom opened in it where it still opens it). A path that is none of these shows Home, and its address becomes `/`. |
| SC2 | **What an address shows is asked anew.** Reloaded or opened from a link, a view asks the API for what it shows. An atom of `/atoms/<id>` that the one who signed in may not see, or that is not there, shows Atoms' first level, saying that what the link led to is not there: the same words for both. One that is there is drawn with each atom above it up to their own directory where it lies in it, each asked of the API, as Atoms is drawn. Where Atom cannot be reached, the view says so (not that the link led nowhere), keeps the address, and waits on nothing. An atom with one above it that the one who signed in may not get is not there to them, as a search does not find it (SC10), but for what is above their own directory, which is not asked (UX9 in `the-shell-for-people.md`). When an atom or host already open disappears or loses access on a live update, the view steps up to the nearest surviving readable parent without leaving the missing entry behind in Back history (LV7 in `the-live-updates.md`). Deep links to `/waiting/<id>` follow the same stale-link and offline rules via `GET /api/v1/me/asks/<id>` (AS13, AS14 in `the-asks.md`), and deep links to `/activity/runs/<id>` and `/activity/triggers/<id>` follow them via `GET /api/v1/activity/runs/<id>` and `/triggers/<id>` (`LINK_GONE` / offline keep-URL, AC12 in `the-activity.md`), while a non-administrator opening `/activity/processes` resolves silently via `replaceState` to `/activity` (AC8). Deep links to `/vault` and `/vault/<name>` show a calm restricted empty view to non-administrators (`403`), `"Secret not found"` (or `"Load more"` when further pages remain) for a missing secret, and an offline failure banner with `Try again` keeping the address when Atom cannot be reached (VT11 in `the-vault.md`). |
| SC3 | **Signing in keeps the address.** Who opens an address and is asked to sign in sees, once signed in, the view the address says. Signing out shows the way to sign in at `/`, and nothing of the view before is kept (as the shell forgets who signed out). |

### Sites

| Rule | |
| --- | --- |
| SC4 | **Sites lists the hosts that one may see.** Sites lists the hosts under `gateway` that the one who signed in may get, by their names, a page at a time (H15); an administrator sees all. Where they may see none, the view says that Atom serves no site to them, and Sites is still a place on the side. |
| SC5 | **A host shows its addresses, and what each serves now.** An open host lists its addresses as a tree, by their names, each with what it says it serves (GW6: a version's files, GW10; a redirect, GW13; a flow, F1) and what `GET /api/v1/gateway/served?at=<host>/<path>` answers for it now (GW14): the version it serves, or why none. The way to open the site is a link to `https://<host>/<path>` (or the scheme and port Atom listens with), opened in another tab; the shell never frames a site. |

### ⌘K

| Rule | |
| --- | --- |
| SC6 | **⌘K opens one box, from anywhere in the shell.** ⌘K on macOS, Ctrl+K elsewhere, and the search button on the side, on a phone's top bar and on an app's band, open the box over the view; Esc, Cancel or a click outside closes it, and gives the focus back to where it was. Inside an app's frame the keys are the frame's (the browser gives them to it): the band's button opens the box there. The box is a dialog with a list the arrow keys move through and Enter opens, read aloud as one (`role="combobox"`, `role="listbox"`). |
| SC7 | **The box finds places, apps and atoms.** As one types: the places (Home, Waiting with its waiting count when > 0, My Atoms where the person has one, Atoms, Sites, Activity with no count) and the apps whose names hold what was typed, at once, from what the shell has; and the atoms that `POST /api/v1/search` finds, once typing has rested for 120 ms, with one search at most on its way: one begun before is stopped. Each atom shows the sign of its kind (Folder or Document, UX10), its name (UX9, never an id), and the names of the atoms above it (starting at My Atoms for an atom in one's own directory). Enter on a place shows it; on an app, Home with the app focused; on an atom, `/atoms/<id>`. What was typed and what was found are kept nowhere, also not in the browser. |

### Search

| Rule | |
| --- | --- |
| SC8 | **`POST /api/v1/search` finds atoms by their names.** Its body is `{ q, limit? }`: `q` is 1 to 100 characters once spaces at its ends are taken off, with no control character (U+0000 to U+001F, U+007F), `limit` 1 to 50 (20 when it is not said); anything else is `400 input.invalid`. It answers `{ atoms: [{ id, name, type, path, names }], more }`, with `nosniff` and `Cache-Control: no-store`: each atom with its `path` (the ids from its root, or from the asker's own directory for an atom in it: `GET /api/v1/atoms/:id` keeps answering the whole `path`) and `names` (the names of the atoms on that path, in that order); `path` and `names` of an atom in the asker's own directory start at that directory: nothing above it is answered; at most `limit` of them, best first (SC9); `more` is false only where the search read every name that matches, and none was left after these. It is asked by a session, with the guard and from Atom's own origin as a change is (W11), or by a token that names `atom.get` and no atoms. The guest, a token that names atoms (an app's among them, A33, SH10) and one that does not name `atom.get` are refused `403 permission.denied`, which names `atom.get`. It writes nothing. |
| SC9 | **A name is found by what it holds, whatever its case.** Names and `q` are compared folded: first put in Unicode's composed form (NFC), so that a composed `café` and a decomposed one are one; then each character to one character, as SQLite's full-text index folds it (Unicode's simple case folding: `Σ`, `σ` and `ς` alike, `K` and the Kelvin sign alike), and Turkish's `I`, `ı`, `İ` and `i` as one letter, as a person who types either expects (`ışık`, `IŞIK` and `işık` find `Işık`). A letter that folds to two is not taken as them: `strasse` does not find `Straße`. The full-text table is given the name folded so, and finds by this folding alone. An atom is found whose folded name is `q`; then one whose name begins with `q`; then one with a word that begins with `q` (a word begins after a space, `.`, `_` or `-`); then, where `q` has three characters or more, one whose name holds `q` anywhere. Best first in that order of tiers. Within a tier, the names are read in the order of the index (SC11), and those read are answered the shorter name first, then the one changed last, then by id. Where many atoms have one name (a thousand files named `index.html`), the bound may be spent on those the user may not see, and a longer text finds better. |
| SC10 | **A search shows only what Atoms would show.** An atom is answered only where the one who asks may get it (`atom.get`) and may get every atom above it, up to their own directory where it lies in it (UX9 in `the-shell-for-people.md`: the atom of type `atom.user.directory` directly under `user.directories` named by their id): what is above that is not asked, by the user nor by the token. Asked by a token, the token too may get each of them (A33: a system atom where it names `system.get`; a token's own atoms are its user's, so a search token finds them without `system.get`, but in root's directory, `userdir/root`, which the seed marks `system`: the directory itself is asked as any atom is). `findAs` is given the asker's directory by the server, which finds it from the asker by type, place and name in the same reading as the search: no request names it. All of this is asked in the search, before anything is counted, so that nothing it may not get changes what is answered or `more`. Whatever the index holds, nothing at or below a secret folder is answered: the request leaves it out too. No atom at or below a secret folder (W14) is in the index (SC12): no search answers it, and none spends anything on it. What the one who asks may not see is left out as what is not there, as far as SC11 lets: a hidden atom may keep one they may see from being found within the bound, and tells nothing more. |
| SC11 | **What a search costs is bounded.** One search reads at most 1,000 names from the index, best first (SC9), and asks permission of at most 1,000 atoms, an atom and those above it asked together, once each in one search. Where it stops there before it has `limit` atoms and before the end, it answers what it found, best first, and `more` is true. |

### The kernel and the store

| Rule | |
| --- | --- |
| SC12 | **The store keeps an index of names, in the transaction that writes them.** The kernel keeps, for every atom that is not at or below an atom whose urn is among those the store keeps for this (the secret folders, W14), as the store has them when the atom is written, its folded name (SC9) and each word of it, in an order that a prefix reads from, and its name, folded (SC9), in an FTS5 table with the `trigram` tokenizer (which keeps no copy of the name, and deletes a row without reading it back: SQLite 3.43, on macOS 15 and later and in Bun on Linux), found by the atom's id; written in the transaction that makes or renames the atom, removed in the one that removes it and what is below it. A move writes nothing to it; a move into or out of such a folder is refused (`input.invalid`), whoever asks it, so that what the index holds never rests on what the server does. An atom that comes to name such a folder, or stops naming one, takes what is below it out of the index or into it, in the same transaction, as a remove takes it out. The urns are kept in the store, beside its format (ST2): an Atom that opens it saying other urns writes them and builds the index anew, holding the store, as it makes what is derived (ST3). The store keeps with it a fingerprint of the folding the keys were made with; an Atom whose folding is another (a newer Unicode in its JavaScript, a changed folding) builds the index anew. The list is the server's, `SECRET_FOLDERS`: a tool that opens the kernel says none, and the store's own list is kept; an Atom that is running does not read the list again until it starts again. The index holds a name, its folded forms and an id: no path, and nothing of a doc. |
| SC13 | **The index is formats 4 to 6 of the store.** A store of format 3, 4 or 5 is brought through formats 4 to 6 to the current format (now format 7, `the-vault.md`, VT13) at start (format 6 came with the folding of SC9 that composes first and knows Turkish's i: a change of the folding is a format), with its copy kept (ST5, ST6), the index built from the names it holds, holding the store while it is built: on a million atoms about ten seconds, in which another Atom that writes waits and, after the five seconds of ST11, fails `store.busy`; the index adds about a third to the store's size (measured on 2026-12-13 with probes outside the repository, Bun 1.4.5 on macOS); its fixture is kept (ST7). An Atom of format 3, 4 or 5 that has the store open stops (ST12): of format 3 it would write names without the index, of format 4 into a table it no longer is, of format 5 keys folded another way. Before anything else, Atom makes such a table in a store of its own in memory: where it cannot (a SQLite without FTS5, or older than 3.43, without the trigram tokenizer or a table that deletes without its content), the store does not start: `store.unsupported`, said as `store.too_new` is (ST4), and nothing is written to it. The kernel's `findAs(user_id, permission, text, limit, from?)` answers SC9 to SC11; the old Atom has nothing like it, so it is tested against the kernel alone. |

## What it is not

| | |
| --- | --- |
| Searching what atoms hold | Their docs: larger, and wanting to know which fields of which type are text. Later, as its own part. |
| What waits for a person | Built in `the-asks.md` (AS1 to AS14), coordinated with the Flownet CLI. |
| Making or changing a site in Sites | Sites shows; a host and an address are made as atoms are (W1), and in the inspector. Forms for them come with the forms of types. |
| Recent atoms, favourites | They are what a person keeps of their own: when they come, they are atoms in the user's folder, not the browser's storage. |
| Live updates, Activity | Live updates is in `the-live-updates.md` (LV1 to LV10, built); Activity is in `the-activity.md` (AC1 to AC12, built). |

## What other rules gain

| Rule | What it gains |
| --- | --- |
| W1, `the-api.md` | the search among the requests (SC8), its row in the table of requests |
| ST2, ST3 | ST2: the store keeps the index of names beside the atoms; ST3: an index the kernel writes, which an older Atom would not keep, is a format, not something made at open (SC13) |
| ST4, `failures.md` | `store.unsupported`, refused as `store.too_new` is; `permission.denied` refusing the guest's search and a token's that names atoms |
| A33 | a token that names atoms may not search (SC8), as C8 limited it |
| ST7 | the fixtures of formats 3, 4 and 5 |
| SH4 | the router and the box are within the 150 KiB Home needs |
| H7 | a move into or out of a folder kept out of the index of names is refused, where the kernel was opened with such folders (SC12) |
| `open-questions.md` | search by name is decided here; search over what atoms hold stays open |
| `contract/model.ts` | `findAs` |

## How it is done

Built: the addresses in `src/shell/address.ts` (the address to the view and back, the
history's steps; Atoms' first level in `first-level.ts`, UX9), Sites in `views/sites.tsx`
with `sites.css`, ⌘K in `views/find.tsx` with `find.css`, the request in
`src/server/search/` (`routes.ts`, `find.ts`), and in `src/kernel/` `findAs` (with `from`, the
asker's own directory, given by the server), the two indexes (a table that maps an atom's id to
its row in the FTS5 table, since the atom table has no number of its own that lasts; FTS5
`contentless_delete`), the folding in TypeScript with a test that holds it equal to the trigram
tokenizer's over the Basic Multilingual Plane (`toLowerCase` alone is not: `İ`, `ς`), `q` given
to `MATCH` as one quoted phrase (`"` doubled) and never to `LIKE`, the secret folders looked up
again once the seed is loaded (a new store has none when it is opened, A52), and the upgrades
to formats 4, 5 and 6; `contract/model.ts` has `findAs`. Measured as the kernel is
(`how-is-the-kernel-made.md`): a search on a million atoms, of which the one who asks may see
one in ten.

## Where it is tested

All thirteen rules (SC1 to SC13) are built and tested.

| Rule | The test shows |
| --- | --- |
| SC9 | `src/kernel/fold.test.ts`: the kernel's folding is SQLite's, character for character, over the Basic Multilingual Plane, on the SQLite the test runs with, but for Turkish's `I`, `ı`, `İ` and `i`, which are one; composed and decomposed text alike. `src/kernel/find.test.ts`: the tiers in their order and the shorter first; one or two characters find what begins with them; `Işık` found however its i is typed, by a prefix and by what it holds; quotes in what is looked for. `src/server/search.test.ts`: the same over the request |
| SC10 | `src/kernel/find.test.ts`: in one's own directory, what is above it not asked, by the user nor by `also`; without the directory, nothing found there; one shared in another user's directory not found from one's own; one closed within it still left out. `src/server/search.test.ts`: found by a session and by a token of one's own without `system.get`; a body that names where to start refused; root's directory still asking `system.get` of a token, and root's `/me` naming it. And: only what the user may get with all above it; nothing of a folder kept out of the index, for the root either; `src/server/names.test.ts`: on a new store, each secret folder and what is written into it later found by no search, the same name elsewhere found |
| SC8, SC11 | `limit` and `more`; 1 to 100 characters; a thousand hidden names read first keep a visible one from being found, and `more` says the search stopped |
| SC8 | `src/server/search.test.ts`: a session with its guard and a token of the user's that names `atom.get` and no atoms search; the guest, a token that names atoms and one without `atom.get` are `403 permission.denied`; a token that does not name `system.get` finds no system atom; `request.forged` without the guard; each atom with its way by ids and by names, from one's own directory for an atom in it; `no-store`; the shapes of the body refused; `413` past 64 KiB; `405` for another method; a token without `system.get` finds no atom whose way goes through a system atom, and none is counted; with it, the way's names; a secret folder's atom put into the index by hand is not answered |
| SC12 | a rename, a move and a remove followed, the three tables emptied of what went; a move into or out of a folder kept out refused; a urn that names such a folder taking what is below it out of the index and back; an Atom that opened the store with another list writing by the store's list; a part of a transaction that is undone leaving nothing in the index |
| SC13 | the stores of formats 3, 4 and 5 (`fixtures/`) brought to the current format with their copies, its index built without what lies in `sessions`, and built anew for another list; opened without a list, the store's own; `store.unsupported` with the probe made to fail, no file made |
| SC1 | `src/server/shell.test.ts`: the page answered at `/`, `/waiting`, `/waiting/<id>`, `/atoms`, `/atoms/<id>`, `/sites`, `/sites/<id>`, `/activity`, `/activity/runs/<id>`, `/activity/triggers`, `/activity/triggers/<id>`, `/activity/processes`, `/vault`, `/vault/<name>`, and `/you` (with `shell-activity.test.ts` testing Activity navigation, deep links, and phone Home → `/you`, and `shell-vault.test.ts` testing `/vault` and `/vault/<name>`). `src/server/shell-addresses.test.ts`, in a Chrome with no window: an atom chosen and another below it write their addresses; back twice and forward twice show the way their addresses say; Home is a step, and back comes to the atom again; `/nowhere`, `/atoms/a/b`, `/files` and `/sites/x/y` show Home at `/`; `/you` shows You on a wide screen and on a phone; on a phone, the inspector asked of a folder, and an app opened on a document pressed in a list, keep its address: the browser's back and the shell's own way back each close them, and forward shows them again (the app opened anew); the stack's way back goes up without the history growing, taking the step back (the browser's back from there leaves the atom above), and forward comes down again; on a wide screen, an app opened on an atom keeps its address and is open again after a reload; the way back of a stack goes up; `shell-places.test.ts`: `/atoms` showing what is in My Atoms where that is all, and `/atoms/<one's directory>` written as `/atoms` in the same step, gone to and from a link; on a phone, an empty folder's About, in its More (MK3), a step that back closes; `shell-reading.test.ts`: where Atoms is a stack, the list inside a document, and the inspector from an app's band's ⓘ, steps at the atom's address that back closes, the list shown again by forward and a reload |
| SC2 | `src/server/shell-addresses.test.ts`: an atom four deep opened from its address drawn with each atom above it and in the inspector; an id that is nothing, an atom there that the one signed in may not get (`404` to them), and one they may get under one they may not, show Atoms' first level at `/atoms` with the same words; the words go with the next view; offline, a link says Atom cannot be reached and keeps its address. `src/server/shell-sites.test.ts`: unknown id, non-host atom id and a host the one signed in may not get all show `/sites` with the same words; offline keeps `/sites/<id>`, says Atom cannot be reached once, and Try again shows the host |
| SC3 | `src/server/shell-addresses.test.ts`: an address opened as the guest shows the way to sign in and keeps the address; signed in with the form, the view it says; signing out shows the way to sign in at `/`, and another who signs in next in the same tab is shown nothing of the way before: an atom of it they may not get, gone to without a reload, is not there to them. `src/server/shell-sites.test.ts`: `/sites/<id>` opened as the guest shows sign-in, keeps the address, and signing in shows that host; signing out from `/sites/<id>` forgets it for the next user in the same tab |
| SC4 | `src/server/shell-sites.test.ts`, in a Chrome with no window: an administrator sees all hosts under `gateway` ordered by name (even when created out of order), loaded a page at a time (107 hosts total, 100 on the first page and Load more for the rest, H15); a user who may not get `gateway` (`404`) sees that Atom serves no site to them with no error banner and Sites still on the side; a user who may get one host and only list another (W7, no doc) sees only the one they may get |
| SC5 | `src/server/shell-sites.test.ts`: an open host lists its addresses as a tree of inset bordered nested cards ordered by name (including a path container without `serves` holding a nested flow, and a Unicode segment), with what each says it serves (files, redirect, flow) in people's words (`UX6`: versions and ranges, default vs named flows, and redirects), what `GET /api/v1/gateway/served` answers now (live version, flow and access, or why nothing is served for unmatched version and withdrawn archive), and links to `http://<host>:<port><path>` opened in a new tab (`target="_blank"`, `noopener`), with no `<iframe>`; an empty host says it serves nothing yet |
| SC6 | `src/server/shell-find.test.ts`, in a Chrome with no window: opens via platform shortcut (⌘K on macOS, Ctrl+K elsewhere; wrong modifier, Shift+modifier and signed-out screen do not open it) from Home and Sites, the side bar's search button, a phone's top bar search button (on Home, Waiting, Atoms, Sites, Activity and You), and an app band's search button over an open app frame; dialog with `role="combobox"`, `aria-autocomplete="list"`, `aria-expanded="true"`, `role="listbox"`, `role="option"`, `aria-selected`, `aria-activedescendant`, and background shell marked `inert`; clicking inside does not close it; Esc, Cancel and clicking outside close the box and restore focus; arrow keys move through the list and Enter or click opens the chosen item |
| SC7 | `src/server/shell-find.test.ts`: places (omitting My Atoms when `directory` is null) and apps match substrings immediately before 120 ms with zero search requests; Clear button clears the input; rapid typing debounces at 120 ms to one `POST /api/v1/search` request; typing while a slow search is in flight aborts the earlier request; Turkish i folding (`işık` finds `Işık Ölçümleri`); atom results show kind icon and word (`Folder` for folders and singleton seed roots, `Document` for documents, never raw type), ancestor way starting at My Atoms (never user id), and another user's directory by user name; `more: true` shows the footer hint outside the listbox; Enter opens a place (`/sites`, My Atoms), an app (Home with the app focused, also on repeat selection while already on Home), or an atom (`/atoms/<id>`); offline shows a single failure banner with Try again that recovers online; nothing of a search is kept in browser storage (only the side bar's choice, `atom.side-bar`, UX21), the URL, or the input on reopen |

## Related

- `the-shell-and-its-apps.md`: the shell, its page and its files (SH1 to SH4)
- `the-gateway.md`: hosts, addresses, what they serve, `served` (GW6, GW10, GW13, GW14)
- `permissions.md`: what may be got, a subtree as a user (P2, P20)
- `the-store-and-its-upgrades.md`: formats and upgrades (ST5, ST6)
- `the-api.md`: how a request is asked (W10 to W12), the secret folders (W14)
- `the-live-updates.md`: live updates in the shell and stepping up on live removal/revocation (LV1 to LV10)
- `the-asks.md`: what waits for a person — server/API/watch (`AS1` to `AS10`) and Waiting view (`/waiting`, `/waiting/<id>`, `AS11` to `AS14`), built
- `the-activity.md`: Activity — runs, triggers, processes, cancellation, `watch: { activity: true }`, and Activity in the shell (`AC1` to `AC12`, built)
- `the-vault.md`: Vault under System (`/vault`, `/vault/<name>`) and registry version secret bindings (`VT9`, `VT11`, built)
