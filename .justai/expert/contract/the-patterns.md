---
tags:
  - atom
  - contract
  - interface
  - shell
  - patterns
  - focus

summary: |
  The shared shell interaction patterns (PT1 to PT7): Delete, Undo, Waiting, Failing, Empty,
  Several chosen, and Focus. Each rule names its answer, the shared UI part that provides it,
  the test that holds it, and points to existing contract rules rather than repeating them.
  Behavior not yet implemented on this branch is listed honestly under "Not yet".
---

# The patterns

One shared answer for each recurring shell interaction. Existing rules (`UX4`, `UX5`, `UX15`,
`MK11`, `MK12`, `SH22`, `LV6`) stay authoritative where they live; this document indexes them
and records what is **not yet** true.

| Rule | Pattern | Answer & existing rules | Shared part | Test |
| --- | --- | --- | --- | --- |
| PT1 | **Delete** | Reversible moves to Bin run immediately with undo; permanent deletes confirm in a `danger` sheet with `Cancel` focused and Enter never submitting (`MK7`, `MK11`, `MK12`, `MK13`). | `Sheet` (`src/shell/ui/sheet.tsx`), `Button kind="danger"` (`src/shell/ui/components.tsx`) | `src/server/shell-sheet.test.ts`, `src/server/shell-changes.test.ts`, `src/server/shell-changing-actions.test.ts`, `src/server/shell-vault.test.ts` |
| PT2 | **Undo** | Reversible deletion shows a floating toast for 10 s (paused on hover/focus, middle-truncated visually, full name announced) that restores in place and returns focus (`MK7`, `MK9`). | `UndoToast` (`src/shell/ui/undo-toast.tsx`) | `src/server/shell-changing-actions.test.ts`, `src/server/shell-atoms-actions.test.ts`, `src/server/shell-parts-page.test.ts` |
| PT3 | **Waiting** | Show that the view is waiting after 100 ms (250 ms when another file's frame is already drawn) under the top bar; passive live refreshes (`X-Atom-Passive: 1`) never cover a drawn view (`UX5`, `LV6`, `SH22`). | `Waiting` / `Spinner` (`src/shell/ui/components.tsx`) | `src/server/shell-people.test.ts`, `src/server/shell-live.test.ts`, `src/server/shell-asks.test.ts`, `src/server/shell-opening.test.ts` |
| PT4 | **Failing** | `403`/`404` stay calm; other failures show one `failure` banner with plain words and `"Try again"` (or the sheet's own inline error), never a blank view or raw error code (`UX5`, `UX6`, `MK10`, `SH22`, `LV7`, `LV8`). | `Banner tone="failure"` (`src/shell/ui/components.tsx`), `Field` error line (`src/shell/ui/field.tsx`) | `src/server/shell-plain-faults.test.ts`, `src/server/shell-design.test.ts`, `src/server/shell-people.test.ts`, `src/server/shell-opening.test.ts` |
| PT5 | **Empty** | An empty whole view shows a centered sign, title, and quiet explanation (plus its action when allowed); an empty pane or inline list uses the compact message; protected folders never say empty (`UX9`, `UX15`). | `EmptyView` (`src/shell/ui/empty-view.tsx`), `Empty` (`src/shell/ui/components.tsx`) | `src/server/shell-people.test.ts`, `src/server/shell-sites.test.ts`, `src/server/shell-asks.test.ts`, `src/server/shell-activity.test.ts`, `src/server/shell-vault.test.ts` |
| PT6 | **Several chosen** | Show only actions permitted for every selected item in one bar inside the shared foot, clearing selection on `Escape` and keeping row positions fixed (`MK2`, `MK8`, `MK11`). | `SelectionBar` (`src/shell/ui/selection-bar.tsx`), `Foot` (`src/shell/ui/components.tsx`) | `src/server/shell-atoms-actions.test.ts`, `src/server/shell-atoms-views.test.ts`, `src/server/shell-parts-page.test.ts` |
| PT7 | **Focus** | Keyboard focus moves predictably and returns to where the person was (`UX4`, `UX20`, `UX21`, `UX23`). Every interaction answers three questions: (1) **What is in focus?** (2) **What steps back?** (3) **Where does one return to?** The calm Focus mode itself (one folder alone) has one status list: `SUPPORTS_FOCUS` in `try/parts/parts.tsx` (never copied here). | `Sheet` (`src/shell/ui/sheet.tsx`), `ActionMenu` (`src/shell/ui/action-menu.tsx`), `ListDetail` (`src/shell/ui/list-detail.tsx`), `focusViewTitle` (`src/shell/live.ts`) | `src/server/shell-sheet.test.ts`, `src/server/shell-list-detail.test.ts`, `src/server/shell-parts-page.test.ts`, `src/server/shell-atoms-views.test.ts` |

## Not yet

- **PT1 (Delete) / Sheet titles:** `views/you.tsx` (`Remove …?` and `Add a passkey`) do not pass `shown` to `Sheet`, so those two sheets hide their visible heading.
- **PT2 (Undo):** Only Atoms Bin moves use `UndoToast`; other views do not yet offer timed undo.
- **PT4 (Failing):** `resolveAppsForAtom` (`src/shell/opening.ts`) returns `[]` on `500` or offline failures, causing views to show `"No app opens this type."` instead of a retryable failure.
- **PT6 (Several chosen):** Multi-selection with `SelectionBar` exists only in Atoms.
- **PT7 (Focus):**
  - `inert={modal}` (`src/shell/views/shell.tsx`) is applied in the same commit that mounts a `Sheet`, so `document.activeElement` is already `document.body` when `Sheet` captures it; closing a sheet can lose its opener.
  - Phone action menus do not yet restore focus to their `"…"` trigger after closing, renaming, or moving to Bin; desktop rename does not yet return focus to its row.
  - Forward into an app, failed Forward, and `Don’t allow` do not yet guarantee focus lands on a surviving row instead of `document.body`.
  - Late focus after loading uses two separate signals (`pendingFocusChosen` and `pendingFocusListDetail`) instead of one shared helper with one list of exceptions.
  - Focus mode itself (showing one folder alone) is not yet built; see `SUPPORTS_FOCUS` in `try/parts/parts.tsx`.
