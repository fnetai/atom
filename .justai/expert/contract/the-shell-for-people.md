---
tags:
  - atom
  - contract
  - interface
  - shell
  - design
  - mobile
  - accessibility

summary: |
  The shell is made for people, on a phone first: rules UX1 to UX8 built, and UX9 to UX11
  designed, not built (Atoms opens at the person's own atoms, My Atoms first and Atom's own
  roots under System; a row says what a person reads; a folder is a list), built on Preact and its
  signals (UX5's keeping of what was typed across views is not yet checked in the browser). A
  phone shows one view at a time as a stack, with the places in a bar at the bottom; a wide
  screen shows a side bar and Atoms as columns. Text is readable without zooming (17 px on a
  phone, in rem so the browser's size setting scales it), everything one touches is at least
  44 by 44, it is seen by everyone (contrast, focus, names for readers of the screen, dark
  mode, less motion), it keeps what one was doing when a view changes, and it speaks in
  people's words. Built on Preact and its signals, bundled into the program, with a small
  design system of tokens and components. Checked in a browser with no window, at a phone's
  size and a desktop's.

queries:
  # Questions
  - "Is Atom's interface made for phones?"
  - "Can I use Atom on my phone?"
  - "How big is the text in the shell?"
  - "Does the shell have a dark mode?"
  - "Is the shell accessible?"
  - "What framework does the shell use?"
  - "Why Preact?"
  - "Why is Files called Atoms?"
  - "Does Atom use React?"
  - "Is the shell responsive?"
  - "The text in Atom is too small"
  - "Can I make the text bigger?"
  - "What are the shell's design rules?"
  - "Where are my atoms?"
  - "What is My Atoms?"
  - "Why do I see system folders in Atoms?"
  - "Why does a row show atom.folder?"
  - "Why is my folder named with an id?"
  # Words
  - "mobile first"
  - "touch target 44"
  - "Preact signals"
  - "design tokens"
  - "prefers-color-scheme"
  - "safe area"
---

# The shell, made for people

The shell is the face of a home cloud, used every day, and as often on a phone as on a
desk. What worries most in such a face is that it slides, step by step, into a design made
for the program rather than for the person: small text that needs a magnifier on a phone,
controls that need a mouse, ids and type names where a person looks for a word. These rules
hold every view of the shell, now and later, to people. They are designed here and are to be built as the shell moves to Preact, before the views of
`the-shell-screens.md` (its addresses, Sites and ⌘K) are.

```text
a phone (390 × 844)                    a wide screen (1280 × 800)
┌──────────────────────┐               ┌──────────┬─────────────────────────────────┐
│ ‹ Work          ⌘K   │               │ Atom     │ Atoms › Work › 2026        ⌘K   │
├──────────────────────┤               │          ├──────────┬──────────┬───────────┤
│ 📁 2026            › │               │ Home     │ Notes    │ 2026   › │ Quarterly │
│ 📄 Quarterly Report  │               │ Atoms    │ Projects›│          │ Report    │
│ 📄 Işık Ölçümleri    │               │ Sites    │          │          │ draft · 4 │
│                      │               │          │          │          │ [Open in] │
├──────────────────────┤               │ me       │          │          │           │
│  ⌂ Home  ◫ Atoms  ⊕  │               └──────────┴──────────┴──────────┴───────────┘
└──────────────────────┘
```

## What is decided, and why

| | Why |
| --- | --- |
| **Phone first.** | A view is drawn for the narrowest screen first, and given more room as the screen has it, never the other way: what is made for a desk and squeezed onto a phone is what needs a magnifier. |
| **Atoms, not Files.** | What the shell walks is atoms: a folder, a note, an app's record, a site, a run. "Files" makes one think of a file system, and of what an atom is not. |
| **Preact and its signals.** | A view drawn again whole loses what one typed, the focus and the place one had scrolled to, and its state is carried by hand. Preact draws what changed, with the way of writing that most people who make interfaces know (React's), in about eight and a half kilobytes compressed with its signals (three packages: `preact`, `@preact/signals` and `@preact/signals-core`, MIT, with no other dependency); its signals redraw only what reads a value that changed. It runs in the browser alone and is bundled into the program when Atom is built: the server still runs on Bun's own parts alone. A library of the shell is small, kept to few, and chosen with care. |
| **The browser's own motion.** | A change of view moves with the browser's View Transitions and CSS, which run off the page's work and need no library; one who asks for less motion gets none. |
| **A small design system.** | Colours, sizes, spaces and radii are tokens, kept in one place, with a light and a dark value; a button, a list, a bar, a sheet are components made once. A view is made of them, so that a rule here holds by being kept in one place. |

## The rules

| Rule | |
| --- | --- |
| UX1 | **The shell is laid out for a phone first.** Narrower than 700 CSS pixels, it shows one view at a time as a stack, with a way back at its top left and the places (Home, Atoms, Sites) in a bar at the bottom; Atoms shows one atom's children at a time, and the inspector as a view of its own; an app's frame fills the view under its band (SH17), which keeps the app's name, a way back and the search button (SC6). From 700 pixels a side bar holds the places; from 1,000, Atoms shows the way as columns with the inspector beside them, the column of the atom chosen in view however deep its way (an atom with nothing below it has no column of its own), and the way above them as crumbs, each a way to its atom, that keep their end in view. A top bar's title takes what it needs; a way back too long for what is left shows its chevron alone, and never runs under the title. Nothing scrolls sideways but the columns themselves. |
| UX2 | **Text is read without zooming.** Body text, the text of a row of a list, of a paragraph and of a field, is 17 px on a phone and at least 15 px wider; nothing a person reads, a caption or a label among it, is under 13 px. Sizes are in `rem`, so that the size a person set in the browser or the system scales all of it; the page never forbids zooming. |
| UX3 | **What one touches is large enough for a finger.** Every control, a row of a list among them, is at least 44 by 44 CSS pixels to touch, and the areas two controls are touched in do not overlap; a control is never only something to hover. |
| UX4 | **The shell is seen by everyone.** Text and its ground differ by WCAG AA's contrast at least (4.5 to 1; 3 to 1 for large text and the edges of controls), in the light and the dark alike; the dark is taken from `prefers-color-scheme`; motion is left out where `prefers-reduced-motion` says so; every control can be reached and used by the keyboard, with its focus shown, and has a name a reader of the screen says; the page keeps out of a phone's notch and its home bar (`viewport-fit=cover`, `env(safe-area-inset-*)`). The page's title names the view (and so does each step in the history's list); a view that replaces another, gone to by a person, takes the focus to its title, so that a reader of the screen says where they are; choosing in a column keeps the focus where it was chosen. Nothing out of sight takes the focus. |
| UX5 | **A view keeps what one was doing.** Going between views, and a change of what a view shows, keep what was typed, the focus and the place scrolled to, where the view is still there; where a view waits for an answer of the API that has not come within 100 milliseconds, it shows that it waits, under its top bar; a view is never a page gone blank. Back to a list shows it where it was scrolled. A view whose request cannot reach Atom says so in a sentence, once, with a way to try again, and waits on nothing. |
| UX6 | **The shell speaks people's words.** An id is never shown as the name of a thing that has a name, and a type's name is shown as a word where one is known (later, from a type's own label). Every failure the shell may meet (`failures.md`) has a sentence of the shell's that says what happened and what one can do; the failure's name is never all that is shown. |
| UX7 | **The shell is made of its design system.** A colour, a size, a space, a radius and a time of motion are tokens of the design system (`ui/tokens.css`), never a number in a view: no stylesheet or module of a view but the tokens' holds a colour (`#…`, `rgb(…)`, `hsl(…)`) or a length in pixels other than 0 and 1; a control is a component of it. |
| UX8 | **The rules are checked in a browser.** A browser with no window opens each view at 390 by 844 and at 1,280 by 800, in the light and the dark: no text a person reads is under the sizes of UX2, no control under UX3's or overlapping another, no colour pair of the tokens under UX4's contrast, nothing scrolls sideways, every control is reached by the Tab key with its focus shown and has a name, and each view is drawn as a picture, written by the run beside the repository (`shell-pictures/`, not kept in it); a size between, 820 by 1,180, shows UX1's side bar with Atoms as a stack. What was typed kept across views is UX5's, to be checked once a view keeps typed text. In CI the browser is there and the test runs; on a machine without one it says so and is skipped. UX7's numbers are checked by a test that reads the shell's files. |


## The rules of the person's own atoms (designed, not built)

From the design role's reading of the shell on 2026-12-14: the first screens were Atom's own
folders, named by ids and types. These rules are designed; UX1 to UX8 above are built.

| Rule | |
| --- | --- |
| UX9 | **Atoms opens at what is the person's own.** Atoms' first level (`/atoms`) is, in this order: "My Atoms", the person's own directory (`directory` of `GET /api/v1/me`, W15 as it is to be); then, as one group without a heading, the other roots the list of roots shows them (`GET /api/v1/roots`: what they may list, P10, P18) that are not roots of the seed, by their names; then, under the heading "System", the roots of the seed it shows them, found by their urns (`userdirs`, `system`, `gateway`, `registry`, `triggers`), whether or not the store marks them `system`; each group in the order the list of roots answers it. A root answered without its urn (listed, not got: W7) is in the middle group. A part with nothing in it is not drawn. Where the first level would hold My Atoms alone, `/atoms` shows what is in My Atoms, titled "My Atoms", with no way back, and the address of their directory is written as `/atoms`; where it would hold nothing, it says "You have no atoms here yet." The way to an atom in one's own directory starts at My Atoms: what is above the directory is neither drawn nor asked (SC2 and SC10 as they are to be), and the directory is called "My Atoms" wherever the shell shows it: a crumb, a column, a way back, the page's title, and the way of an atom a search found (SC7). A user's directory is an atom of type `atom.user.directory` directly under `user.directories`; another user's is called by its user's name, as `GET /api/v1/atoms/<the user's id>` answers it (which only who may get `users` can: an administrator); where that request answers no name, it is called "Removed user" by who may get `users` (to them the user is not there) and "Someone else" by anyone else: never by the id it is named with. An atom of that type anywhere else is no one's directory: its name is always a user's id (the type asks it), so it is called "Untitled folder", and the shell never calls it a person's or "My Atoms". |
| UX10 | **A row says what a person reads.** A row of Atoms shows the sign of the atom's kind, its name, and under it what a person reads of it: for a folder, nothing yet (the list's answer says no count, and a folder is not changed when what is in it changes); for any other atom, when it last changed, as people say it in the browser's language: the time for today, the word for yesterday (`Intl.RelativeTimeFormat` with `numeric: "auto"`), the day of the week within six days, the day and the month within this year, else the date with its year (`Intl.DateTimeFormat`); a time after the browser's clock, the date with its year. An atom listed but not got (W7: its id, its name and its type alone) has its sign and name and no second line. Never a type's name or an id. A folder is an atom of `atom.folder`, of `atom.user.directory`, of a type whose name ends in `.folder`, or a root of the seed: a list the shell keeps in one place, until a type says its own sign (UX6). A folder's row ends in a chevron; another's does not. The rows of one list are of one height: a row with no second line has its name centred in it. The inspector says the atom's kind first among its fields, "Folder" or "Document", with its type's name after it in the quieter colour, and when it changed as a row does; the type is no longer shown above the fields. |
| UX11 | **A folder is a list; a document is what it says.** Chosen, a folder shows what is in it, and, empty, says "This folder is empty." in its place, or, for My Atoms, "Nothing is in My Atoms yet. What you and your apps keep in Atom will be here."; an atom of another kind shows what is in it where there is something, and its inspector where there is nothing. On a phone the ⓘ of a folder or of an atom with atoms below it shows its inspector (SC1); on a wide screen, a folder has a column of its own, empty or not, and an atom of another kind with nothing below it has none: the inspector beside it is that atom. |

## What it is not

| | |
| --- | --- |
| Human names of system atoms | Later: a `label` of an atom, or of its type, shown in its place (UX6 says where). Until then, the system's roots are under "System", last, for who may list them (UX9). |
| A person's name apart from the one they sign in with | Later: a user's display name. UX9 calls a directory by its user's name, which is the name they sign in with. |
| Home's recent atoms, a picker of an app, how a view slides in, the source of an atom behind a disclosure, the side bar's foot as a way to one's account | The next part of the shell's design, from the same reading; not these rules. |
| Atoms shared with a person | An atom one may get under another's directory, which one may not get, is not there to them (SC2), and its link says it cannot be shown to them (not that it is not shared). Later, with the security role: its way drawn from the highest atom on it they may get, as My Atoms starts the way of one's own. |
| A folder's last change | A folder is not changed when what is in it changes (the kernel writes a parent only when it is itself changed or moved), so a folder's row says no time (UX10). |
| Rows in the order of a person's language | Names are listed in the store's order, by the name as written, by its code points (`Zebra` before `apple`, `İş` after `Tarifler`); collation is a question of the kernel (`open-questions.md`). |
| An atom of another kind that holds atoms | A host under `gateway`, an entry of the registry: a document's sign, opened as a list (UX11). Only in an administrator's System; a type's own sign will say it (UX6). |
| A kind other than a folder and a document | Later, from a type's own label and sign (UX6): an app, a person, a site. |
| A native app | The shell is a page, installable as one (a web manifest) when it comes. |
| Gestures beyond the browser's | A swipe back is the browser's own; the shell adds none of its own yet. |

## What other rules and documents say

| | What it says |
| --- | --- |
| `CLAUDE.md`, `README.md`, `how-is-atom-built.md` | the server runs on Bun's own parts and has no dependency; the shell bundles Preact and its signals, kept in `devDependencies` (the two named at exact versions, all three held by `bun.lock`) and taken into the program when it is built; running Atom from its code now needs `bun install` (the shell is built from them when Atom starts) |
| `the-shell-and-its-apps.md` | its decision row: the shell on Preact, not a JSX of Atom's own; Files named Atoms, there and in `where-is-atom-today.md`, `how-do-i-start-atom.md` and `README.md`, with the code |
| SH4 | what Home needs stays within 150 KiB with Preact in it |
| SC1 (`the-shell-screens.md`), when UX9 is built | "`/atoms` is Atoms' first level (UX9 in `the-shell-for-people.md`), or what is in My Atoms where that is all it holds; then `/atoms/<their directory>`, gone to or opened from a link, shows the same and is written as `/atoms`, in the same step of the history"; "its way from a root drawn" becomes "its way drawn from a root, or from My Atoms for an atom in one's own directory"; "on a phone the inspector of an atom that has atoms below it" becomes "on a phone the inspector of a folder, or of an atom that has atoms below it" |
| SC2, when UX9 is built | a link to what is not there "shows Atoms' first level"; "drawn with each atom above it, each asked of the API" becomes "drawn with each atom above it up to their own directory where it lies in it, each asked of the API"; and "An atom with one above it that the one who signed in may not get is not there to them, but for what is above their own directory, which is not asked (UX9)" |
| SC8, when UX9 is built | "`path` and `names` of an atom in the asker's own directory start at that directory: nothing above it is answered"; its `path`, "the ids from its root, as an atom has it", becomes "the ids from its root, or from the asker's directory for an atom in it" (`GET /api/v1/atoms/:id` keeps answering the whole `path`) |
| SC10, when UX9 is built | "an atom is answered only where the one who asks may get it and may get every atom above it, up to their own directory where it lies in it: what is above that is not asked, by the user nor by the token (a token's own atoms are its user's: a search token finds them without `system.get`, but in root's directory, `userdir/root`, which the seed marks `system`: the directory itself is asked as any atom is)"; `findAs` gains the asker's directory as a parameter (`Model`, the kernel and the oracle), given by the server, which finds it from the asker (by type, place and name, in the same reading as the search): no request names it. SC7 shows the way's first name as "My Atoms" |
| UX1, when UX11 is built | "an atom with nothing below it has no column of its own" becomes "an atom other than a folder with nothing below it has no column of its own: a folder has one, empty or not (UX11)" |
| W15 (`the-api.md`), when UX9 is built | "`GET /api/v1/me` answers, to a session, `directory`: the id of the atom of type `atom.user.directory` directly under `user.directories` named by the user's id, or null where there is none (the guest has none). It is not said to a token: an app's token is told nothing of the user's other atoms (SH18)." |
| SH3 | unchanged: a view styles by classes of the design system; a style Preact sets goes through the browser's CSSOM, which `style-src 'self'` lets, never as markup |

## How it is done

`src/shell/`: Preact (`preact`) and `@preact/signals` (with `@preact/signals-core`, which
`bun.lock` holds at its version), bundled by Bun with the shell (no server code imports them);
`ui/` the design system (tokens in `tokens.css`, `base.css`, components in `components.tsx`:
`Button`, `IconButton`, `TopBar`, `TabBar`, `SideBar`, `List`, `Row`, `Sheet`, `Field`,
`Waiting`, `Empty`, `Banner`, `Avatar` and icons, and `layout.ts`, the signals of the screen's width);
`state.ts` the signals of what the shell shows; the views on top, under `views/`.
`src/shell/tsconfig.json` and the root's set `jsx: react-jsx` and `jsxImportSource: preact`:
Bun's test runner reads the root's alone (a known issue of Bun 1.4.5), and the server has no
JSX for it to touch. The shell is built with Preact's production JSX (`jsx`, not `jsxDEV`):
run from its code, `SHELL_BUILD` says so with Bun's `jsx: { development: false }`; as one
program, `bun run build` gives the same with no option. The program is built with its
whitespace and syntax minified, not with `--production`, which would rename the server's
functions in its traces. Chrome is on GitHub's
Linux and macOS runners, so UX8's check runs in CI. As measured: the page, script and
stylesheet about 54 KB (the script 15 KB compressed), Preact and its signals about 8.5 KB of it.

## Where it is tested

| Rule | The test shows |
| --- | --- |
| UX1 | `src/server/shell-people.test.ts`: at 390 by 844 the places at the bottom and Atoms as a stack with the way back at its top left; at 820 by 1,180 a side bar and Atoms as a stack; at 1,280 by 800 a side bar and Atoms as columns. `shell-addresses.test.ts`: an atom six columns deep opened from a link has its column in view; a way longer than the bar keeps its last crumb in view and cuts the first; an atom chosen with nothing below it has no empty column; a crumb goes to its atom. Not in a test: an app's frame under its band on a phone (tried by hand); a long way back left as its chevron (tried by `atom-design-director`) |
| UX2 | there: no text a person reads under 13 px, and the text of rows, fields and what a view says when empty at 17 px on a phone and 15 px wider, on every view, in the light and the dark; `shell-design.test.ts`: every font size a token in rem, and no viewport that forbids zooming |
| UX3 | there: every control the browser draws at least 44 by 44, and no two that a finger reaches on one spot |
| UX4 | `src/server/shell-design.test.ts`: every pair of tokens text is set in at AA, the light and the dark, a banner's among them; the page set to cover the screen and the bars kept from the notch and home bar; `shell-people.test.ts`: every control reached by Tab, its focus shown, with a name; no time of motion where less is asked; `shell-addresses.test.ts`: the page's title names the atom shown; a crumb pressed takes the focus to the view's title; a row chosen in a column keeps it; a crumb cut out of sight takes none |
| UX5 | `src/server/shell-addresses.test.ts`: on a phone, a list of forty scrolled, an atom of it opened, and back, and its inspector asked over it, and back: the list where it was each time; offline, an atom's link says that Atom cannot be reached, once, keeps the address, and nothing is left waiting; back on line, its way to try again shows the view. Not yet in a test: what is typed kept (the views are Preact's, which keep it where a view stays); `Waiting` after 100 ms |
| UX6 | `shell-design.test.ts`: a sentence of the shell's for every failure of the contract, none only its name. Not in a test: no id shown where a thing has a name (the views show names; the shell has no label of a type yet) |
| UX7 | `shell-design.test.ts`: no colour and no length in pixels in a view's files or the components', only in `ui/tokens.css` |
| UX8 | `shell-people.test.ts`, in CI on Linux and macOS (the Chrome of the runner; it fails there without one), at three sizes, the light and the dark; the pictures written to `shell-pictures/`, not kept in the repository |

The views: signed out, Home, Atoms, an atom (the `system` folder: its children, and on a wide
screen its inspector), and on a phone, You.

## Where UX9 to UX11 are to be tested

`src/server/signin.test.ts` (W15): `directory` to a session, for a user made by the API and for
the root; null for the guest and where the directory was put away (A49) and a plain folder
made in its place; never to a token, an app's among them. The kernel's tests of `findAs`
(SC10): an atom in one's own directory found though `user.directories` may not be got; one
under another's directory, shared, not found. A new `src/server/shell-places.test.ts`, in a
Chrome with no window, with a clock set by the test, an administrator, a user who may list no
root, and a user with no directory:
- UX9: the administrator's first level, My Atoms, then a root made by a person, then System
  with the five roots of the seed though three are not marked `system`, in the order the list
  of roots answers them; a user with My Atoms and one root made by a person: the two, and no
  heading "System"; a root of the seed listed but not got (W7, no urn) in the middle group;
  `/atoms/<their directory>` written as `/atoms` where My Atoms is all, from a link and gone to,
  the history's length the same; the user's `/atoms`
  showing what is in My Atoms, titled so, with no way back; the user with none told "You have
  no atoms here yet."; the way into one's own directory starting at My Atoms in the crumbs,
  the stack's way back, the page's title and a search's way; under System, another's
  directory called by its user's name, a removed user's "Removed user", and an
  `atom.user.directory` made elsewhere called "Untitled folder"; a user who may list
  `user.directories` (a grant with `system.list` there) and may not get `users`, seeing a removed
  user's directory called "Someone else"; no row, crumb or title holding the id of a user;
- UX10: with the test's clock (Bun's `setSystemTime`, which the kernel's `new Date()` reads)
  set before each write and the browser's set to the same time before the page loads (a script
  the page runs first), at 10:00 of a day: atoms changed at 08:00 that day, at 23:00 the day before
  (less than 24 hours before: "yesterday" by the calendar, not by the hours) and at 04:00 the
  day before, four days before, seven days before in the same year, in
  the year before, and the day after; each said as UX10 says; a folder's row with no time and
  a chevron, a document's with a time and none, the two of one height; a row of an atom listed
  but not got with its name and sign and no second line; no type's name on a row; the
  inspector's Kind, Folder or Document, the type's name after it, its time said as a row's,
  and no type above the fields;
- UX11: an empty folder saying so on a phone and in a column, My Atoms empty saying its own
  words, a document with nothing below it shown by its inspector with no column, an atom of
  another kind with atoms below it (a host under `gateway`) shown by its list, and on a phone
  the ⓘ of an empty folder showing its inspector as a step of the history.

`shell-people.test.ts` draws Atoms' first level and My Atoms at its three sizes, and
`atom-design-director` reads the pictures with Turkish and long names.

## How it was first planned to be tested

`src/server/shell-people.test.ts` with a browser with no window (Chrome over its debugging
protocol, as the shell was tried before), UX1 to UX5 and UX8: in CI it must run, and fails
where no Chrome is found; elsewhere it says so and is skipped. With no browser: the tokens'
contrast (UX4), the numbers in the views' files (UX7), and a sentence for every failure the
shell may meet (UX6).

## Related

- `the-shell-and-its-apps.md`: the shell, its page and its files
- `the-shell-screens.md`: its addresses, Sites and ⌘K
