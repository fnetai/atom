# Changelog fragments (RT10)

Every pull request that changes what a person sees or does adds one fragment file here instead of editing `CHANGELOG.md` directly.

## File name

Name the file after the issue or pull request, for example:

- `changes/221.md`
- `changes/221-notify-cleanup.md`
- `changes/pr-230.md`

Only flat `.md` files directly under `changes/` (excluding `README.md`) are read.

## Format

Write one or more plain-English bullets starting with `- ` describing what changed for people.
Include an optional `Fixes:` line (in `FIXES_LINE_RE` form) if the change closes one or more issues, and include a note mentioning `size` if a change grows any target binary by more than 10% (`DI14`):

```markdown
Fixes: #221

- Mac test runs no longer leave stale LaunchServices registrations of the notification helper.
```

Do not include `#` headings or `Patch:` directives in fragments.

## Internal-only pull requests

If a pull request touches user-visible paths (`src/`, `seed/`, `assets/`, `packaging/`, `apps/`, `install.sh`, `Dockerfile`, `package.json`, `bun.lock`, `.bun-version`) with no user-visible effect, add either:

- the `no-changelog` pull request label, or
- a standalone `Changelog: none` line (optionally with a short reason, e.g. `Changelog: none — internal refactor`) in the pull request description.

## Folding at release time

When cutting a beta release, run:

```sh
bun scripts/release/train.ts --fold --version 0.1.0-beta.8 --out-notes release-notes.md
```

This folds all `changes/*.md` fragments into a new `## <version>` section in `CHANGELOG.md` (merging and sorting all `Fixes:` issue numbers), deletes the consumed fragment files, and writes the annotated tag message to `release-notes.md`.
