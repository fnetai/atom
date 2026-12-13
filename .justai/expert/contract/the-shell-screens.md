---
tags:
  - atom
  - contract
  - interface
  - shell
  - search

summary: |
  The second part of step 7's shell, designed, not built: the shell's addresses (a view
  has an address, so that back, forward, a reload and a link show it again), Sites (the
  hosts and addresses Atom serves, and what each serves now), and ⌘K (one box that finds a
  place, an app or an atom by its name). Finding an atom by its name is new to the API and
  the kernel: `GET /api/v1/search` and `findAs`, over an index of names the store keeps,
  and it shows only what the one who asks may see, answering for what is hidden exactly as
  for what is not there. What waits for a person is designed with the Flownet CLI and is
  not here yet. Rules SC1 to SC12.

queries:
  # Questions
  - "How do I search in Atom?"
  - "What is ⌘K in Atom?"
  - "How do I find an atom by its name?"
  - "Does search show atoms I may not see?"
  - "What are the shell's addresses?"
  - "Can I link to a folder in the shell?"
  - "Where do I see the sites Atom serves?"
  - "What is the Sites view?"
  # Words
  - "GET /api/v1/search"
  - "findAs"
  - "command palette"
  - "FTS5 trigram"
  - "/files/<id>"
---

# The shell's screens

The first part of step 7 built the shell: signing in, Home, Files and the inspector, and
apps that open atoms (`the-shell-and-its-apps.md`). This part draws the shell whole, as
far as Atom has what it shows:

- **Addresses.** Every view of the shell has an address at Atom's origin. Back and forward
  go between views, a reload shows the same view, and an address sent to someone shows
  them that view (as far as they may see it).
- **Sites.** The hosts Atom answers as a gateway, the addresses under each, what each
  serves now and why, and a way to open it.
- **⌘K.** One box, from anywhere in the shell, that finds a place, an app, or an atom by
  its name, and goes there.

What waits for a person (an approval, a form a run asks someone to fill) is the third
view the shell is missing. Atom does not know today that a run waits for a person: a run
waits for a message that whoever holds its key may send (RN6, RN7). It is to be designed
with the Flownet CLI, whose durable `wait:` step makes such runs, and is not in this part.
Live updates (the shell kept up to date by the record of changes) and Activity are the
parts after.

```text
https://atom.example.com/                     Home
https://atom.example.com/files                Files, at the roots
https://atom.example.com/files/<atom id>      Files, that atom chosen, its way drawn as columns
https://atom.example.com/sites                Sites
https://atom.example.com/sites/<host id>      Sites, that host open

⌘K  "quart"  →  Places   Files, Sites
               Apps     —
               Atoms    Quarterly report        atom.file    Files › Work › 2026
                        Quarter plans           atom.folder  Files › Work
```

## What is decided, and why

| | Why |
| --- | --- |
| **A view is an address.** | A home cloud is used as a place is: one goes back, keeps a tab, sends a link to the folder. The shell already answers every path with its page (SH1); now it reads the path. An address says only ids, never names: a link says nothing of what it leads to to whoever reads it, and a renamed atom keeps its links. |
| **Search is by name, and over what one may see.** | What a person looks for first is a thing they know the name of. Names are short, so an index of them is small and quick; what atoms hold is not searched in this part (that is larger, and wants to know types). A search answers only atoms the one who asks may see as Files shows them: the atom and every atom above it may be got, and none lies in a secret folder. What is hidden is answered exactly as what is not there: no count, no `more` that says that something was left out for being hidden. |
| **The store keeps the index, in the same transaction as the names.** | An index the server kept beside the store would be wrong after a crash, and on another Atom of the same store. SQLite's full-text index, FTS5, with its trigram tokenizer, finds a name that holds any three characters in it; it is in the SQLite that Bun brings on Linux and in macOS's own. The PostgreSQL store (ST9) would use `pg_trgm` the same way. |
| **What a search costs is bounded.** | One search reads at most so many names from the index and asks permission of at most so many atoms, whatever the store holds and however many of them the one who asks may not see. A search that stopped there says so, as P20's subtree does, by being shorter, and the box says that a longer name finds better. |
| **⌘K is the shell's, and keeps nothing.** | It finds places and apps by what the shell already has, and atoms by search. It keeps no history of what was looked for: what one typed is no one's to keep. |
| **Sites shows what the gateway would do, not a copy of it.** | What an address serves now is asked of Atom (`served`, GW11), not worked out in the browser: the view and the gateway cannot disagree. |

