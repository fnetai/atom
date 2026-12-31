---
tags:
  - atom
  - contract
  - ci
  - release
  - merge-queue
  - avioos

summary: |
  How a change reaches main, and how main reaches people (rules RT1 to RT12, built; the merge
  queue of RT1, RT3 and RT5 has been on since 2026-12-17).
  Integrating and releasing are two different acts. A pull request gets one fast required check,
  `ci`, held under five minutes; GitHub's merge queue runs doc tests when no code changed, or the
  whole suite (both systems, every store format, the shell in Chrome, the measurement, the idle
  bound; retrying up to three failed test files/legs once, alone) on each queued change with
  the changes ahead of it, before it lands, so that nobody waits for it. Releases leave on
  trains: dev once a night when main moved and passed, beta when the maintainers decide and at
  most once a week, stable from a beta that stood a week, aiming at every four to six weeks.
  What a release says is written in per-PR fragments under `changes/` as changes are made and
  folded into `CHANGELOG.md` at release time. The Flownet CLI keeps the same principles in its
  own repository.

queries:
  # Questions
  - "How often is avioos released?"
  - "Why is there no new version after my merge?"
  - "When does the dev channel get a new build?"
  - "What runs on a pull request and what runs in the merge queue?"
  - "Why does my pull request not run the macOS tests?"
  - "How do I merge a pull request in Atom?"
  - "Where do I write what a change does for people?"
  - "How long should the checks of a pull request take?"

  # Noun/keyword phrases
  - "release trains"
  - "merge queue"
  - "fast tier"
  - "full tier"
  - "nightly dev build"
  - "changelog fragments"
  - "changes/"
  - "no-changelog"
  - "Changelog: none"
  - "ATOM_TEST_TIER"
  - "unsteady-test"
  - "docs leg"
  - "short form"
  - "--full"
  - "rules RT1 to RT12"

  # Imperative/task forms
  - "Merge a pull request"
  - "Cut a beta"
  - "Cut a stable release"
  - "Run the fast checks before pushing"

  # Symptoms
  - "CI takes twenty minutes"
  - "a new version every few hours"
---

# The release trains

Until 2026-12-17, every pull request ran the whole suite on Ubuntu and on macOS at every push,
16.6 to 19 minutes a run (25.8 at worst), and every merge to main ran it again and built,
signed and published a dev release for six systems. Agents and people waited for checks
between every two steps, and the Flownet CLI, publishing the same way, put a dozen versions on
npm in a day. Neither is how a product is made by people who care about the people who use it.

