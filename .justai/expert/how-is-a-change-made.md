---
tags:
  - atom
  - process
  - review
  - roles
  - ci

summary: |
  A change to Atom is a rule first (an id, a sentence, a test), then code, then the documents
  (and a changelog fragment under `changes/<issue-or-pr>.md` when people see or do something different, RT10),
  in one change. Before it reaches main it is read by roles that did not write it (seven
  agents in .claude/agents, each with its own question), checked locally with `bun run test:fast`,
  and queued with `gh pr merge --auto --squash` (RT5): pull requests run one fast `ci` check on
  Ubuntu (widened for kernel/store changes, skipped for docs), and GitHub's merge queue runs
  the full suite on Ubuntu and macOS before landing.

queries:
  # Questions
  - "How is a change to Atom made?"
  - "Who reads a change to Atom before it reaches main?"
  - "Which roles review Atom?"
  - "What does the atom-kernel-reviewer look for?"
  - "Is Atom tested on Linux?"
  - "Which version of Bun does Atom use?"
  - "Does Atom have continuous integration?"
  - "How do I contribute a change to Atom?"
  - "How do I merge a pull request?"
  - "How do I run the fast tests locally?"
  - "Who checks that avioos installs as the README says?"
  - "Which role reads a change to install.sh or the Homebrew formula?"
  - "How do I test installing avioos?"
  - "How do I write a browser test for the shell?"
  - "clickWhen"
  - "pressMouse"
  - "signOut"
  - "holdTimers"
  - "watchReady"
  - "resize(page, viewport, ready)"
  - "testSettings"
  - "timer-wait"
  - "scripts/ci/hygiene.test.ts"
  - "wait-then-click on … — use clickWhen()"
  - "the element can move between measuring and the press: use pressMouse()"
  - "raw Emulation.setDeviceMetricsOverride after load on page — use resize(page, viewport, ready)"
  - "a beforeEach/afterEach hook timed out for this test"
  - "Which test failed in preflight?"
  - "Preflight FAIL"
  - "Near-limit tests"
  - "near-limit="
  - "Unreadable test limits"
  - "Missing JUnit reports"
  - "What does near-limit mean in preflight?"
  - "^ this test timed out after 15000ms."
  - "this test timed out after"

  # Noun/keyword phrases
  - "CLAUDE.md"
  - ".claude/agents"
  - "atom-contract-keeper"
  - "atom-kernel-reviewer"
  - "atom-security-reviewer"
  - "atom-platform-verifier"
  - "atom-knowledge-keeper"
  - "atom-design-director"
  - "atom-install-keeper"
  - "install.sh"
  - "Dockerfile"
  - "packaging/homebrew/avioos.rb"
  - ".github/workflows/release.yml"
  - "Who reviews the design of the shell?"
  - "Who checks the shell on a phone?"
  - "design review of the shell"
  - "UI review"
  - ".github/workflows/test.yml"
  - ".bun-version"
  - "bun check"
  - "pull request"
  - "merge queue"
  - "gh pr merge --auto --squash"
  - "bun run test:fast"
  - "bun run preflight"
  - "fast tier"
  - "full tier"
  - "ATOM_TEST_TIER"
  - "CHANGELOG.md"
  - "changes/"
  - "changelog fragments"
  - "no-changelog"
  - "main-red"

  # Imperative/task forms
  - "Add a behaviour to Atom"
  - "Find out which role has to read a change"
  - "Run what the test workflow runs"
  - "Take a newer version of Bun"

  # Symptoms
  - "A test passes although the rule is broken"
  - "The tests pass on macOS and fail on Linux"
---

# How is a change made?

## In this order

1. **A rule first.** A behaviour gets an id, one sentence and a test in the contract, then
   code. A rule is never weakened to make code pass.
2. **Code**, in the words of the rules.
3. **The documents.** Whatever the change makes untrue in `.justai/` is corrected in the
   same change, with its queries; a user-visible change adds a fragment file under
   `changes/<issue-or-pr>.md` instead of editing `CHANGELOG.md` directly (RT10; internal-only PRs
   touching user-visible paths opt out with the `no-changelog` label or a `Changelog: none` PR body line).
4. **The roles read it.** What they find is fixed or answered.
5. **A pull request, merged by the queue (RT5).** Run `bun run test:fast` before pushing (RT6).
   Open a pull request and queue it with `gh pr merge --auto --squash` once the roles have been
   answered. The pull request gets the fast `ci` check (RT1, RT2); the merge queue runs the full
   suite on Ubuntu and macOS before landing the change (RT3). No one merges past the queue.

## The roles

A change is read by someone who did not write it. Each role is an agent in
`.claude/agents/`, starts without the author's conclusions, changes nothing in the
repository, and reports only what it verified.

