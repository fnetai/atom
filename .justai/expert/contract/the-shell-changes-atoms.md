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
  Part of step 7: a person makes a folder, renames, moves and deletes atoms in the shell, not
  only over the API. Rules MK1 to MK13, built. What may be changed is
  what is below one's own directory and below the roots other than the seed's, never System
  nor a person's own directory; an action is drawn only where its permission is held, and what
  `can` cannot tell ahead is said when the API answers; a new folder, a name and a place are
  asked in a sheet; a delete is said before it is done and cannot be undone (Atom has no Bin
  yet); a rename says the revision the inspector read, so that two people do not overwrite each
  other; the view shows the change at once, from the API's answer, and tells a reader of the
  screen.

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

  - "Where is the ⓘ of a folder on a phone?"
  - "How do I see a folder's inspector on a phone?"
  - "What is the ⋯ button on a folder?"

  # Noun/keyword phrases
  - "New folder"
  - "Rename"
  - "Move to"
  - "Move here"
  - "Delete"
  - "More"
  - "rules MK1 to MK13"
  - "atom.name_taken"
  - "atom.changed"
  - "atom.kept"
  - "If-Match"
  - "folder picker"
  - "shell-changes.test.ts"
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
  - "A name is needed."
  - "This name can't be used."
  - "That folder is no longer available."
  - "avioos keeps this as it is."
  - "A folder can't go inside itself."
---

# The shell changes atoms

A shell that only reads, where to make, rename, move or delete an atom a person has to go to the
API, is a viewer, not a home: a home cloud's owner makes folders in it. This part gives the shell the four things
every file manager has, the same on a phone and on a desk, held to what the API decides
(`the-api.md`, W3, W4, W8, W11, W15, W17, W23; `the-hierarchy.md`, H2, H9, H11, H12, H17;
`permissions.md`, P18, P21, P22; `who-is-asking.md`, A49): the shell asks, the API decides, and
the shell says what came of it in a person's words.

```text
a phone, a folder                    a document's inspector            a sheet
┌──────────────────────┐             ┌──────────────────────┐         ┌──────────────────────┐
│ ‹ My Atoms  Work  ⋯ 🔍│             │ Kind        Document │         │ Rename “Report”      │
├──────────────────────┤             │ Changed  Today 08:00 │         │ ┌──────────────────┐ │
│ 📁 2026            › │             │ [ Open in Viewer   ] │         │ │ Quarterly report │ │
│ 📄 Quarterly report  │             │ Rename               │         │ └──────────────────┘ │
└──────────────────────┘             │ Move to…             │         │ [Rename]   Cancel    │
 ⋯ More: New folder, About “Work”    │ … fields, source …   │         └──────────────────────┘
                                     │ Delete        (red)  │
                                     └──────────────────────┘
```

## What is decided, and why

| | Why |
| --- | --- |
| **Below one's own, and below others' roots one is let change.** | The shell offers a change only where the API would make it, and never where Atom keeps what is there: the seed's folders, which no request changes (W17), and a person's own directory, which Atom finds by its name and keeps where it was made (A49, W15). An administrator may rename a directory over the API to put a removed user's away (A49); the shell does not offer it. |
| **Drawn only where it can be done; said where it could not.** | An action always drawn and then refused teaches a person to distrust every button. The shell asks whether a permission is held (`can`) and draws only what is. `can` answers for one atom alone: what a move asks when it would change who can see the atom (P21) and what a delete asks of what is below (P22) cannot be known ahead, so they are said, truly, when the API answers. |
| **A sheet asks, a sheet says.** | A name typed into a sheet, with what is wrong said under the field and what was typed kept, works the same with a finger, a keyboard and a reader of the screen; a name typed into a row of a list does not, on a phone. |
| **Delete, said first, permanent.** | Atom keeps no removed atom (H12), and whether it keeps earlier docs is open (`open-questions.md`). Until a Bin is designed with the kernel role, deleting is permanent, for everyone who can see it, and the shell says so, in words, before it is done. It is called Delete: Remove is taking something out of a collection while it still is. |
| **A rename says what the inspector read.** | An update replaces an atom's whole doc (R7). The shell sends the doc the inspector read, with the new name, saying its revision (`If-Match`, W8): what another wrote in between is never overwritten. |
| **The change is shown from the answer, and said.** | The view shows what the API answered at once, not when a live update comes (`the-live-updates.md`), and tells a reader of the screen what was done. |
| **Two controls at a phone's top bar.** | A phone's top bar holds the way back, the title and two controls at most; a third covers a long title. A folder's ⓘ becomes "More", which holds New folder and the inspector. |

