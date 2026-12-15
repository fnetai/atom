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
  - remove

summary: |
  The next part of step 7: a person makes a folder, renames, moves and removes atoms in the
  shell, not only over the API. Rules MK1 to MK11, designed, not built. What may be changed is
  one's own and what one is let change, never System nor a person's own directory; each action
  is offered only where its permission is held; a new folder, a name and a place are asked in a
  sheet; a remove is said before it is done, and cannot be undone (Atom has no Bin yet); a
  rename says the revision it read, so that two people do not overwrite each other; the view
  shows the change at once, from the API's answer.

queries:
  # Questions
  - "How do I make a folder in Atom?"
  - "How do I rename an atom?"
  - "How do I move an atom to another folder?"
  - "How do I delete or remove an atom in the shell?"
  - "Can I undo a remove?"
  - "Is there a trash or a Bin in Atom?"
  - "Why can't I rename My Atoms?"
  - "Why can't I change anything under System?"
  - "Why is there no Rename for this atom?"
  - "What happens when two people rename the same atom?"
  - "Why can't I move a folder into itself?"
  - "Is making folders in the shell built yet?"

  # Noun/keyword phrases
  - "New folder"
  - "Rename"
  - "Move to"
  - "Remove"
  - "rules MK1 to MK11"
  - "atom.name_taken"
  - "atom.changed"
  - "If-Match"
  - "atom.cycle"
  - "folder picker"

  # Imperative/task forms
  - "Make a folder in My Atoms"
  - "Rename a document"
  - "Move a folder into another"
  - "Remove a folder and everything in it"

  # Symptoms
  - "A folder or document with that name is already here"
  - "Someone else changed this while you were renaming it"
  - "Rename is not there"
---

# The shell changes atoms

Until now the shell reads: a person sees their atoms, opens them in apps and looks at their
fields, and to make, rename, move or remove one they go to the API. A home cloud whose owner
cannot make a folder in it is a viewer, not a home. This part gives the shell the four things
every file manager has, in the same way on a phone and on a desk, and holds them to what the
API already decides (`the-api.md`, W1 to W8; `the-hierarchy.md`, H2, H9, H11, H12): the shell
asks, the API decides, and the shell says what came of it in a person's words.

```text
a phone, a folder                    the inspector's foot             a sheet
┌──────────────────────┐             ┌──────────────────────┐         ┌──────────────────────┐
│ ‹ My Atoms  Work  ＋ 🔍│             │ Rename               │         │ Rename               │
├──────────────────────┤             │ Move to…             │         │ ┌──────────────────┐ │
│ 📁 2026            › │             ├──────────────────────┤         │ │ Quarterly report │ │
│ 📄 Quarterly report  │             │ Remove               │ (red)   │ └──────────────────┘ │
└──────────────────────┘             └──────────────────────┘         │ [Rename]   Cancel    │
                                                                      └──────────────────────┘
```

## What is decided, and why

| | Why |
| --- | --- |
| **One's own, and what one is let change.** | The shell offers a change only where the API would make it (the permission held, MK2), and never where a change would break what Atom keeps: System (the seed's roots and what is below them), and a person's own directory itself, which Atom finds by its name (W15, A48). An administrator changes those over the API, knowing what they do. |
| **Offered only where it can be done.** | An action that is always drawn and then refused teaches a person to distrust every button. The shell asks the API whether each permission is held (`GET /api/v1/atoms/:id/can/:permission`) and draws only what is. |
| **A sheet asks, a sheet says.** | A name typed into a sheet, with its failure said under the field and what was typed kept, works the same with a finger, a keyboard and a reader of the screen; a name typed into a row of a list does not, on a phone. |
| **No Bin yet: a remove is said first.** | Atom keeps no earlier docs and no removed atoms (`the-record-of-changes.md`, "A history of an atom"). Until a Bin is designed with the kernel role, a remove is permanent, and the shell says so, in words, before it is done. |
| **A rename says what it read.** | An update replaces an atom's whole doc (`update`). The shell gets the atom anew, changes its name in what it got, and sends it with that revision (`If-Match`, W8): what another wrote in between is never overwritten; the shell says so and shows what is there now. |
| **The change is shown from the answer.** | The view shows what the API answered at once, not when a live update comes (`the-live-updates.md`): a person who made a folder sees it, whether or not the shell is watching. |

## The rules (designed, not built)