The suite spends its time unevenly (eight jobs measured on 2026-12-17, both systems, from each
test file's log):

| Part | Time |
| --- | --- |
| `bun install` and `bun run typecheck` | about 2 s |
| `src/kernel/kernel.test.ts`: the contract on a new store (15–24 s), then again on a store of each of the seven formats that were on main, brought to today's (ST7), 83–180 s each | 667–1165 s, 70–78% of `bun test` |
| The twelve `src/server/shell-*.test.ts` that open Chrome (`src/server/testing/chrome.ts`) | 73–94 s |
| Every other test file | 191–227 s |
| `bun bench/targets.ts 3` | 27–51 s |

So most of the time goes to asking old stores again. That matters on a change to the kernel,
the store or the runtime under them, and adds nothing on a change to a sentence in the shell.

## What is decided, and why

| | Why |
| --- | --- |
| **Integrating is not releasing.** | Merging often keeps changes small and conflicts rare. Releasing often makes every person who uses avioos (or the CLI) read, trust and take a new version again. The two have different rhythms, so they are different acts. This is how Chrome, Firefox and Rust ship: a nightly, a beta and a stable, each on its own clock. |
| **The pull request is checked fast; the queue checks everything.** | A person or an agent should know within minutes whether a change is sound, and then move on. GitHub's merge queue builds each queued change on top of the ones ahead of it and runs the whole suite on that, as it will be on main; the change lands only if it passes. The slow parts (the macOS lane, Chrome, every store format, the idle bound) run once per queued change, not at every push of a pull request and again on main. |
| **Nobody watches a check.** | A pull request is put in the queue with `gh pr merge --auto --squash` and lands by itself when its checks pass. Waiting is the queue's work. |
| **What a release says is written when the change is made.** | The author of a change knows best what it means for people. A per-PR fragment file under `changes/` (e.g. `changes/<issue-or-pr>.md`), written in the same pull request and folded into `CHANGELOG.md` when a release is cut, is the release note — so parallel pull requests never conflict on one file. |
| **Stable aims at every four to six weeks.** | Long enough for a beta to be lived with, short enough that fixes do not wait. It is an aim, not a rule: a stable leaves when a beta has stood (RT9), not on a date. |
| **The same principles in both repositories.** | Atom and the Flownet CLI are used together by the same people. Each applies these principles with tools that fit it: here a changelog and a tag the maintainer cuts, because Atom's `release` environment takes only a `v*` tag and a person's approval (DI6); the CLI's npm package uses release-please and an npm `next` tag for previews. Shared: one `ci` check, the merge queue, nightly pre-releases, the trains, a red main reported. |

## The rules (RT1 to RT12, built; merge queue on since 2026-12-17)

### How a change reaches main

| Rule | |
| --- | --- |
| RT1 | **One required check, `ci`, fast on a pull request.** `main`'s ruleset requires one check, `ci` (GitHub Actions' integration), turns on the merge queue (squash; `grouping_strategy` `ALLGREEN`, so that a change lands only if its own run passed; `max_entries_to_build` 2, as the macOS lane has two places; `min_entries_to_merge` 1, `min_entries_to_merge_wait_minutes` 0, `max_entries_to_merge` 5; `check_response_timeout_minutes` 90) and lets nobody bypass it; the repository allows auto-merge. The ruleset requires `ci` only once the macOS lane takes `merge_group` (RT3). `ci` is a job of `test.yml` that runs `if: always()` and fails unless `plan` succeeded and every leg the plan asked for succeeded (`docs`, `fast`, `formats`, `full`; a leg is skipped only where the plan said so). On `pull_request`, the plan is the fast tier: Ubuntu only, `ATOM_TEST_TIER=fast`, `bun run typecheck` and `bun run test`, in which the kernel's contract is asked on a new store only (the store's own tests still open the format 1, 2 and newest fixtures, ST7), and the tests that open Chrome do not: `chromeOf()` answers null in the fast tier, those files skip, and each file's guard that throws in CI without a browser throws only in the full tier. This tier, not widened (RT2), is held under five minutes, as measured in `ci`'s summary. |
| RT2 | **The fast tier widens itself where it must, and steps aside for documents.** The plan is decided by `scripts/ci/tier.ts` from the files the pull request changes against its base (`git diff --no-renames --name-only HEAD^1 HEAD` on the merge commit GitHub checks out, fetched two deep). A change to `src/kernel/**`, `src/server/store/**`, a store fixture, `contract/**`, `.bun-version`, `bun.lock` or `package.json` adds legs on Ubuntu, beside the fast leg, that ask the kernel on every format (ST7), one format to a leg: each runs `ATOM_TEST_FORMATS=<n> bun test --timeout=15000 src/kernel/kernel.test.ts` and nothing else, and is held under five minutes. `ATOM_TEST_FORMATS` overrides the tier's choice of formats and refuses a format with no fixture. A change only to `.justai/**`, `**/*.md` other than `CHANGELOG.md` and `changes/*.md` (`changes/README.md` is doc-only), or `LICENSE` runs no leg on `pull_request`, and `ci` passes in seconds; a change to `CHANGELOG.md` or a changelog fragment under `changes/` runs the fast leg. On `merge_group`, a docs-only entry runs the `docs` leg on Ubuntu only (RT3). |
| RT3 | **The queue runs the whole suite (or doc tests when no code changed), and retries an unsteady file once.** On `merge_group`, `scripts/ci/tier.ts` checks this entry's own single-parent diff (`HEAD^1..HEAD` with `--no-renames`, since GitHub's `merge_group.base_sha` points to `main` rather than the preceding stacked entry, and `ALLGREEN` gives each entry its own run). When every changed path is doc-only (`isDocOnlyPath`, RT2), only the `docs` leg runs on Ubuntu (`DOC_TEST_FILES`: hygiene, README install extraction, changelog, tier, and workflow tests; guarded by `tier.test.ts`). When the diff is unreadable, empty, multi-parent, or touches any non-doc path, the full tier runs on Ubuntu and macOS (the macOS lane, `vars.RUNNER_MACOS`, once its gate takes `merge_group` on a `gh-readonly-queue/` branch; until then, and without the lane, `macos-26`): typecheck, every test with every store format and the shell in Chrome, `bun bench/targets.ts 3`, and DI14's idle bound (`bun run build`, then `bun scripts/check-idle.ts --bin ./avioos`). On `merge_group` only (never `schedule`, `workflow_dispatch`, or local preflight), a failed test file or kernel leg (`exit 1` with a complete JUnit XML report, matching stdout fail count, shard membership, and no unhandled/top-level error; never a crash, signal, OOM, missing report, all-skipped retry, typecheck, build, bench, or idle bound) runs once more, alone, up to three failed files/legs in one run (more stops at once). Any file that passed on retry is recorded by the `unsteady-test` job (checking out and running nothing of the change, `contents: read` and `issues: write`) with file, test name, system, and run on an open issue labelled `unsteady-test`; if all recovered, the change goes on, and if any fails again, the change leaves the queue and the changes behind it are built again without it. The Mac jobs of `release.yml` (`build`, `sign-and-publish`, DI6, and those of `install-check.yml`, which it calls) and `dev-release.yml` (`build`, RT7) run on the same lane, and on `macos-26` without `vars.RUNNER_MACOS`. A job that waits for a lane that is off does not move by itself: unset the variable, cancel the run and run it again, or, where all is published already, start `install-check.yml` alone (`how/set-up-releases.md`, 6b). |
| RT4 | **Main is checked at night, and a red main is said.** Once a night (`schedule`) and on demand (`workflow_dispatch`), the full tier runs on main's last commit. A failure there opens an issue labelled `main-red` (a job of its own, with `issues: write`, run only on those two events), and the next change to land fixes it or reverts its cause. A push to main runs no tests: the queue lands the commit its run passed (to be confirmed on the first queued change; RT7 does not depend on it). |
| RT5 | **A pull request is merged by the queue.** Authors, people and agents alike, put a pull request in the queue with `gh pr merge --auto --squash` once its roles have read it, and do not wait for its checks. No one merges past the queue. |
| RT6 | **The fast tier runs before a push, and preflight shortens when only tests changed.** `bun run test:fast` runs what `ci` runs on a pull request, with the same `scripts/ci/tier.ts` against the branch's base, locally. When every changed path on a local branch is an existing standalone test file (`*.test.ts(x)` outside `src/server/testing/`, `fixtures/`, and `helpers/`), `bun run preflight` runs the short form on macOS and Linux (those files alone in the full tier with Chrome, plus `scripts/ci/hygiene.test.ts` and `typecheck`, naming the files and short form in its PR summary line); passing `--full`, `--pg`, or `--cluster`, or touching any helper, fixture, doc, or product file, runs the full preflight. An author runs it before pushing, so that CI confirms what is known and does not discover it. Every run of the suite goes through `bun run test` (`bun test --isolate=modules --timeout=15000`), which gives each test file its own copy of the modules it loads, and each test 15 seconds unless it names a limit of its own: no file sees what another left in them, and what a file left open is closed. The kernel's runs by store format (RT2) have the same limit. Any test may be run on a developer's machine at any time. |