## The rules

| Rule | |
| --- | --- |
| MK1 | **What the shell changes.** The shell makes folders in, and renames, moves and deletes, atoms below a person's own directory, and a root other than the seed's that one may see, with what is below it. It offers none of these for the seed's roots and what is below them (System, UX9; W17), apart from what is below one's own directory; nor for a person's own directory itself or any atom of `atom.user.directory` (A49); nor for an atom listed and not got (W7: it has no doc). An atom's root is the first id of its path, and is the seed's where its urn is one of UX9's five; SC2 has every atom shown with its root got, but for what is in one's own directory, known by its path holding the `directory` of `GET /api/v1/me` (W15), whose root is not asked (SC2, UX9). These limits are the shell's choice of what to offer, not a protection: the API lets whoever holds a permission make the change from any client, and keeps what it keeps itself (W17, A49). New folder is offered in a folder's list; at Atoms' first level only where `/atoms` is My Atoms alone (UX9), and so in My Atoms. |
| MK2 | **An action is drawn only where its permission is held.** Before it draws an action the shell asks `can` (`GET /api/v1/atoms/:id/can/:permission`): `atom.create` on the folder for New folder, `atom.edit` on the atom for Rename, `atom.delete` and `atom.share` on it for Move to… and Delete: `atom.share` is what a person holds on what is theirs (their directory's grant list makes them its owner), so that one a folder was shared with is offered neither to take it out of its owner's place nor to delete it for its owner, in a shared folder; an atom with another's grant list lies in one's own directory only where its owner or an administrator put it there, and is not offered either. What is not held, or not yet known, is not drawn. `can` answers for that atom alone: what else a change asks (`atom.share` on a move that changes what governs the atom, P21; `atom.delete` on what is below it with a grant list of its own, P22; what Atom keeps) is said when the API answers (MK10). |
| MK3 | **New folder.** Where a folder's list is the view in a stack and New folder is offered there, its top bar's ⓘ is "More" (an ellipsis in a circle, named "More for “<name>”"), whose sheet lists "New folder" and then "About “<name>”" (its inspector as the ⓘ showed it, UX11); where New folder is not offered, More would hold About alone, and the top bar keeps the ⓘ; in columns, the top bar has a button "New folder", in words, which makes it in the folder whose list is last on the way (the folder chosen last, or the parent of the document chosen last); an empty folder's view (UX15) has "New folder" under its words. Pressed, a sheet "New folder" says under its title where it is made ("In “<folder>”") and asks for its name, the field filled with "New folder", or the first of "New folder 2", "New folder 3" and on that no row of the folder's first page has, and selected; "Create" makes an atom of `atom.folder` (`POST /api/v1/atoms`). More's sheet closes as the New folder sheet opens, in the same press, so that the field's focus and the keyboard come with it (MK12). Made, in columns it is chosen as a press chooses it (its address, its empty column, its inspector), its row taking the focus; in a stack its row is brought into view, marked until the next press, and takes the focus; neither goes into it. |
| MK4 | **A name is asked well.** White space at a name's ends (as JavaScript's `trim` takes it: spaces, tabs, no-break spaces, new lines) is taken off; a name of it alone is empty; a rename compares names so taken. The field says what is wrong under it (`aria-invalid`, read out as it comes): before anything is sent, an empty name when the action is pressed ("A name is needed.", R3 `atom.name_required`) and a name longer than 255 bytes ("This name is too long.", R13 `atom.name_invalid`); after, a name a sibling has ("“<name>” is already used here. Choose another name.", H2, `atom.name_taken`) and text that is not well-formed (R13, "This name can't be used."). What was typed is kept and the field keeps the focus. Enter does what the sheet's action does. In a rename, the action is not pressable while the name is the one it has. The field asks for sentences, no corrections and no spelling marks (`autocapitalize`, `autocorrect`, `spellcheck`), and its key says done (`enterkeyhint`). |
| MK5 | **Rename.** The inspector has "Rename" where MK2 lets it. Pressed, a sheet "Rename “<name>”" asks for the name, the field filled with it and selected. Its action, "Rename", sends the doc the inspector holds with the new name, saying the revision the inspector read (`PATCH` with `If-Match`, W8). Where the atom changed since (`412 atom.changed`), the shell gets it again: where its name is the one the inspector showed, it sends again with what it got, unseen; once (a second `412` is said as a rename by another); else the sheet says under the field "Someone renamed this “<their name>” while you were here.", keeps what was typed, and the next press sends with what it got. Renamed, the new name is shown at once wherever the atom is: the inspector, the top bar, its row (where the API's order puts it, H14), the crumbs, the page's title (UX4) and the band around an app's frame (SH17). |
| MK6 | **Move to….** The inspector has "Move to…" where MK2 lets it. Pressed, a sheet "Move “<name>”" one size whatever it shows, so that its title and action stay under the thumb, shows the folders one may move it into, beginning at the folder it is in: that folder's name as its heading, its folders as rows, a way up to its parent (the top bar's chevron and the parent's name, read "Back to “<name>”"), and at the top, called Atoms, My Atoms and the other roots one may get and list (never System, MK1); where Atoms' first level is My Atoms alone (UX9), the top is My Atoms, with no way above it. A folder pressed opens its folders in the sheet; where there is none, the sheet says "No folders in “<folder>”." The atom itself, where it is a folder, is shown, with "The one you are moving" under its name, in `--soft`, and cannot be opened (`aria-disabled`): the sheet never goes inside it. "Move here" (read "Move to “<folder>”") moves it into the folder shown (`POST /api/v1/atoms/:id/move`); where it is not pressable the line above it says why (in its own folder, as the sheet opens, "Move here" is not pressable and nothing is said): "You can't add to “<folder>”." (`atom.create` not held, asked as MK2 asks). A move may change who can see the atom (P6: an atom is governed by where it is), and the shell cannot know ahead whether it will (P21 has no request): above "Move here" the sheet says, in `--soft` at `--text-small`, "Who can see it may change to who can see “<folder>”, unless it is shared on its own."; where "Move here" is not pressable, its reason is said there instead, in the same style: these lines are not failures A move that changes what governs it asks `atom.share` on it; refused, it is said (MK10). Moved, the shell shows the list it was moved from, without it, as after a delete, and a `Banner` says "Moved to “<folder>”." with "Show", which goes to it where it is now, at its own address (SC1); the Banner goes when the view changes or the next change is made. |
| MK7 | **Delete.** The inspector has "Delete", last, after its source, in `--danger`, where MK2 lets it. Pressed, a sheet asks "Delete “<name>”?" (the name as MK13 shows it), saying first, in words that do not depend on the name, for a document with nothing below it (its list's first page holding none and saying it is the end, P11) "It will be deleted for everyone who can see it. You can't undo this." and for a folder, or an atom with atoms below it, "Everything in it will be deleted too, for everyone who can see it. You can't undo this."; its action, "Delete", a `Button` of kind `danger`, and Cancel, which has the focus, so that Enter cancels. Deleted (`DELETE /api/v1/atoms/:id`, which asks `atom.delete` on it and on what is below it with a grant list of its own, P22, W23), the shell shows the list it was in, without it, replacing in the history the steps at its address (its inspector, its app), so that Back does not lead to it. |
| MK8 | **One place for each action, the same everywhere.** Rename and Move to… are an inset group of action rows in the inspector, after its kind, its time and its Open buttons, before its fields; Delete is an inset group of its own, last, after the source; on a phone and a tablet in a stack and on a desk beside the columns alike. Each is a `Row` of an inset `List` as an action: its word in `--accent-ink` (Delete's in `--danger`), no sign of a kind, no chevron, a field row's height (44 at least, UX3, `--space-3` above and below its word), read by its name (UX4). |
| MK9 | **What is shown after a change comes from the answer, and is said.** A made, renamed, moved or deleted atom is drawn from what the API answered, in the same moment, in every view that shows it; a row goes where the API's order puts it (H14), so that it does not move on a reload; a live update of the same change, after it (LV6 to LV8), changes nothing more. A view scrolls only as far as brings a new or renamed row into view, in its pane on a wide screen (UX20). Each change is said to a reader of the screen as it is shown ("“<name>” was created.", "Renamed to “<name>”.", "Moved to “<folder>”.", "“<name>” was deleted."); where a `Banner` says the change (a move), it is what is said, and the sentence is not said a second time, and the focus goes to the new folder's row, back to Rename, to the Banner's Show, and after a delete to the row that took its place (the next, else the one before, else the view's title). |
| MK10 | **A change that fails is said in its sheet.** In a person's words, with what was typed kept and the sheet open; these sentences are the sheets' own, over the shell's general ones (UX6, `words.ts`): a name (MK4); the atom changed (MK5); the atom, or a move's folder, no longer there or no longer to be seen (`atom.not_found`, W3: one sentence for both, as LV7 says it: "What you were viewing is no longer available.", "That folder is no longer available."; a folder to make in or move into gone, `atom.parent_not_found` (H1, H10), that same sentence; where it is the atom that is gone, the sheet's only action is "OK", which closes it and shows the list it was in, as after a delete, MK7); `permission.denied` by the permission W4 names: `atom.share` on a move, "Moving it there would change who can see it, which you may not do."; `atom.delete` on a delete, "You can't delete “<name>” or something in it. Nothing was deleted."; else "You can no longer change this."; what Atom keeps (`atom.kept`, W17, A49: "avioos keeps this as it is."); a type that does not take it (`type.refused`: on a make or a move, T6, "“<folder>” doesn't take this."; on a rename, T5, "Its type doesn't allow this change."); a move under itself (`atom.cycle`, H11: "A folder can't go inside itself.") or too deep (`atom.too_deep`, H17: "That folder is too deep."); a delete of too much at once (`atom.too_many`, W23: "This holds too much to delete at once."); a session ended (`session.ended`, A7, A8) and Atom out of reach, where the sheet's action becomes "Try again" (UX5). Where pressing again cannot change it (a permission refused, what Atom keeps, too much to delete), the sheet's action goes and its way out says "OK". A change is never said done before the API answered it. A delete refused for what is below tells that something lies there that the person may not delete, whether or not they can see it, as a name taken does (W6); the words say no more than that. |
| MK11 | **Nothing is changed without a press of a sheet's action.** No key alone, no swipe and no drag changes an atom: each change is a press of its sheet's action, pressed once: after 100 ms it shows that it waits (UX5) and is not pressed again until the answer comes. Esc, Cancel and a press outside the sheet close it with nothing changed; while its action's answer is on its way they do not, so that a change is never made behind a closed sheet. |
| MK12 | **The design system gains what these sheets ask.** `Sheet` is a form whose non-danger action alone submits it (Enter in its field is its action; a `danger` primary action is never `type="submit"` — `Sheet` always opens with focus on Cancel and ignores form submit so Enter never triggers a destructive action; Cancel and every other control are never a submit: Enter on a focused button presses that button, so Enter on Cancel cancels) shown as a modal dialog (the page behind it inert), giving the focus, in the press that opens it, to Cancel (always when `primary.danger` is true), to its field (selected), or to the control it names; it is at most the height of the visible viewport and above the screen's keyboard (`visualViewport`); what lies between its title and its actions scrolls as one and nothing in it is cut, the title, the line under it and the actions keeping their whole height; a sheet one walks in (MK6) is `tall`, one size; a sheet's line about its action is held just above its actions, and where it is a list of places the way up and the place's name are held under its title: neither scrolls with the list. A sheet is on `--pane` and a group of rows in it on `--sheet-group`, a step above, held to AA with the ink, `--soft`, `--accent-ink` and `--danger` in the light and the dark. `Field` has an error line under it (`aria-invalid`, `aria-describedby`, `<AlertIcon small />`) plus optional `description`, `"Optional"` caption, and `hint` lines (AS13). `Button` has `disabled`, the kind `danger` (the plain button's ground and edge, its word in `--danger`, held to AA on `--raised` and `--pane`, light and dark, in `shell-design.test.ts`), and `--on-accent` styling for `.button.primary .spinner` (AS14). `EmptyView` (in `ui/empty-view.tsx`) has an action, `sign="waiting"` (AS12), and `sign="activity"` (AC9). `Row` has an action form (MK8: its word in `--accent-ink` or `--danger`, no sign of a kind, no chevron), `checked` (`aria-current="true"` with a trailing check mark, AC10), and rich `detail` content. A top bar's controls never cover its title, with a title longer than the bar: the controls at its end keep their room. |
| MK13 | **The words of the sheets name the atom.** A sheet's title says which atom it acts on ("Rename “<name>”", "Move “<name>”", "Delete “<name>”?"), so that a reader of the screen hears it as the sheet opens. A name in a sheet, a Banner or what is said to a reader of the screen is someone's text: in a sheet's title it is shown on two lines at most and in the move's Banner on one, cut with an ellipsis after that; everywhere (titles, lines, failure sentences, Banners, what is said, and the names a reader of the screen hears) it is isolated from the words around it by Unicode's isolates (U+2068 and U+2069, what `<bdi>` does in markup), its control characters shown as signs (␀ to ␟, and ‹U+202E› for a mark of direction) and never acted on; the words that say what will happen never come from it. |

## What it is not

| | |
| --- | --- |
| A Bin, and undoing a delete | A delete is permanent (MK7). A Bin (a person's own folder of what they deleted, put back or emptied after a time) is a design with the kernel role: what it keeps, who may see it, how a shared atom comes back. When it comes, the action becomes "Move to Bin", and Delete keeps its meaning. |
| Knowing whether a move changes who can see the atom | The API can say what governs an atom (P21), but no request answers it to the shell; a question for the security and kernel roles is one that answers, to who holds `atom.share` on the atom, only whether a move into a folder would change it. Until it comes, the Move sheet, which only who holds `atom.share` on the atom is offered (MK2), says that it may (MK6). Moving an atom one was let change but is not one's own, within the place it was shared in, is later. |
| A delete that says what it read | `DELETE` reads no `If-Match`: a Delete sheet opened earlier deletes what another put in the folder since. A delete that says the revision it read is a question for the API. |
| Making a document | A document is made by an app, of the app's type; the shell has nothing to write in a blank one yet. Later, with editing a document's fields in the inspector. |
| Editing fields | The inspector shows fields (UX17); editing them is a part of its own, with the types (`the-types.md`). |
| Several atoms at once | One atom at a time. Choosing several, and moving or deleting them together, later. |
| Drag and drop, a menu by a long press or a right click, keys | Later, each a way to the same sheets (MK8), never a change without a sheet's press (MK11): Delete or ⌘⌫ opening Delete, Enter or F2 opening Rename, ⇧⌘N opening New folder; a long press's menu first, as it is what a phone's user tries. |
| Changing System | No request changes the seed's folders (W17); an administrator changes what may be changed below them over the API (MK1). |
| Sharing | Who may see and change an atom (grant lists, W16) is a part of its own. |
| A person's order of names | Rows come in the API's order, by bytes (H14): `New folder 10` before `New folder 2`, `Work` before `apple notes`. An order by a person's language, numbers as numbers, is a question for the kernel role (`open-questions.md`). |
| One request for several permissions | Each inspector of an atom the shell may change asks `can` three times (`atom.edit`, `atom.delete`, `atom.share`); one request for several permissions, or P19's second permission on a list, is a question for the API. |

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

`src/server/shell-changes.test.ts`, in a Chrome with no window, at 390 by 844 and 1,280 by 800:

| Rule | The test shows |
| --- | --- |
| MK1 | as an administrator, for whom `can` holds: no action and no New folder on System's root, on a folder below `triggers`, on another person's directory, nor on an `atom.user.directory` made elsewhere; as Ada, none on her own directory, though she holds every permission on it, nor on an atom she may list and not get (W7); all on her own document; New folder in the columns' top bar at `/atoms` where it is My Atoms alone |
| MK2 | below a root that is not the seed's: one who may read sees no action and no New folder; one who may edit and not share sees Rename alone; one who may also share sees Rename, Move to… and Delete |
| MK3 | from More in a stack: More lists New folder and About; the sheet says "In “Work”", its field "New folder 2" (as "New folder" is taken), focused; made, the row in the API's order, marked and focused, the view not gone into, said; an empty folder's view offers New folder; in columns, made from the top bar, chosen as a press chooses it, its row focused; one who may not make a folder there has the ⓘ, not More |
| MK4 | an empty name on submit and on a person's press of Create (said, the field keeping the focus), 200 "é" (400 bytes: too long), a name a sibling has (`aria-invalid`, the text kept): each said under the field; spaces at the ends taken off; Rename not pressable while unchanged |
| MK5 | another's change to another field while the sheet is open: the rename sent again, their field kept; the new name in the inspector, its row, the crumbs and the page's title, the focus back on Rename; another's rename meanwhile: said, the text kept, the next press renaming it |
| MK6 | the sheet begins in the atom's own folder, Move here not pressable and nothing said; at its top My Atoms, with no way above it, for one who has My Atoms alone; one size as it goes into a folder of 30 folders, the last reached by scrolling, the title whole, the way up and the line above Move here held outside what scrolls; into another folder: the line that who can see it may change; moved: the list without it, the Banner "Moved to “Photos”." and its Show to the atom; a folder's sheet shows itself, not opened when pressed, and not what is below it; a folder one may not add to: Move here not pressable, "You can't add to “Locked”.", and "No folders in “Locked”." |
| MK7 | a document alone gets the document's words, a document with atoms below it the folder's; Cancel has the focus and Enter on it cancels; Esc closes; deleted: the list it was in, said; Back does not lead to it |
| MK8 | Rename and Move to… before the fields, Delete after the source with the class of `--danger`, each 44 to 52 high |
| MK10 | a delete refused for something below (P22): its sentence, nothing deleted, the action gone and the way out "OK"; an atom deleted while its Rename sheet is open: "What you were viewing is no longer available.", OK alone, to the list it was in |
| MK12 | the sheet a modal dialog (`:modal`), its field focused for non-danger sheets, Cancel focused and Enter ignored for `danger` primary sheets (`src/server/shell-sheet.test.ts`, `shell-vault.test.ts`, `shell-agents.test.ts`); `--danger` and `--sheet-group`'s pairs held to AA (`shell-design.test.ts`); a phone's top bar keeps its controls clear of a title longer than the bar |
| MK13 | a name holding quotes, new lines and a right-to-left override: in the Delete sheet's title isolated, its new lines and override shown as signs, the sheet's own words whole; a name a sibling has, and another's rename, said isolated in their failure sentences |

Not in a test: MK1 on an atom listed and not got by one who could edit it; MK2's share without
delete; MK3's field selected; MK4's field attributes, and a rename comparing names trimmed; MK5's
second `412`, its announcement and an open app's band after a rename; MK6's way up and its name
read, and its Banner going when the view changes; MK7's list drawn without the deleted row; MK8
at a phone's and a tablet's size, and no sign or chevron on an action; MK9 with the watch closed,
a later live notice of the same change changing nothing, the focus after a move and after a
delete, and a scroll only as far as the row; MK10's other sentences, a move's gone atom told from
its gone folder, and Try again; MK11's action pressed once, its wait shown after 100 ms, a press
outside the sheet, and the sheet staying while busy; MK12's height within the visible viewport
and above the keyboard, `aria-describedby`; MK13's isolation in labels and Banners. Delete's
Cancel focus is seen only while Delete waits for the atom's first page. `atom-design-director`
reads the sheets in the light and the dark.

## In the code

`src/shell/changing.ts` holds what the sheets share: MK1 (`changeable`, `makeableIn`), MK2
(`useHeld`, `can` asked once and forgotten on a change), MK4's names, MK10's sentences
(`failureOf`), the four requests (`makeFolder`, `rename`, `moveInto`, `remove`), and
the change told to the views (`tell`, `onChange`, `changedList`). MK13's zero-dependency `plainShown`
lives in `src/shared/shown.ts` (shared with `MC9` in `the-mcp-server.md`) and is re-exported beside
`asShown`, `announce`, and `sheetOpen` (forgotten with who signed in) in `src/shell/announce.ts`. `src/shell/views/changes.tsx` holds the
sheets (New folder, Rename, Move, Delete, More, the gone sheet) and the inspector's actions
(`useActions`); `views/atoms.tsx` More, New folder and the lists drawn from a change.

## Related

- `the-shell-for-people.md`: the shell's rules for people, UX1 to UX22
- `the-shell-screens.md`: its addresses (SC1, SC2)
- `the-api.md`: the requests the shell makes, W8's revisions
- `the-hierarchy.md`: names among siblings, moves, deletes
- `permissions.md`: what governs an atom, what a delete asks below
- `the-live-updates.md`: how the views follow changes others make
- `the-asks.md`: Waiting forms reusing `Sheet`, `Field`, `Button`, and MK13 BiDi text sanitization (AS11 to AS14)