| Rule | |
| --- | --- |
| MK1 | **What the shell changes.** The shell makes, renames, moves and removes atoms that are below a person's own directory, or below a root other than the seed's that they may see. Apart from what is below one's own directory, it offers none of these for an atom at or below one of the seed's roots (System, UX9: the directories of `user.directories` among them); nor for a person's own directory itself or any atom of `atom.user.directory` (it is named by Atom, W15), nor for an atom listed and not got (W7: it has no doc to change). Making a folder is offered in one's own directory and in any folder the rules allow, never at the first level of Atoms. |
| MK2 | **An action is offered only where it can be done.** Before it draws an action, the shell asks whether its permission is held on the atom (`can`, `GET /api/v1/atoms/:id/can/:permission`): `atom.create` on a folder for New folder, `atom.edit` on the atom for Rename, `atom.delete` on it for Move to… and Remove. What is not held is not drawn; what is not yet known is not drawn either, and comes when it is. A failure of the API on doing it is still said (MK10): a permission may be taken away in between. |
| MK3 | **New folder.** Where a folder's list is the view (Atoms as a stack), its top bar has a button "New folder" (a plus, with that name); in columns, the top bar's button makes it in the folder whose list is last on the way (the folder chosen last, or the parent of the document chosen last); an empty folder's view (UX15) has the button "New folder" under its words. Pressed, a sheet "New folder" asks for its name, the field filled with "New folder", or "New folder 2" and on where a name of the folder's first page is taken, and selected; "Create" makes an atom of `atom.folder` with that name (`POST /api/v1/atoms`), Cancel and Esc close it. Made, it is in its list in the order of names, in view, and marked as chosen; the view does not go into it. |
| MK4 | **A name is asked well.** A name field says what is wrong under it, before anything is sent where it can: empty ("A name is needed."), longer than 255 bytes ("This name is too long."); after it is sent, a name a sibling has ("A folder or a document named “X” is already here.", H2, `atom.name_taken`). What was typed is kept, the field keeps the focus, and the sheet's action is pressed again when the name is changed. Enter does what the sheet's action does; the action is not drawn as pressable while the name is empty or, in a rename, the same. |
| MK5 | **Rename.** The inspector has "Rename" where MK2 lets it. Pressed, a sheet "Rename" asks for the name, the field filled with the atom's name and selected. "Rename" gets the atom anew (`GET`, with its `ETag`) and sends its doc with the new name and the rest as it got it, saying that revision (`PATCH` with `If-Match`, W8). Changed, the new name is shown at once wherever the atom is: the inspector, the top bar, its row (in the order of names), the crumbs and the page's title. Where the atom was changed since it was got (`412 atom.changed`), the sheet says "Someone changed this while you were renaming it." and shows the name it has now; nothing they wrote is lost. |
| MK6 | **Move to….** The inspector has "Move to…" where MK2 lets it. Pressed, a sheet "Move “<name>”" shows folders to move it into, beginning at the folder it is in: the folders of that folder, a way up (to its parent, and from the top to My Atoms and the other roots one may list, never System), and the name of where one is as the sheet's heading. A folder pressed opens its folders in the sheet. "Move here" moves it into the folder shown (`POST /api/v1/atoms/:id/move`); it is not pressable where the atom is already there, where that folder is the atom or below it (H11), or where `atom.create` is not held on it (asked as MK2 asks). Moved, the shell shows the atom where it is now, at the same address (SC1): its way, its crumbs and its column redrawn. |
| MK7 | **Remove.** The inspector has "Remove", last, apart, in `--danger`, where MK2 lets it. Pressed, a sheet asks "Remove “<name>”?", saying for a document "It is removed for everyone who can see it. This can't be undone." and for a folder, or an atom with atoms below it, "Everything in it is removed too, for everyone who can see it. This can't be undone."; its action, "Remove", in `--danger`, and Cancel, which has the focus. Removed (`DELETE /api/v1/atoms/:id`), the shell shows the list it was in, without it, and says "“<name>” was removed." to a reader of the screen. |
| MK8 | **One way to each action, the same everywhere.** Rename, Move to… and Remove are at the inspector's foot, under its fields and above its source, in that order, Remove apart from the other two; on a phone in a stack, on a tablet in a stack, and on a desk in the inspector beside the columns alike; each a `Button` of the design system (quiet; Remove's ink `--danger`), 44 by 44 at least (UX3), with a name read out (UX4). |
| MK9 | **What is shown after a change comes from the answer.** A made, renamed, moved or removed atom is drawn from what the API answered, in the same moment, in every view that shows it; a list keeps the order of names; where a live update about the same change comes after (`the-live-updates.md`), it changes nothing more. A view that was scrolled stays where it was, the new or renamed row brought into view. |
| MK10 | **A change that fails is said where it was asked.** In the sheet, in a person's words (UX6), with what was typed kept and the sheet open: a name taken, a name too long, the atom changed (MK5), the atom no longer there ("This was removed by someone else.", `atom.not_found`), a permission taken away ("You can no longer change this.", `permission.denied`), a move under itself (`atom.cycle`), a place too deep (`atom.too_deep`), a remove of too much at once (`atom.too_many`: "This holds too much to remove at once."), Atom out of reach (with "Try again", UX5). A change is never said to be done before the API answered it. |
| MK11 | **Nothing is changed without a person's press.** No key alone, no swipe and no drag changes an atom in this part: each change is a press of the sheet's action. Esc, Cancel and a press outside the sheet close it with nothing changed. |

