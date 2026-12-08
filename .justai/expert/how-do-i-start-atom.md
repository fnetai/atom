---
tags:
  - atom
  - server
  - settings
  - key
  - operations

summary: |
  `bun run start` starts Atom as a server. Its start settings come from the environment
  (ATOM_STORE, ATOM_PORT, ATOM_LISTEN, ATOM_HOSTS, ATOM_CERT, ...) or a JSON file of its
  owner named by ATOM_SETTINGS. On first start a store gets the seed and a key of the
  installation, kept beside the user's config, never in the store. Without a certificate
  Atom answers this machine only. GET /health says whether it is up.

queries:
  # Questions
  - "How do I start Atom?"
  - "How do I run the Atom server?"
  - "Which environment variables does Atom read?"
  - "Where is the key of the installation kept?"
  - "Why does Atom answer 421?"
  - "Why does Atom not start with store.key?"
  - "How do I move a store to another machine?"
  - "How do I let Atom answer from another machine?"
  - "Is Atom up?"

  # Noun/keyword phrases
  - "bun run start"
  - "start settings"
  - "ATOM_STORE"
  - "ATOM_PORT"
  - "ATOM_LISTEN"
  - "ATOM_HOSTS"
  - "ATOM_CERT ATOM_CERT_KEY"
  - "ATOM_KEY ATOM_KEY_FILE ATOM_KEY_REPLACED"
  - "ATOM_SETTINGS"
  - "ATOM_ORIGIN ATOM_ORIGINS"
  - "ATOM_FRONT ATOM_PLAIN_HTTP"
  - "~/.config/atom key file"
  - "GET /health"
  - "src/server"

  # Imperative/task forms
  - "Start Atom on this machine"
  - "Start Atom with a store in memory"
  - "Give Atom a certificate"
  - "Replace the key of an installation"
  - "Check that Atom is up"

  # Symptoms
  - "atom: settings.invalid"
  - "atom: store.key: no key was found for this store"
  - "atom: store.key: the key in ATOM_KEY is not the key of this store"
  - "421 request.misdirected"
  - "not listening on ::1"
---

# How do I start Atom?

```sh
ATOM_STORE=./atom.db bun run start      # bun src/server/main.ts
```

Atom says where it listens and which address to open (`http://localhost:4280`). A store in
memory is `ATOM_STORE=:memory:`; it and its key go when Atom stops. Atom stops on `SIGINT`
and `SIGTERM`, after the requests it is answering.

## What happens when it starts

1. The start settings are read (A47). One that cannot be stops Atom with
   `settings.invalid` and what was wrong.
2. The store is opened. One that no server has started yet, which has no fingerprint of a
   key, is given the seed (`seed/system.yaml`, A52).
3. The key of the installation is found (A37), or made for a store that holds nothing
   sealed with one, and checked against the store's fingerprint (A45). A key that cannot be
   found or does not match stops Atom with `store.key`.
4. Atom listens. Without a certificate, on `127.0.0.1` and `::1` only; on a system without
   IPv6 it says `not listening on ::1` and goes on with `127.0.0.1`.

## The start settings

Each is read from the environment, or from the file `ATOM_SETTINGS` names, by the name in
the second column; the environment wins. The file is JSON, and is refused when someone other
than its owner can write it, or when it names something else. A list is written with commas
in the environment and as an array in the file; yes and no as `yes`/`no` (or `true`/`false`,
`1`/`0`).

