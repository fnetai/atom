### Fixed

- Agent key lists in You › Agents now use the same card layout as program keys instead of unstyled browser bullets.
- App consent sheets now start keyboard focus on “Don’t allow”, show a busy state while granting and opening, stay open with a failure banner if opening fails, and close only on success.
- Retryable load failures in Sites and Atoms show a failure banner with “Try again”, while `403` and `404` answers stay calm.
- Live folder notices that arrive while a folder is still loading are coalesced into one follow-up refresh once the load completes, and skipped if the user already left the folder.
- Tiles view moves the “Draft” mark to the top-left corner so it never overlaps the row action button.
- List view marks its hover-only row action button `aria-hidden="true"` to match Explorer, Columns, and Tiles.
- Sites “Load more” buttons show the shared busy spinner and keep their label while paging.
- Vault secret-load errors inside run configuration sheets and failed Home held-call settled rows announce with `role="alert"`.
- Explorer's inline tree loading row waits 100 ms before showing “Loading…”.
- Opening ⌘K from Home before visiting Atoms now sizes the Bin icon to match its neighbour rows instead of expanding across the menu.
