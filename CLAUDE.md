# Atom

A small content management system: one kind of record (the atom), a hierarchy the user
builds, and types, permissions and the system itself kept as atoms. Written for Bun: the
server on Bun's built-in modules and nothing else; the shell, its page, on Preact and its
signals, bundled into the program. One process, with its store inside it.

What this repository knows about itself is in `.justai/`. Start with `.justai/expert.md`,
the index; `where-is-atom-today.md` says what exists and what is next.

## How a change is made

1. **A rule first.** A behaviour gets an id, one sentence and a test in the contract
   (`.justai/expert/contract/`, `contract/rules/`), then code. A rule is never weakened to
   make code pass.
2. **Code.** In the terms of the documents: the names in the code are the names in the rules.
3. **The documents.** Whatever the change makes untrue in `.justai/` is corrected in the same
   change, with its queries; user-visible changes add a fragment file under `changes/<issue-or-pr>.md` instead of editing `CHANGELOG.md` directly (RT10).
4. **The roles read it** (below). What they find is fixed or answered before the push.
5. **A pull request, merged by the queue.** Run `bun run test:fast` before pushing (RT6). Put the pull request in the queue with `gh pr merge --auto --squash` once the roles have been answered (RT5): the pull request runs the fast `ci` check, and the merge queue runs the full suite on Ubuntu and macOS before landing.

```sh
bun install          # the shell's Preact and the types; the server has no runtime dependency
bun run test:fast    # fast tier (same plan as a pull request; run before pushing, RT6)
bun run test         # the full contract and store rules, against the kernel and Chrome
bun run typecheck    # bun check, the shell (-p src/shell), the built-in apps (-p apps) and the parts page (-p try/parts)
bun bench/targets.ts # the speed targets, with a million atoms (add a number for fewer)
```

## The roles

A change is read by someone who did not write it. Each role is an agent in
`.claude/agents/`, starts without the author's conclusions, and reports only what it
verified. Which roles read a change depends on what the change touches:

| Role | Reads | Has to read a change that |
| --- | --- | --- |
| `atom-contract-keeper` | the rules against their tests and their documents | adds, changes or removes a behaviour, a rule, a failure name, or the `Model` |
| `atom-kernel-reviewer` | the kernel and the store: correctness, what holds when two things happen at once, the plans of the statements, upgrades | touches `src/kernel/` or the format of the store |
| `atom-security-reviewer` | who may do what, and what leaves the process | touches permissions, sign-in, sessions, tokens, secrets, or anything that answers a request |
| `atom-platform-verifier` | every Bun API the change uses, against the installed version and its page; dependencies; Linux and macOS | uses a Bun API that the repository did not use before, changes `package.json`, `.bun-version` or a workflow |
| `atom-knowledge-keeper` | `.justai/` against the code; what a stranger and an agent will find | changes what a document says, or adds something a document should say |
| `atom-design-director` | the shell as people see and use it, drawn at a phone's, a tablet's and a desktop's size, light and dark | touches `src/shell/` (its tokens, components or views) or what a document says people see |
| `atom-install-keeper` | how avioos is installed, updated and removed: the scripts, the package managers and the documents, whole and saying the same thing; a quick container check when a script changes | changes the README's install section, `install.sh`, the Homebrew formula (`packaging/homebrew/`), the container image (`Dockerfile`), the updater, the release workflows (`release.yml`, `dev-release.yml`, `refresh-freshness.yml`), or what a release publishes |

A change to a typo needs none of them. When in doubt, the role reads.

## What does not go into this repository

It is public. No name of a company, a person, a host or an installation; no key, token or
password of anything real; no path of somebody's machine. The earlier Atom is named by its
repositories (`atom-api`, `atom-db`, `atom-gateway`, `atom-ui`) and by nothing else.

## Before a Bun API is used

Bun moves fast. Check the installed version and the page for the API
(`https://bun.com/llms.txt` lists them; each page is `https://bun.com/docs/<path>.md`), and
run a small probe when behaviour matters. A built-in before a helper, a helper before a
package; a package needs a reason that is written down.

Documents, comments and commit messages are in English.