| Environment | File | Says | Without it |
| --- | --- | --- | --- |
| `ATOM_STORE` | `store` | the store file, or `:memory:` | Atom does not start |
| `ATOM_PORT` | `port` | the port; `0` lets the system choose | `4280` |
| `ATOM_LISTEN` | `listen` | the addresses Atom listens on, as IP addresses, never names | `127.0.0.1`, `::1` |
| `ATOM_HOSTS` | `hosts` | more names Atom answers in `Host`, as `Host` carries them (`atom.example.org`, `atom.example.org:8443`) | only `localhost`, `127.0.0.1` and `[::1]`, with the port |
| `ATOM_CERT`, `ATOM_CERT_KEY` | `cert`, `cert_key` | the certificate and its key, as PEM files: Atom speaks `https` (A40) | plain `http` |
| `ATOM_KEY_FILE` | `key_file` | another file for the key of the installation | below |
| `ATOM_PLAIN_HTTP` | `plain_http` | plain `http` is answered from other machines (A43) | no |
| `ATOM_FRONT` | `front` | the addresses of the front server whose forwarded headers count (A43) | none |
| `ATOM_ORIGIN` | `origin` | Atom's own origin (A42) | `http://localhost:<port>`, `https` with a certificate; needed when Atom listens elsewhere |
| `ATOM_ORIGINS` | `origins` | the other origins that may read answers (W13); never `*` or `null` | none |
| `ATOM_KEY` | | the key of the installation, as 64 hex digits; Atom takes it out of its environment once read | the key file |
| `ATOM_KEY_REPLACED` | | the key was replaced on purpose, for this one start (A45) | no |
| `ATOM_SETTINGS` | | the file of settings | none |

`ATOM_KEY` and `ATOM_KEY_REPLACED` are never in the file: a key in a file is the key file,
and a replaced key is said for one start and not kept.

Listening on an address that is not this machine's needs a certificate, a front server, or
`ATOM_PLAIN_HTTP=yes`, and an origin; otherwise Atom does not start (A43). Over plain `http`
from elsewhere only tokens will be taken, when sign-in is built.

What `ATOM_FRONT`, `ATOM_ORIGIN` and `ATOM_ORIGINS` decide comes with sign-in and the
requests about atoms; today they are read and checked, and Atom does not start when one of
them cannot be.

## The key of the installation

32 bytes, never in the store (A37). Atom looks for it in `ATOM_KEY`, then in its file:

```
$XDG_CONFIG_HOME/atom/<store file name>-<16 hex digits>.key     (~/.config/atom/ without XDG_CONFIG_HOME)
```

The 16 hex digits are the beginning of the SHA-256 of the folder the store is in, with its
links followed: two stores of the same name in two folders have two keys. The file holds the
key as 64 hex digits; Atom makes it readable by its owner only, in a folder only its owner
can open, and refuses one that others can read.

The store keeps the key's fingerprint, an HMAC of a fixed text (A45). So:

- **A new store** gets a key at its first start, and its fingerprint.
- **A store moved to another folder or machine** needs its key: give it as `ATOM_KEY`, or
  copy the key file to the name of the new folder. Without it Atom does not start
  (`store.key: no key was found for this store`). The kernel opened alone, without the
  server, opens the store all the same.
- **A key that was lost** cannot be had back. `ATOM_KEY_REPLACED=yes` starts Atom once with
  a new key (given, or made when none is found): the passwords, the authenticator apps and
  the client secrets of providers in the store count as gone, and the store takes the new
  fingerprint. Passkeys, sessions and tokens stay. When the key found matches, nothing is
  replaced and nothing is lost, whatever is said.

## Whom Atom answers

Without a certificate Atom listens on this machine only, and answers a request only when its
`Host` is `localhost`, `127.0.0.1` or `[::1]` with Atom's port, or one of `ATOM_HOSTS`
exactly (A41). Anything else, also a request without `Host`, gets `421`
`{"error":"request.misdirected"}`: a page elsewhere that points its own name at this machine
gets nothing.

Every answer is JSON, with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
A path Atom has nothing at is `404 path.unknown`; a method the path does not take is
`405 method.unknown` with `Allow`; a failure answers its name, and anything without one is
`500 server.failed`. What it was about goes to the log, never to the answer (W5).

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
| `src/server/serve.ts` | `Bun.serve` on each address, the `Host` check, how an answer and a failure look |
| `src/server/start.ts` | the order of a start, and the seed (A52) |
| `src/server/main.ts` | `bun run start` |

TLS itself is not tested: Bun cannot make a certificate, and the tests bring no other tool.

## Related

- `contract/who-is-asking.md`: A37 to A47, A52
- `contract/the-api.md`: W5, W19, the statuses
- `contract/failures.md`: `settings.invalid`, `store.key` and the names above
