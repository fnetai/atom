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
  Integrating and releasing are two different acts. Every change is merged through GitHub's merge
  queue after a fast check (under five minutes, on the pull request), and the whole suite (both
  systems, every store format, the shell in Chrome, the measurement) runs once for a batch of
  changes in the queue, so that nobody waits for it. Releases leave on trains: dev once a night
  when main moved, beta when the maintainers decide, stable every four to six weeks from a beta
  that has stood a week. What a release says is gathered from the changes as they are merged.
  The Flownet CLI keeps the same principles in its own repository.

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
  - "full suite"
  - "nightly dev build"
  - "CHANGELOG Unreleased"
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

Until now every merge to main ran the whole suite twice:
- on the pull request, on Ubuntu and on macOS, for about 17 minutes each;
- once again on main.

Every merge also built, signed and published a dev release for six systems. Agents and people
waited for checks between every two steps, and the Flownet CLI, which publishes the same way,
put a dozen versions on npm in a day. Neither is how a product is made by people who care about
the people who use it.

Atom's suite spends its time unevenly, as measured on 2026-12-17 on `ubuntu-latest`:

| Part | Time |
| --- | --- |
| `bun install` and `bun run typecheck` | about 2 s |
| `src/kernel/kernel.test.ts`: the contract, then the same contract on a store of each of the seven formats that were on main, brought to today's (ST7) | 616 s, about 70% of all |
| The shell in headless Chrome (`src/server/shell-*.test.ts`) | about 60 s |
| Every other test file | about 205 s |
| `bun bench/targets.ts 3` | about 35 s |

So most of the time goes to asking old stores again on every change. That matters on a change
to the kernel or the store, and adds nothing on a change to a sentence in the shell.

## What is decided, and why

| | Why |
| --- | --- |
| **Integrating is not releasing.** | Merging often keeps changes small and conflicts rare. Releasing often makes every person who uses avioos (or the CLI) read, trust and take a new version again. The two have different rhythms, so they are different acts. This is how Chrome, Firefox and Rust ship: a nightly, a beta and a stable, each on its own clock. |
| **The pull request is checked fast; the queue checks everything.** | A person or an agent should know within minutes whether a change is sound, and then move on. GitHub's merge queue tests the batch of changes waiting to land together, as they will be on main, once, so the slow systems (the macOS lane, Chrome, every store format) run once per batch, not once per push. Nothing reaches main that the whole suite has not passed. |
| **Nobody watches a check.** | A pull request is put in the queue with `gh pr merge --auto --squash` and lands by itself when its checks pass. Waiting is the queue's work, not a person's or an agent's. |
| **What a release says is written when the change is made.** | The author of a change knows best what it means for people. A line under "Unreleased" in `CHANGELOG.md`, written in the same pull request, is the release note. At a release it becomes the version's section and the tag's message. |
| **The same principles in both repositories.** | Atom and the Flownet CLI are used together by the same people. Each repository applies these principles with tools that fit it: here a changelog and tags; for an npm package, Changesets or release-please and an npm `next` tag for previews. |

## The rules (RT1 to RT12, designed, not built)

### How a change reaches main

