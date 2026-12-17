---
tags:
  - atom
  - contract
  - ci
  - release
  - merge-queue
  - avioos

summary: |
  How a change reaches main, and how main reaches people (rules RT1 to RT12, designed, not built).
  Integrating and releasing are two different acts. A pull request gets one fast required check,
  `ci`, held under five minutes; GitHub's merge queue runs the whole suite (both systems, every
  store format, the shell in Chrome, the measurement, the idle bound) on each queued change with
  the changes ahead of it, before it lands, so that nobody waits for it. Releases leave on
  trains: dev once a night when main moved and passed, beta when the maintainers decide and at
  most once a week, stable from a beta that stood a week, aiming at every four to six weeks.
  What a release says is written in `CHANGELOG.md` as changes are made. The Flownet CLI keeps
  the same principles in its own repository.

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
  - "CHANGELOG Unreleased"
  - "ATOM_TEST_TIER"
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
| `src/kernel/kernel.test.ts`: the contract on a new store (20–24 s), then again on a store of each of the seven formats that were on main, brought to today's (ST7), 98–180 s each | 667–1165 s, 70–78% of `bun test` |
| The twelve `src/server/shell-*.test.ts` that open Chrome (`src/server/testing/chrome.ts`) | 73–93 s |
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
| **What a release says is written when the change is made.** | The author of a change knows best what it means for people. A line under `## Unreleased` in `CHANGELOG.md`, written in the same pull request, is the release note. |
| **Stable aims at every four to six weeks.** | Long enough for a beta to be lived with, short enough that fixes do not wait. It is an aim, not a rule: a stable leaves when a beta has stood (RT9), not on a date. |
| **The same principles in both repositories.** | Atom and the Flownet CLI are used together by the same people. Each applies these principles with tools that fit it: here a changelog and a tag the maintainer cuts, because Atom's `release` environment takes only a `v*` tag and a person's approval (DI6); the CLI's npm package uses release-please and an npm `next` tag for previews. Shared: one `ci` check, the merge queue, nightly pre-releases, the trains, a red main reported. |

## The rules (RT1 to RT12, designed, not built)

### How a change reaches main

| Rule | |
| --- | --- |
| RT1 | **One required check, `ci`, fast on a pull request.** `main`'s ruleset requires one check, `ci` (GitHub Actions' integration), turns on the merge queue (squash, `max_entries_to_build` 2, `check_response_timeout_minutes` 90) and lets nobody bypass it; the repository allows auto-merge. `ci` is a job of `test.yml` that runs `if: always()` and fails unless `plan` succeeded and every leg the plan asked for succeeded (a leg is skipped only where the plan said so). On `pull_request`, the plan is the fast tier: Ubuntu only, `ATOM_TEST_TIER=fast`, `bun run typecheck` and `bun test`, in which the kernel's contract is asked on a new store only (the store's own tests still open the format 1 and newest fixtures, ST7), and the tests that open Chrome do not (`chromeOf()` answers null in the fast tier and those files skip). This tier, not widened (RT2), is held under five minutes, as measured in `ci`'s summary. |
| RT2 | **The fast tier widens itself where it must, and steps aside for documents.** The plan is decided by `scripts/ci/tier.ts` from the files the pull request changes against its base (`git diff --name-only HEAD^1 HEAD` on the merge commit GitHub checks out, fetched two deep). A change to `src/kernel/**`, `src/server/store/**`, a store fixture, `contract/**`, `.bun-version`, `bun.lock` or `package.json` adds a leg that asks the kernel on every format (ST7), on Ubuntu, beside the fast leg; its slowest leg is held under twelve minutes. A change only to `.justai/**`, `**/*.md` or `LICENSE` runs no leg, and `ci` passes in seconds. |
| RT3 | **The queue runs the whole suite.** On `merge_group`, the plan is the full tier on Ubuntu and on macOS (the macOS lane, `vars.RUNNER_MACOS`, whose gate takes `merge_group` on a `gh-readonly-queue/` branch; without the lane, `macos-latest`): typecheck, every test with every store format and the shell in Chrome, `bun bench/targets.ts 3`, and DI14's idle bound (`bun run build`, then `bun scripts/check-idle.ts --bin ./avioos`). A change whose run fails leaves the queue, and the changes behind it are built again without it. |
| RT4 | **Main is checked at night, and a red main is said.** Once a night (`schedule`) and on demand (`workflow_dispatch`), the full tier runs on main's last commit. A failure there opens an issue labelled `main-red` (a job of its own, with `issues: write`, run only on those two events), and the next change to land fixes it or reverts its cause. A push to main runs no tests: what the queue lands is the commit its run passed. |
| RT5 | **A pull request is merged by the queue.** Authors, people and agents alike, put a pull request in the queue with `gh pr merge --auto --squash` once its roles have read it, and do not wait for its checks. No one merges past the queue. |
| RT6 | **The fast tier runs before a push.** `bun run test:fast` runs what `ci` runs on a pull request, with the same `scripts/ci/tier.ts` against the branch's base, locally. An author runs it before pushing, so that CI confirms what is known and does not discover it. Any test may be run on a developer's machine at any time. |

### How main reaches people

