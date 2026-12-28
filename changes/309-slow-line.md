# Calm behavior on a slow connection

## What changed for people

- **Deleted file notice**: Opening a file that was deleted now shows one calm message saying it is no longer available, instead of pairing it with a second failure banner.
- **Back label while loading**: While opening another file on a slow connection, the Back button names the folder it sits in if that folder is known, or simply says "Back" — never the file that was open before.
- **Undo focus after moving to Bin**: Pressing Undo in the Bin toast waits until the restored item's folder finishes refreshing before moving keyboard focus back to the item. If the person clicks, presses a key, moves focus elsewhere, leaves the view, or signs out first — or if the refresh finishes without the row — focus is left alone.
- **Bin in the phone menu while loading**: At the root of Atoms on a phone, the More menu waits until the folder's rows finish loading before offering Bin when it would not appear there afterward.
- **Shared Bin failure**: When your own Bin is empty and the shared Bin could not load, the page keeps "Your Bin is empty." as one line and holds the shared section steady with its spinner and focus safe when you press "Try again".
- **Escape on a phone agent page**: Pressing Escape on an agent's page on a phone steps back cleanly in history instead of adding another entry.