| Rule | |
| --- | --- |
| RT1 | **One required check, `ci`, and it is fast on a pull request.** `main`'s ruleset requires a single check named `ci` and turns on the merge queue (squash only). On a `pull_request` event, `ci` runs on Ubuntu with `AVIOOS_TEST_TIER=fast`: `bun run typecheck` and `bun test`. In the fast tier, `kernel.test.ts` asks the contract on a new store and on a store of the newest format before today's only, and the shell's Chrome tests are skipped (`describe.skipIf`), so the tier does not depend on a browser. The fast tier's wall time is held under five minutes (measured in the job's summary). |
| RT2 | **The fast tier widens itself where it must.** On a pull request that changes `src/kernel/**`, `src/server/store/**`, a fixture of a store format or `contract/**`, the kernel is asked on every format (ST7) in the fast tier too. A pull request that changes only documents (`.justai/**`, `**/*.md`, `LICENSE`) runs `ci` as a gate that passes in seconds, testing nothing. Which applies is decided by the files the pull request changes against its base, in a first step of `ci`. |
| RT3 | **The queue runs the whole suite.** On a `merge_group` event, `ci` runs the full tier (`AVIOOS_TEST_TIER=full`, the default when unset) on Ubuntu and on macOS (the macOS lane, `vars.RUNNER_MACOS`): typecheck, every test with every store format and the shell in Chrome, and `bun bench/targets.ts 3`. `ci` passes only if every leg passes. A batch that fails leaves the queue, the change that broke it is found by the queue's bisection, and the others land. |
| RT4 | **Main is checked as it is.** On a push to `main` (each batch that lands) and once a night (`schedule`), the full tier runs again on both systems. A failure on main or at night opens an issue (as the freshness workflow does, DI6), labelled `main-red`, and the next change to land fixes it or reverts its cause. |
| RT5 | **A pull request is merged by the queue.** Authors, people and agents alike, put a pull request in the queue with `gh pr merge --auto --squash` once its roles have read it, and do not wait for checks. No one merges past the queue; the ruleset has no one who may bypass it (as now). |
| RT6 | **The fast tier runs before a push.** `bun run check` runs what `ci` runs on a pull request (the same `AVIOOS_TEST_TIER=fast` and the same widening by changed files), locally. An author runs it before pushing, so that CI confirms what is known and does not discover it. |

### How main reaches people

| Rule | |
| --- | --- |
| RT7 | **Dev is a nightly.** `dev-release.yml` runs once a night (`schedule`) and on demand (`workflow_dispatch`), never on a push. It builds, signs and publishes a dev release only if `main` moved since the newest dev release (the commit in its `release.json`), and only if the full tier passed on that commit. Dev releases are kept a week (DI6). |
| RT8 | **Beta when the maintainers decide, at most once a week.** A beta (`vMAJOR.MINOR.PATCH-beta.N`) is cut from `main` by a maintainer's annotated tag when what is under "Unreleased" is worth trying, and goes out after a person approves it in the `release` environment (DI6). Two betas are at least a week apart, unless the later one fixes a fault of the earlier. |
| RT9 | **Stable every four to six weeks, from a beta that stood.** A stable release (`vMAJOR.MINOR.PATCH`) is the tag of a commit that was a beta for at least seven days, with no open issue labelled `release-blocker` against it. A stable patch may be cut at any time from the stable's commit plus the fix, for a security fault or a loss of data. |
| RT10 | **What a release says is written as changes are made.** A pull request that changes what a person sees or does (a command, a screen, a rule, a failure, a default) adds a line under `## Unreleased` in `CHANGELOG.md`, in plain words for a person, not a commit message. At a beta or stable release, the release's pull request moves those lines under the version's heading, and the tag's message is that section (the release workflow already reads the annotated tag's message). |
| RT11 | **The other team takes what is not released from a pre-release channel only.** Where the Flownet CLI needs a change of Atom that is not released yet, or Atom a change of the CLI, it takes it from Atom's dev nightly or the CLI's npm `next` tag, never by a release made for it. |
| RT12 | **The workflows say these rules, and a test reads them.** `contract/workflows.test.ts` reads `.github/workflows/*.yml` and fails when: `ci` is not run on `pull_request` and `merge_group`; the full tier is not run on push to `main` and on a schedule; `dev-release.yml` runs on a push; or a release workflow can be started by a pull request. |

## What it is not

| | |
| --- | --- |
| **A slower main.** | A change lands when the queue's batch passes, usually within one full run (about 17 minutes) of being queued, and nobody waits for it. Several changes queued together land together. |
| **Untested pull requests.** | Every change passes the whole suite before it is on main. What moves is when: once per batch in the queue, not once per push to a pull request. |
| **A fixed calendar.** | Beta and stable follow the rules above, not dates. The point is that people get versions worth taking, not that a date is kept. |
| **The CLI's rules.** | The Flownet CLI writes its own, in its own repository, on the same principles (its maintainers chose the tool for npm). This chapter decides Atom's. |

## Where it is tested (when built)

- `contract/workflows.test.ts`: RT1, RT3, RT4, RT7, RT12, by reading the workflows.
- `src/kernel/kernel.test.ts`: RT1, RT2 (which formats are asked in which tier).
- The first pull requests after the change: RT1's five minutes, measured in `ci`'s summary.

## Related

- [Installing, updating and removing avioos](the-distribution.md): channels, signing, the release and freshness workflows (DI6, DI7).
- [The seed's upgrades](the-seed-upgrades.md) and the store's formats (ST7): what the full tier asks of old stores.
