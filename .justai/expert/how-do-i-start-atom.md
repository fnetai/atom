---
tags:
  - atom
  - server
  - settings
  - key
  - operations

summary: |
  `bun run start` starts Atom as a server (`avioos serve`); `bun run build` makes it one program,
  `avioos`, that starts with nothing beside it and no Bun installed, and also manages local and
  remote profiles (DI1 to DI5, DI8). Its start settings come from the environment (AVIOOS_STORE,
  AVIOOS_PORT, AVIOOS_LISTEN, AVIOOS_HOSTS, AVIOOS_CERT, AVIOOS_SOCKET, ...) or a JSON file of
  its owner named by AVIOOS_SETTINGS. On first start a store gets the seed and a key of the
  installation, kept beside the user's config, never in the store. It listens on port 4280
  of this machine unless told otherwise, answers only a Host it knows, and stops on SIGINT
  or SIGTERM. A store whose administrators cannot sign in has a setup code that makes the
  first one; then users sign in with a password, and with a second step when they have one, with
  a passkey, or with an OpenID provider an administrator adds.
  GET /health says whether it is up. `bun try/local.ts <folder>` starts an Atom to try things
  against, with an administrator and a token kept in files of that folder; with a token, a
  version is published into the registry by one PUT. `bun try/parts.ts` shows every part of the
  shell in its states, without an Atom.
  The server's code is in src/server: signin/, yours/ and store/ for signing in, each request
  a function of its own and each folder's routes.ts saying which path it answers.

queries:
  # Questions
  - "How do I build Atom as one program?"
  - "bun build --compile atom executable"
  - "Can Atom run without Bun installed?"
  - "single binary standalone executable"
  - "How do I publish a version into Atom?"
  - "How do I try Atom on my machine with a token?"
  - "bun try/local.ts"
  - "PUT /api/v1/registry"
  - "How do I get a token to publish with?"
  - "How do I upload the files of a version?"
  - "How do I raise the archive size limit?"
  - "AVIOOS_FILES AVIOOS_FILES_LIMIT AVIOOS_FILES_UNPACKED_LIMIT AVIOOS_FILES_FREE"
  - "AVIOOS_GATEWAY_HOSTS"
  - "AVIOOS_GATEWAY_UNPACKED_LIMIT"
  - "AVIOOS_FLOWS AVIOOS_FLOW_SECONDS"
  - "AVIOOS_RUNS AVIOOS_RUN_DAYS"
  - "How do I try a run that waits?"
  - "How do I open Atom in a browser?"
  - "see all UI parts"
  - "component gallery"
  - "bun try/parts.ts"
  - "How do I see the shell's parts without starting Atom?"
  - "try/parts/parts.tsx"
  - "port 4282"
  - "add a new shared part"
  - "How do I try an app in Atom?"
  - "How do I try a flow on my machine?"
  - "How do I try a trigger on my machine?"
  - "How do I try a trigger by a change on my machine?"
  - "token-that-runs"
  - "token-that-reads"
  - "How do I read the record of changes on my machine?"
  - "no token that reads what changed was made"
  - "the store was brought to format 9"
  - "Which systems does Atom run on?"
  - "Atom runs on macOS 26 (Tahoe) or later on Apple silicon"
  - "avioos runs on Macs with Apple silicon."
  - "avioos needs macOS 26 or later."
  - "Where is the copy of my store from before the upgrade?"
  - "429 files.busy when I open a page"
  - "Where does Atom unpack an archive?"
  - "How do I turn the gateway off?"
  - "How do I try the gateway on my machine?"
  - "curl -H Host hello.localhost"
  - "Why does my token get 404 on a public address?"
  - "Where is the code that answers a host?"
  - "404 address.unknown under a name of localhost"
  - "GET /api/v1/urn/gateway answers 404 on my old store"
  - "413 on upload"
  - "my old try folder answers 500 store.failed"
  - "How do I add an OpenID provider to Atom?"
  - "How do I let users sign in with Google?"
  - "What redirect URI do I register with the provider?"
  - "Link a provider to my account"
  - "POST /api/v1/sign-in/providers"
  - "POST /api/v1/me/ways/provider/:id"
  - "ways.provider"
  - "Change the settings of sign-in"
  - "PUT /api/v1/sign-in/settings"
  - "How do I turn off password sign-in?"
  - "How do I change how long a session lasts?"
  - "How do I change how many tries before a wait?"
  - "Turn on OpenID providers"
  - "How do I prove who I am without a password?"
  - "sign_in.again for a user without a password"
  - "I signed in with a provider and cannot set a password"
  - "What do I send as proof?"
  - "/api/v1/me/proof/passkey/options"
  - "Add a new request to the server"
  - "Where does a new request go?"
  - "Which function answers /api/v1/me/sessions?"
  - "Where did signin.ts, yours.ts and accounts.ts go?"
  - "src/server/signin"
  - "src/server/yours"
  - "src/server/store"
  - "src/server/types"
  - "routes.ts"
  - "Where is the code of a request?"
  - "How is the server code laid out?"
  - "An administrator lost its second step"
  - "How do I add an authenticator app?"
  - "How do I start Atom?"
  - "How do I run the Atom server?"
  - "Which environment variables does Atom read?"
  - "Where is the key of the installation kept?"
  - "Why does Atom answer 421?"
  - "Why does Atom not start with store.key?"
  - "How do I move a store to another machine?"
  - "How do I let Atom answer from another machine?"
  - "Is Atom up?"
  - "How do I make the first administrator?"
  - "Where is the setup code?"
  - "How do I sign in to Atom?"
  - "How do I change my password?"
  - "How does an administrator reset a password?"
  - "Why does every atom answer 404?"
  - "Which port does Atom listen on?"
  - "How do I stop Atom?"
  - "What if the port of Atom is taken?"

  # Noun/keyword phrases
  - "bun run start"
  - "start settings"
  - "AVIOOS_STORE"
  - "AVIOOS_PORT"
  - "AVIOOS_LISTEN"
  - "AVIOOS_HOSTS"
  - "AVIOOS_CERT AVIOOS_CERT_KEY"
  - "AVIOOS_KEY AVIOOS_KEY_FILE AVIOOS_KEY_REPLACED"
  - "AVIOOS_SETTINGS"
  - "AVIOOS_ORIGIN AVIOOS_ORIGINS"
  - "AVIOOS_FRONT AVIOOS_PLAIN_HTTP"
  - "~/.config/atom key file"
  - "GET /health"
  - "setup code"
  - "atom.db.setup"
  - "POST /api/v1/setup"
  - "port 4280"
  - "src/server"
  - "src/server/atoms.ts"
  - "src/server/changes.ts"
  - "who asks a request"
  - "no administrator can sign in: the setup code is in"
  - "the session cookie is avioos-session-"
  - "avioos-session-<port>"
  - "Sign out of Atom"
  - "X-Forwarded-For behind a front server"
  - "X-Atom-Guard"

  # Imperative/task forms
  - "Let a web app on another origin read Atom's answers"
  - "Start Atom on this machine"
  - "Start Atom with a store in memory"
  - "Give Atom a certificate"
  - "Replace the key of an installation"
  - "Check that Atom is up"

  # Symptoms
  - "avioos: settings.invalid: origins (AVIOOS_ORIGINS)"
  - "avioos: settings.invalid"
  - "avioos: store.key: no key was found for this store"
  - "avioos: store.key: the key in AVIOOS_KEY is not the key of this store"
  - "421 request.misdirected"
  - "not listening on ::1: this system has no IPv6"
  - "settings.invalid: 127.0.0.1 port 4280: Failed to start server. Is port 4280 in use?"
  - "AVIOOS_KEY_REPLACED is not said for this store"
---

# How do I start Atom?

```sh
bun install                             # once: the shell's Preact, which it is built of
AVIOOS_STORE=./atom.db bun run start    # bun --no-env-file src/cli/main.ts serve
```

Run from its code, Atom builds the shell when it starts, of Preact and its signals in
`devDependencies`: install with a plain `bun install`, not `bun install --production`, which
leaves them out (and Atom then says `The shell did not build: ResolveMessage: Could not resolve: "preact". Maybe you need to "bun install"?`).
The program of `bun run build` needs none of them.

Atom says where it listens and which address to open (`http://localhost:4280`). A store in
memory is `AVIOOS_STORE=:memory:`; it and its key go when Atom stops. Atom stops on `SIGINT`
and `SIGTERM`: it waits for the requests it is answering (`AVIOOS_SHUTDOWN_SECONDS`, 25 seconds at most when nothing is said)
and for a run a trigger just began, then ends the flows' processes, which have ten seconds (CL14, F6).

## Atom as one program

```sh
bun run build                           # bun build --compile, reading nothing of where it starts
AVIOOS_STORE=./atom.db ./avioos serve
```

