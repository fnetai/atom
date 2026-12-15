---
tags:
  - atom
  - process
  - review
  - roles
  - ci

summary: |
  A change to Atom is a rule first (an id, a sentence, a test), then code, then the documents,
  in one change. Before it reaches main it is read by roles that did not write it (six
  agents in .claude/agents, each with its own question) and tested on Linux and macOS with
  the Bun version the repository names. It goes to main through a pull request.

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

  # Noun/keyword phrases
  - "CLAUDE.md"
  - ".claude/agents"
  - "atom-contract-keeper"
  - "atom-kernel-reviewer"
  - "atom-security-reviewer"
  - "atom-platform-verifier"
  - "atom-knowledge-keeper"
  - "atom-design-director"
  - "Who reviews the design of the shell?"
  - "Who checks the shell on a phone?"
  - "design review of the shell"
  - "UI review"
  - ".github/workflows/test.yml"
  - ".bun-version"
  - "bun check"
  - "pull request"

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
   same change, with its queries.
4. **The roles read it.** What they find is fixed or answered.
5. **A pull request.** The tests run on it, on Linux and on macOS. It is merged when they pass and what the roles found is fixed or answered.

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

A change is merged when its tests pass and what the roles found is fixed or answered.

## The tests

`.github/workflows/test.yml` runs on every pull request and every push to `main`, on Linux
and on the latest macOS. macOS 15, the oldest Atom runs on (A56, its SQLite 3.43), is not in
it: GitHub's runners of it were too scarce to wait for (decided 2026-12-14). Its SQLite plans
some indexes otherwise (the plan tests accept both). A new push to a pull request cancels
that request's runs before it, so that the scarce macOS runners go to what is to be merged; a
push to `main` is never cancelled. To run what it runs:

```sh
bun install --frozen-lockfile
bun run typecheck          # bun check, then bun check -p src/shell
bun test
bun bench/targets.ts 3     # the measurement on a small store: 30,000 atoms
```

Bun brings its own SQLite on Linux and uses the system's on macOS, so the same tests ask two
stores.

`.bun-version` names the version of Bun. A newer one is taken as a change like any other:
the contract and the measurement pass on it first.

## Related

- `contract/the-contract-of-atom.md`: the rules and how they are kept
- `how-is-atom-built.md`: the decisions
