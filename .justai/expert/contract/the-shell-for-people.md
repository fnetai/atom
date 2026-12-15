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
  The shell is made for people, on a phone first. Built: rules UX1 to UX22 (Atoms opens at
  the person's own atoms, My Atoms first and Atom's own roots under System; a row says what a
  person reads; a folder is a list; Home's "In My Atoms" and Apps; designed empty views; one
  Section; a designed dark; where Atoms is a stack a document opened at itself, in its app or at
  its inspector with "Inside" a step away; the time in full; the source asked for and the other
  apps in a sheet; going down and up a stack seen as a slide; Waiting's list, forms, and Home
  section in `the-asks.md`); and UX20 to UX22, the frame on a wide screen (it fits the window,
  each pane scrolls on its own, the side bar and top bar stay; the side bar becomes a rail; the
  crumbs from the leading edge). A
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
  - "What does Home show?"
  - "How do I see an atom's source?"
  - "Why is my document opened as a list?"
  - "Why is my avatar white in dark mode?"
  - "Why is an app's icon a blank square?"
  - "How do I open an atom in another app?"
  - "Why does the view not slide?"
  - "view transitions"
  - "How do I hide the side bar?"
  - "Why does the side bar scroll away?"
  - "Does each column scroll on its own?"
  - "collapse the sidebar"
  - "rail"
  - "breadcrumbs left aligned"
  - "empty state"
  - "Why does a document open in its app on my phone?"
  - "How do I see an atom's JSON?"
  - "Where did the Source tab go?"
  - "What does Inside mean?"
  - "How do I see what is inside a document?"
  - "How do I see an atom's details when it is open in an app?"
  - "When was this changed?"
  - "Why is updated_by shown as Updated by?"
  - "Why is my side bar collapsed?"
  - "How do I show the side bar again?"
  - "Why does the page not scroll on a wide screen?"
  - "Page Down does not scroll"
  - "Why are there no columns on my tablet?"
  # Words
  - "sidebar collapse"
  - "pane scroll"
  - "Hide side bar"
  - "Ctrl+Cmd+S"
  - "⌃⌘S"
  - "atom.side-bar"
  - "panes.ts"
  - "Pane"
  - "Hint"
  - "Crumbs"
  - "--rail-width"
  - "100dvh"
  - "scrollbar-gutter"
  - "overscroll-behavior"
  - "shell-frame.test.ts"
  - "mobile first"
  - "touch target 44"
  - "Preact signals"
  - "design tokens"
  - "prefers-color-scheme"
  - "safe area"
  - "Show source"
  - "Open with"
  - "24-hour clock"
  - "Today at"
  - "startViewTransition"
  - "data-move"
  - "motion.ts"
  - "saidWhenFully"
  - "--push"
---

# The shell, made for people

The shell is the face of a home cloud, used every day, and as often on a phone as on a
desk. What worries most in such a face is that it slides, step by step, into a design made
for the program rather than for the person: small text that needs a magnifier on a phone,
controls that need a mouse, ids and type names where a person looks for a word. These rules
hold every view of the shell, now and later, to people. UX1 to UX22 are built, on Preact, with
the shell's addresses, Sites and ⌘K (`the-shell-screens.md`); UX12 to UX19 come from the design
role's readings of the shell on 2026-12-14 and 15 (#67, #70, #74), and UX20 to UX22 from a look at
a running Atom on 2026-12-15.