Atom runs on Linux and on macOS 26 (Tahoe) or later on Apple silicon (A56): elsewhere it does not
start, and says why (`avioos: system.unsupported: avioos runs on Macs with Apple silicon.` on Intel
Macs; `avioos: system.unsupported: avioos needs macOS 26 or later.` on macOS below 26). The macOS 26
floor is set for FSKit: Atom will mount its tree as a real virtual file system (`avioos://<profile>`)
so agents and ordinary tools (`ls`, `cat`, `grep`, `git`) can work on atoms as files, which requires
macOS 26's `FSGenericURLResource` and `FSPathURLResource` (macOS 15.4's FSKit only mounts block
devices; Linux will use FUSE). Every Apple silicon Mac can run macOS 26, which also ships SQLite
3.51+ (well above SC13's 3.43 FTS5 floor), layered `.icon` icons, and a modern WebKit.

`avioos` is one file, about 90 MB, for the system and processor it was built on (Bun's
`--target` builds it for another). It needs nothing of the repository and no Bun installed:
the seed and the shell are inside it, and it starts the processes of flows as itself
(SH21 in `contract/the-shell-and-its-apps.md`, DI1 in `contract/the-distribution.md`). `avioos serve` is set as `bun run start` is, by its
`AVIOOS_` environment alone, or with an explicit `--profile <name>` (DI1): a `.env` or `bunfig.toml` in the folder it starts in is not read, and
`BUN_BE_BUN` or `BUN_OPTIONS` left in the environment act on it, so start it with its own.
A running Atom starts the processes of its flows from the file it was started from: after
`avioos` is replaced by another version, start Atom again.

`--target` builds it for another system: `bun-linux-x64`, `bun-linux-arm64` (and their
`-musl` builds for Alpine), and `bun-darwin-arm64` (Apple silicon; Intel Macs are not supported). Building for another
system than the one it runs on downloads that system's Bun, unless
`--compile-executable-path` names one. A program built on macOS is signed only for that
machine (ad hoc): one given to others needs a Developer ID signature and notarization.
Only the Linux x64 and macOS arm64 programs are built and run by the tests (CI). The file
is not kept in the repository (`.gitignore`). It is decided that a release of Atom is to be given as this
program, one for each system and processor; so what Atom reads when it runs is inside it, never beside its code.

## What happens when it starts

1. The start settings are read (A47). One that cannot be stops Atom with
   `settings.invalid` and what was wrong.
2. The store is opened. One of an earlier format is brought to this one first, with a copy
   of it as it was written beside it (`<file>.format-<n>.copy`), which the log names: "the
   store was brought to format 9; as it was before, it is in …" (ST5, ST6 in
   `contract/the-store-and-its-upgrades.md`, which says how to go back). One that no server
   has started yet (no key fingerprint, no `seed_revision`, no user other than `root` and the
   guest, and nothing sealed) is given the seed (`seed/system.yaml`, A52, SU2) and its
   revision in one transaction.
3. The key of the installation is found (A37), or made for a store that holds nothing
   sealed with one, and checked against the store's fingerprint (A45). A key that cannot be
   found or does not match stops Atom with `store.key`.
4. Once the key matches, a store whose `seed_revision` is behind the seed (or inferred for a
   store started before SU2) is brought forward to the seed's revision in one immediate
   transaction (`contract/the-seed-upgrades.md`, SU2 to SU7).
5. Atom listens. Without a certificate, on `127.0.0.1` and `::1` only; on a system without
   IPv6 it says `not listening on ::1: this system has no IPv6` and goes on with
   `127.0.0.1`. A port that is taken on either address, also by another Atom, stops it with
   `settings.invalid`: Atom never shares its port.

## The start settings

Each is read from the environment, or from the file `AVIOOS_SETTINGS` names, by the name in
the second column; the environment wins. The file is JSON, and is refused when someone other
than its owner can write it, or when it names something else. A list is written with commas
in the environment and as an array in the file; yes and no as `yes`/`no` (or `true`/`false`,
`1`/`0`).

| Environment | File | Says | Without it |
| --- | --- | --- | --- |
| `AVIOOS_STORE` | `store` | the store file, a `postgres://`/`postgresql://` URL (`CL1`), or `:memory:` | Atom does not start |
| `AVIOOS_STORE_FILE` | `store_file` | read the store URL from a mounted secret file (`CL1`, `CL16`) | none |
| `AVIOOS_PORT` | `port` | the port; `0` lets the system choose | `4280` |
| `AVIOOS_LISTEN` | `listen` | the addresses Atom listens on, as IP addresses, never names | `127.0.0.1`, `::1` |
| `AVIOOS_HOSTS` | `hosts` | more names Atom answers in `Host`, as `Host` carries them (`atom.example.org`, `atom.example.org:8443`) | only `localhost`, `127.0.0.1` and `[::1]`, with the port |
| `AVIOOS_CERT`, `AVIOOS_CERT_KEY` | `cert`, `cert_key` | the certificate and its key, as PEM files: Atom speaks `https` (A40) | plain `http` |
| `AVIOOS_KEY_FILE` | `key_file` | another file for the key of the installation, or `keychain:<profile>` on macOS (DI3) | below |
| `AVIOOS_KEY_IN_ENVIRONMENT` | `key_in_environment` | whether inline secret env vars (`AVIOOS_KEY`, credential-bearing `AVIOOS_STORE`, `AVIOOS_S3_SECRET_ACCESS_KEY`, `AVIOOS_RUNNER_SECRET`) are accepted from the environment (DI12, CL16) | yes |
| `AVIOOS_SOCKET` | `socket` | Unix socket path answered as this machine alongside the TCP listener (0600, inside an owner-only folder, DI8) | none |
| `AVIOOS_PROFILE_NAME` | `profile_name` | the profile's name (`^[a-z][a-z0-9-]{0,31}$`), shown in passkey display names when not `default` (A47, OW12) | none |
| `AVIOOS_LOGS` | `logs` | folder for daily rotated server logs (`YYYY-MM-DD.log`, 0600, seven kept, DI5) | stderr only |
| `AVIOOS_UPDATES` | `updates` | whether this Atom runs the daily update check (DI9, DI12; parsed now, check wired in Part 3) | yes |
| `AVIOOS_PLAIN_HTTP` | `plain_http` | plain `http` is answered from other machines (A43) | no |
| `AVIOOS_FRONT` | `front` | IP addresses and IPv4/IPv6 CIDRs of the front server whose forwarded headers count (A17, A43, CL16) | none |
| `AVIOOS_ORIGIN` | `origin` | Atom's own origin (A42) | `http://localhost:<port>`, `https` with a certificate; needed when Atom listens elsewhere |
| `AVIOOS_ORIGINS` | `origins` | the other origins that may read answers (W13); never `*` or `null` | none |
| `AVIOOS_FILES` | `files` | local or shared POSIX folder (0700, G21), `s3://<bucket>[/<prefix>]`, or `https://<host>/<bucket>[/<prefix>]` (`CL8`) | the store file's name with `.files`; in memory for `:memory:` |
| `AVIOOS_FILES_LIMIT` | `files_limit` | the longest archive, in whole mebibytes, 1 to 1024 (G19) | `10` |
| `AVIOOS_FILES_UNPACKED_LIMIT` | `files_unpacked_limit` | the most an archive unpacks to, in whole mebibytes, 1 to 65536 (G18) | `128` |
| `AVIOOS_FILES_FREE` | `files_free` | the room the disk of the archives has to have left for an upload to be taken, in whole mebibytes, 0 to 1048576 (G21) | `1024` |
| `AVIOOS_GATEWAY_HOSTS` | `gateway_hosts` | the names a host of the gateway may have (GW2): names, and `*.<name>` for every name that is one label more, in lower case and without a port; never one of Atom's own names, of its origin or of `AVIOOS_ORIGINS` | `*.localhost` where Atom listens on this machine only and has no certificate; elsewhere none; `"gateway_hosts": []` in the file lets none on this machine either |
| `AVIOOS_GATEWAY_UNPACKED_LIMIT` | `gateway_unpacked_limit` | all that the gateway keeps unpacked of the archives it serves files from, in whole mebibytes, up to 1048576 and never less than four times `AVIOOS_FILES_UNPACKED_LIMIT` (GW12) | `1024`, or four times `AVIOOS_FILES_UNPACKED_LIMIT` where that is more |
| `AVIOOS_FLOWS` | `flows` | how many processes of flows Atom keeps at once, a whole number from 1 to 256: one more takes the place of the one asked longest ago that has no run on its way (F6 in `contract/the-flows-atom-runs.md`). Beside them, as many again may be on their way out, for ten seconds at most. An idle process of a small file was measured at some 5 MiB of memory of its own on Linux, and 30 MiB with what it shares with the others | `8` |
| `AVIOOS_FLOW_SECONDS` | `flow_seconds` | how long a run of a flow may take, in whole seconds from 1 to 240; at its end the request is `504 flow.timeout` (F10) | `30` |
| `AVIOOS_RUNS` | `runs` | how many runs that wait Atom keeps at most, those that are over among them, a whole number from 1 to 100000; one address or trigger has a tenth of it; where there are so many and none is over, a first leg that waits is `507 run.too_many` (RN14 in `contract/the-runs-that-wait.md`). It is also what bounds the room the runs take in the store: some 150 KB of a visitor's own for each run of a public address, and what its flow keeps beside (RN17) | `10000` |
| `AVIOOS_RUN_DAYS` | `run_days` | how many days a run that waits lives at most, a whole number from 1 to 365; at its end it is over, `expired` (RN13) | `30` |
| `AVIOOS_MEANING_PROTOCOL` | `meaning_protocol` | embedding protocol (`ollama` or `openai`) locking Search by meaning to start settings (`SM11`, `A47`) | none |
| `AVIOOS_MEANING_URL` | `meaning_url` | embedding endpoint base URL (allows private plain HTTP from start settings only; `SM11`, `A47`) | none |
| `AVIOOS_MEANING_MODEL` | `meaning_model` | embedding model name for the configured start-setting endpoint (`SM11`, `A47`) | none |
| `AVIOOS_MEANING_API_KEY_FILE` | `meaning_api_key_file` | owner-only file holding the embedding API key (`CL16`, `SM11`, `A47`; `AVIOOS_MEANING_API_KEY` env stripped on read and refused when `key_in_environment=no`) | none |
| `AVIOOS_MEANING_ALLOW_REMOTE_HTTPS` | `meaning_allow_remote_https` | explicit opt-in (`yes`/`no`) allowing remote HTTPS embedding endpoints (`SM11`, `A47`) | `no` |
| `AVIOOS_MEANING_RAM_MB` | `meaning_ram_mb` | optional RAM ceiling override in MB for in-memory vectors (`SM10`, `A47`) | auto |
| `AVIOOS_KEY` | | the key of the installation, as 64 hex digits; Atom takes it out of its environment once read | the key file |
| `AVIOOS_RECOVER` | | for a store started outside a profile, lets an administrator who lost its way in back in for this one start: its name, and the stamp Atom says when the name is given alone (`root:<16 hex digits>`); for a profile with a socket, use `avioos recover` instead (A55, OW9) | no |
| `AVIOOS_KEY_REPLACED` | | the key was replaced on purpose, for this one start of this one store: the first 16 hex digits of the store's fingerprint, or `none`, as the refusal shows them (A45) | no |
| `AVIOOS_SETTINGS` | | the file of settings (owner or UID 0, not group/world writable, A47, CL16) | none |

