---
tags:
  - atom
  - contract
  - interface
  - shell
  - design
  - folders
  - rename
  - move
  - delete

summary: |
  Part of step 7 (#297 Part 5b): a person creates files and folders, duplicates, renames, moves,
  and deletes atoms in the shell via one shared action list across all three doors (right click,
  touch long press, row "…"), keyboard shortcuts (F2, ⌘⌫ on Apple platforms / Delete elsewhere
  with 500 ms focus-return guard), multi-select, and the Information panel. Rules MK1 to MK13,
  built. Move to Bin sends `?bin=required` with an Undo toast and permanent-delete fallback when
  refused; `/atoms/bin` lists "Your Bin" (and admin "From shared places") with Restore,
  former-shares reporting, "Show", row "…" Delete for good, and Empty Bin. New file shares
  `inferFileType` with MCP and opens directly in Edit mode with the caret focused.

queries:
  # Questions
  - "How do I make a folder in Atom?"
  - "How do I create a new folder in the shell?"
  - "How do I rename an atom in the shell?"
  - "How do I move an atom to another folder in the shell?"
  - "How do I delete an atom in the shell?"
  - "Can I undo a delete in the shell?"
  - "Can I get back an atom I deleted?"
  - "Is there a trash, a Bin or a recycle bin in Atom?"
  - "Why can't I rename My Atoms?"
  - "Why can't I change anything under System?"
  - "Why is there no Rename for this atom?"
  - "Why can't I delete a folder I own?"
  - "Why can't I move an atom into my own folder?"
  - "Why is Move here greyed out?"
  - "What happens when two people rename the same atom?"
  - "Can I drag and drop atoms?"
  - "Can I select several atoms at once?"
  - "Can I make a document in the shell?"
  - "Can I edit fields in the inspector?"
  - "Is making folders in the shell built yet?"
  - "Why is there no Focus for this folder?"
  - "How long does the Bin keep what I deleted?"
  - "Why does only one item in the Bin say days left?"
  - "days left"
  - "Where is the Bin in Focus?"

  - "Where is the ⓘ of a folder on a phone?"
  - "How do I see a folder's inspector on a phone?"
  - "What is the ⋯ button on a folder?"
  - "How long does Undo stay?"
  - "Why is there empty space at the bottom of the list?"
  - "Why did the menu close by itself?"
  - "Select on a phone"

  # Noun/keyword phrases
  - "New file"
  - "New folder"
  - "Duplicate"
  - "Rename"
  - "Move to"
  - "Move here"
  - "Move to Bin"
  - "Undo"
  - "Delete for good"
  - "Empty Bin"
  - "From shared places"
  - "/atoms/bin"
  - "multi-select"
  - "Open with"
  - "F2"
  - "⌘⌫"
  - "inferFileType"
  - "Delete"
  - "More"
  - "rules MK1 to MK13"
  - "atom.name_taken"
  - "atom.changed"
  - "atom.kept"
  - "If-Match"
  - "What does Escape do to a selection?"
  - "Why is my selection gone after I resized the window?"
  - "folder picker"
  - "shell-changes.test.ts"
  - "shell-atoms-actions.test.ts"
  - "atoms-actions.ts"
  - "changing.ts"
  - "More for"

  # Imperative/task forms
  - "Make a folder in My Atoms"
  - "Rename a document"
  - "Move a folder into another"
  - "Delete a folder and everything in it"

  # Symptoms
  - "is already used here. Choose another name."
  - "Someone renamed this while you were here."
  - "You can't delete this or something in it."
  - "Moving it there would change who can see it"
  - "Rename is not there"
  - "Why does Delete do nothing when rows are selected?"
  - "A name is needed."
  - "This name can't be used."
  - "That folder is no longer available."
  - "avioos keeps this as it is."
  - "A folder can't go inside itself."
---

# The shell changes atoms

A shell that only reads, where to create, duplicate, rename, move or delete an atom a person has to go to the
API, is a viewer, not a home: a home cloud's owner creates files and folders and organizes them in place. This part gives the shell the full set of everyday file-manager actions, shared across desktop, tablet, and phone, held to what the API decides
(`the-api.md`, W3, W4, W8, W11, W15, W17, W23; `the-hierarchy.md`, H2, H9, H11, H12, H17;
`permissions.md`, P18, P21, P22; `who-is-asking.md`, A49): the shell asks, the API decides, and
the shell says what came of it in a person's words.

```text
a phone, a folder                    a row / inspector menu            a sheet
┌──────────────────────┐             ┌──────────────────────┐         ┌──────────────────────┐
│ ‹ My Atoms     + ⋯ 🔍│             │ Open               ↵ │         │ Rename “Report”      │
├──────────────────────┤             │ Rename            F2 │         │ ┌──────────────────┐ │
│ 📁 2026            ⋯ │             │ Duplicate            │         │ │ Quarterly report │ │
│ 📄 Quarterly report ⋯│             │ Move to…             │         │ └──────────────────┘ │
└──────────────────────┘             │ Copy link / Info     │         │ [Rename]   Cancel    │
 + New: New file, New folder         │ Move to Bin      ⌘⌫  │         └──────────────────────┘
 ⋯ More: Select, Info, Bin           └──────────────────────┘
```

## What is decided, and why

| | Why |
| --- | --- |
| **Below one's own, and below others' roots one is let change.** | The shell offers a change only where the API would make it, and never where Atom keeps what is there: the seed's folders, which no request changes (W17), and a person's own directory, which Atom finds by its name and keeps where it was made (A49, W15). An administrator may rename a directory over the API to put a removed user's away (A49); the shell does not offer it. |
| **Drawn only where it can be done; said where it could not.** | An action always drawn and then refused teaches a person to distrust every button. The shell asks whether a permission is held (`can`) and draws only what is. `can` answers for one atom alone: what a move asks when it would change who can see the atom (P21) and what a delete asks of what is below (P22) cannot be known ahead, so they are said, truly, when the API answers. |
| **A sheet asks, a sheet says.** | A name typed into a sheet, with what is wrong said under the field and what was typed kept, works the same with a finger, a keyboard and a reader of the screen; a name typed into a row of a list does not, on a phone. |
| **Move to Bin first, Undo at once; permanent delete only when refused or inside Bin.** | `DELETE /api/v1/atoms/:id?bin=required` moves eligible items into the 30-day Bin and shows a dark floating Undo toast (`POST /api/v1/bin/:id/undo`, paused on hover/focus, preserving shares on undo). When the server refuses Bin (`bin.not_allowed`, `bin.full`, `bin.too_large`), the shell falls back cleanly to permanent Delete confirmation instead of silently deleting for good. Permanent deletion inside `/atoms/bin` (`Delete for good` inside the row's "…" menu, or `Empty Bin`) always asks confirmation with Cancel focused. |
| **A rename says what the inspector read.** | An update replaces an atom's whole doc (R7). The shell sends the doc the inspector read, with the new name, saying its revision (`If-Match`, W8): what another wrote in between is never overwritten. |
| **The change is shown from the answer, and said.** | The view shows what the API answered at once, not when a live update comes (`the-live-updates.md`), and tells a reader of the screen what was done. |
| **Clean top bar on a phone.** | A phone's folder top bar holds the way back, `+` (New file / New folder, when permitted), `⋯` More (`Select`, `Info`, `Bin`), and Search; each row carries its own `⋯` trigger (alongside long press) opening the same bottom action sheet. |

## The rules

| Rule | |
| --- | --- |
| MK1 | **What the shell changes.** The shell creates files and folders in, and duplicates, renames, moves and moves to the Bin (or deletes when Bin is refused), atoms below a person's own directory, and a root other than the seed's that one may see, with what is below it. It offers none of these for the seed's roots and what is below them (System, UX9; W17), apart from what is below one's own directory; nor for a person's own directory itself or any atom of `atom.user.directory` (A49); nor for an atom listed and not got (W7: it has no doc). An atom's root is the first id of its path, and is the seed's where its urn is one of UX9's five; SC2 has every atom shown with its root got, but for what is in one's own directory, known by its path holding the `directory` of `GET /api/v1/me` (W15), whose root is not asked (SC2, UX9). These limits are the shell's choice of what to offer, not a protection: the API lets whoever holds a permission make the change from any client, and keeps what it keeps itself (W17, A49). `+ New` (`New file` / `New folder`) is offered in a folder's view; at Atoms' first level only where `/atoms` is My Atoms alone (UX9), and so in My Atoms. |
| MK2 | **An action is drawn only where its permission is held.** Before it draws an action the shell asks `can` (`GET /api/v1/atoms/:id/can/:permission`): `atom.create` on the folder for `+ New` (`New file` / `New folder`) and on the parent folder for `Duplicate` (together with `atom.get` and non-system); `atom.edit` on the atom for `Rename`; `atom.delete` and `atom.share` on it for `Move to…` and `Move to Bin` (`atom.share` is what a person holds on what is theirs, so a shared collaborator is never offered to move or bin an owner's item out of its place). Multi-select includes only actions permitted for every selected atom. What is not held, or not yet known, is not drawn (no disabled placeholders). Sharing (`Share…`) is intentionally omitted until sharing is built. `can` answers for that atom alone: what else a change asks (`atom.share` on a move that changes what governs the atom, P21; `atom.delete` on what is below it with a grant list of its own, P22; what Atom keeps) is said when the API answers (MK10). |
| MK3 | **New file and New folder (`+ New`, FL12).** Where `atom.create` is held on the active folder, desktop/tablet top bars show `+ New` (opening a popover menu with `New file` and `New folder` that focuses its first item once positioned and visible, supports `ArrowDown`/`ArrowUp`/`Home`/`End`/`Tab`/`Escape`, repositions when the window or page main pane changes size, and closes cleanly while returning focus to the view's title if its button disappears) and Phone top bars show `+` (opening a bottom sheet with `New file` and `New folder`); Phone's folder `⋯` More sheet also offers `Select`, `Info`, and `Bin` (the `Bin` entry carries no icon in the phone action sheet, checked in `shell-atoms-views.test.ts`). `New file` opens a sheet prefilled with `"Untitled.md"` with `"Untitled"` selected, displays the live inferred file kind (`Markdown file`, `JSON file`, `YAML file`, `Plain text file`) using the shared `inferFileType` / `inferredFileKindWords` module (`src/shared/file-type.ts`, identical to MCP file tools), creates the file (`POST /api/v1/atoms`), and opens it straight into Edit mode with focus and caret placed inside the editor (`requestFocusEditFrame` + `apps/editor/edit.ts`). `New folder` opens a sheet prefilled with `"New folder"` (or `"New folder 2"`, …) and selected; a name typed before that comes is kept; it creates `atom.folder`, and focuses the new row without entering it. |
| MK4 | **A name is asked well.** White space at a name's ends (as JavaScript's `trim` takes it: spaces, tabs, no-break spaces, new lines) is taken off; a name of it alone is empty; a rename compares names so taken. The field says what is wrong under it (`aria-invalid`, read out as it comes): before anything is sent, an empty name when the action is pressed ("A name is needed.", R3 `atom.name_required`) and a name longer than 255 bytes ("This name is too long.", R13 `atom.name_invalid`); after, a name a sibling has ("“<name>” is already used here. Choose another name.", H2, `atom.name_taken`) and text that is not well-formed (R13, "This name can't be used."). What was typed is kept and the field keeps the focus. Enter does what the sheet's action does. In a rename, the action is not pressable while the name is the one it has. The field asks for sentences, no corrections and no spelling marks (`autocapitalize`, `autocorrect`, `spellcheck`), and its key says done (`enterkeyhint`). |
| MK5 | **Rename.** Info's `"…"` menu has "Rename" where MK2 lets it. Pressed, a sheet "Rename “<name>”" asks for the name, the field filled with it and selected. Its action, "Rename", sends the doc the inspector holds with the new name, saying the revision the inspector read (`PATCH` with `If-Match`, W8). Where the atom changed since (`412 atom.changed`), the shell gets it again: where its name is the one the inspector showed, it sends again with what it got, unseen; once (a second `412` is said as a rename by another); else the sheet says under the field "Someone renamed this “<their name>” while you were here.", keeps what was typed, and the next press sends with what it got. Pressed in a row's menu, whose atom comes without its doc, the shell gets the atom as the name is sent: another's name found there is said in the same way. Renamed, the new name is shown at once wherever the atom is: the inspector, the top bar, its row (where the API's order puts it, H14), the crumbs, the page's title (UX4) and the band around an app's frame (SH17). |
| MK6 | **Move to….** Info's `"…"` menu has "Move to…" where MK2 lets it. Pressed, a sheet "Move “<name>”" one size whatever it shows, so that its title and action stay under the thumb, shows the folders one may move it into, beginning at the folder it is in: that folder's name as its heading, its folders as rows, a way up to its parent (the top bar's chevron and the parent's name, read "Back to “<name>”"), and at the top, called Atoms, My Atoms and the other roots one may get and list (never System, MK1); where Atoms' first level is My Atoms alone (UX9), the top is My Atoms, with no way above it. A folder pressed opens its folders in the sheet; where there is none, the sheet says "No folders in “<folder>”." The atom itself, where it is a folder, is shown, with "The one you are moving" under its name, in `--soft`, and cannot be opened (`aria-disabled`): the sheet never goes inside it. "Move here" (read "Move to “<folder>”") moves it into the folder shown (`POST /api/v1/atoms/:id/move`); where it is not pressable the line above it says why (in its own folder, as the sheet opens, "Move here" is not pressable and nothing is said): "You can't add to “<folder>”." (`atom.create` not held, asked as MK2 asks). A move may change who can see the atom (P6: an atom is governed by where it is), and the shell cannot know ahead whether it will (P21 has no request): above "Move here" the sheet says, in `--soft` at `--text-small`, "Who can see it may change to who can see “<folder>”, unless it is shared on its own."; where "Move here" is not pressable, its reason is said there instead, in the same style: these lines are not failures A move that changes what governs it asks `atom.share` on it; refused, it is said (MK10). Moved, the shell shows the list it was moved from, without it, as after a delete, and a `Banner` says "Moved to “<folder>”." with "Show", which goes to it where it is now, at its own address (SC1); the Banner goes when the view changes or the next change is made. |
| MK7 | **Move to Bin, Undo toast, `/atoms/bin`, and permanent Delete.** `Move to Bin` sends `DELETE /api/v1/atoms/:id?bin=required`. When accepted, the shell updates the list immediately, steps up if the deleted atom was directly open at `/atoms/<id>`, moves keyboard focus to the surviving neighbour row, which is drawn as chosen where the atom was the chosen one, or to the pane or the title where no such row is drawn, and shows a dark floating Undo toast (`10 s`, paused on hover/focus, shortening very long atom names in the middle on screen so the ending and `"moved to the Bin."` remain visible while announcing the full name to screen readers, outlined in forced-colors mode, and hidden when printing) whose `Undo` button calls `POST /api/v1/bin/:id/undo` (restoring with shares intact and returning keyboard focus to the restored row once its folder is up to date, its rows staying on the screen meanwhile; a press, a key other than a bare modifier, a focus moved elsewhere or another view gives that up, and the pane or the title takes the focus only where it was lost). If the server refuses Bin (`bin.not_allowed`, `bin.full`, `bin.too_large`), a single-item delete falls back to the permanent Delete confirmation sheet (`Cancel` focused, Enter ignored, saying it cannot be undone). `/atoms/bin` (linked at the bottom of the first level, Explorer tree, Phone root, the `…` options menu across Columns, List, Tiles, Explorer when the tree is folded, and phone subfolders — omitted in Focus, in Explorer while the tree is visible, and on Phone root where inline Bin already appears, and omitted from Phone root `More` while its rows load — and `⌘K` Places) shows a bold `"Bin"` crumb, `"What you delete stays here for 30 days."` once: at the top, or inside the tall empty state where one's own empty Bin was first drawn alone (a shared list that comes later is added below it), `"Your Bin"` (`GET /api/v1/me/bin`; its heading only when `"From shared places"` is shown too), and for administrators when non-empty or failed `"From shared places"` (`GET /api/v1/bin`, showing `"Try again"` on failure while keeping the section with `Waiting`, the empty own-Bin line steady, and after a retry in either section the focus in it, back on `"Try again"` where it failed again, or on the title where the section is gone), waiting until both lists have answered (for at most 1 s before drawing what has arrived, fixing the top shape for that visit so a late shared list only appends below and no button moves; one's own list, where it is the late one, fills in above) before the first drawing so rows never shift under a press. Each row shows `"From <folder>"` only when its `from_parent` is readable, its days-left countdown only from seven days before expiry, and on a phone a row with nothing else to say shows `"Deleted …"`, `Restore` directly on the row (reporting any un-restored `former_shares` names and offering a `"Show"` link to the restored atom), and `Delete for good` inside the row's `"…"` menu (opening confirmation); `Empty Bin`, with confirmation, stands beside the note, or in each section's heading when both are shown; one's own Bin with nothing in it beside a shared one, where both were drawn together, is a single line, `"Your Bin is empty."` (UX15). |
| MK8 | **One shared action list across every door and screen size.** `src/shell/atoms-actions.ts` computes one resolved action list (`Open` + `Open with` when 2+ apps open a single readable file, marking the default `usual`; `Focus` or `Leave Focus` for one readable, unprotected folder outside Bin — never a document, a protected folder, or several chosen; `Rename`, `Duplicate`, `Move to…`; `Copy link`, `Info`; `Move to Bin`) for all three doors — right click (including keyboard `ContextMenu` / `Shift+F10` anchored beside the row), touch long press (~500 ms, cancelling on >10 px drift and guarding against release backdrop clicks), and the row's `"…"` button (always shown on touch except in the Explorer tree and in a column 12.75 rem wide or less, where it shows on the chosen or menu-open row; shown on hover/focus/selection/`.menu-open` on fine pointers; lying over the end of the name in the Explorer tree (after the Draft mark, where there is one) and in such a column, with the row's ground fading beneath it, where the Draft mark is a dot) — as well as the multi-select bar (floating at the bottom on desktop/tablet with 0 px row shift; bottom bar in Phone Select mode, stacking cleanly with the Undo toast in one foot without overlap at large text sizes such as 200%, with the foot's measured height clearing the last row across List, Columns, Tiles, Explorer tree, Bin, protected lists, and the details inspector — growing immediately and shrinking only once scrolled clear of that room or when leaving the view so rows never jump). On desktop/tablet the active folder's top bar also offers `Focus` (and Phone's folder `"…"` More sheet offers `Focus` outside Focus — including when My Atoms stands alone — and `Leave Focus` while in Focus), the Focus desk head offers `Leave Focus`, and choosing a neighbour folder in the desk head moves Focus in one step. On Apple systems, `⌥F` targets the chosen focusable folder, else the standing focusable folder (silent while the chosen item is still loading, when neither is focusable, with multi-select, or in Bin). Desktop/tablet opens a floating popover menu that focuses its first item once positioned and visible, supports `ArrowDown`/`ArrowUp`/`Home`/`End`/`Tab`/`Escape`, and repositions when the window or main pane changes size; Phone opens a bottom action sheet (`<dialog>`). Either closes cleanly while recovering focus to the list or title if its button disappears, if its parent folder returns `403`/`404`, or if a target is missing from a completely loaded list — staying open while a paginated folder or root list still has more pages (`entry.next !== null` or `levels.moreRoots`) so live refreshes never close a menu prematurely. In phone Select mode, tapping a row ticks that row alone. With Info open, selecting several items shows the count and stacked actions inside Info (*Move to Bin* last), and the floating `SelectionBar` appears only when Info is closed. The Information panel (`inspector.tsx`) opens the shared `"…"` menu beside the name (omitting `"Info"` while Info is open) under the exact same `MK2` permission checks. Choosing `"Open with"` from a row's menu in List, Tiles, Columns, or another Open file pushes a history step so Back returns to the list and focuses the permission notice's button when consent is needed. |
| MK9 | **What is shown after a change comes from the answer, and is said.** A made, renamed, moved or deleted atom is drawn from what the API answered, in the same moment, in every view that shows it; a row goes where the API's order puts it (H14), so that it does not move on a reload; a live update of the same change, after it (LV6 to LV8), changes nothing more. A view scrolls only as far as brings a new or renamed row into view, in its pane on a wide screen (UX20). Each change is said to a reader of the screen as it is shown ("“<name>” was created.", "Renamed to “<name>”.", "Moved to “<folder>”.", "“<name>” was deleted."); where a `Banner` says the change (a move), it is what is said, and the sentence is not said a second time, and the focus goes to the new folder's row, back to Info's `"…"` button (or the renamed row), to the Banner's Show, and after a delete to the row that took its place (the next, else the one before, else the pane, or the view's title). |
| MK10 | **A change that fails is said in its sheet.** In a person's words, with what was typed kept and the sheet open; these sentences are the sheets' own, over the shell's general ones (UX6, `words.ts`): a name (MK4); the atom changed (MK5); the atom, or a move's folder, no longer there or no longer to be seen (`atom.not_found`, W3: one sentence for both, as LV7 says it: "What you were viewing is no longer available.", "That folder is no longer available."; a folder to make in or move into gone, `atom.parent_not_found` (H1, H10), that same sentence; where it is the atom that is gone, the sheet's only action is "OK", which closes it and shows the list it was in, as after a delete, MK7); `permission.denied` by the permission W4 names: `atom.share` on a move, "Moving it there would change who can see it, which you may not do."; `atom.delete` on a delete, "You can't delete “<name>” or something in it. Nothing was deleted."; else "You can no longer change this."; what Atom keeps (`atom.kept`, W17, A49: "avioos keeps this as it is."); a type that does not take it (`type.refused`: on a make or a move, T6, "“<folder>” doesn't take this."; on a rename, T5, "Its type doesn't allow this change."); a move under itself (`atom.cycle`, H11: "A folder can't go inside itself.") or too deep (`atom.too_deep`, H17: "That folder is too deep."); a delete of too much at once (`atom.too_many`, W23: "This holds too much to delete at once."); a session ended (`session.ended`, A7, A8) and Atom out of reach, where the sheet's action becomes "Try again" (UX5). Where pressing again cannot change it (a permission refused, what Atom keeps, too much to delete), the sheet's action goes and its way out says "OK". A change is never said done before the API answered it. A delete refused for what is below tells that something lies there that the person may not delete, whether or not they can see it, as a name taken does (W6); the words say no more than that. |
| MK11 | **Immediate reversible actions, confirmation for permanent actions, and guarded keyboard shortcuts.** Reversible actions (`Duplicate`, `Move to Bin` with Undo toast) run directly on click without an extra modal dialog; permanent deletions (`Delete` fallback, `Delete for good`, `Empty Bin`) always confirm in a `danger` sheet with `Cancel` focused. In Atoms lists/tree/columns/tiles (outside inputs and open dialogs), `F2` opens Rename for a single eligible item, `⌘⌫` on Apple platforms and `Delete` elsewhere runs Move to Bin (plain `Backspace` does nothing; `ev.repeat` is ignored so holding the key never sweeps multiple items; a 500 ms guard ignores Move to Bin right after keyboard focus returns to the list/tree from outside, while a person's own `pointerdown` on an Atoms row clears the guard immediately), and `Escape` clears multi-selection. Move to Bin's key takes only what is drawn as taken. While rows are selected, one or more, it acts only when the row with the focus is one of them. With none selected, it acts on the row with the focus if that row is the chosen one, or if its focus ring was drawn before the key was pressed, the row is in sight, and no other row in its list is drawn as chosen; so too in the rows of a folder shown in Explorer. (`Delete` itself makes the browser draw the ring, so the first press on a row with no ring only draws it.) Otherwise it does nothing. A selection ended by hand (`Escape`, *Cancel* in Info or the bar, its last row pressed again with `⌘` or `Ctrl`) gives the focus back to the chosen row where that is in sight. Else the focus stays on the row one is at, or, where it was on a button that disappears with the selection, goes to the title: ending a selection never scrolls. In List and Tiles a selection is let go when another folder is shown, however one comes to it, and in every view when the window goes from the wide layout to the phone's or back (UX1). Sheet actions wait after 100 ms (`UX5`), never double-submit, and keep the sheet open while in flight (except the consent sheet, where refusing works at every moment, `SH13`). An action over several items asks before each one whether the same session still stands; after a sign-out the rest is left alone. |
| MK12 | **The design system gains what these sheets ask.** `Sheet` is a form whose non-danger action alone submits it (Enter in its field is its action; a `danger` primary action is never `type="submit"` — `Sheet` always opens with focus on Cancel and ignores form submit so Enter never triggers a destructive action; Cancel and every other control are never a submit: Enter on a focused button presses that button, so Enter on Cancel cancels) shown as a modal dialog (the page behind it inert), giving the focus, in the press that opens it, to Cancel (always when `primary.danger` is true), to its field (selected), or to the control it names; it is at most the height of the visible viewport and above the screen's keyboard (`visualViewport`); what lies between its title and its actions scrolls as one and nothing in it is cut, the title, the line under it and the actions keeping their whole height; a sheet one walks in (MK6) is `tall`, one size; a sheet's line about its action is held just above its actions, and where it is a list of places the way up and the place's name are held under its title: neither scrolls with the list. A sheet is on `--pane` and a group of rows in it on `--sheet-group`, a step above, held to AA with the ink, `--soft`, `--accent-ink` and `--danger` in the light and the dark. `Field` has an error line under it (`aria-invalid`, `aria-describedby`, `<AlertIcon small />`) plus optional `description`, `"Optional"` caption, and `hint` lines (AS13). `Button` has `disabled`, the kind `danger` (an opaque quiet red fill, `--btn-danger`, no edge, its word in `--danger`, held to AA on that fill at rest, on hover and pressed, light and dark, in `shell-design.test.ts`), and `--on-accent` styling for `.button.primary .spinner` (AS14). `EmptyView` (in `ui/empty-view.tsx`) has an action, `sign="waiting"` (AS12), and `sign="activity"` (AC9). `Row` has an action form (MK8: its word in `--accent-ink` or `--danger`, no sign of a kind, no chevron), `checked` (`aria-current="true"` with a trailing check mark, AC10), and rich `detail` content. A top bar's controls never cover its title, with a title longer than the bar: the controls at its end keep their room. |
| MK13 | **The words of the sheets name the atom.** A sheet's title says which atom it acts on ("Rename “<name>”", "Move “<name>”", "Delete “<name>”?"), so that a reader of the screen hears it as the sheet opens. A name in a sheet, a Banner or what is said to a reader of the screen is someone's text: in a sheet's title it is shown on two lines at most and in the move's Banner on one, cut with an ellipsis after that; everywhere (titles, lines, failure sentences, Banners, what is said, and the names a reader of the screen hears) it is isolated from the words around it by Unicode's isolates (U+2068 and U+2069, what `<bdi>` does in markup), its control characters shown as signs (␀ to ␟, and ‹U+202E› for a mark of direction) and never acted on; the words that say what will happen never come from it. |

## What it is not

| | |
| --- | --- |
| Drag and drop | Drag-and-drop moving is later; `Move to…` (single and batch) covers moving across every viewport and input method. |
| Editing fields | The inspector shows fields (UX17); editing them is a part of its own, with the types (`the-types.md`). |
| Changing System | No request changes the seed's folders (W17); an administrator changes what may be changed below them over the API (MK1). |
| Sharing | Who may see and change an atom (`Share…`, `"Shared with"`, grant lists, W16) is a part of its own and intentionally omitted from menus. |
| A language-specific order of names | Rows come in H14's natural, case- and accent-folded order (`drafts` before `Work`, `New folder 2` before `New folder 10`). Per-language collation remains open (`open-questions.md`). |
| One request for several permissions | Resolving an atom's actions asks `can` up to four times (`atom.edit`, `atom.delete`, `atom.share`, and `atom.create` on its parent for `Duplicate`); one request for several permissions, or P19's second permission on a list, is a question for the API. |

## What other rules say

| | What it says |
| --- | --- |
| W3, W4, W8, W11 (`the-api.md`) | the shell uses `POST /api/v1/atoms`, `PATCH` with `If-Match`, `POST …/move`, `DELETE` and `can` as any client does, with a session and its guard (W11); a hidden atom is not there (W3), a refusal names its permission (W4), a rename says its revision (W8) |
| W15, A49 (`who-is-asking.md`) | one's directory is found by its name; it stays where it was made: MK1 offers no change of it |
| W17, T11 | the seed's folders and Atom's own types are kept: MK1 offers no change of them |
| W23, P22 (`permissions.md`) | a delete asks `atom.delete` below, with a limit: MK7, MK10 |
| P18, P21 | on a system atom `atom.*` is asked as `system.*`; a move that changes what governs an atom asks `atom.share`: MK2, MK6, MK10 |
| R3, R7, R13 (`the-record.md`) | a name required and at most 255 bytes, well-formed; an update replaces the doc: MK4, MK5 |
| H2, H9, H11, H12, H14, H17 (`the-hierarchy.md`) | a name a sibling has, a move under itself, everything below deleted, the order of names, 64 levels: MK4, MK6, MK7, MK9, MK10 |
| T6, T12 (`the-types.md`) | a folder's type may refuse a child: MK10's `type.refused` |
| UX3, UX4, UX5, UX6, UX8, UX9, UX11, UX15, UX17 (`the-shell-for-people.md`) | sizes and names (MK8), waiting (MK11), a failure in words (MK10), the top bar's check (MK12), My Atoms alone (MK1), a folder's ⓘ now in More (MK3), an empty folder's action (MK3), the inspector's parts (MK8) |
| SC1, SC2 (`the-shell-screens.md`) | an atom keeps its address when moved (MK6); every atom shown has its root got (MK1) |
| LV6 to LV8 (`the-live-updates.md`) | a live update of a change the shell made changes nothing more (MK9); the words for an atom no longer there are LV7's (MK10) |
| `words.ts` | its sentence for `atom.name_invalid` says a name too long or not well-formed text (R13), no more; the sheets' sentences are MK4's and MK10's |

## Where it is tested

`src/server/shell-changes.test.ts` and `src/server/shell-atoms-actions.test.ts`, in headless Chrome across desktop (1,280×800), tablet (820–900×1,180 touch), and phone (390×844 touch):

| Rule | The test shows |
| --- | --- |
| MK1 | as an administrator, for whom `can` holds: no action and no `+ New` on System's root, on a folder below `triggers`, on another person's directory, nor on an `atom.user.directory` made elsewhere; as Ada, none on her own directory, though she holds every permission on it, nor on an atom she may list and not get (W7); all on her own document; `+ New` in the top bar at `/atoms` where it is My Atoms alone |
| MK2 | below a root that is not the seed's: a read-only user (Bob) sees only `Open`, `Copy link`, and `Info` (zero `Rename`, `Duplicate`, `Move to…`, `Move to Bin`, or `Share…`); one who may edit and not share sees `Rename` alone; one who may also share sees `Rename`, `Move to…`, and `Move to Bin` |
| MK3 | `+ New` opens `New file` / `New folder` with focus on `New file` once positioned and visible, `ArrowDown`/`Home`/`End`/`Tab`/`Escape`, repositioning on window or main-pane resize, and closing when its button disappears; `New file` prefills `"Untitled.md"` with `"Untitled"` selected, updates the live kind hint via shared `inferFileType` (`FL12`), creates the typed file, and opens straight into Edit mode with focus and caret in CodeMirror (`Input.insertText` writes without clicking); `New folder` prefills `"New folder 2"` when taken, keeps a name typed as the first free name arrives, creates `atom.folder`, and focuses the new row without entering it |
| MK4 | an empty name on submit and on a person's press of Create (said, the field keeping the focus), 200 "é" (400 bytes: too long), a name a sibling has (`aria-invalid`, the text kept): each said under the field; spaces at the ends taken off; Rename not pressable while unchanged |
| MK5 | another's change to another field while the sheet is open: the rename sent again, their field kept; the new name in the inspector, its row, the crumbs and the page's title, the focus back on Info's `"…"` button; another's rename meanwhile: said, the text kept, the next press renaming it; the same from a row's menu |
| MK6 | single and batch Move (`BatchMoveSheet`): begins in the atom's own folder, Move here not pressable and nothing said; My Atoms at top with no way above when mine-only; fixed sheet height with scrolling list; into another folder shows visibility note, moves sequentially, clears selection, and shows Banner + `Show` |
| MK7 | `Move to Bin` sends `DELETE /api/v1/atoms/:id?bin=required`, steps up when directly open, moves focus to the surviving neighbour (never `body`; `src/server/shell-atoms-views.test.ts`: after a file open by its own address, the neighbour is drawn as chosen; where no row is left, the pane or the title, where the key takes nothing), and displays the dark floating Undo toast (unclipped at 100% and 200% text on a phone, with middle-shortened long names on screen and the full name for screen readers, forced-colors outline, hidden when printing; restores and returns focus to the restored row once the refreshed folder arrives — through a bare Shift, and not where the focus was moved to another row before Undo answered; `shell-atoms-actions.test.ts`; its rows kept meanwhile, a first load still said to be loading: `shell-focus-atoms.test.ts`); refused `?bin=required` (`bin.not_allowed`) falls back to the permanent Delete confirmation sheet; `/atoms/bin` shows bold `"Bin"` crumb, `"What you delete stays here for 30 days."` once at the top (including when an administrator's own Bin is empty and `"From shared places"` has items), days-left countdown at 7 days and hidden at 8 days, `"Deleted …"` on a phone when a row has nothing else to say, readable-only `"From <folder>"`, `Restore` with `former_shares` names and `"Show"` link, row `"…"` `Delete for good` confirmation, and `Empty Bin` confirmation (with `"Your Bin"` omitted and `"Empty Bin"` beside the note when only own Bin is shown, and both `"Your Bin"` and `"From shared places"` headings flush with rows when shared items are shown; `src/server/shell-same-place.test.ts` checks the dual-heading alignment, failed shared Bin `"Try again"` stability (focus on the title when the shared part goes, kept in one's own part, back on `"Try again"` after a second failure, and a late shared part that moves nothing), and Phone root `More` omitting `Bin` while loading); Focus hides `Bin` from the `…` options menu (`shell-focus-atoms.test.ts`, `shell-focus-entry.test.ts`, `shell-focus-views.test.ts`) |
| MK8 | right click, touch long press (~500 ms, staying open on finger release + trailing backdrop click on tablet and phone), and row `"…"` (staying visible via `.menu-open`) render the exact same resolved action list; `Open with` with `"usual"` appears when 2+ apps open a file type (desktop popover & expandable phone sheet); desktop menus focus their first item once positioned and visible, keep focus across live updates, reposition on window resize and sidebar rail transitions (1100 → 1280), and close while recovering focus on remote row delete (including point-anchored right-click menus, phone action sheets, and the affected or last column in Columns), parent folder deletion (`403`/`404`), or anchor disappearance (staying open when a target leaves page 1 of a paginated folder with `entry.next !== null` or paginated roots with `levels.moreRoots`, and keeping the row and open menu when renaming a row past page 5 of a fully loaded >500-row folder); floating desktop multi-select bar causes 0 px row shift and follows `--page-start` while Undo toast and Selection bar stack without overlap at 200% phone text, hold clearance (including for a second pane scrolled into it) until scrolled away, view switch, or navigation after toast expiry so rows never jump, and clear the last row across List, Columns, Tiles, Explorer tree, phone first-level Bin, Bin, protected lists, and the Columns inspector; phone Select mode ticks only the tapped row (`shell-atoms-actions.test.ts`); phone selection bar hides while a file is read on Forward over `PhoneRead` (keeping the ticks) and acts on live renamed atoms; phone rows draw one single inset hairline; Focus and Leave Focus across bar, row menu, Phone `"…"` More (including My Atoms), and desk head neighbour switching (`shell-focus-atoms.test.ts`, `shell-focus-entry.test.ts`, `shell-focus-views.test.ts`) |
| MK9 | immediate view updates on create, duplicate, rename, move, bin, and undo; keyboard focus recovery after Move to Bin (surviving neighbour), Undo (restored row once refreshed folder arrives; `shell-atoms-actions.test.ts`, `shell-atoms-views.test.ts`), Bin Restore (next entry), Edit (editor caret), and Done (`Edit` button); direct-link Previous/Next updates the URL via `replaceState` so reload keeps the stepped-to file |
| MK10 | a delete refused for something below (P22): its sentence, nothing deleted, the action gone and the way out "OK"; an atom deleted while its Rename sheet is open: "What you were viewing is no longer available.", OK alone, to the list it was in |
| MK11 | `Duplicate` runs immediately from the menu; `F2` opens Rename; plain `Backspace` does nothing; `⌘⌫` (Apple) / `Delete` (elsewhere) moves to Bin after the 500 ms focus-return guard and ignores `ev.repeat`; `src/server/shell-atoms-views.test.ts`: with one row selected and the focus on another the key takes nothing; a selection ended by hand leaves the focus on the chosen row, which the key then takes; a selection goes with its folder, also when the other folder is reached by Search; a row of a folder shown in Explorer whose focus is not drawn, as after Move to Bin with the mouse, is not taken, with `⌘⌫` nor with `Delete`, and a second press, the focus now drawn, takes it; nor is a row whose focus is drawn but scrolled away; where the chosen file has no row yet, a view just shown takes the focus itself, and there the key takes nothing; Escape in a long folder leaves the scroll and the focus where they were; and *Cancel* there gives the focus to the chosen row in sight, else to the title; `src/server/shell-panes.test.ts`: a selection is let go when the window is made narrow; `src/server/shell-consent.test.ts`: a busy Delete sheet re-opens on forced native close and restores focus to Cancel; `src/server/shell-changing-actions.test.ts`: signing out after the first item stops Duplicate, Move, Move to Bin, and Undo, pre-import Move to Bin captures press, and late closes affect only their own dialog or sheet |
| MK12 | the sheet a modal dialog (`:modal`), its field focused for non-danger sheets, Cancel focused and Enter ignored for `danger` primary sheets (`src/server/shell-sheet.test.ts`, `shell-vault.test.ts`, `shell-agents.test.ts`); `--danger` and `--sheet-group`'s pairs held to AA (`shell-design.test.ts`); a phone's top bar keeps its controls clear of a title longer than the bar; empty Bin shows its own sign centred in the pane (`shell-atoms-actions.test.ts`) |
| MK13 | a name holding quotes, new lines and a right-to-left override: in the Delete sheet's title isolated, its new lines and override shown as signs, the sheet's own words whole; a name a sibling has, and another's rename, said isolated in their failure sentences |

Not in a test: MK1 on an atom listed and not got by one who could edit it; MK2's share without
delete; MK4's field attributes, and a rename comparing names trimmed; MK5's
second `412`, its announcement and an open app's band after a rename; MK6's way up and its name
read, and its Banner going when the view changes; MK9 with the watch closed and
a later live notice of the same change changing nothing; MK10's other sentences, a move's gone atom told from
its gone folder, and Try again; MK11's action pressed once, its wait shown after 100 ms, a press
outside the sheet, and the sheet staying while busy; MK12's height within the visible viewport
and above the keyboard, `aria-describedby`; MK13's isolation in labels and Banners.

## In the code

`src/shared/file-type.ts` holds `inferFileType` and `inferredFileKindWords` shared between MCP file tools (`src/server/mcp/files.ts`) and the shell (`NewFileSheet`). `src/shell/changing.ts` holds MK1 (`changeable`, `makeableIn`), MK2 (`useHeld`, `can`), lazy loader `loadChangingActions` (binding each press to the signed-in person and sign-out generation), shared menu/dialog signals (`atomMenu`, `actionDialog`), and change notifications (`tell`, `onChange`, `changedList`, `focusRow`). `src/shell/changing-names.ts` holds MK4's pure synchronous name helpers (`trimmed`, `nameWrong`, `newFolderName`). `src/shell/changing-actions.ts` holds MK10's sentences (`failureOf`) and the mutation requests (`makeFolder`, `makeFile`, `duplicateAtom`, `rename`, `moveInto`, `moveToBin`, `undoBin`, `remove`), loaded lazily after Atoms draws (tested in `src/server/shell-changing-actions.test.ts`). `src/shell/atoms-actions.ts` holds the single shared action & permission resolver (`resolveActionsForTargets`), multi-select signals, touch long-press tracker + backdrop release guard, platform shortcuts (`F2`, `⌘⌫` / `Delete` with 500 ms focus-return guard), and Move-to-Bin / Undo / Duplicate / Batch-Move executors. `src/shell/ui/action-menu.tsx` & `action-menu.css` draw the desktop/tablet floating popover and phone bottom action sheet; `src/shell/ui/selection-bar.tsx` & `selection-bar.css` draw the floating multi-select bar; `src/shell/views/atoms-selection-bar.tsx` gives the bar the actions allowed for every chosen atom and exports `AtomsFoot` (the single fixed foot stacking `UndoToast` and `SelectionBar`); `src/shell/ui/undo-toast.tsx` & `undo-toast.css` draw the Undo toast and `Foot`; `src/shell/ui/foot-room.ts` manages `--foot-height` bottom clearance (growing immediately, holding while any pane or the phone page stands scrolled into the room, and releasing on scroll away, view switch, or visit change); `src/shell/views/atoms-menu.tsx` wires the Atoms action menu, `+ New` menu, `NewFileSheet`, and `BatchMoveSheet`; `src/shell/views/atoms-menu.css` says when a row's "…" shows and styles the phone's select box; `src/shell/ui/action-menu.css` styles how "…" looks; `src/shell/views/atoms-bin.tsx` & `atoms-bin.css` render `/atoms/bin`; `src/shell/views/changes.tsx` holds `NewFolderSheet`, `RenameSheet`, `MoveSheet`, and `DeleteSheet`. Tested end-to-end in `src/server/shell-changes.test.ts` and `src/server/shell-atoms-actions.test.ts`.

## Related

- `the-shell-for-people.md`: the shell's rules for people, UX1 to UX19; `the-shell-frame.md`: its frame on a wide screen, UX20 to UX23
- `the-shell-screens.md`: its addresses (SC1, SC2)
- `the-api.md`: the requests the shell makes, W8's revisions
- `the-hierarchy.md`: names among siblings, moves, deletes
- `permissions.md`: what governs an atom, what a delete asks below
- `the-live-updates.md`: how the views follow changes others make
- `the-asks.md`: Waiting forms reusing `Sheet`, `Field`, `Button`, and MK13 BiDi text sanitization (AS11 to AS14)