```text
a phone (390 × 844)                    a wide screen (1280 × 800)
┌──────────────────────┐               ┌──────────┬─────────────────────────────────┐
│ ‹ Work          🔍   │               │ Atom     │ Atoms › Work › 2026             │
├──────────────────────┤               │ Search⌘K ├──────────┬──────────┬───────────┤
│ 📁 2026            › │               │ Home     │ Notes    │ 2026   › │ Quarterly │
│ 📄 Quarterly Report  │               │ Waiting  │ Projects›│          │ Report    │
│ 📄 Işık Ölçümleri    │               │ Atoms    │          │          │ draft · 4 │
│                      │               │ Sites    │          │          │ [Open in] │
├──────────────────────┤               │ me       │          │          │           │
│ ⌂  ◷  ◫  ⊕  ○        │               └──────────┴──────────┴──────────┴───────────┘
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
| UX1 | **The shell is laid out for a phone first.** Narrower than 700 CSS pixels, it shows one view at a time as a stack, with a way back at its top left and the places (Home, Waiting, Atoms, Sites, You) in a bar at the bottom; Atoms shows one atom's children at a time, and the inspector as a view of its own; an app's frame fills the view under its band (SH17), which keeps the app's name, a way back and the search button (SC6). From 700 pixels wide, in a window at least 500 tall or with a fine pointer (a phone on its side keeps the tab bar), a side bar holds the places (Home, Waiting, Atoms, Sites), whole or a rail (UX21); where Atoms' pane, not the window, is 62.5 rem wide or more (the window less the side bar or the rail, `columns` in `ui/layout.ts`, so that the room a rail gives is used), Atoms shows the way as columns with the inspector beside them, what the columns do not fill the ground (`--ground`) with no line after the last column, and the inspector at the trailing edge however short the way, the column of the atom chosen in view however deep its way (an atom other than a folder with nothing below it has no column of its own: a folder has one, empty or not, UX11), and the way above them as crumbs from the leading edge (UX22), each a way to its atom, that keep their end in view, while Waiting shows a master-detail split by the same width (AS12 in `the-asks.md`). A top bar's title takes what it needs; a way back too long for what is left shows its chevron alone, and never runs under the title. Nothing scrolls sideways but the columns themselves. |
| UX2 | **Text is read without zooming.** Body text, the text of a row of a list, of a paragraph and of a field, is 17 px on a phone and at least 15 px wider; nothing a person reads, a caption or a label among it, is under 13 px. Sizes are in `rem`, so that the size a person set in the browser or the system scales all of it; the page never forbids zooming. |
| UX3 | **What one touches is large enough for a finger.** Every control, a row of a list among them, is at least 44 by 44 CSS pixels to touch, and the areas two controls are touched in do not overlap; a control is never only something to hover. |
| UX4 | **The shell is seen by everyone.** Text and its ground differ by WCAG AA's contrast at least (4.5 to 1; 3 to 1 for large text and the edges of controls), in the light and the dark alike; the dark is taken from `prefers-color-scheme`; motion is left out where `prefers-reduced-motion` says so; every control can be reached and used by the keyboard, with its focus shown, and has a name a reader of the screen says; the page keeps out of a phone's notch and its home bar (`viewport-fit=cover`, `env(safe-area-inset-*)`). The page's title names the view (and so does each step in the history's list); a view that replaces another, gone to by a person, takes the focus to its title, so that a reader of the screen says where they are, and on a wide screen the keys that scroll then scroll its main pane (UX20); choosing in a column keeps the focus where it was chosen. Nothing out of sight takes the focus. A control a view hides (the field of a second step, until one is asked) is neither drawn nor reached. |
| UX5 | **A view keeps what one was doing.** Going between views, and a change of what a view shows, keep what was typed, the focus and the place scrolled to, where the view is still there; where a view waits for an answer of the API that has not come within 100 milliseconds, it shows that it waits, under its top bar; a view is never a page gone blank. Passive live refreshes (`X-Atom-Passive: 1`, LV6 in `the-live-updates.md`) update in place without showing `Waiting` over an already-drawn view, and brief background disconnects stay silent up to 30 seconds (LV8). Back to a list shows it where it was scrolled: on a wide screen what is kept is where each pane was scrolled (UX20), a row brought into view in its pane, not the page's. A view whose request cannot reach Atom says so in a sentence, once, with a way to try again, and waits on nothing. Until Atom has said who is signed in, the shell draws neither the way to sign in nor a view: the page's ground, and after 100 milliseconds that it waits; where Atom cannot be reached to say it, the shell says so, with a way to try again, and forgets no one. |
| UX6 | **The shell speaks people's words.** An id is never shown as the name of a thing that has a name, and a type's name is shown as a word where one is known (later, from a type's own label). An app is called by its name written as words until it says a label (`budget-planner` "Budget planner"), the same everywhere it is named, and its name under a tile is one line, never broken at a hyphen. Every failure the shell may meet (`failures.md`) has a sentence of the shell's that says what happened and what one can do; the failure's name is never all that is shown. |
| UX7 | **The shell is made of its design system.** A colour, a size, a space, a radius and a time of motion are tokens of the design system (`ui/tokens.css`), never a number in a view: no stylesheet or module of a view but the tokens' holds a colour (`#…`, `rgb(…)`, `hsl(…)`) or a length in pixels other than 0 and 1; a control is a component of it. |
| UX8 | **The rules are checked in a browser.** A browser with no window opens each view at 390 by 844 and at 1,280 by 800, in the light and the dark: no text a person reads is under the sizes of UX2, no control under UX3's or overlapping another, no colour pair of the tokens under UX4's contrast, nothing scrolls sideways, every control is reached by the Tab key with its focus shown and has a name, and each view is drawn as a picture, written by the run beside the repository (`shell-pictures/`, not kept in it); a size between, 820 by 1,180, shows UX1's side bar with Atoms as a stack. Keeping typed text across views (UX5) is checked in `shell-asks.test.ts` (AS13). In CI the browser is there and the test runs; on a machine without one it says so and is skipped. UX7's numbers are checked by a test that reads the shell's files. |
| UX9 | **Atoms opens at what is the person's own.** Atoms' first level (`/atoms`) is, in this order: "My Atoms", the person's own directory (`directory` of `GET /api/v1/me`, W15); then, as one group without a heading, the other roots the list of roots shows them (`GET /api/v1/roots`: what they may list, P10, P18) that are not roots of the seed, by their names; then, under the heading "System", the roots of the seed it shows them, found by their urns (`userdirs`, `system`, `gateway`, `registry`, `triggers`), whether or not the store marks them `system`; each group in the order the list of roots answers it. A root answered without its urn (listed, not got: W7) is in the middle group. A part with nothing in it is not drawn. Where the first level would hold My Atoms alone, `/atoms` shows what is in My Atoms, titled "My Atoms", with no way back, and the address of their directory is written as `/atoms`; where it would hold nothing, it shows UX15's empty view, "No atoms yet", and "Atoms you keep, and atoms shared with you, will be here." The way to an atom in one's own directory starts at My Atoms: what is above the directory is neither drawn nor asked (SC2, SC10), and the directory is called "My Atoms" wherever the shell shows it: a crumb, a column, a way back, the page's title, and the way of an atom a search found (SC7). A user's directory is an atom of type `atom.user.directory` directly under `user.directories`; another user's is called by its user's name, as `GET /api/v1/atoms/<the user's id>` answers it (which only who may get `users` can: an administrator); where that request answers no name, it is called "Removed user" by who may get `users` (to them the user is not there) and "Someone else" by anyone else: never by the id it is named with. An atom of that type anywhere else is no one's directory: its name is always a user's id (the type asks it), so it is called "Untitled folder", and the shell never calls it a person's or "My Atoms". |
| UX10 | **A row says what a person reads.** A row of Atoms shows the sign of the atom's kind, its name, and under it what a person reads of it: for a folder, nothing yet (the list's answer says no count, and a folder is not changed when what is in it changes); for any other atom, when it last changed, as people say it in the shell's language, English, with the conventions of the browser's region (its clock, the order of day and month): the time for today, the word for yesterday (`Intl.RelativeTimeFormat` with `numeric: "auto"`), the day of the week within six days, the day and the month within this year, else the date with its year (`Intl.DateTimeFormat`); a time after the browser's clock, the date with its year. An atom listed but not got (W7: its id, its name and its type alone) has its sign and name and no second line. Never a type's name or an id. A folder is an atom of `atom.folder`, of `atom.user.directory`, of a type whose name ends in `.folder`, or a root of the seed: a list the shell keeps in one place, until a type says its own sign (UX6). A folder's row ends in a chevron; another's does not. The rows of one list are of one height: a row with no second line has its name centred in it. The inspector says the atom's kind first among its fields, "Folder" or "Document", and when it changed, in full (UX14), for an atom other than a folder (a folder's inspector says no time); its type's name is the last of its fields, "Type", in the quieter colour, and is no longer shown above them. A field holding a list of plain values shows them one after another; one holding more says its size ("3 fields", "2 items"), its source saying it whole (UX17); "No other fields." is never said. |
| UX11 | **A folder is a list; a document is what it says.** Chosen, a folder shows what is in it, and, empty, says so in its place (UX15: where it is a whole view, "This folder is empty", or for My Atoms "My Atoms is empty" and "What you and your apps keep in Atom will be here."; in a column, one line); where Atoms is in columns, an atom of another kind shows what is in it where there is something, and its inspector where there is nothing; where Atoms is a stack, UX13 says what a document shows. Where Atoms is a stack a folder's More (MK3 in `the-shell-changes-atoms.md`) holds About, which shows its inspector (SC1), and where New folder is not offered there the ⓘ shows it; on a wide screen, a folder has a column of its own, empty or not, and an atom of another kind with nothing below it has none: the inspector beside it is that atom. |
| UX12 | **Home holds what a person comes back for.** Home's title is the name one signs in with up to any `@`, then "’s Atom", drawn large as the view's `h1`, which takes the focus as UX4 says; on a wide screen no top bar is drawn above it, and on a phone the top bar holds only the search, with no edge and the ground's colour, until the large title has scrolled under it, when it says the title. Until what Home shows has come (including `/api/v1/me/asks?limit=50`, AS11), it shows one waiting (UX5). When at least one ask waits for the person, a conditional `"Waiting for you"` section appears first, above `"In My Atoms"` (AS11 in `the-asks.md`, up to three rows with `"See all"` to `/waiting`). Under it, "In My Atoms": up to six atoms of one's own directory that one may get, among the first page its list answers (H15): those that are not folders first, changed last (by when they changed, then by name in the store's order, H15), then folders in the store's order where fewer than six are not; each a row as UX10 draws it, in an inset group (`--pane`, `--radius`) as the inspector's fields are; a row pressed goes where Atoms opens it (`/atoms/<id>`, a step of the history); where My Atoms holds more than Home shows, the heading's action "See all" goes to one's own directory (`/atoms/<its id>`, written `/atoms` where My Atoms is all, SC1). With no directory the part is not drawn; where the directory holds nothing it says "Nothing is in My Atoms yet." in a line. It is not "Recent": what one changed last anywhere below one's directory waits for a list by change the API does not have. Then "Apps", as SH7 lists them; an app whose `icon` is null, or whose icon does not load, shows the first letter of its name (its first grapheme, in capitals as the shell's language gives it) in `--on-tile` on a tile of `--tile`, a pair held to UX4's contrast in the light and the dark, never a blank square; an app pressed opens a `Sheet` titled with its name that says what to do next ("Choose an atom in Atoms, then Open in Notes."), with "Go to My Atoms" ("Go to Atoms" where one has no directory) and Cancel, one under the other on a phone and side by side wider, never Atoms with nothing said. Where no app is listed, Apps says "No apps yet. Apps your administrator adds will be here." |
| UX13 | **Where Atoms is a stack, a document is opened at itself.** Where Atoms' pane is narrower than 62.5 em (UX1), an atom other than a folder that an app opens, pressed in a list, opens in that app (SH12, the first in its order, with the consent SH13 asks; gone to by a link or an address, it is shown at its inspector), and the band around the frame (SH17) has an ⓘ, "About <name>", that shows its inspector as a step of the history; one that no app opens opens at its inspector, whether or not atoms lie below it. In the inspector, where atoms lie below it, a row "Inside", after Kind and Changed in the inspector's first group, is drawn where the first page of its list holds an atom or says there are more, and says how many: "1 item", "3 items" where the page ends the list; "3 or more" where it says there are more (a page may be short and not the end, P11); no count where it holds none and says there are more and ends in a chevron; pressed, it opens that list as a step of the history at the atom's address, which back closes and forward and a reload show again (SC1). There, the inspector's heading is not drawn where the top bar shows the atom's name whole; where the top bar cuts it, the heading is drawn (and it is kept for readers of the screen either way). Where Atoms is in columns, a document with atoms below it keeps its column beside its inspector, and the inspector's heading is drawn (UX11). A document pressed in a list answers at once: its row is marked at the press and, where the app that opens it is not known within 100 ms, shows that it waits (UX5); where the view the press was made in is left before the apps answer, the press is done with. An atom listed and not got (W7) is shown at its inspector, no app asked. Where the app could not open it, it is shown at its inspector, saying why (UX6). The band's way back is named for the view it goes back to, the list it was pressed in or the atom, whether or not a consent was asked on the way. A way back that would say the top bar's title again says "Back", and is read as where it goes. |
| UX14 | **The inspector says the time in full.** Where a row says when an atom changed in short (UX10), its inspector says it with its time, in the shell's language with the conventions of the browser's region: "Today at 21:20" and "Yesterday at 23:20" (by the calendar, not by 24 hours), a time later today than the browser's clock said as the future is, within six days the day of the week and the time ("Friday at 23:20"), else the date with its year and the time ("11 December 2026 at 23:20"; in the United States "December 11, 2026 at 11:20 PM"); a time after the browser's clock, the date with its year and the time. A value that does not fit beside its name on one line goes under its name, not into a second line at the right. |
| UX15 | **A view with nothing in it is designed.** Where a whole view holds nothing (My Atoms, a folder where Atoms is a stack, Atoms' first level, Sites with no site, Waiting with no waiting asks), it shows in the middle of the view the sign of what is empty at `--icon-large`, a title, and under it in the quieter colour what is there when something is: My Atoms, "My Atoms is empty" and "What you and your apps keep in Atom will be here."; a folder, "This folder is empty" and no sentence; Atoms' first level, "No atoms yet" and "Atoms you keep, and atoms shared with you, will be here."; Sites, "No sites" and "Atom serves no site to you."; Waiting, `sign="waiting"`, "Nothing is waiting for you" and "Approvals and forms from flows will appear here." (AS12). Where Atoms is in columns, an empty folder's column says "This folder is empty." in one line at its top (My Atoms' says "Nothing is in My Atoms yet."), and only My Atoms shown alone and empty is drawn across the columns. A part of a view that holds nothing (Home's Apps, "In My Atoms") says so in a line. Under the sentence, once atoms can be made in the shell, comes the button to make one. A folder's empty view offers "New folder" where one may be made there (MK3 in `the-shell-changes-atoms.md`). |
| UX16 | **One heading for a group of rows.** A group of rows under a heading (Atoms' "System", Home's "Waiting for you", "In My Atoms" and "Apps", Waiting's "About", ⌘K's Places, Apps and Atoms) is the design system's `Section`: its heading in sentence case, at `--text-small`, weight 600, in `--soft`, with no letter spacing, beginning where the content under it begins in every view, an action at its end where it has one, and the label of its list for a reader of the screen (`aria-labelledby`); no view keeps a style of its own for the heading of a group (`.list-heading`, `.section-title` and ⌘K's `.find-group-label` go). Inside ⌘K's one listbox a `Section` is a group of options (`role="group"`) labelled by its heading, as SC6 asks, never a second list. A view's title, a sheet's, an inspector's name are no group's headings and keep theirs. |
| UX17 | **The source is asked for, and the other apps are a sheet.** The inspector shows the fields; its Source, the atom's document as JSON, is behind a button "Show source" at the end of the fields, closed for each atom it shows (and kept open or closed across quiet live updates of the same atom without disturbing text selection when `doc` did not change, LV6 in `the-live-updates.md`); pressed, it says "Hide source", is `aria-expanded`, and shows the document; an atom listed and not got (W7) has no document and no such button. There are no segments of Fields and Source. "Open in" the first app stays a button; the others are a button "Open with…" that opens a `Sheet` titled "Open with", its rows the apps by name, with their scope and version as the row's second line where two share a name, each opening the atom in its app (SH10), and Cancel at its foot (a `Sheet` with its title shown and a cancel); never a select of the browser's. A field's name is shown as a word until a type's label says it (UX6): its first letter in capitals, and `.`, `_`, `-`, a change from a small letter to a capital, and a run of capitals before a capital and a small letter taken as spaces (`updated_by` "Updated by", `shipping.address` "Shipping address", `pageCount` "Page count", `URLPath` "URL path"), digits kept with what they follow, and a known abbreviation in capitals (`id` "ID", `url` "URL"; `uri`, `html`, `json`, `api`), the list kept in one place as UX10's folders are. A field's value is shown as a person reads it: `true` and `false` as "Yes" and "No", a date or a time written as ISO 8601 as UX14 says a time ("2 March 2027"; with its time where it has one), other text as it is. The button of the source is quiet (the design system's quiet `Button`, as a sheet's Cancel); the rows of a sheet are an inset group, seen against the sheet in the light and the dark. |
| UX18 | **Moving through a stack is seen.** Where Atoms or Waiting is a stack, going down (choosing an atom, Inside, or opening `/waiting/<id>`, AS12) slides the new view in from the trailing edge, and going up (the stack's way back, and the browser's back where the browser did not draw it itself) from the leading edge, in the time of `--push` (300 ms), with the View Transitions of the browser where it has them and without them where it has not; the top bar fades from one to the other, and the tab bar and the side bar, whole or a rail, do not move; a pane's scroll is put back before the new view is pictured; whether Atoms is a stack is its pane's width (UX1), not the window's. Changing place (Home, Waiting, Atoms, Sites, You), opening an app, an atom opened from ⌘K, and opening or closing the ⓘ or an app change the view at once; the browser's back slides as going up from a view come to by going down a stack, and its forward as going down to one; any other back or forward, out of an app or an ⓘ, or to an atom opened from ⌘K, changes the view at once. Where less motion is asked (`--push` 0), or the browser already drew the way back itself (a swipe: the `popstate` event's `hasUAVisualTransition`), the view changes at once. A press during a slide ends it at once and acts (`skipTransition()`); a slide never stops a press. What slides away is the view as it was before the press: nothing of the new view is drawn before the slide begins. |
| UX19 | **The dark is designed, not turned over.** A person's avatar is on `--monogram` with `--on-monogram`, a pair held to AA, seen as a shape on the ground in the light and the dark alike, not a white disc in the dark; and the page of an app's frame (SH11) is drawn on the ground the app asks for: the light unless the app's own stylesheet says `color-scheme: light dark` or `dark`, and then the dark where it is asked; the band around the frame is the shell's, in the shell's scheme. |



## The rules of the frame (UX20 to UX22, built)

From the user's look at a running Atom on 2026-12-15: on a wide screen, scrolling a long column
of Atoms took the whole page with it, the side bar and the way along; the side bar took room
the columns wanted; and the way, centred, stood apart from the columns it names. Many views are
to come (Waiting, Activity and those after them): the frame is the shell's, and holds each of
them alike.

| Rule | |
| --- | --- |
| UX20 | **On a wide screen the frame fits the window, and each pane scrolls on its own.** Where the shell has its side bar (UX1: 700 CSS pixels wide, and 500 tall or with a fine pointer; a phone on its side keeps the tab bar and the page's scroll), the frame is the height of what is seen of the window (`100dvh`): the side bar, and a view's top bar where it has one, never scroll away (Home's large title scrolls with Home, as a phone's does). A view has one top bar over all its panes, never one per pane. A view is one pane that scrolls on its own under its top bar; a view drawn in parts side by side scrolls each part on its own: Atoms' columns each and its inspector (UX1, UX11), Sites' hosts beside a host's addresses, and a list beside what is chosen in it (Waiting's list beside an ask), and any view after them alike; an inspector's name and its Open in stay at the top of its pane as its fields scroll. The page itself does not scroll, and a pane scrolled past its end bounces alone (`overscroll-behavior`): the side bar and the top bar never move. The side bar's places scroll on their own where the window is too short for them, its head and its foot staying. The keys that scroll (Space, Page Up and Down, Home, End, the arrows) scroll the view's main pane (Atoms' last column, a list beside its detail, Home) where the focus is on the view's title or on nothing, as they scrolled the page; each pane that scrolls is reached by Tab, and one with nothing in it to focus is itself in the order of Tab (`tabindex="0"`), named as its region. Narrower, with the tab bar, the page scrolls as one, as a phone's browser expects (its bars giving way, a tap on the status bar going to the top). What UX5 keeps of where one scrolled is kept for each pane, and a pane keeps its place when another scrolls. Each pane keeps a gutter for its scroll bar (`scrollbar-gutter: stable`, Safari from 18.2; on both edges where it is the view's only pane, so that what is centred stays in the middle), so that rows do not move as a pane grows long. Printed, the frame lets go: a view in panes prints its main pane whole and its inspector after it; the panes beside them are left out. A view that is to come is drawn into this frame, never around it. |
| UX21 | **The side bar can be made a rail.** At the leading end of the side bar's head (a row the height of a view's top bar, its line continuing the top bar's, with the brand after it), a button "Hide side bar" (and, as a rail, "Show side bar"), with ⌃⌘S where the browser says it is on Apple's systems (as SC6 tells ⌘K from Ctrl+K; macOS's own Hide Sidebar), and no key elsewhere (Ctrl+B and Ctrl+Shift+S are the browsers' own); a key does nothing while a `Sheet` or ⌘K is open (the page behind is inert, MK12); shown in the button's hint, makes the side bar a rail `--rail-width` wide (`calc(var(--touch) + 2 * var(--space-3))`, beside `--side-width`): the button, Search's sign, the places' signs, each with its count where it has one (Waiting's, AS11) as on the tab bar, and at its foot the avatar, a button named "You, <name>" that opens You (the phone's view, with Sign out), so that nothing of the side bar but its words is lost. As a rail the head keeps the button exactly where it was, so that a second press, the pointer unmoved, undoes the first; the focus stays on it, its name now the other. Each of the rail's controls is 44 by 44 (UX3), named as before for a reader of the screen, and shows its name in a hint (a `Hint` of the design system) on hover, after the pointer has rested, and at once on focus or from one control to the next; the rail never opens by hovering over it. A hint names what a press would do now: a press hides it, and it is shown again beside its control at the next hover or focus. As a rail, the place one is in is told by its sign in the accent's ink, as on the tab bar, beside its ground; You, opened by the avatar, is told the same way. The view takes the room it left in the time of `--quick`, the side bar's words fading and never wrapping or squeezed (none of it where less motion is asked, UX4). With no choice made, the side bar is a rail where, whole, it would leave Atoms' pane narrower than 62.5 rem (below 1,240 pixels: 62.5 rem and `--side-width`); a choice made holds at every width. The choice is this browser's (kept in its storage, never sent): it holds for every view and after a reload, is read before the shell is first drawn (never drawn with the other side bar first, never moving at a reload), holds until the page is left where the storage is refused, and stays when one signs out, being the browser's, not the person's. A rail is never drawn with the tab bar: there the places are the tab bar. |
| UX22 | **The way along is read from the leading edge.** Where a view is in panes side by side (Atoms' columns; Sites, its hosts beside a host's addresses, where its pane is 62.5 em wide or more, as Atoms; and the list beside what is chosen in it of each view to come), its crumbs or its title start at the top bar's leading edge, inset as a row is, so that the first word stands over the rows' signs (not above a column, as the columns scroll sideways), and a way longer than the bar keeps its end and cuts its beginning (UX1). The crumbs are one `Crumbs` of the design system, for Atoms and Sites alike, and the title's place is `TopBar`'s, never a view's stylesheet. A stack's title stays in the middle of its top bar, as a phone's does. |

What these changed in rules already built, applied when they were built (the rules above, and those of the other documents, say it now):

| | |
| --- | --- |
| UX1, when UX20 and UX21 are built | "From 700 pixels a side bar holds the places" becomes "From 700 pixels wide, in a window at least 500 tall or with a fine pointer, a side bar holds the places" (`sideBar` in `layout.ts`: `(min-width: 43.75em) and ((min-height: 31.25em) or ((hover: hover) and (pointer: fine)))`); Atoms is in columns where its pane, not the window, is 62.5 rem wide or more (`columns` in `layout.ts`, from media queries of the window's width less the side bar or the rail), so that the room a rail gives is used; what the columns do not fill is the ground (`--ground`), with no line after the last column, and the inspector keeps the trailing edge however short the way |
| UX5, when UX20 is built | where one scrolled is kept for each pane, not for the page (`address.ts`, `useScrollKept` in `views/atoms.tsx`, MK9's row brought into view in its pane) |
| SC4, SC5 (`the-shell-screens.md`), when UX22 is built | Sites' crumbs are the design system's `Crumbs` (`.site-crumbs` goes) |
| UX4, when UX20 is built | the view's title takes the focus as before; the keys that scroll then scroll its main pane (UX20) |
| UX18 (`ui/motion.css`), when UX21 is built | the rail, as the side bar, does not move in a slide (`view-transition-name: side-bar` on the rail); a pane's scroll is put back before the new view is pictured; the slide is had where Atoms is a stack by its pane's width, not the window's (`columns` of `layout.ts`, read in `motion.ts`) |
| UX13, when UX20 and UX21 are built | "Narrower than 1,000 CSS pixels" becomes "where Atoms' pane is narrower than 62.5 em (UX1)" |
| SC1 (`the-shell-screens.md`), when UX21 is built | `/you` is You at every width (the rail's avatar opens it), no longer Home on a wide screen |
| AS11 to AS14 (`the-asks.md`), when UX20 and UX21 are built | Waiting's count on its sign in the rail (AS11), and AS11's side bar from 700 wide and 500 tall; Waiting's list and an ask each a pane that scrolls on its own, split by the pane's width, not the window's (AS12, AS13); Home's anchoring against its pane's scroll, not `window.scrollY` (AS14) |
| LV6 (`the-live-updates.md`), MK9 (`the-shell-changes-atoms.md`), when UX20 is built | the scroll a quiet update keeps is each pane's; a new or renamed row is brought into view in its pane |
| SC6, SC7 (`the-shell-screens.md`), when UX21 is built | the rail's Search sign opens ⌘K; SC7's test asks that nothing of a search is in the browser's storage, not that the storage is empty (a stored rail choice is there) |
| `address.ts`, `opening.ts`, `views/atoms.tsx`, `views/sites.tsx`, `views/changes.tsx`, when UX20 is built | the scroll kept in a step of the history is each pane's, not one `window.scrollY` (`go(..., scroll)`, `useScrollKept`) |

## What it is not

| | |
| --- | --- |
| Human names of system atoms | Later: a `label` of an atom, or of its type, shown in its place (UX6 says where). Until then, the system's roots are under "System", last, for who may list them (UX9). |
| A person's name apart from the one they sign in with | Later: a user's display name. UX9 calls a directory by its user's name, which is the name they sign in with. |
| The first level as places of the side bar, an app chosen on Home and then an atom for it | Later, from the same readings; not UX12 to UX22. The side bar's foot, its avatar, opens You (UX21). |
| The apps a person is let use, listed to them | SH7 lists an app to who may get its entry in the registry, which an ordinary user may not: Home's Apps is empty for them. Whether letting an app makes it listed to who may use it is a question for the security and kernel roles. |
| An app's sheet listing what it opens, and tiles of many tints | Later: the sheet lists the atoms of My Atoms the app opens, each opening in it (SH10); a letter tile's tint chosen of a few pairs held to AA. |
| Making, renaming, moving and deleting atoms in the shell | Built in `the-shell-changes-atoms.md` (MK1 to MK13): a folder made, an atom renamed, moved and deleted, in sheets, where the permission is held. |
| Recent atoms | What one changed last anywhere below one's directory needs a list by change of the kernel's (a question for the kernel role); UX12's "In My Atoms" is not it. `the-shell-screens.md` keeps recent atoms, when they come, in the user's folder. |
| Atoms shared with a person | An atom one may get under another's directory, which one may not get, is not there to them (SC2), and its link says it cannot be shown to them (not that it is not shared). Later, with the security role: its way drawn from the highest atom on it they may get, as My Atoms starts the way of one's own. |
| A folder's last change | A folder is not changed when what is in it changes (the kernel writes a parent only when it is itself changed or moved), so a folder's row says no time (UX10). |
| Rows in the order of a person's language | Names are listed in the store's order, by the name as written, by its code points (`Zebra` before `apple`, `İş` after `Tarifler`); collation is a question of the kernel (`open-questions.md`). |
| An atom of another kind that holds atoms | A host under `gateway`, an entry of the registry: a document's sign: where Atoms is in columns, opened as a list (UX11); where it is a stack, at its inspector, with Inside a step away (UX13). Only in an administrator's System; a type's own sign will say it (UX6). |
| A kind other than a folder and a document | Later, from a type's own label and sign (UX6): an app, a person, a site. |
| A native app | The shell is a page, installable as one (a web manifest) when it comes. |
| Polish of the second reading, later | From the design role's reading of #80: "Open in" on an inspector shown over the same app's band opens that app again rather than going back to it; the rows of "Open with" without the app's sign; the way back and the title of the top bar each fading by itself during a slide, rather than with the bar. |
| Gestures beyond the browser's | A swipe back is the browser's own; the shell adds none of its own yet. |

## What other rules and documents say

| | What it says |
| --- | --- |
| `CLAUDE.md`, `README.md`, `how-is-atom-built.md` | the server runs on Bun's own parts and has no dependency; the shell bundles Preact and its signals, kept in `devDependencies` (the two named at exact versions, all three held by `bun.lock`) and taken into the program when it is built; running Atom from its code now needs `bun install` (the shell is built from them when Atom starts) |
| `the-shell-and-its-apps.md` | its decision row: the shell on Preact, not a JSX of Atom's own; Files named Atoms, there and in `where-is-atom-today.md`, `how-do-i-start-atom.md` and `README.md`, with the code |
| SH4 | what Home needs stays within 150 KiB with Preact in it |
| SC1, SC2 (`the-shell-screens.md`) | `/atoms` is Atoms' first level, or My Atoms where that is all; a way drawn from My Atoms in one's own directory; what is above it not asked |
| SC8, SC10 (`the-shell-screens.md`), W15 (`the-api.md`) | `/me`'s `directory` to a session; a search from one's own directory, what is above it not asked nor named |
| SC1 (`the-shell-screens.md`), SH12, SH17 (`the-shell-and-its-apps.md`) | where Atoms is a stack, the inspector of a folder and the list inside a document are steps of the history at the atom's address (UX13); a document an app opens opens in the first app of SH12's order when pressed in a list; the band around its frame has an ⓘ to the inspector |
| SH3 | unchanged: a view styles by classes of the design system; a style Preact sets goes through the browser's CSSOM, which `style-src 'self'` lets, never as markup |

## How it is done

`src/shell/`: Preact (`preact`) and `@preact/signals` (with `@preact/signals-core`, which
`bun.lock` holds at its version), bundled by Bun with the shell (no server code imports them);
`ui/` the design system (tokens in `tokens.css`, `base.css`, components in `components.tsx` and
`form-controls.tsx`: `Button`, `IconButton`, `TopBar`, `TabBar`, `SideBar`, `List`, `Row`, `Sheet`,
`Field`, `Toggle`, `RadioGroup`, `PickerField`, `Waiting`, `Empty`, `EmptyView`, `Section`,
`Banner`, `Avatar`, `Pane` and `Hint` (UX20, UX21) and icons (`WaitingIcon`, `CheckIcon`,
`SideBarIcon`), `crumbs.tsx` the way along (`Crumbs`, UX22, loaded with Atoms and Sites alone), and
`layout.ts`, the signals of the screen's width, of the rail (its choice kept in the browser's
`localStorage` as `atom.side-bar`) and of whether a view's pane is wide enough for columns);
`panes.ts` where each pane was scrolled, kept in a step of the history and put back, and the
keys that scroll a view's main pane (UX5, UX20);
`state.ts` the signals of what the shell shows; `wording.ts` a field's or an app's name as
words, `when.ts` a time and future deadline as people say them (UX10, AS12: `saidUntil`), `when-fully.ts` in full (UX14, AS13: `saidWhenFully`, `saidUntilFully`, loaded with the inspector and an ask alone, SH4), `motion.ts` with `ui/motion.css` the
slides of a stack (UX18: `document.startViewTransition`, the move said by `data-move` on the
page, the history's steps counted so that back is told from forward); the views on top, under
`views/`.
`src/shell/tsconfig.json` and the root's set `jsx: react-jsx` and `jsxImportSource: preact`:
Bun's test runner reads the root's alone (a known issue of Bun 1.4.5), and the server has no
JSX for it to touch. The shell is built with Preact's production JSX (`jsx`, not `jsxDEV`):
run from its code, `SHELL_BUILD` says so with Bun's `jsx: { development: false }`; as one
program, `bun run build` gives the same with no option. The program is built with `--splitting --minify-whitespace --minify-syntax --public-path /` — not
with `--minify` or `--production` (even with `--keep-names`, Bun's identifier minifier still
shortens server function names in error stack traces, so identifiers stay unminified while
`--splitting` keeps Home's compiled payload within SH4's 150 KiB budget and `--public-path /` keeps
lazy view chunk imports root-absolute under SH3). Chrome is on GitHub's
Linux and macOS runners, so UX8's check runs in CI. As measured (2026-12-15, with the frame, as the
compiled program serves it, by `one-program.test.ts`): the page, Home's script and the stylesheet
149,331 bytes of SH4's 153,600; Preact and its signals about 8.5 KB of it. What only a view that
is not Home uses is loaded with it: the views, the consent sheet, `ui/crumbs.tsx`, `when-fully.ts`,
`ask-words.ts` and `live-sync-apps.ts`.

## Where it is tested

| Rule | The test shows |
| --- | --- |
| UX1 | `src/server/shell-people.test.ts`: at 390 by 844 the places at the bottom and Atoms as a stack with the way back at its top left; at 820 by 1,180 a side bar and Atoms as a stack; at 1,280 by 800 a side bar and Atoms as columns. `shell-addresses.test.ts`: an atom six columns deep opened from a link has its column in view, an empty folder's among them; a way longer than the bar keeps its last crumb in view and cuts the first; `shell-places.test.ts`: a document chosen with nothing below it has no column; a crumb goes to its atom. Not in a test: an app's frame under its band on a phone (tried by hand); a long way back left as its chevron (tried by `atom-design-director`) |
| UX2 | there: no text a person reads under 13 px, and the text of rows, fields and what a view says when empty at 17 px on a phone and 15 px wider, on every view, in the light and the dark; `shell-design.test.ts`: every font size a token in rem, and no viewport that forbids zooming |
| UX3 | there: every control the browser draws at least 44 by 44, and no two that a finger reaches on one spot |
| UX4 | `src/server/shell-design.test.ts`: every pair of tokens text is set in at AA, the light and the dark, a banner's among them; the page set to cover the screen and the bars kept from the notch and home bar; `shell-people.test.ts`: every control reached by Tab, its focus shown, with a name; no time of motion where less is asked; `shell-addresses.test.ts`: the page's title names the atom shown; a crumb pressed takes the focus to the view's title; a row chosen in a column keeps it; a crumb cut out of sight takes none; the way to sign in drawing only the name and the password |
| UX5 | `src/server/shell-addresses.test.ts`: on a phone, a list of forty scrolled, an atom of it opened, and back, and its inspector asked over it, and back: the list where it was each time; offline, an atom's link says that Atom cannot be reached, once, keeps the address, and nothing is left waiting; back on line, its way to try again shows the view. signed in, each answer 1.5 s away: watched from before the page's scripts, never the way to sign in, no view before Atom answers who is signed in, that it waits, then Home; Atom out of reach when asked: its sentence and Try again, no way to sign in, and Home once tried again. `src/server/shell-asks.test.ts`: filling an ask form, navigating to its `about` atom, and pressing Back preserves all typed inputs in memory (zero browser storage), and submitting shows the button spinner after 100 ms. Not yet in a test: the page's ground alone in the first 100 ms |
| UX6 | `shell-design.test.ts`: a sentence of the shell's for every failure of the contract, none only its name. Not in a test: no id shown where a thing has a name (the views show names; the shell has no label of a type yet) |
| UX7 | `shell-design.test.ts`: no colour and no length in pixels in a view's files or the components', only in `ui/tokens.css` |
| UX8 | `shell-people.test.ts`, in CI on Linux and macOS (the Chrome of the runner; it fails there without one), at three sizes, the light and the dark; the pictures written to `shell-pictures/`, not kept in the repository; `shell-changes.test.ts` (MK12): a phone's top bar keeps its controls clear of a title longer than the bar |
| UX9 | `src/server/shell-places.test.ts`, in Chrome: an administrator's first level, My Atoms, a root made by a person, then System with the seed's five roots in the order the roots are answered, three of them not marked `system`; a user with My Atoms alone shown it at `/atoms`, titled so, with no way back, its own address written as `/atoms` gone to and from a link; one with a shared root shown both and no System; one with nothing told so; the crumbs and the page's title from My Atoms; under System, another's directory by its user's name, a removed user's "Removed user", and "Someone else" to one who may not get `users`; an `atom.user.directory` made elsewhere "Untitled folder"; no id of the test's in what the view says; a user who may not get `user.directories` opening an atom in their own directory from a link, drawn from My Atoms, its way back called My Atoms and going to `/atoms`; a root listed and not got (the registry, to one who may only list it) in the middle group. `shell-addresses.test.ts`: the way of an atom in one's own directory from My Atoms. `shell-find.test.ts`: a search's way shown from My Atoms, and another user's directory by its user's name |
| UX10 | `shell-places.test.ts`, with the store's clock and the browser's set: atoms changed at 08:00 today, at 23:00 and 04:00 the day before, four and seven days before, last year and tomorrow, each said as the browser's `Intl` says it; a folder's row with no time, a chevron and the folder's sign, a document's with a time and none; the folder's sign and a chevron on the five roots of the seed and on atoms of a type ending in `.folder` (`types`, `rbac`); a row of an atom listed and not got with its sign and no second line; the rows of one list of one height; the inspector's Kind, "Document", its time in full (UX14), its fields' names as words ("Items", "Meta"), a list of plain values joined and an object by its size, and the type last as "Type"; a folder's inspector, "Folder" and no time; no type above the fields |
| UX11 | `shell-places.test.ts`: an empty folder saying so in a column of its own and on a phone; My Atoms empty saying its own words; a document with nothing below it shown by its inspector with no column; a document with atoms below it shown by its list in a column, and on a phone by its inspector, its Inside its list (UX13); on a phone, an empty folder's About, in its More, a step that back closes |
| UX12 | `src/server/shell-reading.test.ts`, in Chrome: Home's title from the name up to `@`, an `h1`, taking the focus when Home is gone to; no top bar above it on a wide screen, a quiet one with no title on a phone; "In My Atoms" and "Apps" as its parts; of a directory of eight documents changed at hours that do not follow their names, a folder changed last and one the user may list and not get (listed to her without its time): the six documents changed last, in that order, each with its time, in an inset group of `--pane` and `--radius`, its list labelled by its heading; of 120, none past the first page; of three documents and four folders, the three then three folders; only folders, the folders in the store's order and no "See all"; nothing, its line; no apps, its line; no directory, no such part; a row going to `/atoms/<id>`, the history one longer; "See all" going to `/atoms` where My Atoms is all and to the directory for an administrator; an app with no icon and one whose icon is no picture each its capital letter on the tile's tint (`--tile`, `--on-tile`, held to AA in `shell-design.test.ts`), named as words ("Viewer"); an app pressed: a sheet titled with its name saying what to do next, Cancel closing it, "Go to My Atoms" going there. Not in a test: the top bar's title once the large one has scrolled under it; "Go to Atoms" for one with no directory; a first letter that is more than one code point; the actions side by side wider |
| UX13 | `shell-reading.test.ts`, as the root, to whom the apps are listed (SH7), at 390 and at 820: a document an app opens pressed in a list opened in its app at its address, the band's ⓘ "About memo" its inspector as a step (the history one longer, at the same address), whose way back is named for the app and opens it again; a document no app opens pressed, at its inspector; the app opened the first of those `GET /api/v1/apps?for=` lists (its scope and version in the band); the row pressed marked at once and, with the apps' answer 400 ms away, a spinner at its end; the band's way back named for the list, at 820 with no consent asked; a document no app opens linked to, at its inspector, with Kind, Changed and Inside in its first group, Inside saying "2 items", pressed its list at the same address with the history one longer, its way back saying "Back" and read "Back to letter", back the inspector, forward and a reload the list; one below "1 item"; 101 below "100 or more"; none, no Inside; its heading not drawn and still read, and drawn for a name the top bar cuts; a press whose view is left for Home before the apps answer (600 ms away) done with, Home still shown and no app or consent; an app that could not open a document pressed (its `open` refused), its inspector with a failure banner; at 1,280, a document's column beside its inspector, the heading drawn and no Inside. `shell-addresses.test.ts`: on a phone, a document pressed opened in its app, back to the list, the band's way back named for the list, and the list where it was scrolled. `shell-places.test.ts`: on a phone, a document with one atom below it is its inspector, "1 item", Inside its list. Not in a test: a first page short for what one may see that says there are more ("<n> or more", and no count where it holds none) |
| UX14 | `src/server/shell-when.test.ts`, the shell's own module given a clock of 10:00 and a region: in Great Britain "Today at 08:00", "Yesterday at 23:00" (11 hours before) and "Yesterday at 04:00" (30 hours), "Wednesday at 23:20" and "Saturday at 23:20" within six days, "4 December 2026 at 23:20" a week before, a time later today and tomorrow as their dates; in the United States "Today at 8:00 AM", "December 4, 2026 at 11:20 PM". `shell-reading.test.ts`: the inspector's Changed for the browser's language set to en-GB, "10 June 2026 at 23:20", and en-US, "June 10, 2026 at 11:20 PM"; at 390 a long value under its name, from the left, a short one beside it at the right; a document of 3,000 such fields drawn with every one under its name within 1.5 s (4.5 s in CI), which a layout for each field does not do. `shell-places.test.ts`: the inspector's time as the browser's `Intl` says it in full |
| UX15 | `shell-reading.test.ts`, where Atoms is a stack: My Atoms empty, the first level with nothing, an empty folder and Sites with no site, each its title, its sign at `--icon-large` in `--soft`, centred, its words in `--soft`; My Atoms alone and empty across the columns; Home's two parts empty, each its line; `shell-places.test.ts`: an empty folder's one line in a column, and the words of each view |
| UX16 | `shell-reading.test.ts`: the headings of Atoms' System, Home's two parts and ⌘K's groups at `--text-small`, weight 600, `--soft`, no letter spacing, no capitals; System's, Home's and ⌘K's each the label of its list or group; no view's stylesheet keeps a rule for `.list-heading`, `.section-title`, `.find-group-label` or `.section-heading`. Not in a test: where the heading begins against the content under it |
| UX17 | `shell-reading.test.ts`, at 390 with the browser's language en-GB: no segments, no tab list and no `select` in the inspector; "Show source", quiet, `aria-expanded` false and no source, pressed "Hide source", true, and the document; `updated_by`, `pageCount`, `url`, `done` and `due` said "Updated by" ada, "Page count" 3, "URL", "Done" Yes, `draft` "No", "Due" "2 March 2027", `sent` (a time) "2 March 2027 at" its time, `URLPath` "URL path", `line2Text` "Line2 text", `jsonUri` "JSON URI" and `htmlApi` "HTML API"; "Open with…" a sheet titled "Open with", its Viewer, which shares its name with the first app's, with its scope and version and Editor with none, its group's ground other than the sheet's and its corners round, light and dark, Cancel closing it, a row opening the atom in its app; another atom's source closed; an atom listed and not got (W7) with no source button. `shell-when.test.ts`: `2027-03-02` in Great Britain and the United States. `shell-places.test.ts`: "Items" and "Meta" |
| UX18 | `shell-reading.test.ts`, at 390 (the browser's `startViewTransition` watched): `--push` 300 ms; going down one slide, `data-move` "down", the new view's animation from `translateX(100%)` and the old one's to the leading edge, 300 ms; going up one, "up", the new view from `translateX(-30%)`; each begun with the old view still drawn (the top bar's title the browser drew last, the list's going down, the folder's going up); the tab bar pictured apart from the view (its own `view-transition-name`) and animated in none of them; the top bar's own fade; the browser's forward down and its back up; Inside going down; an app opened and closed, its ⓘ opened and closed, and a change of place none; a person's press (the browser's input, `Input.dispatchMouseEvent`) on a row and then on the way back 50 ms later, during the slide, landing on the list and staying; a back said as a swipe (`hasUAVisualTransition`) none; less motion asked none, the views changing; with no `startViewTransition`, the views changing. Not in a test: back and forward to an atom opened from ⌘K (no step that went down); the slide in a right-to-left language |
| UX19 | `shell-reading.test.ts`: the avatar's colours `--monogram` and `--on-monogram` (held to AA in `shell-design.test.ts`), in the light and the dark; `apps.test.ts`: the frame's page says no `color-scheme` of its own. Not in a test: an app's own `color-scheme` drawn in the dark; the band around the frame in the shell's scheme |

The views: signed out, Home, Atoms, an atom (the `system` folder: its children, and on a wide
screen its inspector), Sites, an open site (`hello.localhost`), ⌘K, and on a phone, You. Not in
`shell-people.test.ts` yet: a document's inspector with Inside, and the Open with sheet, at its
three sizes (`shell-reading.test.ts` opens both at 390, and `atom-design-director` drew them).

## Where UX20 to UX22 are tested

`src/server/shell-frame.test.ts`, in a Chrome with no window, less motion asked so that nothing
is measured in the middle of the side bar's move:

- UX20, at 1,280 by 800: a column of a hundred atoms scrolled to its end with the side bar, the top bar and the other columns where they were, the page's own scroll at 0 and the page no taller than the window, the column's last row in view, the column bouncing alone (`overscroll-behavior: contain`) with its gutter kept; the columns' ground `--ground`, no line after the last column, empty ground between it and the inspector, and the inspector's trailing edge the view's; a focused row's column not moving while another column scrolls; a scrolled column, left for Sites and come back to by the browser's back, where it was (UX5); the inspector scrolled on its own, its name staying at the top of its pane; Home one pane with its large title and no top bar (the side bar's head drawing no line), scrolled by Page Down with the focus on nothing and the side bar still; at 820 by 1,180 Sites one pane under a top bar, at 1,280 its hosts and a host's addresses each on its own; Waiting's list and an open ask each scrolled with the other still; with the title focused, Page Down, Home, Space, End, the up and the down arrow each scrolling Atoms' last column and no other; each pane named as its region and reached by Tab, an empty inspector itself in the order of Tab; a phone on its side (844 by 390, touched) the tab bar and the page's scroll; a window as short on a desk (1,280 by 480) the frame where the browser says its pointer is fine, and the tab bar where it says it has none (Chrome with no window on Linux, as in CI, reports no pointer, and no protocol command makes it report one: the frame there is seen on macOS); a side bar too short for its places (1,280 by 520, a root font size of 250%): its places scrolling to the last, its head and its foot seen; printed, Atoms' last column whole (all hundred rows laid out, none clipped), the inspector after it and the first column left out;
- UX21: "Hide side bar" with `aria-keyshortcuts` "Control+Meta+S" where the platform is Apple's, pressed: a rail 68 pixels wide, the button where it was, the focus on it named "Show side bar"; the rail's controls (the button, Search, the places, "Waiting, 1", "You, <name>") each 44 by 44 and named, Waiting's count on its sign; the place one is in, its sign in `--accent-ink` and another's not; the rail pictured apart in a slide (`view-transition-name: side-bar`, UX18); You opened by the avatar marked `aria-current="page"`; pressed again, whole, the focus still on it; a place's hint on focus at once, beside the rail, gone on blur; on hover not at once and then shown, the rail as wide as before; from one control to the next at once; gone when the pointer leaves; the key in its own words (`.hint-key`); a press hiding the hint and the next focus naming what a press would do now; whole, the button's hint beside the button; the rail's Search opening ⌘K and its avatar You; ⌃⌘S making it a rail and whole again, doing nothing while ⌘K or a sheet (New folder) is open and nothing on another platform (no `aria-keyshortcuts` there); the move in `--quick` (0.16 s), none where less motion is asked; the choice kept after a reload and read before the first drawing (no whole side bar drawn first, watched from before the page's scripts), in no cookie, kept after signing out and in as another, held at 1,400; with no choice a rail at 1,200 and whole at 1,280; none with the tab bar; at 1,180 by 820, with no choice, a rail and Atoms in columns, a stack beside the whole side bar;
- UX22: the first crumb's first word within `--space-2` of the rows' signs (a row's leading edge and inset), for Atoms and for Sites with a host open (the design system's `Crumbs`, the host's crumb the current one); a long way cut at its beginning, its end within the bar and its first crumb out of the order of Tab; a stack's title centred.

`src/server/shell-asks.test.ts` asks that Home, scrolled, moves by the height "Waiting for you" grew and no more (AS14: neither left unanchored nor anchored twice); `shell-sites.test.ts` presses the first of Sites' crumbs (SC1); `shell-find.test.ts` asks that nothing of a search is in the browser's storage (SC7); `shell-addresses.test.ts` that `/you` is You on a wide screen (SC1).

Not in a test:
- a tap on the status bar going to the top (a browser with no window has none);
- a pane bouncing alone, seen (the test reads the style, not the bounce), rows kept still by the gutter, and the page not bouncing under the frame: for `atom-design-director` to see;
- an app's frame filling its pane under a band that stays, and the inspector's Open in staying at the top of its pane (no app in this test: its name is tested staying);
- the choice held where the storage is refused;
- the title's place `TopBar`'s alone (a reading of the stylesheets: no view's stylesheet sets `.top-bar-title`);
- UX18's scroll put back before the new view is pictured (the slide's picture is not read; the scroll put back is, UX5);
- LV6's quiet update keeping each pane's scroll, and MK9's new or renamed row brought into view in its pane (the shell's live and change tests run with the page's scroll on a phone and read no pane's);
- the words of the side bar never wrapped during the move (seen by `atom-design-director`).

`atom-design-director` draws the frame at the three sizes and a short window, light and dark, the
rail among them.

## How it was first planned to be tested

`src/server/shell-people.test.ts` with a browser with no window (Chrome over its debugging
protocol, as the shell was tried before), UX1 to UX5 and UX8: in CI it must run, and fails
where no Chrome is found; elsewhere it says so and is skipped. With no browser: the tokens'
contrast (UX4), the numbers in the views' files (UX7), and a sentence for every failure the
shell may meet (UX6).

## Related

- `the-shell-and-its-apps.md`: the shell, its page and its files
- `the-shell-screens.md`: its addresses, Sites and ⌘K
- `the-live-updates.md`: quiet in-place updates, focus recovery, and calm notices (LV6 to LV8)
- `the-shell-changes-atoms.md`: making, renaming, moving and deleting atoms (MK1 to MK13)
- `the-asks.md`: what waits for a person — Waiting view, `/waiting`, `/waiting/<id>`, and Home's "Waiting for you" (AS1 to AS14, built)
