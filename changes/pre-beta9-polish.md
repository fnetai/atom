Fixes: #162, #261

- Fixed red danger buttons (such as `Remove` in You › Signing in and recovery lists) overflowing their borders on 390 px phone screens
- Excluded internal ID-named system atoms (role permissions, grants, group members, and user directories) from search results so administrators no longer see raw IDs in ⌘K while atoms inside user directories remain searchable
- Updated Homebrew update notices in the shell to tell you to run `brew upgrade avioos`, then `avioos start`, and clarified Docker update instructions in the README to stop and restart the container after pulling
- Cleaned up read-only folders created by flows in `running` without following symlinks
