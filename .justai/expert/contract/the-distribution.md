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
  macOS and Linux, on a person's machine and on a server they own (rules DI1 to DI14, built and
  tested across Parts 1–3 in `src/cli/`, `src/server/{keychain,logs,updates}.ts`,
  `src/shell/update-data.tsx`, `scripts/release/`, `scripts/check-idle.ts`, `install.sh`,
  `packaging/homebrew/avioos.rb`, `Dockerfile`, and `.github/workflows/`; verified with
  ephemeral test keys ahead of real signing key and Developer ID setup). One
  program, `avioos`: `avioos serve` is an Atom, and every other command manages or speaks to one
  (over a Unix socket for a local profile). Profiles: each a whole Atom of its own, its key kept
  apart from its folder, or a remote one reached by a token. Releases on GitHub: stable and beta
  signed only from a tag a person approves, dev by a key of its own. The installation checks once
  a day, says when there is an update, and takes it in one step; the way back keeps what was
  revoked revoked unless asked. Uninstalled cleanly, its data kept unless asked. Light first, as
  a measured bound.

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

Atom is already one program (SH21): about 90 MB on macOS (arm64) and 110 MB on Linux (x64),
most of it Bun's runtime, with the seed and the shell inside, needing nothing beside it (a
download, compressed, is a little under half of that). What was missing is everything around it:
- how a person gets it;
- how it runs as a service;
- how it keeps up to date;
- how more than one runs;
- how one in the cloud is reached;
- how it is removed.

This part says that, for three kinds of people:
- someone who opens an app and expects it to keep itself up to date;
- a developer at a terminal;
- an agent that reads JSON.

The same program serves all three.

## What is decided, and why