| Role | Asks | Reads a change that |
| --- | --- | --- |
| `atom-contract-keeper` | Is every behaviour a rule, and does its test fail when the rule is broken? It names the broken implementation that would still pass, and tries it in a copy of the repository. | adds, changes or removes a behaviour, a rule, a failure name, or the `Model` |
| `atom-kernel-reviewer` | Is it correct, also when two things happen at once? Does anything read a whole table or return a list nobody bounded? Does an upgrade hold? What two Atoms do at once it shows with two processes. | touches `src/kernel/` or the format of the store |
| `atom-security-reviewer` | What can someone do or learn that they should not? Each finding comes with the calls that do it. | touches permissions, sign-in, sessions, tokens, secrets, or anything that answers a request |
| `atom-platform-verifier` | Is every Bun API what the code takes it to be, in the installed version, on Linux and on macOS? Did anything become a dependency? | uses a Bun API that is new to the repository, or changes `package.json`, `.bun-version` or a workflow |
| `atom-knowledge-keeper` | Is every sentence in `.justai/` true of the code, and can it be found by what someone would type? Did anything private go into a public repository? | changes what a document says, or adds something a document should say |
| `atom-design-director` | Is the shell made for people? It draws the shell in a browser at a phone's, a tablet's and a desktop's size, light and dark, walks it as a person would, and says what to change with the shell's own tokens and components, held to the standard of Apple's Human Interface Guidelines above the floor of UX1 to UX8. | touches `src/shell/` (its tokens, components or views) or what a document says people see |
| `atom-install-keeper` | Is how a person installs, updates and removes avioos whole and consistent? It keeps the install and uninstall scripts, the package managers (Homebrew, the container image, Windows' once named) and the documents in step, says which documented path is missing or broken, and runs one quick container check when a script changes. | changes the README's install section, `install.sh`, the Homebrew formula (`packaging/homebrew/`), the container image (`Dockerfile`), the updater, the release workflows (`release.yml`, `dev-release.yml`, `refresh-freshness.yml`), or what a release publishes |

A change is merged when its tests pass and what the roles found is fixed or answered.

## The tests

`.github/workflows/test.yml` uses tiered checks behind one required check, `ci` (`contract/the-release-trains.md`, RT1 to RT6):

- **On a pull request (`pull_request`)**: `scripts/ci/tier.ts` plans the fast tier on Ubuntu (`ATOM_TEST_TIER=fast`, under five minutes: typecheck + tests on a new store, skipping Chrome), and `scripts/ci/changelog.ts` verifies RT10 changelog fragments (`changes/<issue-or-pr>.md`, refusing direct `CHANGELOG.md` edits on feature PRs and requiring a fragment or `no-changelog`/`Changelog: none` opt-out for user-visible paths). Changes to the kernel, store, fixtures, `contract/**`, `.bun-version`, `bun.lock`, or `package.json` widen it with one Ubuntu leg per store format (`ATOM_TEST_FORMATS=<n> bun test --timeout=15000 src/kernel/kernel.test.ts`, RT2). Docs-only changes (`.justai/**`, `**/*.md` other than `CHANGELOG.md` and `changes/*.md`, `changes/README.md`, `LICENSE`) skip all legs. A new push cancels the pull request's earlier in-flight run.
- **In the merge queue (`merge_group`), nightly (`schedule`), and on demand (`workflow_dispatch`)**: on `merge_group`, docs-only entries run only the `docs` leg on Ubuntu (`scripts/ci/tier.ts --run-docs`, RT3); all other `merge_group` entries, `schedule`, and `workflow_dispatch` run the full tier on Ubuntu and macOS (`ATOM_TEST_TIER=full`: typecheck, every test across every store format and Chrome, `bun bench/targets.ts 3`, and DI14's idle bound `bun run build` + `bun scripts/check-idle.ts --bin ./avioos`). On `merge_group` only, up to three failed test files/legs retry once, alone, reporting recovered ones via an `unsteady-test` issue (RT3). A failure on `main` (`schedule` or `workflow_dispatch`) opens or updates a `main-red` issue (RT4). macOS runs on `macos-26` (or `vars.RUNNER_MACOS` when set), matching the macOS 26 (Tahoe) Apple silicon floor (A56).

Before opening a pull request, run `bun run preflight` across macOS and Linux Docker in parallel (every PR body carries the printed `Preflight PASS (...)` summary line so the merge queue confirms rather than discovers). When every changed path is an existing standalone `*.test.ts(x)` file outside `src/server/testing/`, `fixtures/`, and `helpers/`, preflight runs the short form (those files alone in full tier with Chrome, plus `scripts/ci/hygiene.test.ts` and `typecheck`, naming the files in its summary line; `--full`, `--pg`, or `--cluster` forces the full suite, RT6). When it fails, it lists each failed test with its file and first error, and the path of a log kept in this machine's temporary folder. Before the tests it opens and closes Chrome once and prints how long that took (`first Chrome answered after …`): the macOS runner is made anew for every job, so its first Chrome is slower than any test should wait for. When the tests of an operating system are done, it compares the time of every test that passed with that test's limit (15 s when it names none), from Bun's JUnit report, with no second run (Bun's reported time includes `beforeEach` and `afterEach`, while the limit does not). Under the summary it warns of each test past 30 % of its limit, of each limit it could not read, and of a passing run that left no JUnit report; the counts also stand in the `Preflight PASS (...)` line (`near-limit=2`). A warning does not fail the run. GitHub's Linux is usually 1.7 times slower, for some tests nearly 4 times, so such a test needs a limit of its own or less work. The tests of `--pg` and `--cluster` are not checked.

```sh
bun install --frozen-lockfile
bun run preflight          # full suite on macOS + Linux Docker (all store formats in parallel, Chrome, bench, build, idle)
bun run preflight --pg     # also run gated PostgreSQL kernel tests (or --cluster for the full cluster suite)
```

For quick iteration before preflight, `bun run test:fast` runs the same `tier.ts` plan as a pull request (`RT6`). `scripts/preflight/run.ts` accepts `--os macos,linux,windows` (the `windows` seam probes the shared Windows 11 VM lock/workdir and turns on in full in the Windows 11 chapter) and checks that no `com.avioos.test=1` Docker containers remain afterward.

To run the full suite steps manually on one machine:

```sh
bun run typecheck          # bun check, then src/shell, apps, and try/parts
bun run test               # all store formats + Chrome; each file with its own modules, 15 s default (RT6); a file run alone with `bun test <file>` keeps Bun's 5 s
bun bench/targets.ts 3     # the measurement on a small store: 30,000 atoms
bun run build && bun scripts/check-idle.ts --bin ./avioos
```

Bun brings its own SQLite on Linux and uses the system's on macOS, so the same tests ask two
stores.

`.bun-version` names the version of Bun. A newer one is taken as a change like any other:
the contract and the measurement pass on it first.

## A test that runs the shell without a browser

A test file that loads the shell's modules on a stand-in page puts the page up at its top level with
`installShellPage({ … })` (`src/server/testing/shell-globals.ts`) and imports the shell after it, with
`await import(…)`. The modules hold on to that page, so several such files run together only with
`bun run test`, never with a bare `bun test`; the second one says so.

## Writing a browser test

The helpers are in `src/server/testing/`.
- **Start Atom** with `testSettings({ … })` (`settings.ts`), not `readSettings`: it stops after 1 s at most when a request hangs (25 s in production), because `--timeout` holds for hooks too (`afterAll` has 15 s in a run of the suite, and 5 s in a bare `bun test <file>`), and a hanging request must not cost a file 15 s. A test about the drain itself says its own `AVIOOS_SHUTDOWN_SECONDS`.
- **Chrome** is started by `openChrome` (`chrome.ts`): it fetches nothing of its own (no components, no default apps) and leaves nothing in the temp folder.
- **Click** with `clickWhen(page, "<expression that finds the element>")` (`chrome.ts`) and expect `true`. Waiting for an element and then clicking it in a second `evaluate` can hit a node that was drawn again.
- **Sign out** with `signOut(page)` (`chrome.ts`) and expect `true`: it goes through You, on a wide screen, on a phone and out of Focus, and never presses a session's own Sign out.
- **Press with the real mouse** with `pressMouse(page, "<expression that finds the element>")` (`chrome.ts`), only where a script click is not enough, as for the focus or a hint. What a page still loads can move a control after it was measured (the place of **+ New** closes when making is refused); a press that would land elsewhere is kept from the page and made again until its click arrives. The divider of a pane is measured with `handlePoint()` (`panes.ts`), which waits until it rests. A point that cannot move carries `// mouse-at: <why>`.
- **Change the size of a loaded page** with `resize(page, { width, height, mobile }, "<ready>")`. A raw `Emulation.setDeviceMetricsOverride` is only for a fresh page, before its first `go`.
- **Wait** for a state, not a time. A `Bun.sleep` that is needed carries `// timer-wait: <why>`.
- **Look before a timer of the page runs out** (a rest, a guard, a waiting sign) with `holdTimers(page, ms)` (`chrome.ts`): the page's timers of exactly that length wait for the test, so a pause of the machine cannot bring the look too late.
- **Change something on the server behind the page's back** only after `watchReady(page)` (`chrome.ts`), with `followWatch(page)` called once before the first `go`: a change made before the page's watch is ready is not told to it. It tells of the first *ready* of a loaded page, not of a folder reached later without a load: for such a folder, wait for its rows. A suite that loads many pages in a few seconds meets the limit of new connections (LV10); the page then tries again, and `watchReady` waits for that.
- **Count the requests of one address**, never all of a page's: its live connection tries again at moments of its own, and asks `GET /api/v1/me` when it is refused (LV8), as the 31st page in a minute is (LV10). A suite that must count them all keeps that connection from opening (`withoutLiveNews` in `shell-list-split.test.ts`).
- **Leave a place before the test removes it**, also in its `finally`: go Home first. A page that stands in a removed folder steps up by itself, and that step can stop the load the next test has begun.

`scripts/ci/hygiene.test.ts` checks the click and the sleep in `src/server/shell-*.test.ts`, and the mouse press and the size in every `src/server/**/*.test.ts`. It reads text, so it misses some shapes (they are listed beside each guard). Nothing checks `testSettings`.

## Related

- `contract/the-contract-of-atom.md`: the rules and how they are kept
- `contract/the-release-trains.md`: tiered CI, the merge queue, and release trains (RT1 to RT12)
- `how-is-atom-built.md`: the decisions