### How main reaches people

| Rule | |
| --- | --- |
| RT7 | **Dev is a nightly.** A dev release is the last job of `test.yml`'s own run on `main` at night (`schedule`) or on demand (`workflow_dispatch`, which only those who may write can start): a job that `needs: ci`, runs only if `ci` succeeded (`always() && !cancelled() && needs.ci.result == 'success'`, never a bare `success()`, which GitHub Actions skips whenever upstream legs like `fast`/`formats` are skipped in the full tier), the event is one of those two and the ref is `refs/heads/main` (`if:` on the job, before anything reaches the `dev-release` environment), and calls `dev-release.yml` (`workflow_call`), which has no other trigger. The calling job passes the two dev signing secrets by name (never `secrets: inherit`), which `dev-release.yml` declares `required`; grants the release its permissions (`contents: write`, `id-token: write`, `attestations: write`) on that job alone, the rest of `test.yml` staying read-only; and holds the release's concurrency (`group: dev-release`, never cancelled). So no pull request, merge group or fork can start it, and what is released is the commit that run tested (`github.sha`), checked out by every job of the release. `scripts/release/dev-due.ts` releases only if that commit is not the commit of the newest `dev-N` tag. To ensure the tag names the exact commit that was built while staying within `GITHUB_TOKEN`'s permissions (passing `--target` sends `target_commitish` to `POST /repos/.../releases`, which GitHub rejects with HTTP 403 when history includes `.github/workflows/*` changes), `dev-release.yml` refuses any pre-existing remote `dev-N` tag, creates and pushes the lightweight tag ref directly from the checked-out commit (`git tag "${TAG}" "${TARGET_SHA}"` and `git push --porcelain origin "refs/tags/${TAG}"` asserting `[new tag]`, deleting it with `--force-with-lease` on release failure so a job re-run can never delete a live tag), and attaches the release with `gh release create --verify-tag` and no `--target`. Dev releases are kept a week (DI6). |
| RT8 | **Beta when the maintainers decide, at most once a week.** A beta (`vMAJOR.MINOR.PATCH-beta.N`) is a maintainer's annotated tag on a commit of `main`, approved by a person in the `release` environment (DI6). `scripts/release/train.ts`, run first in `release.yml`, refuses a beta whose commit is not on main (the compare API: `repos/fnetai/atom/compare/main...<commit>` is `behind` or `identical`; the release's checkout is one commit deep, where `git merge-base` answers wrong), and one less than seven days after the one before unless the tag's message has a line `Fixes: #<issue>`. It reads the earlier releases from the API (`gh api repos/fnetai/atom/releases`), not from the checkout, which fetches only the pushed tag, and measures days by their `published_at`, the server's time, not the tagger's. |
| RT9 | **Stable from a beta that stood a week.** A stable release (`vMAJOR.MINOR.PATCH`) is tagged on the commit of the newest beta, published at least seven days before, while no open issue is labelled `release-blocker` (`issues: read`); `scripts/release/train.ts` refuses it otherwise. A patch for a security fault or a loss of data may be tagged at any time with a line `Patch: security` or `Patch: data-loss` in the tag's message; `train.ts` refuses a `Patch:` tag whose commit does not descend from the last stable's (`compare/<last stable tag>...<commit>` is `ahead` or `identical`). |
| RT10 | **What a release says is written as changes are made, in per-PR fragments.** A pull request that changes what a person sees or does (a command, a screen, a rule, a failure, a default, or a DI14 binary size growth note) adds a flat fragment file `changes/<issue-or-pr>.md` containing one or more `- <text>` bullets in plain words for a person (and optional `Fixes: #<issue>[, #<issue>...]` lines matching `FIXES_LINE_RE`; never `#` headings or `Patch:` directives), and never edits `CHANGELOG.md` directly. On every `pull_request`, `test.yml`'s `plan` job runs `scripts/ci/changelog.ts --event-path "$GITHUB_EVENT_PATH"` (never interpolating PR body or branch names into shell commands): it validates every added/modified file under `changes/`, refuses deleting or symlinking `CHANGELOG.md` or `changes/README.md`, refuses direct edits to `CHANGELOG.md` outside release-cut PRs (`release/*` branch, `release` label, or `Changelog: release` without user-visible code changes or added/modified fragments under `changes/`), refuses deleting fragments outside a release-cut PR that updates `CHANGELOG.md`, and refuses any PR touching user-visible paths (`src/**` excluding `*.test.ts`/`*.test.tsx`/`src/server/testing/**`/`src/kernel/fixtures/**`, `apps/**`, `seed/**`, `assets/**`, `packaging/**`, `install.sh`, `Dockerfile`, `package.json`, `bun.lock`, `.bun-version`) without a fragment unless opted out for internal-only work via the `no-changelog` PR label or a standalone `Changelog: none` line in the PR description (`test.yml` listens to `pull_request` `edited`, `labeled`, and `unlabeled` so opt-outs re-run `ci`). At a beta, a release-cut pull request runs `bun scripts/release/train.ts --fold --version <beta>` to fold all `changes/*.md` fragments into a new `## <beta's version>` section in `CHANGELOG.md` (merging and sorting all `Fixes:` issue numbers in `FIXES_LINE_RE` form and preserving bullet text verbatim, including DI14 size explanations) and delete the consumed fragments, and the beta is tagged on its commit with that section as its message (`git tag -a --cleanup=verbatim -F <section>`, since git otherwise drops every line that starts with `#`). A stable is tagged on the same commit as its last beta (RT9), its message `## <stable's version>` followed by the sections of the betas since the last stable; a pull request after it puts those sections under the stable's heading. `release.yml` refuses a tag that is not annotated (`git cat-file -t` is not `tag`) or whose message does not begin with `## <the tag's version>`, and gives the message to the GitHub release as its notes (`--notes-file`); `release.json`'s `changes`, which the shell shows as plain text, is the message without its heading lines. |
| RT11 | **The other team takes what is not released from a pre-release only.** Where the Flownet CLI needs a change of Atom that is not released yet, or Atom a change of the CLI, it takes it from Atom's dev nightly or the CLI's npm `next` tag, never by a release made for it. |
| RT12 | **The workflows say these rules, and a test reads them.** `scripts/ci/workflows.test.ts` reads `.github/workflows/*.yml` (`Bun.YAML`, asking whether a key is there, not whether its value is) and fails when: `test.yml` does not run on `pull_request` (including `edited`, `labeled`, and `unlabeled`), `merge_group`, `schedule` and `workflow_dispatch`, or runs on a push; `ci` is not `if: always()` or does not need `plan` and every leg (`docs`, `fast`, `formats`, `full`); `docs` does not run `scripts/ci/tier.ts --run-docs` on Ubuntu only; `plan` does not call `scripts/ci/tier.ts`, lacks a `scripts/ci/changelog.ts --event-path "$GITHUB_EVENT_PATH"` step gated on `github.event_name == 'pull_request'` without `continue-on-error`, or interpolates any `${{ ... }}` expression into a shell script; `full` omits `--retry-unsteady`, passes it outside the `IS_MERGE_GROUP` branch, stops gating `IS_MERGE_GROUP` and the unsteady artifact upload on `github.event_name == 'merge_group'`, or interpolates `${{ ... }}` into shell scripts; the full tier lacks the bench or the idle bound; there is no `main-red` job, or it runs on other events than `schedule` and `workflow_dispatch`; there is no `unsteady-test` job, or it checks out code, runs outside `merge_group`, grants more than `issues: write` (with `contents: read`), or interpolates `${{ ... }}` into shell scripts; `dev-release.yml` has any trigger other than `workflow_call`, does not call `dev-due.ts`, does not guard against pre-existing tags, push the tag ref to the tested commit with `--porcelain` (`[new tag]`), and publish with `--verify-tag`, or passes `--target`; `test.yml`'s job that calls it does not need `ci`, lacks the `if:` that limits it to `schedule` and `workflow_dispatch` on `main`, passes secrets other than the two dev signing secrets or by `inherit`, or grants more than `contents`, `id-token` and `attestations` write; any workflow that signs is started by `workflow_run` or `pull_request_target`; `release.yml` does not call `train.ts` first, does not verify the tag commit against `github.sha`, does not refuse a tag that is not annotated or does not begin with its section, makes its release without `--verify-tag` or `--notes-file`, or passes `--target`; `release.yml` has more than one job in the `release` environment, that job is not the one that signs and publishes (`sign-and-publish`), or `container` has an environment or does not need it (one approval per release); the Mac jobs of a release run anywhere but on `vars.RUNNER_MACOS || 'macos-26'`, a `build` job reads a secret or has an environment, or a job with a signing key takes Bun from the cache; `install-check.yml` runs on `pull_request`/`push`/`schedule`/`workflow_run`, is called by another workflow than `release.yml` or before all is published, uses any secret or write permission, interpolates `${{ ... }}` into shell scripts, or stops extracting `README.md`'s install commands verbatim via `scripts/ci/extract-readme-install.ts`; or a workflow that signs can be started by a pull request. That the macOS leg is never in a pull request's plan is asked of `tier.ts` (`tier.test.ts`). |

