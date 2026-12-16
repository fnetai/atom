---
tags:
  - atom
  - contract
  - distribution
  - install
  - update
  - cli
  - avioos

summary: |
  How avioos (the product; Atom is its engine) is installed, run, updated and removed, on
  macOS and Linux, on a person's machine and on a server they own (rules DI1 to DI14,
  designed, not built). One program, `avioos`: `avioos serve` is an Atom, and every other command
  manages or speaks to one. Profiles: each a whole Atom of its own (store, key, files,
  settings, port), or a remote one reached by a token. Signed releases on GitHub in three
  channels; a person's own Atom checks once a day, says when there is an update, and takes it in
  one step, with the way back kept. Uninstalled cleanly, its data kept unless asked. Light first:
  what is not used costs nothing.

queries:
  # Questions
  - "How do I install avioos?"
  - "How do I update avioos?"
  - "How do I uninstall avioos?"
  - "Is it avioos or atom on my machine?"
  - "How do I run two avioos instances?"
  - "What is an avioos profile?"
  - "How do I reach my avioos in the cloud from the command line?"
  - "Does avioos phone home?"
  - "How do I go back to the version before?"
  - "Is the distribution built yet?"

  # Noun/keyword phrases
  - "avioos"
  - "avioos"
  - "avioos serve"
  - "avioos profile"
  - "release channel"
  - "update check"
  - "launchd"
  - "systemd"
  - "Homebrew"
  - "ghcr.io/fnetai/avioos"
  - "AVIOOS_"
  - "rules DI1 to DI14"

  # Imperative/task forms
  - "Install avioos on a Mac"
  - "Install avioos on Linux"
  - "Run avioos on a server"
  - "Make a second profile"
  - "Update avioos"
  - "Roll back avioos"

  # Symptoms
  - "update available"
  - "the signature of the release does not verify"
---

# Installing, updating and removing avioos

**avioos** is what people install and see; **Atom** is its engine, the name of this repository's
code and rules; **atoms** are what is kept in it ("avioos's atoms"). On a person's machine only
`avioos` appears: a program named `atom` would clash with others (the old Atom editor's command,
on many machines still).

Atom is already one program (SH21): about 90 MB, most of it Bun's runtime, with the seed and
the shell inside, needing nothing beside it. What was missing is everything around it: how a
person gets it, runs it as a service, keeps it up to date, runs more than one, reaches one in
the cloud, and removes it. This part says that, for three kinds of people:
- someone who opens an app and expects it to keep itself up to date;
- a developer at a terminal;
- an agent that reads JSON.

The same program serves all three.

## What is decided, and why

