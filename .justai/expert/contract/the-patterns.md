---
tags:
  - atom
  - contract
  - interface
  - shell
  - patterns
  - focus

summary: |
  The shared shell interaction patterns (PA1 to PA7): Delete, Undo, Waiting, Failing, Empty,
  Several chosen, and Focus, plus the three "Less on the screen" rules (each fact said once; what is
  usual is not marked; nothing goes that is the only place something is said). Each rule names its
  answer, the shared UI part that provides it, the test that holds it, and points to existing
  contract rules rather than repeating them. Behavior not yet implemented on this branch is listed
  honestly under "Not yet".

queries:
  - "Where does the focus go when I close a sheet?"
  - "Where does the focus go after Undo?"
  - "Where does the focus go after a rename or a move?"
  - "When may a sheet hide its title?"
  - "Can I undo a delete?"
  - "What does the shell show while it waits?"
  - "What does the shell say when a load fails?"
  - "What does an empty view say?"
  - "Which loader do I use for a lazy part?"
  - "How do I ask before a permanent delete?"
  - "How do I choose several items?"
  - "less on the screen"
  - "Does this part support Focus?"
  - "PA1"
  - "PA7"
  - "canApplyLateFocus"
  - "sheetOpener"
  - "titleHidden"
  - "lazyPart"
  - "useSheetChunk"
  - "SUPPORTS_FOCUS"
---

# The patterns

One shared answer for each recurring shell interaction. Existing rules (`UX4`, `UX5`, `UX15`,
`MK11`, `MK12`, `SH22`, `LV6`) stay authoritative where they live; this document indexes them
and records what is **not yet** true.