Additional Cloud and runner settings (`AVIOOS_UPGRADE_COPY`, `AVIOOS_UPGRADE_SECONDS`, `AVIOOS_SHUTDOWN_SECONDS`, `AVIOOS_REPLICA_ID`, `AVIOOS_CACHE`, `AVIOOS_FILES_AUTH`, `AVIOOS_FILES_TOKEN_URL`, `AVIOOS_FILES_TOKEN_HEADER`, `AVIOOS_S3_ENDPOINT`, `AVIOOS_S3_REGION`, `AVIOOS_S3_CREDENTIALS_FILE`, env fallbacks `AVIOOS_S3_ACCESS_KEY_ID`/`AVIOOS_S3_SECRET_ACCESS_KEY`, `AVIOOS_FLOW_RUNNER`, `AVIOOS_RUNNER_SECRET_FILE`, `AVIOOS_RUNNER_SECRET`, `AVIOOS_RUNNER_LISTEN`, and `AVIOOS_RUNNER_PORT`) are specified in `contract/the-cloud.md` (`CL5`, `CL8`, `CL10`–`CL12`, `CL14`, `CL16`).

`AVIOOS_KEY` and `AVIOOS_KEY_REPLACED` are never in the file: a key in a file is the key file,
and a replaced key is said for one start and not kept.

Listening on an address that is not this machine's needs a certificate, a front server, or
`AVIOOS_PLAIN_HTTP=yes`, and an origin; otherwise Atom does not start (A43). Atom answers only
the names it knows in `Host` (below), so the name others reach it by goes in `AVIOOS_HOSTS`
too, as `Host` carries it: `AVIOOS_ORIGIN=https://atom.example.org` and
`AVIOOS_HOSTS=atom.example.org`. Over plain `http` from elsewhere only tokens are taken.

`AVIOOS_FRONT` decides whose forwarded address is believed (A17): only `X-Forwarded-For`
from one of those addresses, to which the front server has to add the address it was asked
from (as `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for` does); and `AVIOOS_ORIGIN` the
origin a browser's change has to come from (W11) and the name of the session cookie (A10).
`AVIOOS_ORIGINS` names the other origins whose pages may read Atom's answers (W13), as a
browser sends them (`https://app.example.org`): each is told so by its own name, never with
the cookie, so a page there asks with a token (A31 to A34); Atom does not start when one
cannot be. An `http` origin is taken, but name only origins served over `https`: script put
into the pages of a plain `http` origin by someone on the network could read what those
pages may.

## The key of the installation

32 bytes, never in the store (A37). Atom looks for it in `AVIOOS_KEY` (unless
`AVIOOS_KEY_IN_ENVIRONMENT=no`, DI12), then in the macOS login keychain when `AVIOOS_KEY_FILE`
is `keychain:<profile>` (DI3, passed strictly on stdin to `/usr/bin/security -i`), then in its
key file (`$XDG_CONFIG_HOME/avioos/keys/<profile>.key` for a managed profile on Linux or a dev
macOS build, or by default below). Atom takes `AVIOOS_KEY` out of its environment once read; the
system still shows the environment a process was started with to its own user (`ps eww`), so a
keychain entry or key file is the better place on a machine others share.

```
$XDG_CONFIG_HOME/atom/<store file name>-<16 hex digits>.key     (~/.config/atom/ without XDG_CONFIG_HOME)
```

The 16 hex digits are the beginning of the SHA-256 of the folder the store is in, with its
links followed: two stores of the same name in two folders have two keys. The file holds the
key as 64 hex digits; Atom makes it readable by its owner only, and refuses files that others
can read (in containers running non-root, UID 0 `0440` secret mounts matching the service GID
or supplementary groups are also accepted; world-readable mounts remain refused, `CL16`). The folder `atom` that Atom makes for it only its owner can open; a folder that was
there already keeps what it allows.

The store keeps the key's fingerprint, an HMAC of a fixed text (A45). So:

- **A new store** gets a key at its first start, and its fingerprint.
- **A store moved to another folder or machine** needs its key: give it as `AVIOOS_KEY`, or
  copy the key file to the name of the new folder. Without it Atom does not start
  (`store.key: no key was found for this store`). The kernel opened alone, without the
  server, opens the store all the same.
- **A key that was lost** cannot be had back. The refusal says how to replace it:
  `AVIOOS_KEY_REPLACED=<the first 16 hex digits of the store's fingerprint>` starts Atom once
  with a new key, given, or made when none is found; for a store without a fingerprint,
  `AVIOOS_KEY_REPLACED=none` starts it with a key made, as a key given there is simply taken.
  The passwords, the authenticator apps with their recovery codes, and the client secrets of
  providers in the store count as gone, and the store takes the new fingerprint; passkeys,
  sessions and tokens stay. When the key found matches, or is found for a store without a
  fingerprint, nothing is replaced and nothing is lost, whatever is said: a value left
  behind in the environment does nothing while the key is there. The
  value names this store as it was, so when the key is lost again it names a fingerprint the
  store no longer has, and stops Atom instead of replacing anything.

## Whom Atom answers

Atom answers a request as itself, with the API, only when its `Host` is `localhost`,
`127.0.0.1` or `[::1]` with Atom's port, or one of `AVIOOS_HOSTS` exactly (A41), with a
certificate or without, wherever it listens. A request under a name the start settings let
the gateway answer (`AVIOOS_GATEWAY_HOSTS`: on this machine, unless said, every name that is
one label under `localhost`, as `hello.localhost`) is the gateway's, on any port it says: it
is answered by what an atom says is served under that name, a file of a published version
or a redirect, and by `404` `{"error":"address.unknown"}` where nothing is (see "Trying the gateway" below, and
`contract/the-gateway.md`). Exact `GET`/`HEAD` `/health/live` and `/health/ready` probes outside
gateway hosts are exempt from `Host` matching (`CL14`). Anything else, also a request without `Host`, gets `421`
`{"error":"request.misdirected"}`: a page elsewhere that points its own name at this machine
gets nothing.

Every answer Atom gives of the API is JSON, with `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff` (W22); the gateway answers files as what they are, and a
redirect without a body. Bun answers two things itself, before Atom sees the
request and whatever its `Host`, with an empty body: `400` for a request it cannot read, and
`413` for a body over 40 mebibytes (four times the longest archive, and never less than 10). A shorter body that is too long for its request is
refused by name (`atom.too_large`, `request.too_large`).
A path Atom has nothing at is `404 path.unknown`; a method the path does not take is
`405 method.unknown` with `Allow`; a failure answers its name, and anything without one is
`500 server.failed`. What it was about goes to the log, never to the answer (W5).