## What it is not

| | |
| --- | --- |
| A Bin, and undoing a remove | A remove is permanent (MK7). A Bin (a person's own folder of what they removed, put back or emptied after a time) is a design with the kernel role: what it keeps, who may see it, how a shared atom comes back. |
| Making a document | A document is made by an app, of the app's type; the shell has nothing to write in a blank one yet. Later, with editing a document's fields in the inspector. |
| Editing fields | The inspector shows fields (UX17); editing them is a part of its own, with the types (`the-types.md`). |
| Several atoms at once | One atom at a time. Choosing several, and moving or removing them together, later. |
| Drag and drop, a menu by a long press or a right click, keys for actions | Later, each a way to the same actions (MK8), never a different action; MK11 holds. |
| Changing System | An administrator changes the seed's roots and what is below them over the API (MK1). |
| Sharing | Who may see and change an atom (grant lists, W16) is a part of its own. |

## What other rules say

| | What it says |
| --- | --- |
| W1 to W8 (`the-api.md`) | unchanged: the shell uses `POST /api/v1/atoms`, `PATCH` with `If-Match`, `POST …/move`, `DELETE` and `can` as any client does, with a session and its guard |
| H2, H9, H11, H12, H17 (`the-hierarchy.md`) | what MK4, MK6, MK7 and MK10 say in words: a name a sibling has, a move under itself, everything below removed, 64 levels |
| UX6, UX15 (`the-shell-for-people.md`) | every failure here has a sentence of the shell's; an empty folder's view gains "New folder" (MK3) |
| SC1 (`the-shell-screens.md`) | a moved atom keeps its address (MK6); a removed one's address shows the list it was in, as SC2 says of an atom not there |
| LV6 to LV8 (`the-live-updates.md`) | a live update of a change the shell made itself changes nothing more (MK9) |

## Where it is to be tested

`src/server/shell-changes.test.ts`, in a Chrome with no window, at 390 by 844 and 1,280 by 800:
MK1: no action on System, on My Atoms itself, on another's directory, on an atom listed and not
got; MK2: a user who may only read sees none; one who may edit and not delete sees Rename alone;
MK3: a folder made from a stack's top bar, from an empty folder's view and from the columns' top
bar, in its place in the order of names, "New folder 2" where "New folder" is taken; MK4: an
empty name, one of 256 bytes, one a sibling has, each said under the field with the text kept;
MK5: a rename shown in the inspector, top bar, row, crumbs and title; a rename after another
changed the atom said and nothing of theirs lost; MK6: a move into a folder of another, the atom
shown there at the same address, "Move here" not pressable in its own folder, under itself, or
where `atom.create` is not held; MK7: a document and a folder removed, each sheet's words,
Cancel with the focus, the list without it, the words read out; MK8: the actions in their order,
their size and names, at both sizes; MK10: each failure's sentence; MK11: Esc and a press outside
change nothing. `atom-design-director` reads the sheets in the light and the dark.

## Related

- `the-shell-for-people.md`: the shell's rules for people, UX1 to UX19
- `the-shell-screens.md`: its addresses (SC1, SC2)
- `the-api.md`: the requests the shell makes, W8's revisions
- `the-hierarchy.md`: names among siblings, moves, removes
- `the-live-updates.md`: how the views follow changes others make