| | Why |
| --- | --- |
| **One program, both server and command.** | As `docker` and `kubectl` do: `avioos serve` is an Atom, and every other command manages a local one or speaks to one over its API. One file to install, sign, update and remove; a command line that works the same against a laptop and a server. |
| **Profiles are whole Atoms.** | A person may want their own, one for work, one to try things: each a folder with its own store, key, files and settings, its own port, its own service. Nothing is shared between them, so removing one removes nothing of another. |
| **Remote profiles, by token.** | An Atom on a server one owns (a VPS, or justai's cloud) is reached as a local one is: `--profile justai` and a token. The CLI keeps the token in a file only its owner reads, as `try/local.ts` does today. |
| **GitHub Releases now, avioos.com later.** | Releases are where the code is, signed. When avioos is ready for people at large, avioos.com becomes the face; the update feed's address is a setting, so it can move without a new kind of release. |
| **Asking for updates is not telemetry.** | Atom asks one public file, once a day, and sends nothing of its own: no id, no count, no version in a header beyond what any request carries. A person may turn it off. |
| **The way back is kept.** | An update that goes wrong is undone by the program before it and the copy of the store a format upgrade keeps (ST6). Nothing an update does is one-way. |
| **Light first.** | A feature that is not used costs nothing: no process, no timer, no memory. The update check is one request a day. A flow's process starts only when a flow runs (F5). The desktop app, later, carries no browser engine of its own. |

## The rules (designed, not built)

| Rule | |
| --- | --- |
| DI1 | **One program, `avioos`.** The program `bun run build` makes is named `avioos`. `avioos serve` is what `atom` is today: it reads its settings (A47) and starts an Atom. Every other command (`avioos <command>`) runs and returns: it manages local profiles and their services, or speaks to an Atom over its API. `avioos --version` says its version, channel and the commit it was built from. With `--json`, a command says what it says as one JSON value on standard output and its failures as `{ "error": <name>, ... }` on standard error with a code other than 0, for programs and agents. |
| DI2 | **Settings by `AVIOOS_`.** The start settings of A47 are read from `AVIOOS_<NAME>` in place of `ATOM_<NAME>` (`AVIOOS_STORE`, `AVIOOS_PORT`, ...), and from the file `AVIOOS_SETTINGS` names, with the same names in it; `ATOM_` names are no longer read, and one found in the environment is said once in the log. The session cookie is `avioos-session-<port>` (A42). |
| DI3 | **A profile is a folder.** A local profile is a folder of its own under the data folder: `~/Library/Application Support/avioos/profiles/<name>/` on macOS, `$XDG_DATA_HOME/avioos/profiles/<name>/` (else `~/.local/share/avioos/...`) on Linux, the owner's alone (0700). It holds the store, the key (A37), the archives (G21), and `settings.json` (A47), which names the store and the files within the folder and a port of its own. A profile's name is `^[a-z][a-z0-9-]{0,31}$`; `default` is made at install. `avioos profile create <name>` makes one, with the first free port from 4280; `avioos profile remove <name>` stops it and, only when asked again by its name, removes its folder; `avioos profiles` lists each, with its port, whether it runs, and its version. `--profile <name>`, or `AVIOOS_PROFILE`, names the profile a command is for; without either, `default`. |
| DI4 | **A remote profile is an address and a token.** `avioos profile add <name> <origin> --token-file <file>` names an Atom elsewhere by its origin (A42) and a token (A33) kept in the profile's folder, the owner's alone; it has no store and no service. The commands that speak to an Atom (DI8) speak to it over HTTPS alone (A40); a remote profile with plain `http` is refused but for `localhost`. Nothing of a remote profile is ever sent to another. |
| DI5 | **A local profile runs as a service.** `avioos start` installs and starts a service for the profile: a launchd agent of the user (`com.avioos.<profile>`, `~/Library/LaunchAgents/`) on macOS, a systemd user unit (`avioos@<profile>.service`) on Linux, that runs `avioos serve` with the profile's settings at login and again when it stops by failure; `avioos stop` stops it and keeps it from starting at login; `avioos status` says whether it runs, its pid, its port and its version; `avioos logs` shows what it said (the service's own log, kept a week). `avioos open` opens its shell in the browser. Nothing needs `sudo`: everything is the user's. On a server, `avioos serve` is run by whatever runs services there (DI12). |
| DI6 | **Releases on GitHub, in three channels.** A release is tagged `vMAJOR.MINOR.PATCH` (`stable`), `vMAJOR.MINOR.PATCH-beta.N` (`beta`), or is the build of a commit merged to `main` (`dev`, kept a week). Each carries the program for `darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64` (and `-musl` for Linux), `SHA256SUMS`, and `release.json`: version, channel, date, the files with their sizes and SHA-256, and what changed in people's words, signed by the release key (DI7). Each channel's newest is a stable address (`.../releases/download/<channel>/release.json`). The macOS programs are signed with justai's Developer ID and notarized. CI builds them; the signing is done with keys CI holds as secrets, never in the repository. |
| DI7 | **What an Atom trusts is signed.** `release.json` is signed with an Ed25519 key kept for releases alone (its public half built into the program); a program is taken only when its SHA-256 is the one a verified `release.json` names. A `release.json` whose signature does not verify, whose version is not newer than the running one, or whose channel is not the profile's, is not taken, and that is said. The key can be replaced only by a release signed with the key before it naming the new one. |
| DI8 | **Commands that speak to an Atom.** Over a profile's origin and token (its own, made at install for a local profile, A33): `avioos ls [path]`, `avioos get <id or path>`, `avioos search <q>` (SC8, SR6), `avioos vault set <name>` (VT3: the value read from standard input, never an argument), `avioos token ...`, and what a later part adds. They answer what the API answers, worded for a person, or as JSON (DI1). |
| DI9 | **An Atom asks for updates once a day, and says it.** A local profile's Atom fetches its channel's `release.json` at most once a day, a minute or more after it starts, sending a plain request and nothing of its own (no id, no count, nothing in the address); `AVIOOS_UPDATES=no` (or `updates: false` in the settings) turns it off. When a newer, verified release is there, the shell tells an administrator (System, and You's foot): its version, what changed, and Update. The asking costs nothing else: no timer when it is off, no process. |
| DI10 | **An update in one step, with the way back.** `avioos update` (or Update in the shell, which asks the administrator for the proof of A27) takes the newest verified program of the channel, writes it beside the one in use, checks its SHA-256 again, keeps the one in use as the one before, puts the new one in its place in one rename, and restarts the service of every local profile that runs, each of which upgrades its store at start (ST5, with its copy, ST6) and its seed (SU5). `avioos rollback` puts the one before back, and, where the store was upgraded, the copy ST6 kept, saying which. A program installed by Homebrew is updated by Homebrew: `avioos update` says so and does nothing. |
| DI11 | **Installed in one line, or by Homebrew.** `install.sh`, from the release, puts the program for the machine in `~/.local/bin/avioos` (verifying it as DI7 says), makes the `default` profile, and says how to start it; it asks nothing of `sudo`. `brew install fnetai/tap/avioos` does the same through Homebrew. Neither starts a service without being asked: `avioos start` does. |
| DI12 | **On a server, a container.** `ghcr.io/fnetai/avioos:<version>`, and `:<channel>`, is the Linux program and nothing else, running `avioos serve` with its data in a volume (`/data`, the profile's folder) and its settings from the environment (DI2). It is updated by its tag, its store upgraded at start as any (ST5). The update check (DI9) is off in it: what runs it updates it. |
| DI13 | **Removed cleanly.** `avioos uninstall` stops and removes the service of every local profile and removes the program, keeping every profile's folder, and says where they are; `avioos uninstall --remove-data` removes them too, only after the person types `remove` (or, with `--json`, after `--yes`). Nothing else of avioos is left on the machine. |
| DI14 | **Light, as a rule a change is held to.** An Atom that is idle (no request, no run, no trigger due) uses no processor and starts no process; a feature not in use holds no timer, no process and no memory beyond its code; the update check is one request a day. Each release's `release.json` says the program's size, and a release more than 10% larger than the one before says why in what changed. |

## Not in this part

| | |
| --- | --- |
| The desktop app | avioos.app on macOS (and later Linux), built with Tauri on the system's own web view, no browser engine of its own: a menu bar sign, start and stop, the shell in its window, "Update available", and removing itself. A part of its own, on top of DI1 to DI13. |
| Windows | Atom runs on macOS 15 or later and Linux (A56). |
| avioos.com | The feed's address is a setting (DI6, DI9); the site and a catalogue of apps come later. |
| Apps' updates | Installing, updating and removing the apps and flows inside an Atom, from a catalogue: a part of its own, on the registry (G1 to G23). |
| Backups | Export and import of a whole store (ST8). |

## What other rules will say

| | What it says |
| --- | --- |
| A47 (`who-is-asking.md`), `how-do-i-start-atom.md` | the settings are `AVIOOS_`, the program `avioos serve` (DI1, DI2) |
| A42 | the cookie is `avioos-session-<port>` (DI2) |
| SH21 (`the-shell-and-its-apps.md`) | the one program is `avioos` (DI1) |
| ST5, ST6 (`the-store-and-its-upgrades.md`) | an update and a rollback lean on them (DI10) |
| `where-is-atom-today.md` | "The first release" is this part |

## Where it is to be tested

- **`src/cli/*.test.ts`:**
  - each command's words and its `--json`, and failures as JSON with a non-zero code (DI1);
  - `AVIOOS_` read, an `ATOM_` name said once (DI2);
  - profiles: made with free ports, listed, removed only when asked twice, names refused (DI3);
  - a remote profile refused over plain `http`, its token kept 0600 (DI4);
  - the commands that speak to an Atom against a test Atom; `vault set` reading standard input (DI8).
- **`src/cli/release.test.ts`:**
  - a signed `release.json` taken, one with a bad signature, an older version or another channel refused (DI7);
  - a file whose SHA-256 differs refused;
  - a new key taken only from a release signed with the old.
- **`src/cli/update.test.ts`:**
  - in a folder standing for an installation: an update writing beside, renaming, keeping the one before, restarting the profiles;
  - a rollback putting the one before and the store's copy back;
  - Homebrew's left alone (DI10);
  - uninstall keeping folders, and removing them only after `remove` (DI13).
- **`src/server/updates.test.ts`:**
  - the daily check, sending nothing of its own, off by a setting;
  - the shell told only an administrator (DI9).
- **CI:**
  - the programs built for each system;
  - `install.sh` run in a Linux container and on macOS;
  - a service started and stopped by `launchd` on the macOS runner and by systemd in a container (DI5, DI11);
  - the idle process using no processor over a minute (DI14).

## Related

- `how-do-i-start-atom.md`: Atom as one program, the start settings
- `the-shell-and-its-apps.md`: SH21
- `the-store-and-its-upgrades.md`: ST5, ST6
- `the-seed-upgrades.md`: SU1 to SU9, what an update brings to the seed
- `who-is-asking.md`: A33 (tokens), A37 (the key), A40, A42, A47, A56