## The first administrator

A store whose administrators cannot sign in has a setup code (A38): a new store, one loaded
from a snapshot, one whose key was replaced. On SQLite Atom writes it to `<store>.setup`
(on PostgreSQL to `AVIOOS_CACHE/setup.code` when `AVIOOS_CACHE` is set, `CL9`), readable by
its owner alone, and says where; it says the code itself only when its output is a terminal,
and for a store in memory. It is good for an hour, once, and only from this machine (A39):

```sh
curl -s http://localhost:4280/api/v1/setup -H 'Content-Type: application/json' \
  -d "{\"code\":\"$(cat atom.db.setup)\",\"name\":\"me@example.org\",\"password\":\"a password of ten characters at least\"}"
```

A new name makes the first user, an administrator; `root`, or another administrator's name,
gives that one a password again. The answer is a session, as signing in gives one.

An administrator who lost its authenticator app and its recovery codes is let back in from
this machine: start Atom with `AVIOOS_RECOVER=<its name>`, and it stops and says the value to
start with, `AVIOOS_RECOVER=<its name>:<16 hex digits>`; start once with that, and take the
setup code it gives as above, with that name and a new password. Its second step is gone
with its recovery codes, and its sessions end; the answer lists its tokens and passkeys,
which stay, to look at. Until the code is taken, each start with the value gives a new
one; once it is taken, the value is good for how it signed in before, and left behind it
gives nothing (A55). Take it away from the environment all the same.

## Signing in

`POST /api/v1/sign-in/password` with `{ "name", "password" }` answers the session as a cookie
(`avioos-session-<port>` on this machine, `__Host-avioos-session` over TLS) and `{ user, guard,
ends }`. For a user with a second step it answers `401 sign_in.step_required` with a
`handle` instead, and `POST /api/v1/sign-in/step` with `{ "handle", "code" }`, from the same
browser within five minutes, gives the session; the code is one of the user's app or a
recovery code. A passkey signs in without a name and without a password, where Atom's
origin is a name (`http://localhost:<port>` on this machine): `POST /api/v1/sign-in/passkey/challenge`,
then the answer of `navigator.credentials.get` to `POST /api/v1/sign-in/passkey`; one is added
with `POST /api/v1/me/ways/passkey/options` and `POST /api/v1/me/ways/passkey`. A browser sends the cookie back; a change it asks also carries the guard as
`X-Atom-Guard`, from Atom's own origin (W11). An OpenID provider signs in by a link a browser
follows to `GET /api/v1/sign-in/provider/:id`: Atom sends it on to the provider, and the
provider sends it back to `/api/v1/sign-in/provider/:id/return`, which makes the session and
sends the browser to Atom's origin (A23). `GET /api/v1/me` says who is signed in, how,
and gives the guard again. `POST /api/v1/sign-out`, with the guard, ends the session. After five failed tries
of a name, or from an address, the next waits a second, then twice as long each time, up to
fifteen minutes (A15); the answer says how long, as `wait` and `Retry-After`. A browser that
signed in as a user keeps a mark of it (`avioos-known-<port>`, or `__Host-avioos-known` over
TLS, for a year), and its tries of that
name are counted apart, so that someone guessing the name elsewhere does not hold that
browser out (A16). A password
check takes about 64 MiB of memory while it runs, and as many run at once as the machine
has cores (A14): count that much memory per core for signing in.

## What is yours

With a session, `GET /api/v1/me/sessions` lists your sessions that are on, this one marked;
`DELETE /api/v1/me/sessions/:id` ends one, `DELETE /api/v1/me/sessions` every one but this,
and `?everywhere=yes` every one. `PUT /api/v1/me/password` with `{ "password", "current" }`
(and `"code"`, a code of your second step, when you have one) sets a new password (refused with
`403 sign_in.way_off` while passwords are off) and ends your other sessions.
`PATCH /api/v1/me/ways/:id` renames one of your passkeys with your proof (`{ "name", ...proof }`). Your proof is your current password (and a code of your second step), or
a ticket a passkey or a provider you are linked to gives, sent as `"proof"` in place of them,
which is how a user without a password proves: `POST /api/v1/me/proof/passkey/options`, the
device's answer to its challenge to `POST /api/v1/me/proof/passkey`, and the `proof` it
answers; or `POST /api/v1/me/proof/provider/:id`, the browser to the `location` it answers, and
the ticket in the address it comes back to, `#atom-proof=<ticket>`. A ticket is good once, for
five minutes, in the session that asked for it.
`POST /api/v1/me/ways/app` with your proof adds an authenticator app,
and `POST /api/v1/me/ways/app/confirm` with a code of it makes it your second step and
answers ten recovery codes, once. An administrator sees another user's
ways and sessions at `GET /api/v1/users/:id/sign-in`, ends them with
`DELETE /api/v1/users/:id/sessions`, and sets a password with
`PUT /api/v1/users/:id/password`, giving their own proof (their current password and a code of
their own second step, or a ticket); `DELETE /api/v1/users/:id/ways/:way` removes another's app,
passkey or provider's link, for one who lost it.

## The settings of sign-in

`GET /api/v1/sign-in/settings` shows which ways are on (`password`, `passkey`, `totp`,
`provider`), how long a session lasts (`idle_days`, `latest_days`) and how many tries are free
before a wait (`free`, `first_wait_seconds`, `longest_wait_seconds`). An administrator changes
them with `PUT /api/v1/sign-in/settings`, sending only what changes and their proof
(`current`, and `code` with a second step): `{ "session": { "idle_days": 7 }, "current": ... }`.
A change that would leave that administrator no way of their own to sign in is refused, and
the settings are changed this way only, not as an atom. The ranges are in
`contract/the-api.md`; a value out of them answers `input.invalid`.

## Adding an OpenID provider

Providers are off at the start. An administrator turns them on with
`PUT /api/v1/sign-in/settings` and `{ "ways": { "provider": true }, "current": ..., "code": ... }`
(`code` only with a second step); see "The settings of sign-in" above.

Then, in this order:

1. Register Atom as a client at the provider (at Google, a client of type Web application), with any address to send users back to for
   now, and take its client id and secret.