| Rule | Pattern | Answer & existing rules | Shared part | Test |
| --- | --- | --- | --- | --- |
| PA1 | **Delete** | Reversible moves to Bin run immediately with undo; permanent deletes confirm in a `danger` sheet with `Cancel` focused and Enter never submitting (`MK7`, `MK11`, `MK12`, `MK13`). | `Sheet` (`src/shell/ui/sheet.tsx`), `Button kind="danger"` (`src/shell/ui/components.tsx`) | `src/server/shell-sheet.test.ts`, `src/server/shell-changes.test.ts`, `src/server/shell-changing-actions.test.ts`, `src/server/shell-vault.test.ts` |
| PA2 | **Undo** | Reversible deletion shows a floating toast for 10 s (paused on hover/focus, middle-truncated visually, full name announced) that restores in place and returns focus (`MK7`, `MK9`). | `UndoToast` (`src/shell/ui/undo-toast.tsx`) | `src/server/shell-changing-actions.test.ts`, `src/server/shell-atoms-actions.test.ts`, `src/server/shell-parts-page.test.ts` |
| PA3 | **Waiting** | Show that the view is waiting after 100 ms (250 ms when another file's frame is already drawn) under the top bar; passive live refreshes (`X-Atom-Passive: 1`) never cover a drawn view (`UX5`, `LV6`). | `Waiting` (`src/shell/ui/components.tsx`) | `src/server/shell-people.test.ts`, `src/server/shell-live.test.ts`, `src/server/shell-asks.test.ts`, `src/server/shell-consent.test.ts`, `src/server/shell-opening-owner.test.ts` |
| PA4 | **Failing** | `403`/`404` stay calm (info tone, no `"Try again"`, stepping up to the folder when gone); other failures show one `failure` banner with plain words and `"Try again"` (or the sheet's own inline error), never a blank view or raw error code (`UX5`, `UX6`, `MK10`, `SH22`, `LV7`, `LV8`). A fault is said once on a screen, by the pane it stopped, and names what could not be done (or that avioos cannot be reached). | `Banner tone="failure"` (`src/shell/ui/components.tsx`), `Field` error line (`src/shell/ui/field.tsx`) | `src/server/shell-plain-faults.test.ts`, `src/server/shell-design.test.ts`, `src/server/shell-opening-owner.test.ts`, `src/server/shell-patterns.test.ts` |
| PA5 | **Empty** | An empty whole view shows a centered sign, title, and quiet explanation (plus its action when allowed); an empty pane or inline list uses the compact message; protected folders never say empty (`UX11`, `UX15`, `FL4`). | `EmptyView` and `Empty` (`src/shell/ui/empty-view.tsx`) | `src/server/shell-places.test.ts`, `src/server/shell-sites.test.ts`, `src/server/shell-asks.test.ts`, `src/server/shell-activity.test.ts`, `src/server/shell-vault.test.ts` |
| PA6 | **Several chosen** | Show only actions permitted for every selected item: with Info open, show the count and stacked actions inside Info (*Move to Bin* last); when Info is closed, show the floating bar inside the shared foot, clearing selection on `Escape` and keeping row positions fixed (`MK2`, `MK8`, `MK11`). | `SelectionBar` (`src/shell/ui/selection-bar.tsx`), `Foot` (`src/shell/ui/undo-toast.tsx`), `MultiSelectInfoPanel` (`src/shell/views/atoms-chrome.tsx`) | `src/server/shell-atoms-actions.test.ts`, `src/server/shell-patterns.test.ts`, `src/server/shell-parts-page.test.ts`, `src/server/shell-focus-views.test.ts` |
| PA7 | **Focus** | Keyboard focus moves predictably and returns to where the person was (`UX4`, `UX20`, `UX21`, `UX23`). Every interaction answers three questions: (1) **What is in focus?** (2) **What steps back?** (3) **Where does one return to?** The calm Focus mode itself (one folder alone) has one status list: `SUPPORTS_FOCUS` in `try/parts/parts.tsx` (never copied here). | `Sheet` (`src/shell/ui/sheet.tsx`), `ActionMenu` (`src/shell/ui/action-menu.tsx`), `ListDetail` (`src/shell/ui/list-detail.tsx`), `FocusHead` (`src/shell/ui/focus.tsx`), `canApplyLateFocus` (`src/shell/late-focus.ts`), `takeFocusWish` (`src/shell/changing.ts`), `focusViewTitle` (`src/shell/live.ts`) | `src/server/shell-sheet.test.ts`, `src/server/shell-list-detail.test.ts`, `src/server/shell-parts-page.test.ts`, `src/server/shell-atoms-views.test.ts`, `src/server/shell-patterns.test.ts`, `src/server/shell-changes.test.ts`, `src/server/shell-late-focus.test.ts`, `src/server/shell-review-leftovers.test.ts`, `src/server/shell-focus-state.test.ts`, `src/server/shell-focus-part.test.ts`, `src/server/shell-focus-layout.test.ts`, `src/server/shell-focus-shell.test.ts`, `src/server/shell-focus-atoms.test.ts`, `src/server/shell-focus-geometry.test.ts`, `src/server/shell-focus-wrapper.test.ts`, `src/server/shell-focus-entry.test.ts`, `src/server/shell-focus-views.test.ts` |

## Less on the screen

Guidance for anyone building a screen (no rule ids; parts are checked in `shell-atoms-views.test.ts`, `shell-frame.test.ts`, `shell-focus-views.test.ts`, `shell-editor.test.ts`, and `shell-places.test.ts`):

1. **Each fact is said once in a view.**
2. **In the detail of one thing (a run, a trigger, an agent, or a secret), what a person can take back or start again stands under the head, plain; what ends the thing for good stands alone at the foot, in danger.** (Lists such as `Settings › Apps` rows and account-level controls such as `"Sign out everywhere else"` sit outside this rule; checked in `shell-agents.test.ts`, `shell-activity.test.ts`, and `shell-vault.test.ts`.)
3. **What is usual is not marked.**
4. **Nothing goes that is the only place where something is said.** A reader of the screen still hears every name.

## Sheet titles

Every sheet shows its title; it may be hidden only where the sheet draws its own heading or is a plain menu, and never on a sheet of danger.

## Focus return (PA7)

| What happened | Where the focus goes |
| --- | --- |
| Menu | Its button or row |
| Sheet | Its opener, else the row, else the title; the title never takes it from a control that got it as the sheet closed |
| Rename | The renamed row (from the Information panel, its `"…"` button, also where a click gave it no focus, as in Safari; on a phone, the row’s `"…"`) |
| Bin | The surviving neighbour (on a phone, its `"…"`); with none left, the pane on a wide screen, else the title |
| Move | `"Show"` in the notice |
| Undo | The row that came back |
| Try again, after a failed apps lookup | The title |
| Try again, on a failed folder in Explorer’s tree | That folder’s row |
| Entering or leaving Focus | The chosen row where a list shows one, else the title, also with a file open (`pendingFocusChosen`) |
| Try again, in the Focus neighbour menu | `Try again` if it fails again, else the ticked folder (never `body`) |
| Atoms view finishes loading while focus is in the waiting bar | The matching control in the loaded view's bar (by view, breadcrumb id, label, or button text), else the title, handed over in the same commit (never `body` or a row) |

Deferred row focus after shell actions shares one rule in `takeFocusWish` (`src/shell/changing.ts`), verified by `src/server/shell-late-focus.test.ts`. It waits only for the dialog open when the wish began, and stops when an overlay (`overlayOverPage`), an editable field, a different `IFRAME`, or another control reached after pointer or non-modifier key input holds focus.

## Lazy loaders

There are three shared lazy loaders because they have distinct lifecycles: `lazyPart` (`src/shell/lazy-part.tsx`) for a view's late part (optional frame keeping TopBar/Back), Home's `useLazyPart` (`src/shell/views/home.tsx`) which keeps a section mounted and anchors scroll across live arrivals, and `useSheetChunk` (`src/shell/views/home-sheets.tsx`) for a sheet opened by a press so each attempt handles its own failure and retries cleanly.

## Not yet

- **Lazy loaders:** `openSheet` in `src/shell/views/home.tsx` still loads Home's sheets directly by hand rather than through a shared loader.
- **PA2 (Undo):** Only Atoms Bin moves use `UndoToast`; other views do not yet offer timed undo.
- **PA4 (Failing):** When the apps lookup fails, a row’s menu leaves out Open with and does not say why.
- **PA6 (Several chosen):** Multi-selection with `SelectionBar` exists only in Atoms.
- **PA7 (Focus):**
  - Focus mode is live for Atoms folders (Explorer, Columns, List, Tiles, Phone, standalone `AppView`, and `⌘K` `first_in`); non-Atoms views (`ListDetail`, `ListSplit`) do not use Focus (see `SUPPORTS_FOCUS` in `try/parts/parts.tsx`).
  - Open folders in Explorer are not restored across a reload, and leaving Focus after a reload pushes a non-Focus step forward rather than stepping Back.
  - The menu of folders beside this one does not say when there are more; `Show in <parent>` shows them.
  - The Focus keyboard shortcut (`⌥F`) is wired only on Apple platforms (`Alt+F` opens the browser's menu on other systems), and is silent in a text field, with a sheet or menu open. Inside an app's frame `⌥F` does nothing, as ⌘K; use the button.