## What it is not

| | |
| --- | --- |
| **A slower main.** | A change lands within about one full run (19 to 28 minutes, with the idle bound) of being queued when at most one change is ahead of it, and nobody waits for it. |
| **Untested changes.** | Every change passes the whole suite before it is on main. What moves is when: once per queued change, not at every push. |
| **A fixed calendar.** | Beta and stable follow RT8 and RT9, not dates. Four to six weeks is the aim. |
| **The CLI's rules.** | The Flownet CLI writes its own, in its own repository, on the same principles. This chapter decides Atom's. |

## What other rules say (RT1 to RT12)

- DI6: dev is "the build of `main` once a night, when it moved and passed (RT7)", not of every merge; its Why row likewise.
- ST7: every format is asked in the full tier, and in the fast tier where RT2 widens it.
- UX8 (`the-shell-for-people.md`): in CI the browser is there in the full tier; a pull request's fast tier skips the tests that open it.
- DI14: the idle bound is measured in the full tier (RT3).
- `how-is-a-change-made.md`: how a change is merged (RT5), and its section on the tests (RT1 to RT3, RT6).
- `CLAUDE.md` and `README.md`: the line on how a change is checked and merged.
- `how/set-up-releases.md`: "main merges" becomes the nightly (RT7); cutting a beta and a stable (RT8 to RT10).
- `where-is-atom-today.md`: a row for this chapter in "Beside these".