2. `POST /api/v1/sign-in/providers` with `{ "name", "label", "issuer", "client_id",
   "client_secret", "admits", "current", "code" }` (`code` only for an administrator with a
   second step). The issuer is the provider's one exact address, as its discovery document
   says it (Google's is `https://accounts.google.com`); Atom asks the provider and keeps it
   only when it says it is that issuer. The answer gives the provider's id.
3. At the provider, set the address it sends users back to:
   `<Atom's origin>/api/v1/sign-in/provider/<the provider's id>/return`.

`admits` is `"nobody"` unless said, so that a provider first signs in only the users that
linked it: a signed-in user links one with `POST /api/v1/me/ways/provider/:id` and its proof,
and goes to the `location` it answers. `"anyone"` lets in anyone the provider vouches for, and
`{ "domains": ["example.org"] }` only addresses of those domains, verified (A25).

## Trying it on this machine

`bun try/local.ts <folder> [port]` starts an Atom that keeps everything in the folder it is
given: the store, its key, and, made at the first start, an administrator (`dev@atom.test`)
with a password and three tokens for programs. The password and the tokens are written to the
files `password`, `token`, `token-that-runs` and `token-that-reads` there, which only their
owner can read, and are not shown. The third names `changes.read` and nothing else: with it
a program reads the record of changes ("Trying the record of changes"). A folder that was
set up before this token was made gets it at the next start once the store upgrades to the
seed that has `changes.read` (SU5, SU9); only if the permission was removed does the start
say "no token that reads what changed was made" (and the record is still read in the
administrator's session). The second token names what the first does and `flow.run` too: with it a
program lets a version run and writes an address that runs a flow ("Trying a flow"), so
whoever holds it can have this Atom run what they publish, as the account it was started as.
It is kept apart so that the token to publish with is no more than that; a folder that was
set up before this token was made gets it at the next start. It gives nothing that the
folder does not hold already: the administrator's password lies beside it, and whoever
reads that folder is this Atom's administrator.
Started again on the same folder, it goes on with what is there. The token may read, list,
create and edit (`atom.get`, `atom.list`, `atom.create`, `atom.edit`) wherever the
administrator may, which is what publishing and taking back ask, and what making a host or
an address of the gateway asks; and it may open an address of the gateway (`address.open`,
which a token made by this script before 2026-12-13 does not name: such a token opens
nothing there, a public address neither, as GW7 says of any token). Withdrawing a version asks
for a token that names `atom.delete` too, or the administrator's session. The folder holds a
key and a token: it is not one inside the repository, which the script refuses. It is for
trying things against, not how Atom is installed.

```sh
bun try/local.ts ~/atom-try 4280
curl -s -H "Authorization: Bearer $(cat ~/atom-try/token)" http://localhost:4280/api/v1/me
```

## Publishing into the registry

With a token (`contract/the-registry.md`):

```sh
A=http://localhost:4280/api/v1/registry
H="Authorization: Bearer $(cat ~/atom-try/token)"
J="Content-Type: application/json"

curl -s -H "$H" $A/@acme/login/can                                   # {"publish":true}
curl -s -X PUT -H "$H" -H "$J" $A/@acme/login/1.2.3 \
  -d '{"kind":"fnet.flow","doc":{"runtime":"bun"}}'                  # 201 { scope, entry, version }
curl -s -H "$H" $A/@acme/login                                       # its versions, the highest first
curl -s -H "$H" $A/@acme/login/%5E1.2                                # the highest that satisfies ^1.2
curl -s -X PUT -H "$H" -H "$J" $A/@acme/login/1.2.3/yanked -d '{"yanked":true}'
```

The files of a version are one archive, a `.tgz` as `npm pack` or `bun pm pack` makes it,
sent before the version under its SHA-256 and then named by it (G16, G17):

```sh
D="sha256-$(shasum -a 256 login-1.3.0.tgz | cut -d' ' -f1)"
curl -s -X PUT -H "$H" --data-binary @login-1.3.0.tgz $A/@acme/login/files/$D   # 201 { digest, size, count }
curl -s -X PUT -H "$H" -H "$J" $A/@acme/login/1.3.0 -d "{\"files\":{\"build\":\"$D\"}}"
curl -s -H "$H" -o back.tgz $A/@acme/login/1.3.0/files/build                    # the bytes that were sent
```

An archive waits an hour for a version of that name by the user who sent it; it is read as
it comes, and one that holds a link, a path out of it, or two paths that are one, is refused
(`files.invalid`, G18). It is at most 10 MiB, and unpacks to at most 128 MiB, unless the
start settings say otherwise (`AVIOOS_FILES_LIMIT`, `AVIOOS_FILES_UNPACKED_LIMIT`, in the table
above). `npm pack`, `bun pm pack` and `git archive` write what is taken, the tar of POSIX. A
tar as GNU tar writes it by itself is not; nor one that carries more than a path and times
in its pax headers, as a system's own `tar` does for files that have attributes.

A store that was started before the seed had `uploads` and `archives` (revision 4) or
`gateway` and its types (revision 5) gains them automatically at the next start
(`contract/the-seed-upgrades.md`, SU5, SU9). Only if those folders or types were removed
does an archive upload answer `500 store.failed` or `GET /api/v1/urn/gateway` answer `404`.

The first publish of a name makes its scope and its entry, and whoever makes a scope owns
it (G9). The same publish sent again answers `200` with the version; another doc under
that number is `409 version.exists` (G6). A range is one part of the path, percent-encoded.
Who else may make scopes is a grant of `role/publisher` on `registry`: a grant in the grant
list of `registry` (`GET /api/v1/urn/registry` gives its id, and the list is the child of
`rbac` named by that id), made by an administrator as any grant is (W16), with the role's id
as `role_id`. A program that publishes into one scope gets a token bound to that scope
(G10): its owner signs in and makes it with `POST /api/v1/me/tokens`, `{ "name",
"permissions": ["atom.create", "atom.get"], "atoms": ["<the scope's id>"], "current": "<the
password>" }` (A31), and the scope's id is in the answer that made the scope.

## Trying the gateway

The gateway answers under names that are not Atom's own; on this machine, unless
`AVIOOS_GATEWAY_HOSTS` says otherwise, under every name that is one label under `localhost`.
A host and an address are atoms, made by the requests about atoms
(`contract/the-gateway.md`). An address serves the files of a published version, or a
redirect. With the Atom of "Trying it on this machine":

```sh
ATOM=http://localhost:4280
TOKEN=$(cat ~/atom-try/token)
curl -s "$ATOM/api/v1/urn/gateway" -H "Authorization: Bearer $TOKEN"     # {"id":"<id of gateway>", ...}

# a host that goes elsewhere, and below it an address that moves a path with all that is below it
curl -s -X POST "$ATOM/api/v1/atoms" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"parent_id":"<id of gateway>","doc":{"name":"hello.localhost","type":"gateway.host","serves":{"redirect":{"to":"https://example.org/"}}}}'
curl -s -X POST "$ATOM/api/v1/atoms" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"parent_id":"<id of the host>","doc":{"name":"old","type":"gateway.address","serves":{"redirect":{"to":"/docs/","status":308,"rest":true}}}}'

# asked as a visitor asks: no token
curl -si -H 'Host: hello.localhost:4280' "http://127.0.0.1:4280/"              # 302, Location: https://example.org/
curl -si -H 'Host: hello.localhost:4280' "http://127.0.0.1:4280/old/a/b?q=1"   # 308, Location: /docs/a/b?q=1
curl -si -H 'Host: nobody.localhost:4280' "http://127.0.0.1:4280/"             # 404 {"error":"address.unknown"}
```

A browser on this machine, and `curl` on macOS, open `http://hello.localhost:4280/`
themselves. To serve what was published (the part before this one): a host whose `serves`
is `{"files":{"of":"@acme/login","version":"^1.0.0","folder":"package/dist/app/esm"}}`
answers the files below that folder of the archive, the newest version the range gives; an
archive packed for npm has its files below `package/`. `GET
$ATOM/api/v1/gateway/served?at=hello.localhost/` says which version an address gives, or why
it gives nothing; when every path is `404` and it names a version, the `folder` is none of
the archive, and it says so, `"nothing":"folder"`, once a path was asked (`tar tzf
<archive>.tgz` shows the archive's paths). What Atom unpacks for it lies in
`unpacked/` in the folder of the archives, one file for an archive, named by the archive's
digest and the sum of its own bytes; it can be removed at any time, and is made again when a
file is next asked for. A page that answers `429`
`{"error":"files.busy","wait":...}` is of an archive that cannot be unpacked now: too much was unpacked
within the last ten minutes for the limit (`AVIOOS_GATEWAY_UNPACKED_LIMIT`), or two archives are
being unpacked; `wait` and `Retry-After` say how many seconds to wait.

What is under `gateway` is public unless a grant list says otherwise. An address
is made private by a grant list of its own (an `atom.rbac` named by the address's id, under
`rbac`: `contract/permissions.md`), which asks `atom.share` on the address and finding
`rbac`, a system atom: so the administrator's session, or a token that names `atom.share`
and `system.get` with what the try token names; it is then opened only with a token that names
`address.open` and whose user the list grants it (`POST /api/v1/me/tokens`, "What is
yours"). A token that does not name `address.open` opens nothing under a host, a public
address neither: ask as a visitor does, without one.

## Trying a flow

An address can run a flow of a published version, in a process of its own
(`contract/the-flows-atom-runs.md`). What is run is one file of the version's archive whose
default export is an `Engine` (`new Engine(context)`, then `flow(name).run(params)`), which
the Flownet CLI builds as `dist/host/esm/index.js` (`features: host: true`); here one is
written by hand. With the try Atom on port 4280, its folder in `$ATOM`, and `@acme/shop`
not published yet:

```sh
mkdir -p package/dist/host/esm
cat > package/dist/host/esm/index.js <<'EOF'
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    if (name !== "quote") throw new Error("No flow named " + name);
    return { run: async params => ({ total: (params.items ?? []).length * 3, asked: this.context.request }) };
  }
}
EOF
echo '{"name":"@acme/shop","version":"1.0.0"}' > package/package.json
tar czf shop.tgz package
D="sha256-$(shasum -a 256 shop.tgz | cut -d' ' -f1)"
O=http://localhost:4280
T="Authorization: Bearer $(cat $ATOM/token)"
TR="Authorization: Bearer $(cat $ATOM/token-that-runs)"
J='content-type: application/json'

# Publish it, as any version is published.
curl -s -X PUT -H "$T" --data-binary @shop.tgz $O/api/v1/registry/@acme/shop/files/$D
curl -s -X PUT -H "$T" -H "$J" -d "{\"kind\":\"fnet.flow\",\"files\":{\"build\":\"$D\"}}" $O/api/v1/registry/@acme/shop/1.0.0

# Let it run: an administrator's act, with the token that names flow.run. The first token is refused: 403.
curl -s -X PUT -H "$TR" -H "$J" -d '{"runs":true,"file":"package/dist/host/esm/index.js","flows":["quote"]}' $O/api/v1/registry/@acme/shop/1.0.0/runs

# A host, and under it an address that runs the flow: written with the same token.
G=$(curl -s -H "$T" $O/api/v1/urn/gateway | sed 's/.*"id":"\([^"]*\)".*/\1/')
H=$(curl -s -X POST -H "$T" -H "$J" -d "{\"parent_id\":\"$G\",\"doc\":{\"name\":\"api.localhost\",\"type\":\"gateway.host\"}}" $O/api/v1/atoms | sed 's/.*"id":"\([^"]*\)".*/\1/')
curl -s -X POST -H "$TR" -H "$J" -d "{\"parent_id\":\"$H\",\"doc\":{\"name\":\"quote\",\"type\":\"gateway.address\",\"serves\":{\"flow\":{\"of\":\"@acme/shop\",\"version\":\"^1.0.0\",\"flow\":\"quote\"}}}}" $O/api/v1/atoms

# Ask it, as a visitor does: without a token.
curl -s -X POST -H "$J" -d '{"items":["tea","cake"]}' 'http://api.localhost:4280/quote/orders/7?rush=1'
```

The last answers `{"total":6,"asked":{"method":"POST","path":["orders","7"],"query":{"rush":"1"}}}`.
The first request starts the process (some milliseconds for a small file); the next ones find
it running, until no run was asked of it for five minutes. A `GET` there is
`405 method.unknown` with `Allow: POST`: an address takes `POST` alone unless its `methods`
say more. A request that says it comes from another site (`Origin`) is `403 request.forged`.
`GET /api/v1/gateway/served?at=api.localhost/quote` with the first token says which version
the address runs now, or why none. A version published after it does not run until it is
let run too: the address goes on with the one before.

## Trying a trigger

A trigger is an atom that says when Atom runs a flow by itself (`contract/the-triggers.md`):
what runs, as an address says it, and every how many seconds, counted from the epoch. With
the version of "Trying a flow" published and let run:

```sh
G=$(curl -s -H "$T" $O/api/v1/urn/triggers | sed 's/.*"id":"\([^"]*\)".*/\1/')
ID=$(curl -s -X POST -H "$TR" -H "$J" -d "{\"parent_id\":\"$G\",\"doc\":{\"name\":\"each-minute\",\"type\":\"trigger\",\"every\":60,\"runs\":{\"of\":\"@acme/shop\",\"flow\":\"quote\",\"params\":{\"items\":[\"tea\"]}}}}" $O/api/v1/atoms | sed 's/.*"id":"\([^"]*\)".*/\1/')
curl -s -H "$T" $O/api/v1/triggers/$ID/firing
```

It is written with the token that names `flow.run`, as an address that runs a flow is; the
first token is refused (`403`). The last request answers `{"trigger":{"id":…},"off":false,
"next":"…:00.000Z","last":null}`: `next` is the next whole minute, and nothing was fired
yet, as a trigger begins when it is written. Asked again after that minute, `last` says
`{"due":"…:00.000Z","began":"…","took":28,"came":"returned"}`: the flow was run in the
process of its file, with the params the trigger says and `context.trigger` (`id`, `name`,
`due`) in the place of `context.request`; what it returned is thrown away. `every: 3600` is
on the hour, and `every: 86400` with `at: 10800` each day at 03:00 UTC. `off: true` in its
doc keeps a trigger and fires nothing.

## Trying a trigger by a change

A trigger can say a place in the place of a time (`contract/the-triggers-by-a-change.md`):
its flow is run when atoms at or below that place change, and is handed the changes. With
the version of "Trying a flow" published and let run, a trigger on what is published under
that entry:

```sh
G=$(curl -s -H "$T" $O/api/v1/urn/triggers | sed 's/.*"id":"\([^"]*\)".*/\1/')
E=$(curl -s -H "$T" $O/api/v1/registry/@acme/shop | sed 's/.*"entry":{"id":"\([^"]*\)".*/\1/')
ID=$(curl -s -X POST -H "$TR" -H "$J" -d "{\"parent_id\":\"$G\",\"doc\":{\"name\":\"published\",\"type\":\"trigger\",\"on\":{\"under\":\"$E\",\"kinds\":[\"created\"],\"types\":[\"fnet.flow.version\"]},\"runs\":{\"of\":\"@acme/shop\",\"flow\":\"quote\"}}}" $O/api/v1/atoms | sed 's/.*"id":"\([^"]*\)".*/\1/')
curl -s -H "$T" $O/api/v1/triggers/$ID/firing

# Two more versions of it, and what the trigger's firing came to two seconds later.
curl -s -X PUT -H "$T" -H "$J" -d '{"kind":"fnet.flow"}' $O/api/v1/registry/@acme/shop/1.0.1
curl -s -X PUT -H "$T" -H "$J" -d '{"kind":"fnet.flow"}' $O/api/v1/registry/@acme/shop/1.0.2
sleep 2
curl -s -H "$T" $O/api/v1/triggers/$ID/firing
```

The place is the entry `@acme/shop`, by its id (`under`); `kinds` and `types` narrow what
fires to the making of a version. The first `firing` answers `{"trigger":{"id":…},
"off":false,"next":null,"last":null}`: a trigger by a change has no time, and it begins
when it is written. The second says `"last":{"count":2,"missed":false,"began":"…",
"took":10,"came":"returned"}`: where both versions were made within one look, as here, one run is
given both changes, in `context.trigger.changes`, each with the id, the path, the name and
the type of the atom, what happened to it and who asked. Nothing of what a version holds is
in it. `missed` would be `true` where changes may have been passed over: a firing before it
failed, or more was written than the record of changes keeps. A trigger that says `on` and
`every` both is refused (`400 trigger.refused`, `field: "on"`). Tried so on 2026-12-13: the
trigger was written at 14:46:27.842 and fired at 14:46:28.857.

## Trying a run that waits

A flow can wait, for a message or a time, and go on in another leg, also after Atom was
started again (`contract/the-runs-that-wait.md`). After "Trying a flow", with its variables
set: a version `1.1.0` whose file gives the flow `order` beside `quote`, let run of both,
and an address for it. Both flows, because the address `quote` says `^1.0.0` and goes on to
the highest version that may run: one that did not say `quote` would leave it with nothing.

```sh
cat > package/dist/host/esm/index.js <<'EOF'
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    const { run, wait, request } = this.context;
    const flows = {
      quote: async params => ({ total: (params.items ?? []).length * 3, asked: request }),
      order: async params => {
        // The first leg: wait for "paid", for an hour at most; keep the cart; tell the caller the key.
        if (run.leg === 1) return wait({ for: "paid", until: new Date(Date.now() + 3600e3).toISOString(), keep: { cart: params.items }, tell: { key: run.key } });
        // The second: the message came, or the hour passed.
        return run.message === undefined ? { order: "dropped" } : { order: "taken", cart: run.kept.cart, paid: run.message.data };
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
EOF
echo '{"name":"@acme/shop","version":"1.1.0"}' > package/package.json
tar czf shop.tgz package
D="sha256-$(shasum -a 256 shop.tgz | cut -d' ' -f1)"
curl -s -X PUT -H "$T" --data-binary @shop.tgz $O/api/v1/registry/@acme/shop/files/$D
curl -s -X PUT -H "$T" -H "$J" -d "{\"kind\":\"fnet.flow\",\"files\":{\"build\":\"$D\"}}" $O/api/v1/registry/@acme/shop/1.1.0
curl -s -X PUT -H "$TR" -H "$J" -d '{"runs":true,"file":"package/dist/host/esm/index.js","flows":["quote","order"]}' $O/api/v1/registry/@acme/shop/1.1.0/runs
curl -s -X POST -H "$TR" -H "$J" -d "{\"parent_id\":\"$H\",\"doc\":{\"name\":\"order\",\"type\":\"gateway.address\",\"serves\":{\"flow\":{\"of\":\"@acme/shop\",\"version\":\"^1.0.0\",\"flow\":\"order\"}}}}" $O/api/v1/atoms

# The first leg waits: 202, with the id of the run, and what the flow told.
A=$(curl -s -X POST -H "$J" -d '{"items":["tea","cake"]}' http://api.localhost:4280/order)
echo "$A"
ID=$(echo "$A" | sed -n 's/.*"run":{"id":"\([^"]*\)".*/\1/p')
K=$(echo "$A" | sed -n 's/.*"tell":{"key":"\([^"]*\)".*/\1/p')

# What the run is at, asked by its id.
curl -s $O/api/v1/runs/$ID
# A message with the id and a key that is not the wait's: 404. With the key: 202. Sent again: 409.
curl -s -X POST -H "$J" -d '{"name":"paid","key":"AAAAAAAAAAAAAAAAAAAAAA"}' $O/api/v1/runs/$ID/message
curl -s -X POST -H "$J" -d "{\"name\":\"paid\",\"key\":\"$K\",\"data\":{\"amount\":9}}" $O/api/v1/runs/$ID/message
curl -s -X POST -H "$J" -d "{\"name\":\"paid\",\"key\":\"$K\"}" $O/api/v1/runs/$ID/message
sleep 2
curl -s $O/api/v1/runs/$ID
```

The request to `order` answers `202`, with `Location: /api/v1/runs/<id>` among its headers
and `{"run":{"id":"…"},"waits":{"for":["paid"],"until":"…"},"tell":{"key":"…"}}`. Asked, the
run says `"state":"waiting","leg":1`, when it began and when it ends (thirty days later),
and what it waits for. The message with another key is `404 atom.not_found`, as for a run
that is not there: the id asks, and only the key sends. With the key it answers
`{"run":{"id":"…"},"leg":2}` with `202`: a leg is owed, and is begun at the next look, within
a second. Sent again it is `409 run.not_waiting`. Two seconds later the run says
`"state":"returned","leg":2` and
`"value":{"order":"taken","cart":["tea","cake"],"paid":{"amount":9}}`: the second leg was
given what the first kept, and the message. Here the flow tells its caller the key, so
whoever began the run can send the message; a flow that waits for another party's word
hands the key to that party in the place of it. A run that waits when Atom is stopped says
`waiting` when it is started again, takes its message, and returns with what it kept. The
address `quote` goes on answering, now from `1.1.0`. Tried so on 2026-12-13, the restart too.

## Trying the UI parts page

`bun try/parts.ts [port]` serves a standalone local gallery of every visual UI part in
`src/shell/ui/` and its states (default port `4282`, binding `127.0.0.1` only, with no store,
no key, no sign-in, and invented English content). Each state has its own hash address
(`#badge/quiet`, `#action-menu/desktop`, `#key-value/rows-narrow`, `#icons/all`, etc.) so both
a person and `src/server/shell-parts-page.test.ts` open the exact same state; `#badge` shows all
states of one part. It lives outside
`src/shell/` (`try/parts.ts` and `try/parts/`) and is never included in the shell's Home bundle,
lazy chunks, or the compiled `avioos` binary; `bun run typecheck` checks it as a separate
project (`bun check -p try/parts`).

When you add a new shared part under `src/shell/ui/`, add its states to `SPECIMENS` in
`try/parts/parts.tsx`, add its name to one of the `PART_GROUPS` there, and give it an entry in
`SUPPORTS_FOCUS` (required by the type: `"yes" | "not yet" | "does not apply"`; `supportsFocus`
answers whether the part behaves as it should in Focus, the calm mode that shows one folder alone.
It has nothing to do with the keyboard's focus), or the page does not show it;
`src/server/shell-parts-page.test.ts` fails if an exported part is not drawn at all (it needs
Chrome, so a pull request's fast check skips it; the merge queue runs it). It cannot tell a state
you left out.

## Trying the shell

Open the try Atom's address in a browser (`http://localhost:4280/`): the shell asks you to
sign in; the name is `dev@atom.test` and the password is in the file `password` of the try
folder. Home shows the apps there are; Atoms walks the tree, in columns on a wide screen and as a
stack on a phone, and the inspector
shows the atom chosen and its fields, and its source when "Show source" is pressed. An atom of
a type an app opens has "Open in" there (`contract/the-shell-and-its-apps.md`); on a phone, a
document pressed in a list opens straight in its first app. Below one's own atoms a folder
is made with "New folder" (a folder's More where Atoms is a stack, on a phone or a tablet; the
top bar on a wide screen), and an atom is renamed, moved and deleted from its inspector
(`contract/the-shell-changes-atoms.md`).

An app is a version whose doc says `app`, let open atoms by an administrator. After "Trying
a flow", with its variables set (`$O`, `$T`, `$J`, and `$ATOM` the try folder), a small app
that opens folders:

```sh
mkdir -p app/package/dist/app/esm && cd app
cat > package/dist/app/esm/index.js <<'EOF'
export function createApp({ container }) {
  return async ({ atom, token, api }) => {
    const read = await (await fetch(`${api}/api/v1/atoms/${atom.id}`, { headers: { authorization: `Bearer ${token}` } })).json();
    container.textContent = `Opened: ${read.name}`;
  };
}
EOF
echo '{"name":"@acme/folders","version":"1.0.0"}' > package/package.json
COPYFILE_DISABLE=1 tar czf app.tgz package
D="sha256-$(shasum -a 256 app.tgz | cut -d' ' -f1)"
curl -s -X PUT -H "$T" --data-binary @app.tgz $O/api/v1/registry/@acme/folders/files/$D
curl -s -X PUT -H "$T" -H "$J" -d "{\"kind\":\"fnet.flow\",\"doc\":{\"app\":{\"entry\":\"dist/app/esm/index.js\",\"opens\":[\"atom.folder\"],\"asks\":[\"atom.get\"]}},\"files\":{\"build\":\"$D\"}}" $O/api/v1/registry/@acme/folders/1.0.0

# Let it open folders: an administrator's session, its guard, and the password as proof.
P=$(cat $ATOM/password)
curl -s -D h.txt -o s.json -X POST -H "$J" -H "origin: $O" -d "{\"name\":\"dev@atom.test\",\"password\":\"$P\"}" $O/api/v1/sign-in/password
C=$(grep -i '^set-cookie:' h.txt | sed 's/^[^:]*: \([^;]*\).*/\1/' | paste -sd';' -)
GU=$(sed -n 's/.*"guard":"\([^"]*\)".*/\1/p' s.json)
curl -s -X PUT -H "$J" -H "cookie: $C" -H "x-atom-guard: $GU" -H "origin: $O" \
  -d "{\"app\":true,\"opens\":[\"atom.folder\"],\"grants\":[\"atom.get\"],\"current\":\"$P\"}" \
  $O/api/v1/registry/@acme/folders/1.0.0/app
rm h.txt s.json
```

`GET /api/v1/apps` then lists it. In the shell, a folder chosen in Atoms has "Open in
folders": because the shell opens apps read-first (`mode: "read"`), an outside app asks for
consent once for the folder or its parent (`SH13`), then opens in a frame of its own with a
band above it naming the app, and `run` is given `{ atom, mode: "read", token, api }`; the
token reads that folder with `Authorization: Bearer`, and nothing else (verified shipped
built-in apps open with single-atom `exact: true` tokens without a consent prompt, and show an
outer `Edit` button in the shell when writable, `SH10`). Tried so on 2026-12-13, in a browser
with no window.

## Trying the record of changes

The store keeps what changed (`contract/the-record-of-changes.md`): one change for each
operation that made, changed, moved or removed an atom. An administrator reads it; the try
Atom keeps a token for that in `token-that-reads`, which names `changes.read` and nothing
else. With the try Atom on port 4280, its folder in `$ATOM`, and `@acme/notes` not
published yet:

```sh
O=http://localhost:4280
T="Authorization: Bearer $(cat $ATOM/token)"
TC="Authorization: Bearer $(cat $ATOM/token-that-reads)"
J='content-type: application/json'

# Where the record is now: asked with a number no change has yet, it says `missed` and `last`.
N=$(curl -s -H "$TC" "$O/api/v1/changes?after=9007199254740991" | sed 's/.*"last":\([0-9]*\).*/\1/')

# Publish a version, take it back, and give it again.
curl -s -X PUT -H "$T" -H "$J" -d '{"kind":"fnet.flow","doc":{"runtime":"bun"}}' $O/api/v1/registry/@acme/notes/1.0.0
curl -s -X PUT -H "$T" -H "$J" -d '{"yanked":true}' $O/api/v1/registry/@acme/notes/1.0.0/yanked
curl -s -X PUT -H "$T" -H "$J" -d '{"yanked":false}' $O/api/v1/registry/@acme/notes/1.0.0/yanked

# What changed since.
curl -s -H "$TC" "$O/api/v1/changes?after=$N"
```

The last request answers `{"changes":[…],"read":…,"last":…,"missed":false}` with eight
changes, in the order they held: the scope `@acme` was made (`"kind":"created"`,
`"type":"registry.scope"`), its grant list and the two grants in it, the entry `notes`, the
version `1.0.0`, the mark `yanked:1.0.0`, and last that mark was removed
(`"kind":"removed"`, with `"atoms":1`). Each says the atom's `id`, `parent_id`, `path`,
`name`, `type` and `revision`, a time (`at`), and `by`: the id of the administrator, whose
token asked. Nothing of what a version holds is in it. Where a token's last use was written
in between (at most once a minute), a number is missing among them: that is a change of a
folder that is left out of the answer. `read` is the number to ask `after` next. The first
token does not read the record (`403 permission.denied`, with `changes.read`), nor does a
request without one.

## What it answers

Besides `/health` and signing in, the requests about atoms (`contract/the-api.md`): an atom
by its id, its urn, a child, a root, the children, the roots and a subtree in pages, `can`,
`/api/v1/me`; and create, update, move and remove; the requests of the registry, above; what
an address of the gateway serves, what a trigger's last firing came to, and, to an
administrator, what changed (`GET /api/v1/changes`, above).
A request without a session is asked by
the guest, who holds only what is granted to `user/guest` or to the group `unauthenticated`
(A2): on a store as the seed makes it, that is nothing: every request that names an atom is
answered `404 atom.not_found`, and making a root `403 permission.denied` (`system.create`).

```sh
curl -s http://localhost:4280/api/v1/me      # {"user":{"id":"...","name":"guest"},"guest":true}
```

## Is it up?

```sh
curl -s http://localhost:4280/health      # {"up":true,"store":true}
```

`GET /health` asks nobody who they are (W19). `503` with `"store":false` means the process is
up and its store does not answer.

## Where it is

| | |
| --- | --- |
| `src/server/settings.ts` | the start settings (A47) and the name of the key file (A37) |
| `src/server/key.ts` | finding, making and checking the key (A37, A45) |
| `src/server/serve.ts` | `Bun.serve` on each address, the `Host` check, how an answer and a failure look, and what other origins may read (W13) |
| `src/server/gateway/` | the gateway: `names.ts` the names of hosts and addresses (GW2, GW5), `serves.ts` what an address serves (GW6), `written.ts` what is asked when one is written (GW9), `answers.ts` a request under a host (GW3, GW15), `walk.ts` which address serves it (GW4, GW7), `redirect.ts` (GW13), `files.ts` which archive and which file of it (GW9, GW10), `flow.ts` which version an address that runs a flow runs now (F1, F4), `sent.ts` and `media.ts` how a file is answered (GW11), `unpacked.ts` what is unpacked (GW12), `served.ts` (GW14, F13) |
| `src/server/flows/` | the flows Atom runs (`contract/the-flows-atom-runs.md`): `let.ts` the request that lets a version run (F2), `fit.ts` the look at its file (F3), `routes.ts`; `caller.mjs` Atom's caller, the program inside a flow's process (F7, F9, F10), `process.ts` how one process is started and ended (F5, F6), `pool.ts` the processes Atom keeps and what bounds them (F6, F10 to F12), `request.ts` what a request says to a flow (F7), `origin.ts` where it may come from (F8), `answer.ts` what it is answered (F9) |
| `src/server/triggers/` | the triggers (`contract/the-triggers.md`, `contract/the-triggers-by-a-change.md`): `said.ts` what a trigger says: when it is due (TR2, TR3), or its place and what matches it (TR15, TR17), `written.ts` what is asked when one is written (TR4, TR16), `fire.ts` firing by a time: the reading, the look, the claim and the run (TR5 to TR8, TR11 to TR13), `follow.ts` firing by a change: following the record of changes, the claim and the run (TR18 to TR22, TR24), `record.ts` what a firing came to and what was taken (TR9, TR23), `asked.ts` and `routes.ts` the request (TR10, TR23), `places.ts` |
| `src/server/record/` | the record of changes as it is read over HTTP (`contract/the-record-of-changes.md`): `read.ts` the request (C8), `routes.ts`. The record is written by the kernel; who a request's writes are by is said by `writingAs` (`asker.ts`) and `changing` (`changes.ts`) (C3) |
| `src/server/atoms.ts` | the requests about atoms that read (W1 to W4, W7, W14) |
| `src/server/places.ts` | doc-free maximal readable places, pagination, and whole-atom clipping for place-scoped callers (A33, W7, MC5, MC6, FL11) |
| `src/server/changes.ts` | the requests about atoms that change something (W2 to W6, W8, W9, W14, W16 to W18, W21, W23, and the types: T11 by `types/written.ts`, the rest by `types/check.ts`, T12) |
| `src/server/asker.ts` | who asks a request (A1), what a token lets it do (A33), and `writingAs`: a transaction in the name of the one who asks (C3 in `contract/the-record-of-changes.md`) |
| `src/server/signin/` | signing in, one module for each way: `gate.ts` (what the process keeps for it, the names of its cookies, where a request comes from: W11, W12, A43), `who.ts` (who asks: A1, W10, W15), `password.ts` (A11 to A17), `step.ts` (A21, A22), `passkey.ts` (A18 to A20), `provider.ts` (A23 to A26), `setup.ts` (A38, A39, A55), `proof.ts` (the tickets of proof: A27), `mark.ts` (A16), `session.ts` (a session made and ended: A6, A7, A9, A10), and `routes.ts`, which says which function answers which path |
| `src/server/yours/` | what is a user's own, and another's for the administrators: `sessions.ts`, `tokens.ts`, `ways.ts`, `password.ts`, `administrators.ts`, `providers.ts` and `settings.ts` (the providers and the settings of sign-in, for the administrators), `kept.ts` (the ways a user keeps, A44), what they share (`shared.ts`: a session, the user named, the permission on a folder of signing in) and the proof of A27, with the requests that give a ticket of it (`proof.ts`), and `routes.ts` (A16, A18 to A34, A44, A54) |
| `src/server/store/` | the atoms of signing in, as they are kept: `folders.ts`, `passwords.ts`, `users.ts`, `sessions.ts`, `tokens.ts`, `second-step.ts`, `passkeys.ts`, `providers.ts`; it knows nothing of requests. `store/` is under `signin/` and `yours/`, and `signin/` is under `yours/`: nothing reaches the other way |
| `src/server/types/` | what a type makes its atoms keep, asked of the requests about atoms (`contract/the-types.md`): `read.ts` (a type and its chain: T1, T2, T10), `fields.ts` (T3 to T5), `place.ts` (T6, T7), `written.ts` (a type as it is written, and Atom's own: T10, T11), `refusal.ts` (T13), and `check.ts`, which `changes.ts` calls for each request (T8, T12); `changes.ts` asks T11 itself, among what Atom keeps |
| `src/server/registry/` | the registry (`contract/the-registry.md`), one module for each thing: `names.ts` (G1), `versions.ts` (G3) and `ranges.ts` (G14), which read and judge text and know nothing of the store; `places.ts` (where a scope, an entry, a version and the marks beside it lie, what a kind is: G2, G5, G15), `shown.ts` (G12), `scope.ts` (G8, G9), `publish.ts` (G4 to G7), `can.ts` (G11), `read.ts` (G13, G14), `taken.ts` (G15), `upload.ts` (G16, G17, G19) and `download.ts` (G20), `kept.ts` (what `changes.ts` keeps for it: G9, G22, and that a version has no grant list of its own), what they share (`asked.ts`: who asks, what a path names, and where a publish makes its first atom, G7), and `routes.ts`, which says which function answers which path; and under `files/` what an archive is and where it lies: `paths.ts` and `tar.ts` (G18, which read and write nothing), `folder.ts` (the folder beside the store, or memory: G21), `waiting.ts` (what the store keeps of uploads and archives: G17, G21), `testing.ts` (a tar written by hand, for the tests); and `runs.ts`, the mark that says a version may run (F2) |
| `try/local.ts` | an Atom to try things against on this machine, with an administrator and three tokens in files (above) |
| `try/parts.ts`, `try/parts/` | the page of the shell's parts, for those who build the shell (above) |
| `src/server/steps.ts` | the second step: codes of an authenticator app, and recovery codes (A21, A22) |
| `src/server/passkeys.ts`, `src/server/cbor.ts` | what a passkey's device answers, checked as WebAuthn says (A18 to A20) |
| `src/server/oidc.ts` | OpenID Connect as Atom speaks it to a provider: its discovery and keys, the code with PKCE, and its ID token, checked (A23, A26) |
| `src/server/throttle.ts` | how often and how many at once a sign-in is tried (A14, A15) |
| `src/server/secrets.ts` | tokens, digests, what the key makes of a password, a session's guard and a browser's mark, and sealing (A36) |
| `src/server/keychain.ts` | macOS login keychain storage via `/usr/bin/security -i` stdin (DI3) |
| `src/server/logs.ts` | daily rotated log files (`YYYY-MM-DD.log`, 0600 inside 0700, 7 kept, DI5) |
| `src/server/start.ts` | the order of a start, Unix socket probe, and the seed (A52, DI8) |
| `src/server/main.ts` | thin entrypoint delegating to `src/cli/serve.ts` |
| `src/cli/` | the `avioos` CLI (`main.ts`, `serve.ts`, `dispatch.ts`, `profiles.ts`, `client.ts`, `login.ts`, `service.ts`, `prompt.ts`, `paths.ts`, `errors.ts`, `version.ts`; `bun run start` runs `src/cli/main.ts serve`, DI1 to DI5, DI8) |

In `signin/` and `yours/`, each request is a function of its own, named for what it does
(`signInWithPassword`, `endOneSession`, `addPasskey`, `whoAsks`), made of the gate it works
with; the `routes.ts` of its folder says which path and method it answers, and nothing more.
A new request there goes in the module of what it is about, with its line in that
`routes.ts`; what keeps an atom of signing in goes in `store/`. The requests about atoms are
in `atoms.ts` and `changes.ts`, whose route tables call a named function for each.

`src/server/fixtures/` holds a certificate for `localhost` made for the tests of A40, with
its key: it vouches for nothing and is no secret.

## Related

- `contract/who-is-asking.md`: A37 to A47, A52
- `contract/the-api.md`: W5, W13, W19, W22, the statuses
- `contract/failures.md`: `settings.invalid`, `store.key` and the names above
