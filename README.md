<img src="assets/atom-mark.svg" alt="Atom" width="96" height="96">

# Atom

**Atom is a small home cloud OS.** It runs on top of the system you already have, keeps
everything you own as atoms in one tree, runs the flows that work on them, and serves your
sites, on your own machine or wherever you put it. The apps that open your atoms, each by
their type, come with its interface.

At its core it is a small content management system that asks one thing: what do you want
to keep, and where. The schema and the hierarchy are not your problem.

There is one kind of record, the atom. Any atom can hold others, a type is an atom, and
the one who uses Atom builds the structure, the way everyone builds folders on a disk.

Atom runs on your own machine or under your own address: one process, with its store
inside it. It is written for [Bun](https://bun.com): the server on what Bun brings and nothing else,
the shell (its page) on [Preact](https://preactjs.com) and its signals, bundled into the program.

## Where it is

| | |
| --- | --- |
| The contract: what Atom does, as rules with tests | here: [.justai/expert/contract](.justai/expert/contract/the-contract-of-atom.md) |
| The kernel: atoms, hierarchy, permissions, on a store in the same process | here: `src/kernel/` ([how it is made](.justai/expert/how-is-the-kernel-made.md)) |
| The server: start settings, the key of the installation, whom it answers, `/health` | here: `src/server/` ([how to start it](.justai/expert/how-do-i-start-atom.md)) |
| The requests about atoms, reading and changing, asked by the user of a session or a token, or by the guest | here: `src/server/atoms.ts`, `changes.ts` ([the API](.justai/expert/contract/the-api.md)) |
| Signing in: setting up, passwords, sessions, the second step, passkeys, OpenID providers, tokens for programs, the settings of sign-in, proof without a password | here: `src/server/signin/`, `yours/`, `store/` ([who is asking](.justai/expert/contract/who-is-asking.md)) |
| Types: what a type makes its atoms keep | here: `src/server/types/` ([the types](.justai/expert/contract/the-types.md)) |
| The registry: scopes, publishing a version whole and once, reading by a number or a range, the files of a version as one archive | here: `src/server/registry/` ([the registry](.justai/expert/contract/the-registry.md)) |
| The gateway: hosts and addresses as atoms, answered under their own names with the files of a published version or a redirect | here: `src/server/gateway/` ([the gateway](.justai/expert/contract/the-gateway.md)) |
| Running a flow at an address: a version let run by an administrator, the address that runs it, and a request as a run in a process of the version's file | here: `src/server/flows/` ([the flows Atom runs](.justai/expert/contract/the-flows-atom-runs.md)) |
| Triggers: a flow run by a time, every so many seconds, once whichever Atom on the store sees it | here: `src/server/triggers/` ([the triggers](.justai/expert/contract/the-triggers.md)) |
| The record of changes: what was made, changed, moved and removed, by whom, kept by the store and read by the administrators | here: `src/kernel/`, `src/server/record/` ([the record of changes](.justai/expert/contract/the-record-of-changes.md)) |
| A trigger by a change: a flow run when atoms of a place change, given the changes, each once | here: `src/server/triggers/follow.ts` ([the triggers by a change](.justai/expert/contract/the-triggers-by-a-change.md)) |
| A run that waits: a flow waits for a message or a time, is kept as an atom between its legs, and goes on after a restart, in whichever Atom is there | here: `src/server/runs/` ([the runs that wait](.justai/expert/contract/the-runs-that-wait.md)) |
| The interface: the shell at Atom's own address (signing in, Home, Atoms, Sites, ⌘K, making and editing atoms), made for people on a phone first, and apps that open atoms of their types, each in a sandboxed frame with a token for the place it opened | here: `src/server/apps/`, `src/server/shell/`, `src/shell/` ([the shell and its apps](.justai/expert/contract/the-shell-and-its-apps.md), [its screens](.justai/expert/contract/the-shell-screens.md)) |
| Live updates: one WebSocket that keeps the shell up to date quietly as the store changes | here: `src/server/watch/`, `src/shell/live.ts` ([live updates](.justai/expert/contract/the-live-updates.md)) |
| Waiting (Asks): approvals and forms from flows that wait for a person to answer | here: `src/server/runs/asks.ts`, `src/shell/views/waiting.tsx` ([the asks](.justai/expert/contract/the-asks.md)) |
| Activity: active and recent runs, cooperative cancellation, triggers, and this Atom's live flow processes | here: `src/server/activity/`, `src/shell/views/activity.tsx` ([activity](.justai/expert/contract/the-activity.md)) |
| The vault: sealed secrets kept by Atom and bound to the flows it runs, with audited session-only reveal | here: `src/server/vault/`, `src/shell/views/vault.tsx` ([the vault](.justai/expert/contract/the-vault.md)) |
| The MCP server: Model Context Protocol (`2025-11-25`) Streamable HTTP at `/mcp` and `avioos mcp` stdio bridge (read & write tools, `flow_list`, `flow_run`, `atom://<id>` resources, live subscriptions) | here: `src/server/mcp/`, `src/cli/mcp.ts` ([the MCP server](.justai/expert/contract/the-mcp-server.md)) |
| Distribution: the `avioos` single-program CLI, `AVIOOS_` settings, local and remote profiles, Unix socket transport, launchd (`avioos.app` + `AssociatedBundleIdentifiers`) / systemd user services, Ed25519 release/freshness verification, `install.sh`, Homebrew formula, distroless container, release workflows, daily update check, one-step `update`/`rollback`, clean `uninstall`, and idle CPU/process bound | here: `src/cli/`, `src/server/updates.ts`, `src/shell/update-data.tsx`, `scripts/release/`, `scripts/check-idle.ts`, `install.sh`, `packaging/macos/`, `packaging/homebrew/`, `Dockerfile`, `.github/workflows/` ([the distribution](.justai/expert/contract/the-distribution.md)) |

## Installing avioos

avioos runs on **macOS 26 (Tahoe) or later on Apple silicon** and **Linux** (Intel Macs are not supported, A56). Once the first signed release is published (DI6, DI11, DI12):

- **macOS (Apple silicon, 26+) & Linux (`install.sh`):**
  ```sh
  curl --proto '=https' --tlsv1.2 -fsSL https://github.com/fnetai/atom/releases/download/v<version>/install.sh | sh
  avioos start
  ```
- **Homebrew:**
  ```sh
  brew install fnetai/tap/avioos
  avioos start
  ```
- **Container (`ghcr.io/fnetai/avioos`):** distroless `nonroot` image running `avioos serve` with `/data` owned by `65532`, `AVIOOS_UPDATES=no`, and `AVIOOS_KEY_IN_ENVIRONMENT=no` (mount the installation key via `AVIOOS_KEY_FILE`, e.g. `/run/secrets/avioos_key`, and pass explicit TLS/origin settings per A42–A43).

### Release verification keys & checksums (DI11)

The Ed25519 public key that signs `stable` and `beta` releases (`release.json.sig`), as built into the program (`src/cli/keys.ts`):

```
11f8522381b21324653b579ae15568e4da2bce9b10c10aeec343904e1cd9167f
```

`dev` releases are signed by a separate key (`ae7923d7e393e8cc17c70bec0c1f3ba7cd9b6c19023671813992451b32c53a59`), which no `stable` or `beta` program trusts. Per-target `SHA256SUMS` are published with each release.

Each program archive (`.gz` on Linux and `.zip` on macOS) also carries a GitHub build-provenance attestation (an extra check beside the Ed25519 signature, not a replacement):

```sh
gh attestation verify <file> -R fnetai/atom --signer-workflow fnetai/atom/.github/workflows/release.yml
```

(For `dev` builds, pass `--signer-workflow fnetai/atom/.github/workflows/dev-release.yml`.)

## Working on it

```sh
bun install    # the shell's Preact, and types; the server itself has no dependencies
AVIOOS_STORE=./atom.db bun run start   # Atom on http://localhost:4280
bun try/local.ts ~/atom-try   # an Atom to try things against: an administrator and a token in that folder
bun run test:fast         # fast pull-request tier (run before pushing)
bun test                  # full suite: all store formats + Chrome
bun run typecheck
bun bench/targets.ts      # the kernel against its speed targets, with a million atoms
```

Pull requests run the fast `ci` check on Linux (widened for kernel/store changes, skipped for
docs-only changes), and GitHub's merge queue plus nightly runs check the full suite on Linux and
macOS with the Bun version in `.bun-version` ([the release trains](.justai/expert/contract/the-release-trains.md)).
Queue approved pull requests with `gh pr merge --auto --squash`. `CLAUDE.md` says how a change is
made and who reads it before it reaches `main`.

| Folder | |
| --- | --- |
| `.justai/` | what this repository knows about itself: what Atom is, how it is built, and the rules, in words ([index](.justai/expert.md)) |
| `contract/` | the rules, as tests, and the `Model` they are written against |
| `src/kernel/` | the kernel |
| `src/server/` | the server: how Atom starts and whom it answers |
| `src/cli/` | the `avioos` CLI: profiles, services, and API commands |
| `src/shell/` | the shell: Atom's own interface, on Preact and its signals |
| `bench/` | the measurements |
| `seed/` | the system atoms every Atom starts with |
| `oracle/` | the old Atom, to ask what it did |

## License

MIT. See [LICENSE](LICENSE).