## Where it is tested

- `scripts/ci/tier.test.ts`: RT2, RT3 (`merge_group` `docs` plan, single-parent `changedFilesInMergeGroup` with `--no-renames`, `DOC_TEST_FILES` honesty guard), and RT6 (`isTestOnlyPath`, never the macOS leg on a pull request).
- `scripts/preflight/preflight.test.ts`: RT3 (`parseJunitFailedTests` skipping `<skipped/>`, `hasUnhandledErrorSummary` ANSI-stripped, `canRetryFailedUnit`, `normalizeRepoRelPath`, `sanitizeUnsteadyReport`, real Bun child fail/crash/top-level-throw checks) and RT6 (`--full`, `--retry-unsteady`, `--unsteady-out`, `--only-files` validation, short PR summary line).
- `scripts/ci/changelog.test.ts`: RT10 (per-PR `changes/` fragment enforcement, `no-changelog` / `Changelog: none` opt-outs, release-cut allowlist, refusal of direct `CHANGELOG.md` edits on feature PRs).
- `scripts/release/dev-due.test.ts`: RT7 (nothing to release when the commit is the newest dev tag's).
- `scripts/release/train.test.ts`: RT8, RT9, RT10, DI14 (on main, the dates by `published_at`, the newest beta, `Fixes:`, `Patch:` descending from the last stable, `release-blocker`, real annotated tag extraction, `changes/*.md` validation and `--fold` into `CHANGELOG.md` with `FIXES_LINE_RE` and DI14 binary size note round-trip).
- `scripts/ci/workflows.test.ts`: RT1, RT3, RT4, RT7, RT10's empty message, `CHANGELOG.md` without `## Unreleased`, `changes/` fragment validity, `plan`'s changelog gate, and notes, RT6 (each runner of the suite goes through `bun run test`, with the same default limit), RT12.
- `src/server/testing/shell-globals.test.ts`: RT6 (a second file that puts up the shell's page without modules of its own says how to run the files).
- `src/kernel/kernel.test.ts` and `src/server/testing/chrome.test.ts`: which stores and which browser tests each tier asks, and that the browser files neither open Chrome nor throw in the fast tier (RT1, RT2).
- RT1's ruleset: `ci` required and the merge queue (RT1, RT3, RT5) on since 2026-12-17.
- RT5, RT11: no test; kept by the roles.

## Notes for the build

- GitHub turns off scheduled workflows in a public repository after 60 days with no activity. That affects RT4 and RT7, as it does the freshness workflow (DI6).
- The macOS lane is run by its own repository, not this one. Its gate admits `merge_group` on a `gh-readonly-queue/` branch, the merge queue's bot on push, `merge_group` and schedule, and the push of a tag. It refuses `workflow_run`, so `release.yml` calls `install-check.yml` itself. A `merge_group` run's actor is the person who queued the change. The order of the build is: the lane's gate first, then `test.yml` with `merge_group` in its `runs-on` expression, then the ruleset. Otherwise every queued change's macOS leg waits out the 90-minute timeout. Until pull requests stop running macOS, a pull request opened by a bot is not routed to the lane.
- A pull request that changes the kernel runs eleven jobs (the plan, the fast leg, eight format legs, `ci`); they count against the organization's limit on jobs running at once.
- `tsconfig.json`'s `include` gains `scripts`, so that `tier.ts`, `dev-due.ts`, `train.ts` and their tests are type-checked by `bun run typecheck`.

## Related

- [Installing, updating and removing avioos](the-distribution.md): channels, signing, the release and freshness workflows (DI6, DI7, DI14).
- [The store and its upgrades](the-store-and-its-upgrades.md): the store's formats (ST7), which the full tier asks of old stores.