| Rule | |
| --- | --- |
| RT7 | **Dev is a nightly.** `dev-release.yml` runs once a night (`schedule`) and on demand (`workflow_dispatch`), never on a push. `scripts/release/dev-due.ts` says whether it is due: main's last commit is not the commit of the newest `dev-N` tag, and a run of `test.yml` on that commit passed the full tier (`merge_group`, `schedule` or `workflow_dispatch`, asked of the API with `actions: read`). The release is made with `gh release create --target <that commit>`, so that the tag names what was built. Dev releases are kept a week (DI6). |
| RT8 | **Beta when the maintainers decide, at most once a week.** A beta (`vMAJOR.MINOR.PATCH-beta.N`) is a maintainer's annotated tag on a commit of `main`, approved by a person in the `release` environment (DI6). `scripts/release/train.ts`, run first in `release.yml`, refuses a beta less than seven days after the one before, unless the tag's message has a line `Fixes: #<issue>`. |
| RT9 | **Stable from a beta that stood a week.** A stable release (`vMAJOR.MINOR.PATCH`) is tagged on the commit of a beta tagged at least seven days before, while no open issue is labelled `release-blocker`; `scripts/release/train.ts` refuses it otherwise. A patch for a security fault or a loss of data may be tagged at any time, from the last stable's commit and the fix, with a line `Patch: security` or `Patch: data-loss` in the tag's message. |
| RT10 | **What a release says is written as changes are made.** A pull request that changes what a person sees or does (a command, a screen, a rule, a failure, a default) adds a line under `## Unreleased` in `CHANGELOG.md`, in plain words for a person. At a beta, a pull request moves those lines under `## <beta's version>`, and the beta is tagged on its commit with that section as its message. A stable is tagged on the same commit as its last beta (RT9), its message the sections of the betas since the last stable; a pull request after it puts those sections under the stable's heading. `release.yml` refuses a tag whose message is empty, and gives the message to the GitHub release as its notes (`--notes-file`). |
| RT11 | **The other team takes what is not released from a pre-release only.** Where the Flownet CLI needs a change of Atom that is not released yet, or Atom a change of the CLI, it takes it from Atom's dev nightly or the CLI's npm `next` tag, never by a release made for it. |
| RT12 | **The workflows say these rules, and a test reads them.** `scripts/ci/workflows.test.ts` reads `.github/workflows/*.yml` (`Bun.YAML`, asking whether a key is there, not whether its value is) and fails when: `test.yml` does not run on `pull_request`, `merge_group`, `schedule` and `workflow_dispatch`, or runs on a push; `ci` is not `if: always()` or does not need `plan` and every leg; `plan` does not call `scripts/ci/tier.ts`; the macOS leg is in a pull request's plan; the full tier lacks the bench or the idle bound; the `main-red` job runs on a pull request or a merge group; `dev-release.yml` runs on a push or does not call `dev-due.ts`; `release.yml` does not call `train.ts` first; or a workflow that signs can be started by a pull request. |

## What it is not

| | |
| --- | --- |
| **A slower main.** | A change lands within about one full run (17 to 26 minutes) of being queued, and nobody waits for it. |
| **Untested changes.** | Every change passes the whole suite before it is on main. What moves is when: once per queued change, not at every push. |
| **A fixed calendar.** | Beta and stable follow RT8 and RT9, not dates. Four to six weeks is the aim. |
| **The CLI's rules.** | The Flownet CLI writes its own, in its own repository, on the same principles. This chapter decides Atom's. |

## What other rules will say (when RT1 to RT12 are built)

- DI6: dev is "the build of `main` once a night, when it moved and passed (RT7)", not of every merge; its Why row likewise.
- ST7: every format is asked in the full tier, and in the fast tier where RT2 widens it.
- UX8 (`the-shell-for-people.md`): in CI the browser is there in the full tier; a pull request's fast tier skips the tests that open it.
- DI14: the idle bound is measured in the full tier (RT3).
- `how-is-a-change-made.md`: how a change is merged (RT5), and its section on the tests (RT1 to RT3, RT6).
- `CLAUDE.md` and `README.md`: the line on how a change is checked and merged.
- `how/set-up-releases.md`: "main merges" becomes the nightly (RT7); cutting a beta and a stable (RT8 to RT10).
- `where-is-atom-today.md`: a row for this chapter in "Beside these".

## Where it is to be tested (when built)

- `scripts/ci/tier.test.ts`: RT2 (changed paths to a plan).
- `scripts/release/dev-due.test.ts`: RT7.
- `scripts/release/train.test.ts`: RT8, RT9 (the dates, `Fixes:`, `Patch:`, `release-blocker`).
- `scripts/ci/workflows.test.ts`: RT1, RT3, RT4, RT7, RT10's empty message and notes, RT12.
- `src/kernel/kernel.test.ts` and `src/server/testing/chrome.ts`: which stores and which browser tests each tier asks (RT1, RT2).
- A test that `CHANGELOG.md` has `## Unreleased` (RT10).
- RT1's ruleset: checked by hand at the build (`gh api repos/fnetai/atom/rulesets`), as a setting no file holds.
- RT5, RT11: no test; kept by the roles.

## Notes for the build

- GitHub turns off scheduled workflows in a public repository after 60 days with no activity. That affects RT4 and RT7, as it does the freshness workflow (DI6).
- The macOS lane's gate admits `merge_group` on a `gh-readonly-queue/` branch and `github-merge-queue[bot]` on push, merge_group and schedule (justai-pro/runner#18). Until pull requests stop running macOS, a pull request opened by a bot is not routed to the lane.

## Related

- [Installing, updating and removing avioos](the-distribution.md): channels, signing, the release and freshness workflows (DI6, DI7, DI14).
- [The store and its upgrades](the-store-and-its-upgrades.md): the store's formats (ST7), which the full tier asks of old stores.