| | Why |
| --- | --- |
| **One program, both server and command.** | As `docker` and `kubectl` do: `avioos serve` is an Atom, and every other command manages a local one or speaks to one over its API. One file to install, sign, update and remove; a command line that works the same against a laptop and a server. |
| **Profiles are whole Atoms.** | A person may want their own, one for work, one to try things: each a folder with its own store, files and settings, its own port, its own service, and a key of its own kept apart. Removing one removes nothing of another. (In one browser, on `localhost`, each still receives the others' cookies, A10.) |
| **The key stays apart from the data.** | The key of the installation opens what is sealed: second steps, providers' secrets, the vault (A36, A37, VT2). A copy of a profile's folder, a snapshot of a server's volume or a backup of a home folder must not carry it (a backup of the whole home folder may, as it carries the keychain and the config folder). So it lives in the keychain, a config folder, or a secret the runner mounts, never beside the store. |
| **A local profile is spoken to over a socket.** | A port on `127.0.0.1` can be taken by any user of the machine while the profile is stopped; a command that sent its token there would give it away. A Unix socket in the profile's or data folder is reached by its owner alone. |
| **Remote profiles, by token.** | An Atom on a server one owns (a VPS, or a hosted Atom) is reached as a local one is: `--profile cloud` and a token, over HTTPS. |
| **What every installation trusts is approved by a person.** | A release key in reach of every merge would let one merged change sign a stable release every installation takes. So stable and beta are signed only by a workflow a version's tag starts, in an environment a person approves for each release; dev, built nightly from `main` when it moved and passed (RT7), has a key of its own that stable and beta do not trust. |
| **GitHub Releases now, avioos.com later.** | Releases are where the code is. When avioos is ready for people at large, avioos.com becomes the face; the feed's address is a setting, so it can move without a new kind of release. |
| **Asking for updates is not telemetry.** | One public file, once a day for the whole installation, with nothing of its own: no id, no count, no version. A person may turn it off. Whoever serves the feed still sees the address that asks; that is said. |
| **The way back is kept, and keeps what was revoked revoked.** | The program before is always kept. A store put back to before an update would bring back tokens removed and passwords changed since, so that is done only when asked, after saying so. |
| **Light, as a measured bound.** | A feature not in use holds no process and, as its looks are made to wait for something to look at, no timer; an idle Atom's processor time is measured against a bound in CI. |

## The rules (DI1 to DI14, built and tested with test keys ahead of real signing key setup)

| Rule | |
| --- | --- |
| DI1 | **One program, `avioos`, and what its commands answer.** The program `bun run build` makes is named `avioos`. `avioos serve` starts an Atom from its start settings (A47), or, when given an explicit `--profile <name>` (never `AVIOOS_PROFILE` alone, and never alongside `AVIOOS_SETTINGS`), from that existing local profile's `settings.json`. Every other command (`avioos <command>`) runs and returns: it manages local profiles and their services, or speaks to an Atom (DI8). `avioos --version` says its version, channel and the commit it was built from. A command ends with 0 when it did what it was asked or found nothing to do, 1 when it failed, 2 when it was called wrongly (`input.invalid`), and 3 from `avioos status` when the profile does not run (no failure: `status` still answers, `{ running: false, ... }` with `--json`); on a failure nothing is written to standard output and the failure's name is written to standard error. With `--json`, a command writes one JSON value on standard output, and a failure `{ "error": <name>, ... }` on standard error: `--version` `{ version, channel, commit }`; `profiles` `{ profiles: [{ name, kind: "local"\|"remote", port?, origin, running?, version? }] }`; `status` `{ profile, running, pid?, port, version? }`; `update` `{ updated, from, to }`; `rollback` `{ from, to, store: "kept"\|"put back" }`; `uninstall` `{ removed: [...], kept: [...] }`; `login`, `profile create`, `profile add`, `profile remove`, `start`, `stop`, `channel` `{ profile?, done: true, ... }` with what each did; `setup-code` `{ code, until }`; `open` `{ welcome: { url, until } }` or `{ origin }` (OW5); `setup` / `recover` / `login` / `key create|list|revoke` (`token` alias) JSON shapes per `the-owner.md` (OW7, OW9, OW13); `logs --json` one object a line; `serve` and `mcp` (MC3) refuse `--json`. The command's failures are named in `failures.md` ("The command line"), in a type of the command's own (`src/cli/`), not in the `Model`'s `ErrorCode`: `profile.invalid`, `profile.exists`, `profile.not_found`, `remote.insecure`, `release.unsigned`, `release.not_newer`, `release.channel`, `release.digest`, `confirm.missing`, `token.missing`, `response.invalid` (OW5, OW6, OW13); and, answered by the server as well, in `ErrorCode` and `failures.md`'s own table: `update.homebrew`, `update.managed`, `update.remote` (DI10). |
| DI2 | **Settings by `AVIOOS_`.** The start settings of A47 are read from `AVIOOS_<NAME>` in place of `ATOM_<NAME>` (`AVIOOS_STORE`, `AVIOOS_PORT`, ...), and from the file `AVIOOS_SETTINGS` names, with the same names in it; `AVIOOS_KEY`, `AVIOOS_KEY_REPLACED` and `AVIOOS_RECOVER` take the place of `ATOM_KEY` (A37), `ATOM_KEY_REPLACED` (A45) and `ATOM_RECOVER` (A55). An `ATOM_` name that A47, A37, A45 or A55 named, found in the environment, stops Atom before it opens its store with `settings.invalid`, naming each such name and the `AVIOOS_` name that replaces it, by its name alone, never its value; `AVIOOS_KEY`, and an `ATOM_KEY` found, are taken out of the environment as A37 says. Other `ATOM_` names (the oracle's, the tests' and the benchmarks') are not Atom's settings and are not looked at. The session cookie is `avioos-session-<port>` on this machine and `__Host-avioos-session` over TLS (A10), the provider's `avioos-provider-<port>` and `__Host-avioos-provider` (A23); a session made before the rename is not read, so the first `avioos` signs everyone out once. |
| DI3 | **A profile is a folder, its key apart.** A local profile is a folder of its own under the data folder: `~/Library/Application Support/avioos/profiles/<name>/` on macOS, `$XDG_DATA_HOME/avioos/profiles/<name>/` on Linux (where `XDG_DATA_HOME` is absolute, else `~/.local/share/avioos/...`), the owner's alone (0700). It holds the store, the archives (G21), its log (`logs/`, DI5), the socket (DI8) and `settings.json` (A47), which names the store and the archives within the folder, the key's place, and a port of its own: the lowest from 4280 that no other profile names and nothing listens on when it is made. Its key (A37) is kept apart from the folder, so that a copy of it does not open what is sealed: in the login keychain on macOS (service `avioos`, account the profile's name), handed to `/usr/bin/security` on its standard input (`security -i`), never as an argument (every user of a Mac sees every process's arguments), read with `find-generic-password -w` (exit 44: not there) and removed with `delete-generic-password`, so that it is read with no prompt after any update; in `$XDG_CONFIG_HOME/avioos/keys/<name>.key` (0600, in a folder 0700) on Linux, and so too by a dev program on macOS, which is not signed with the Developer ID (DI6), in `$XDG_CONFIG_HOME/avioos/keys/<name>.key` (else `~/.config/avioos/keys/`), apart from the data folder. The keychain keeps the key from a copy of the folder, not from the user's own processes, which can read it as they can a 0600 file. A profile's name is `^[a-z][a-z0-9-]{0,31}$` (`profile.invalid`); `default` is made by the first command that needs it when it is not there. `avioos profile create <name>` makes one (`profile.exists` when it is there); `avioos profile remove <name>` stops it and removes its service, keeping its folder and its key; with `--remove-data` it removes its folder, any managed fallback socket in `run/`, and its key too, only after the person types the profile's name (or, with `--json`, with `--yes`; `confirm.missing` otherwise); a remote profile's folder, its token among it, goes at once; that does not end its token on the Atom (A34), and the command says so, and that the token is ended in that Atom's shell. `avioos profiles` lists each, with its port, whether it runs, and its version. `--profile <name>`, or `AVIOOS_PROFILE`, names the profile a command is for (except `serve`, DI1); without either, `default` (`profile.not_found` for one not there). |
| DI4 | **A remote profile is an origin and a token.** `avioos profile add <name> <origin> --token-file <file>` (`-` for standard input) names an Atom elsewhere by an origin, kept as A42 keeps one (a scheme, a host and a port; no path, user or query), or by `unix:<path>` for a socket a tunnel forwards, and a token (A33) kept in the profile's folder, the owner's alone (0600); it has no store, no key and no service. The commands speak to it over HTTPS alone, with certificates checked whatever the environment says (a profile may name a CA file of its own, `--ca-file`); a remote profile with plain `http` is refused (`remote.insecure`), and an Atom reached through a tunnel is named by its socket (`unix:<path>`), taken only when the socket is its user's and its folder is not writable by others. The token is sent only in a request whose origin is the profile's, with no redirect followed (an answer `3xx` is a failure); an atom's path or id goes encoded within the API's own address, never as the address. |
| DI5 | **A local profile runs as a service.** `avioos start` installs and starts a service for the profile: a launchd agent of the user (`com.avioos.<profile>`, in `~/Library/LaunchAgents/`, started in `gui/<uid>` with `RunAtLoad` and `KeepAlive` on failure) on macOS, a systemd user unit (`avioos@<profile>.service`) on Linux; each runs `avioos serve` by the program's whole path, with `AVIOOS_SETTINGS=<folder>/settings.json` and no other `AVIOOS_` name, at login and again when it stops by failure. On Linux, a user's services run only while they are logged in unless lingering is on: `avioos start` turns it on (`loginctl enable-linger`) where it may, and else says the service stops at logout. In plain text, `avioos start` opens or prints a first-run welcome link on a desktop (or points to `avioos setup` on a server) and says where avioos is running once set up (`the-owner.md`, OW5, OW15). The agent and the unit name the profile alone; no key, token or password is in them or in the service's environment. `avioos stop` stops it and keeps it from starting at login; `avioos status` says whether it runs, its pid, its port and its version; `avioos logs` shows what it said, from the log the profile's Atom writes in its folder (`logs/`, the owner's alone, one file a day, seven kept), never the system's journal. `avioos open` opens its shell in the browser — or, while no administrator can sign in on a desktop, hands a one-time welcome link over stdin to `/usr/bin/osascript` on macOS or prints it to a TTY on Linux (never passing any token or link in process arguments, OW5, OW6); `avioos setup` sets up a server or container at its terminal (OW7), `avioos recover` recovers an administrator (OW9), and `avioos setup-code` stays for scripts and containers without a browser. Nothing needs `sudo`: everything is the user's. On a server, `avioos serve` is run by whatever runs services there (DI12). |
| DI6 | **Releases on GitHub, in three channels, signed by who may.** A release is tagged `vMAJOR.MINOR.PATCH` (`stable`) or `vMAJOR.MINOR.PATCH-beta.N` (`beta`), or is the build of `main` once a night, when it moved and passed (`dev`, RT7, versioned `MAJOR.MINOR.PATCH-dev.<CI run number>`, kept a week). Each carries the program for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `linux-x64-musl` and `linux-arm64-musl`, each compressed with gzip (`.gz`: `gzip` on every Mac and Linux, `Bun.gunzipSync` in the program), `SHA256SUMS`, and `release.json` with its detached signature `release.json.sig`: version, channel, date, and the files with each one's address, size and SHA-256, the size of each program, and what changed, in people's words, as text. Each channel's newest is a stable address (`.../releases/download/<channel>/release.json`), and beside it `fresh.json`: the SHA-256 of that `release.json` and an `expires` at most a week ahead, signed by a freshness key of its own, which names no program and can make no other `release.json` be taken; a scheduled workflow signs it again before it expires, and the release key is never in that workflow; a failed or disabled re-signing is noticed (the workflow alerts on its own failure, and a quiet repository is kept active or the schedule re-enabled), since GitHub disables a public repository's scheduled workflows after 60 days without activity. CI builds them on runners of each system. `stable` and `beta` are signed only by a workflow a `v*` tag starts, in a protected environment that a person approves for each release; the release key and the Developer ID are secrets of that environment alone, never of a workflow a push or a pull request runs. `dev` is signed by a key of its own, which a program of `stable` or `beta` does not trust; `dev`'s macOS programs are signed ad hoc, without the Developer ID, and not notarized. The macOS programs of `stable` and `beta` are signed with the project's Developer ID, with the hardened runtime, a secure timestamp, the identifier `com.avioos.avioos` and the entitlement `com.apple.security.cs.allow-jit` alone, and notarized; a bare program cannot be stapled, so Gatekeeper asks Apple the first time a copy a browser downloaded is opened. |
| DI7 | **What an installation trusts is signed.** `release.json.sig` is an Ed25519 signature over the exact bytes of `release.json`, checked before they are parsed, by the public half of the release key built into the program (the dev key in a dev program). `release.json` is read to 64 KiB at most and a program to the size `release.json` names, each from an `https` address, a transfer that stalls for 30 seconds failed. A program is taken only when its SHA-256 is the one a verified `release.json` names (`release.digest`): the SHA-256 of the `.gz`, checked before it is unpacked, and it is unpacked to the program's size that `release.json` names, no more. A `release.json` whose signature does not verify (`release.unsigned`), whose version is not newer than the running one (`release.not_newer`), or whose channel is not the installation's (`release.channel`), is not taken; one whose `fresh.json` does not verify, names another `release.json`, or has expired is still taken when newer, and the administrator is told "cannot tell whether up to date" (`release.expired`, a notice, never a failure). A file's name in it is a name to fetch, never a path to write. The program carries three public keys: the release key, the freshness key, and one kept offline that signs only the naming of a new release key or a new freshness key; after a rotation every `release.json` carries that naming, so that a program any number of releases behind can follow it. |
| DI8 | **Commands that speak to an Atom.** Over a profile's address and the token kept in its folder: for a local profile, over a Unix socket in its folder (`<profile>/avioos.sock`, or `run/<hash>.sock` inside the 0700 data folder when `<profile>/avioos.sock` would exceed the system's Unix socket path limit; creating a local profile refuses with `settings.invalid` before writing anything if even the short path exceeds the limit), which only its owner can reach, never over its port. `avioos serve` makes the socket when the start setting `socket` (`AVIOOS_SOCKET`, named in the profile's `settings.json`) names it, as a second server beside its port sharing one handler; a request on it carries `Host: localhost:<port>` and Atom's own `Origin`, and is answered as one from this machine (A41, A43: no address, as only the socket's server gives), a session's cookie and the setup code among what it may use. The `socket` setting names a path whose folder only its owner can write (`settings.invalid` otherwise), and a command sends a token over it only when the socket is its user's. At start, a socket file that refuses a connection (left by an Atom that stopped without closing it) is removed before listening; one that answers stops the start, the profile already running; for a remote one, as DI4 says. A local profile has no token until its person approves or signs in from the command line: `avioos login` and `avioos key create|list|revoke` (`avioos token` kept as an alias) request browser approval by default (`POST /api/v1/approvals`, OW13, OW14, with `--password` keeping terminal password sign-in without echo) and store a key of that user (A33) naming `atom.get`, `atom.list` and no atoms, kept 0600 in the profile's folder, for 90 days unless said; `--permissions` names more (`vault.write` among them for `vault set`). Without one, a command that speaks to an Atom fails `token.missing`. `avioos key ...` / `avioos token ...` never uses the profile's token to mint another (A34). The commands: `avioos ls [path]`, `avioos get <id or path>`, `avioos search <q>` (SC8, SR6), `avioos vault set <name>` (VT3: at a terminal the value is asked without echo; otherwise it is read from standard input, to 32,768 bytes without one final newline, more refused; never printed, logged or put in a failure, `--json` among them), `avioos mcp [--profile <name>]` (MC3: stdio-to-Streamable-HTTP bridge to `/mcp`, omitting `Origin` on streaming requests so `unix:` profiles speaking to `https://` Atoms pass `MC4`), and what a later part adds. They answer what the API answers, worded for a person, or as JSON (DI1). |
| DI9 | **The installation asks for updates once a day, and says it.** The installation's channel (`avioos channel <stable\|beta>`, kept in the data folder beside `profiles/`; moving to or from `dev` is a new install of that channel's program, DI11, refused here as `release.channel`, so that no program trusts both keys) is the one every local profile runs; its `release.json` is fetched at most once a day for all of them, by the first that runs, and kept beside the channel, with the time of its fetch, for every profile to read, each verifying it again when it reads it; the data folder is the owner's alone (0700). It sends `User-Agent: avioos`, without a version, and nothing else of its own; whoever serves the feed (GitHub now) sees the address of the machine that asks, once a day. `avioos updates off` turns it off and `avioos feed <url>` names another feed, both kept beside the channel for the whole installation; `AVIOOS_UPDATES=no`, a start setting (A47), keeps one Atom from asking (as the container does, DI12) and is never written by the command line. When a newer, verified release is there, `GET /api/v1/system/update` answers an active administrator, by a session or a token naming `system.get` and no atoms, `{ available: null \| { version, channel, changes } }`; anyone else `403 permission.denied`; no other answer, `/health` among them (W19), says the version or that an update is there. The shell tells an administrator (System, and You's foot), with what changed as text. When it is off, no timer is held and nothing is asked. |
| DI10 | **An update in one step, with the way back.** `avioos update` takes the newest verified program of the installation's channel: it keeps the one in use as `avioos.previous` by a hard link, writes the new one in the same folder under a name of the program's own, checks its SHA-256 again, and puts it in place by one rename, never by writing over it (on macOS a program written over in place is killed when started); then it restarts every local profile that runs (`launchctl kickstart -k`, `systemctl --user restart --no-block`), each of which upgrades its store at start (ST5, with its copy, ST6) and its seed (SU5). `POST /api/v1/system/update`, an active administrator's session with the guard (W11) and the proof of A27 in the same request, does the same and answers `202`, the restart started without waiting for it (so that the Atom closes its store on the signal), only in a profile that answers this machine alone (A41: its settings name only loopback addresses to listen on, no `front`, no `hosts` and no `origin`; a tunnel that rewrites `Host` to `localhost` is beyond what Atom can tell, and makes the setup code, A39, and Update answer whoever comes through it): one reached from elsewhere answers `409 update.remote`, and the shell there says that `avioos update` takes it; no token asks it; a program Homebrew installed is refused `409 update.homebrew` (told apart by its real path, `process.execPath`, under Homebrew's prefix), and in a container `409 update.managed` (DI12). `avioos rollback` puts `avioos.previous` back and restarts the profiles; for a profile whose store's format was upgraded, it starts with the store as it is only where that format is the older program's, and otherwise says so and stops it; `avioos rollback --store` also puts back the copy ST6 kept, only after saying when it was made, that everything since is lost, and that tokens and sessions ended, passwords changed, and users and secrets removed since come back as they were then, and after the person types `rollback` (or, with `--json`, with `--yes`). A store only brought to a newer seed (SU5) is left as it is: an older program starts on it (SU6). |
| DI11 | **Installed in one line, or by Homebrew.** `install.sh`, from the release of a pinned version (never a moving tag: resolving `/releases/latest` or `stable/release.json`, and falling back to `beta/release.json` while no stable release exists, or `AVIOOS_CHANNEL=beta`; never `dev`), puts the program for the machine (arm64 on a Mac whose shell runs under Rosetta, `-musl` where the C library is musl) in `~/.local/bin/avioos` after checking its SHA-256 against the release's `SHA256SUMS`: it is as trustworthy as HTTPS to github.com, and every update after it is verified as DI7 says. The script is one function called on its last line, so that a download cut short runs nothing; it fetches with `curl --proto '=https' --tlsv1.2 -fsSL`, makes `~/.local/bin` (0755) when it is not there and writes into no folder that others than its owner can write, edits no file of the shell, and, when `~/.local/bin` is not on the path (it never is on macOS, and on Linux only where the distribution adds it), says the line to add to the shell's profile. The release key's public half and the SHA-256 of each program are also in the repository's README, for a person who checks by hand. Each program archive also carries a GitHub build-provenance attestation (`gh attestation verify`), an extra check beside the Ed25519 signature (DI7), never a replacement for it. `brew install fnetai/tap/avioos` installs through Homebrew. Neither starts a service without being asked: `avioos start` does. |
| DI12 | **On a server, a container.** `ghcr.io/fnetai/avioos:<version>`, and `:<channel>`, is the Linux program on `gcr.io/distroless/base-debian12` (the C library and its loader, which the program needs; no shell, nothing else), run as distroless's `nonroot` (uid 65532), which owns `/data`, running `avioos serve` with its store and archives in a volume (`/data`) and its settings from the environment (DI2). Its key is a file the runner mounts as a secret (`AVIOOS_KEY_FILE`, for example `/run/secrets/avioos_key`), never in `/data`, and never in the environment: the image sets `AVIOOS_KEY_IN_ENVIRONMENT=no`, under which `AVIOOS_KEY` stops Atom (`settings.invalid`). It sets no `listen`, `plain_http` or origin of its own, so it starts only with settings that A42 and A43 accept. Each image is signed, and named by its digest where the documents show one. It is updated by its tag, its store upgraded at start as any (ST5); the update check (DI9) is off in it (`AVIOOS_UPDATES=no` in the image): what runs it updates it. |
| DI13 | **Removed cleanly.** `avioos uninstall` stops and removes the service of every local profile and removes the program and `avioos.previous`, keeping every profile's folder and key, and says where they are; `avioos uninstall --remove-data` removes each profile's folder, any managed fallback socket under `run/` in the data folder, and its key too, following no link and removing nothing outside the data folder and the keys' places (a store or files the settings name elsewhere are named, not removed), only after the person types `remove` (or, with `--json`, with `--yes`). A program Homebrew installed is removed by `brew uninstall`: `avioos uninstall` removes the services and, if asked, the data, and says so. Nothing else of avioos is left on the machine. |
| DI14 | **Light, as a measured bound.** An Atom that is idle (no request, no run, no trigger due, no run that waits, no watcher, no MCP session or SSE stream — MC7, MC10) uses less than 0.1 s of processor time in a minute, from 30 seconds after it starts, and starts no process; a feature not in use holds no process, and its looks wait for something to look at instead of running on a timer (F6, RN16, TR, TR15). The idle bound is measured in CI's full tier (RT3). The update check is one request a day for the installation. Each release's `release.json` says each program's size, and a release more than 10% larger than the same program of the release before says why in what changed. |

## Not in this part

| | |
| --- | --- |
| The desktop app | avioos.app on macOS (and later Linux), built with Tauri on the system's own web view, no browser engine of its own: a menu bar sign, start and stop, the shell in its window, "Update available", and removing itself. A part of its own, on top of DI1 to DI14. |
| Windows | Atom runs on macOS 15 or later and Linux (A56). |
| avioos.com | The feed's address is a setting (DI9); the site and a catalogue of apps come later. |
| Apps' updates | Installing, updating and removing the apps and flows inside an Atom, from a catalogue: a part of its own, on the registry (G1 to G23). |
| Backups | Export and import of a whole store (ST8). |
| A capability given to the program | A Linux server that gave the program a capability with `setcap` loses it at every update (the file is replaced); a unit's `AmbientCapabilities=` keeps it. |

## What other rules will say

| | What it says |
| --- | --- |
| A47 (`who-is-asking.md`), `how-do-i-start-atom.md`, `README.md` | the settings are `AVIOOS_`; the program `avioos serve` (DI1, DI2, DI9) |
| A10, A23 (`who-is-asking.md`), `the-gateway.md` | the session and provider cookies are `avioos-session-<port>`, `__Host-avioos-session`, `avioos-provider-<port>`, `__Host-avioos-provider` (DI2) |
| A37, A45, A55 (`who-is-asking.md`), `the-api.md` (`POST /api/v1/setup`), `failures.md` (`settings.invalid`), `open-questions.md` | `AVIOOS_KEY`, `AVIOOS_KEY_REPLACED`, `AVIOOS_RECOVER`; a profile's key in the keychain or `$XDG_CONFIG_HOME/avioos/keys` (DI2, DI3) |
| F6, F10, F14, RN13, RN14, RN17, RN19, AC7, G18, G19, G21, GW2, GW12, LV2; `the-asks.md`, `failures.md` (`flow.timeout`, `flow.busy`, `run.too_many`), `.justai/expert.md` | each `ATOM_` setting they name is `AVIOOS_` (DI2) |
| A27 (`who-is-asking.md`) | updating avioos from the shell carries proof (DI10) |
| `the-api.md` (W) | `GET`, `POST /api/v1/system/update` (DI9, DI10); W19's `/health` says no version |
| `the-shell-for-people.md` (UX) | System and You's foot say an update to an administrator (DI9) |
| SH21 (`the-shell-and-its-apps.md`) | the one program is `avioos` (DI1) |
| ST5, ST6 (`the-store-and-its-upgrades.md`) | an update and a rollback lean on them (DI10) |
| F6, RN16, TR (`the-triggers.md`), TR15 (`the-triggers-by-a-change.md`) | their looks wait for something to look at (DI14) |
| `failures.md` | a section "The command line" with DI1's names |
| `contract/model.ts` `ErrorCode` | gains `update.homebrew`, `update.managed`, `update.remote` (DI10) |
| A41, A43, A47 (`who-is-asking.md`), W11 (`the-api.md`) | Atom also answers on a Unix socket the settings name (`socket`), as this machine (DI8); A47 gains `socket`, `updates` and `key_in_environment` |
| `where-is-atom-today.md` | "The first release" is this part |

## Where it is to be tested

- **`src/cli/*.test.ts`:**
  - each command's words, its `--json` shape and its exit code, failures named on standard error with nothing on standard output, and `avioos serve --profile <name>` loading an existing local profile's `settings.json` while ignoring `AVIOOS_PROFILE` alone and refusing `AVIOOS_SETTINGS` conflicts, remote profiles, and missing profiles (DI1);
  - `AVIOOS_` read; each old name refused by its name, `ATOM_KEY`'s value not in the log; `ATOM_ORACLE_URL` not looked at (DI2);
  - profiles: made with the lowest free port, listed, removed with their data only after the name is typed, names refused, the key apart from the folder (DI3);
  - a remote profile refused over plain `http`, its token kept 0600, a `302` to another origin not followed and its token not sent, `//evil.example/x` kept within the origin (DI4);
  - without `avioos login`, `token.missing`; the socket made in a 0700 folder (or `run/<hash>.sock` inside the 0700 data folder on long paths, refusing with `settings.invalid` before writing anything if even that overflows, and cleaning up fallback sockets on `--remove-data`), a request on it signing in, a socket left by a crash replaced at start, one that answers stopping it; the commands over the socket against a test Atom, never its port; `vault set` asking without echo, reading standard input to 32,768 bytes (DI8, DI13).
- **`src/cli/release.test.ts`:**
  - a signed `release.json` taken;
  - one with a bad signature, a wrong-length signature, an older version, another channel or past its `expires` refused; a malformed key refused;
  - a file whose SHA-256 differs refused;
  - a new key taken only as the offline key names it, by a program several releases behind;
  - a dev program refusing stable's key and stable refusing dev's; `avioos channel dev` refused; a `fresh.json` expired, still taking a newer release and saying so; a `release.json` signed by the freshness key, or one whose release signature fails but whose `fresh.json` verifies and names it, refused (`release.unsigned`); a `fresh.json` signed by the release key not taken as fresh (DI6, DI7, DI9).
- **`src/cli/update.test.ts`:**
  - in a folder standing for an installation: an update linking the one before, writing beside, renaming, restarting the profiles;
  - a rollback putting the one before back; the store put back only with `--store` and its typed confirmation;
  - Homebrew's left alone (DI10);
  - uninstall keeping folders and keys, and removing them only after `remove`, following no link (DI13).
- **`src/server/updates.test.ts`:**
  - the daily check once for the installation, sending `User-Agent: avioos` and nothing of its own, off by a setting;
  - `GET /api/v1/system/update` refused to a non-administrator and to a token that names atoms;
  - `POST` refused without the proof, from a profile answered from elsewhere, under Homebrew and in a container;
  - `/health` saying no version (DI9, DI10).
- **CI:**
  - the release key in reach of no workflow outside its environment;
  - on the macOS runner, a profile started by launchd after `avioos update` reading its key from the keychain with no prompt;
  - the logs kept one a day, seven kept (DI5); the image running as `nonroot`, with `AVIOOS_UPDATES=no`, refusing `AVIOOS_KEY`, signed; an HTTPS request to an OpenID provider (A23) working from it, on Bun's bundled roots (DI12);
  - the programs built for each system and tested on a runner of each (`ubuntu-latest`, `ubuntu-24.04-arm`, `macos-latest`, `macos-15-intel`, `docker run alpine` for each `-musl`);
  - `install.sh` run in a Linux container and on macOS, a cut-short script running nothing;
  - a service started and stopped by launchd on the macOS runner and by systemd on the Ubuntu runner (DI5, DI11);
  - the idle program, from 30 seconds after start, using less than 0.1 s of processor time over 60 s (`/proc/<pid>/stat` on Linux, `ps -o time=` on macOS), with no child process (DI14).

## Related

- `how-do-i-start-atom.md`: Atom as one program, the start settings
- `the-shell-and-its-apps.md`: SH21
- `the-store-and-its-upgrades.md`: ST5, ST6, ST12
- `the-seed-upgrades.md`: SU1 to SU9, what an update brings to the seed
- `who-is-asking.md`: A10, A23, A27, A33, A34, A37, A38, A40 to A43, A47, A55, A56