## The rules

### Addresses

| Rule | |
| --- | --- |
| SC1 | **The shell's address says what it shows.** `/` is Home; `/files` is Files at the roots; `/files/<id>` is Files with that atom chosen, its way from a root drawn as columns and the atom in the inspector; `/sites` is Sites; `/sites/<id>` is Sites with that host open. An address says ids, never names. Going to another view writes its address into the browser's history; back and forward show the view their address says. A path that is none of these shows Home, and its address becomes `/`. |
| SC2 | **What an address shows is asked anew.** Reloaded or opened from a link, a view asks the API for what it shows. An atom of `/files/<id>` that the one who signed in may not see, or that is not there, shows Files at the roots, saying that what the link led to is not there: the same words for both. One that is there is drawn with each atom above it, asked one by one from the root, as Files is drawn. |
| SC3 | **Signing in keeps the address.** Who opens an address and is asked to sign in sees, once signed in, the view the address says. Signing out shows the way to sign in at `/`, and nothing of the view before is kept (as the shell forgets who signed out). |

### Sites

| Rule | |
| --- | --- |
| SC4 | **Sites lists the hosts that one may see.** Sites lists the hosts under `gateway` that the one who signed in may get, by their names, a page at a time (H15); an administrator sees all. Where they may see none, the view says that Atom serves no site to them, and Sites is still a place on the side. |
| SC5 | **A host shows its addresses, and what each serves now.** An open host lists its addresses as a tree, by their names, each with what it says it serves (a version's files, a flow, or a redirect: GW4, F3) and what `GET /api/v1/gateway/served?at=<host>/<path>` answers for it now (GW11): the version it serves, or why none. The way to open the site is a link to `https://<host>/<path>` (or the scheme and port Atom listens with), opened in another tab; the shell never frames a site. |

### ⌘K

| Rule | |
| --- | --- |
| SC6 | **⌘K opens one box, from anywhere in the shell.** ⌘K on macOS, Ctrl+K elsewhere, and the search button on the side and on an app's band, open the box over the view; Esc, or a click outside, closes it, and gives the focus back to where it was. Inside an app's frame the keys are the frame's (the browser gives them to it): the band's button opens the box there. The box is a dialog with a list the arrow keys move through and Enter opens, read aloud as one (`role="combobox"`, `role="listbox"`). |
| SC7 | **The box finds places, apps and atoms.** As one types: the places (Home, Files, Sites) and the apps whose names hold what was typed, at once, from what the shell has; and the atoms that `GET /api/v1/search` finds, once typing has rested for 120 ms, with one search at most on its way: one begun before is stopped. Each atom shows its name, its type, and the names of the atoms above it. Enter on a place shows it; on an app, Home with the app; on an atom, `/files/<id>`. What was typed and what was found are kept nowhere, also not in the browser. |

### Search

| Rule | |
| --- | --- |
| SC8 | **`GET /api/v1/search` finds atoms by their names.** `?q=<text>&limit=<n>`: `q` is 1 to 100 characters once spaces at its ends are taken off, `limit` 1 to 50 (20 when it is not said); anything else is `400 input.invalid`. It answers `{ atoms: [{ id, name, type, path, names }], more }`: each atom with its `path` (the ids from its root, as an atom has it) and `names` (the names of the atoms on that path, in that order), at most `limit` of them, and `more` true where there were more to give. Asked as any request of the API (W10 to W12): by a session, or a token that names `atom.get`; a token's atoms bound it (A33). |
| SC9 | **A name is found by what it holds, whatever its case.** Where `q` has three characters or more, an atom is found whose name holds `q`, letters compared without their case (as Unicode folds them); where it has one or two, one whose name begins with `q`, or holds a word that does (a word begins after a space, `.`, `_` or `-`). Best first: a name that is `q`, then one that begins with it, then one with a word that does, then the rest; among them, the shorter name, then the one changed last, then by id. |
| SC10 | **A search shows only what Files would show, and hides alike.** An atom is answered only where the one who asks may get it (`atom.get`, P2) and may get every atom above it, and it lies in no secret folder (W14) and in no folder of Atom's own that Files does not show. An atom that is hidden is left out as one that is not there: it changes neither what is answered nor `more`, nor the time it takes beyond what reading it costs (SC11). |
| SC11 | **What a search costs is bounded.** One search reads at most 1,000 names from the index and asks permission of at most 1,000 atoms; where it stops there, it answers what it found by then, best first, and `more` is false: it cannot tell. It writes nothing. |

### The kernel and the store

| Rule | |
| --- | --- |
| SC12 | **The store keeps an index of names, in the transaction that writes them.** The kernel's `findAs(user_id, permission, text, limit)` answers SC9 to SC11 over an index of every atom's name that the store keeps in the transaction that makes, renames, moves or removes it (FTS5 with the `trigram` tokenizer in SQLite). It is format 4 of the store: a store of format 3 is brought to it at start with its copy kept (ST5, ST6), the index built from the names it holds. A store whose SQLite has no FTS5 does not start, saying so: `store.unsupported`, a failure of starting as `store.too_new` is (`failures.md`). |

## What it is not

| | |
| --- | --- |
| Searching what atoms hold | Their docs: larger, and wanting to know which fields of which type are text. Later, as its own part. |
| What waits for a person | Its own part, agreed in direction with the Flownet CLI on 2026-12-13: a wait may say `ask` (whom, by a role an administrator maps to users or groups where a version is let run; what, as plain text; a form, in the restricted schema MCP elicitation uses, which the CLI's `prompt:` and `form:` already ask through a terminal, an MCP client or an A2A agent; the atom it is about); `GET /api/v1/me/asks` lists what is asked of a person, and they answer in a session without the key, the data checked against the form in the transaction that takes it (`422` where it does not fit), the leg told who answered. Not designed as rules yet: the CLI's durable `wait:` comes first. |
| Making or changing a site in Sites | Sites shows; a host and an address are made as atoms are (W1), and in the inspector. Forms for them come with the forms of types. |
| Recent atoms, favourites | They are what a person keeps of their own: when they come, they are atoms in the user's folder, not the browser's storage. |
| Live updates, Activity | The parts after. |

## How it is to be done

`src/shell/`: a router (`router.ts`: the address to the view, and back) that `main.tsx`
asks, a view `views/sites.tsx`, and the box `views/find.tsx`, each with its stylesheet.
`src/server/search/` (`routes.ts`, `find.ts`) for the request. `src/kernel/`: `findAs`,
the index and the upgrade to format 4, read by the kernel role before anything is built on
it; `contract/model.ts` gains `findAs`. Measured as the kernel is
(`how-is-the-kernel-made.md`): a search on a million atoms, of which the one who asks may
see one in ten.

## Where it is to be tested

`src/server/search.test.ts` (SC8 to SC11, with a user who may see some of a store and not
the rest), the kernel's tests for `findAs` and the upgrade (SC12, ST5), `src/server/shell.test.ts`
for the addresses the page answers (SC1), and the shell in a browser with no window (SC1
to SC7), as the first part was tried.

## Related

- `the-shell-and-its-apps.md`: the shell, its page and its files (SH1 to SH4)
- `the-gateway.md`: hosts, addresses, `served` (GW4, GW11)
- `permissions.md`: what may be got, a subtree as a user (P2, P20)
- `the-store-and-its-upgrades.md`: formats and upgrades (ST5, ST6)
- `the-api.md`: how a request is asked (W10 to W12), the secret folders (W14)
