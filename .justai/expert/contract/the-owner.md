---
tags:
  - atom
  - contract
  - sign-in
  - first-run
  - passkey
  - recovery
  - avioos

summary: |
  How a person becomes the owner of their avioos, and how they get back in when a way in is lost
  (rules OW1 to OW12, designed, not built). avioos is a layer over the operating system that
  owns a person's apps, services, components and secrets, so its first minute is the account of
  the machine handing ownership to a person, without a code to copy. The account that runs a
  local profile proves itself by the profile's socket. `avioos start` and `avioos open` open a
  welcome link that is good once, for ten minutes. The welcome screen asks for a name (the
  machine's own suggested) and a way in, a passkey by Touch ID first and a password if wished.
  Recovery is always from the machine (`avioos recover`). On a server, the same link goes
  through an SSH tunnel. People sign the CLI in by approving it in the browser, and agents get
  tokens the owner approves, never a session.

queries:
  # Questions
  - "How do I set up avioos the first time?"
  - "Where do I put the setup code?"
  - "Can I sign in to avioos with Touch ID?"
  - "I lost my passkey, how do I get back into avioos?"
  - "How do I set up avioos on a server?"
  - "How do I sign the avioos CLI in?"
  - "How does an agent get into avioos?"
  - "Who is the owner of an avioos?"

  # Noun/keyword phrases
  - "welcome link"
  - "make avioos yours"
  - "avioos recover"
  - "avioos login in the browser"
  - "first administrator"
  - "rules OW1 to OW12"

  # Imperative/task forms
  - "Set up avioos"
  - "Recover avioos"
  - "Give an agent a token"

  # Symptoms
  - "the sign-in screen has no place for the setup code"
  - "I cannot get into avioos after installing it"
---

# The owner

avioos is not a site with an administrator. It is a layer over the operating system that will
own a person's apps, services, components and secrets: the person who runs it is its owner, as
they own the machine's account it runs as.

Until now the first minute asked them to prove that three times:
1. run `avioos setup-code` in a terminal;
2. carry the code to a screen that had no place for it (A38, A39: the API took it; nothing in
   the shell or the CLI did);
3. make up a name and a password.

On 2026-12-17 the maintainer, installing the first beta, could not get in without a command
written for them by hand.

The person who typed `avioos start` on their own machine has already proved they own it. A code
to copy adds nothing to that proof but a step. What the first minute has to do is let them
choose a way in that is easy and strong, and tell them calmly how they get back in if they
lose it.

## What is decided, and why

| | Why |
| --- | --- |
| **The machine's account is the root of ownership, locally.** | The profile's socket is reachable only by the account that runs it: a socket in a 0700 folder (DI4). Its key file is the account's too (DI3), so that account can already read everything sealed. Asking it for a code it can read anyway protects nothing. On a server the same holds for whoever has a shell on it as that account. |
| **A link, not a code.** | A link opened for the person carries the proof, so there is nothing to copy. It is good once, for ten minutes, and only on this machine. It is said in the URL's fragment, which a browser never sends to a server, writes to no log and gives to no `Referer`. |
| **A passkey first, a password if wished.** | A passkey (Touch ID, Windows Hello, a phone) cannot be phished, reused or forgotten, and takes one touch. Some people want a password, or have a browser that cannot make a passkey: the choice is offered, not hidden. |
| **The way back is the machine.** | The owner of the machine can always get back in from it (`avioos recover`), so losing a passkey is never losing one's avioos. That is said on the first screen, once, in plain words, so nobody needs recovery codes to feel safe. Codes are still offered to those who want them. |
| **People and agents get in differently.** | A person signs in with a session, in a browser. An agent works with a token that names what it may do and where (A33), made by the owner and approved by them. A person signing in the CLI approves it in the browser, as `gh auth login --web` does, instead of typing a password into a terminal. |
| **The setup code stays for where there is no browser.** | A server reached only by SSH still has A38's code, and A39 still takes it only from the machine. The welcome link is the way everywhere a browser can be reached, through a tunnel if need be. |

## The rules (OW1 to OW12, designed, not built)

### The welcome link

| Rule | |
| --- | --- |
| OW1 | **A welcome link is asked for only over the profile's socket.** `POST /api/v1/welcome` is answered only to a request that came over the profile's Unix socket (DI4, `onSocket`); over TCP it is `404 atom.not_found`, as a path that is not there. It is answered while no administrator can sign in (A38's condition), or for the administrator named by `{ "recover": "<name>" }` (OW9). Its body may say `{ "name": "<a suggested name>" }`, at most 64 characters, shown on the welcome screen and never taken without the person. |
| OW2 | **A welcome link is good once, for ten minutes, and is kept only as its digest.** It is 128 bits from the system's generator. It is answered as `{ "url": "<origin>/welcome#<token>", "until": "<ISO time>" }` and never again. Atom keeps only its SHA-256 (A36) with its end and its purpose (`first` or `recover:<user id>`). A new link ends the one before. A link is never written to a log, including the start's log (A38's code is said; a link is not). |
| OW3 | **The welcome is taken on this machine only, in one transaction.** `POST /api/v1/welcome/take` with `{ token, name, way }` is answered only from a loopback address with a loopback name in `Host` (A39), and its tries count under A15. In one transaction it checks the link's digest, end and purpose, makes the first administrator (in the administrators and `authenticated`, A39) or, for `recover`, gives that administrator the new way and ends its other sessions and second step (A55), records the way (`way` is a password under A11 and A12, or a passkey's registration under A19), removes the link, and answers a session (A6). A second take of the same link is `sign_in.refused`, saying nothing of why (A13). |
| OW4 | **The shell shows the welcome before anything else.** When the shell is opened at `/welcome` with a fragment, it takes the token out of the address at once (`history.replaceState`, before any request), and shows "Make avioos yours" with three parts:<br>- **Your name:** the name suggested (OW1), editable.<br>- **A way to get in:** "Use a passkey" (the platform's own wording, e.g. Touch ID) first where A20 allows it, and "Use a password instead" beside it. A password asks twice, and says its rule (A12) as a sentence.<br>- **One sentence on the way back** (OW8).<br>A link that has ended or was taken says so, with the one command that makes a new one (`avioos open`). The shell's sign-in screen, while no administrator can sign in, says "avioos isn't set up yet" and that command, in place of a name and a password nobody has. |

### How the link reaches the person

| Rule | |
| --- | --- |
| OW5 | **`avioos start` and `avioos open` open the welcome while it is waiting.** While no administrator of the profile can sign in, `avioos open` asks for a welcome link (OW1) with the account's full name as the suggestion (`id -F` on macOS, the account's GECOS name on Linux, else none) and opens it in the default browser (`/usr/bin/open`, `xdg-open`). `avioos start` does the same after the profile starts, the first time. Where no browser can be opened (no display, or `--no-browser`), it prints the link and says it is good for ten minutes and once. `--json` answers `{ "welcome": { "url", "until" } }` and opens nothing. Once an administrator can sign in, `avioos open` opens the shell as today. |
| OW6 | **On a server, the link goes through a tunnel.** `avioos start` on a machine reached by SSH prints the link, and the line that reaches it from the person's own machine: `ssh -L <port>:localhost:<port> <this machine>`, then the link. A39 keeps taking it only on loopback, which the tunnel is. The setup code (A38) is still said for a server with no way to reach a browser, and `avioos setup` takes it at the terminal (OW7). |
| OW7 | **`avioos setup` sets up at the terminal, for those who want it there.** It asks the name (the account's full name suggested) and a password twice, without echo. It reads the setup code itself from `<store>.setup` (A38, the account's own file) and calls `POST /api/v1/setup` over the socket. `--json` with `--password-stdin` is for scripts. It ends by saying the way back (OW8). |

### The way back

| Rule | |
| --- | --- |
| OW8 | **The first screen says how to get back in, once.** After the first way is made, the welcome says: "If you ever lose this passkey (or password), you can always get back in from this Mac: open Terminal and run `avioos recover`." (on Linux, "from this machine"). It offers recovery codes (A22) as "Also save recovery codes", never as a step that must be taken. |
| OW9 | **`avioos recover` lets an administrator back in from the machine.** Over the socket, it asks for a welcome link for an administrator (`--user <name>`, or the only administrator), and opens it as OW5 does. Taking it (OW3) gives that administrator a new way in, ends its sessions and its second step (A55, A28), and records it in the record of changes as a recovery by the machine. A55's start setting `AVIOOS_RECOVER` stays, for a store started outside a profile. |

### People's CLI, and agents

| Rule | |
| --- | --- |
| OW10 | **A person signs the CLI in by approving it in the browser.** `avioos login` (DI5) opens `<origin>/approve#<request>` and shows a short code to compare. The person, signed in, sees "Let the avioos command line on <this machine> act as you?" and the code, and approves with A27's proof (their passkey or password). The CLI, waiting on its request, gets a token naming the person (A33, no wider than the person; `avioos login --permissions` narrows it). The request is good for ten minutes and once, and is kept as its digest. `avioos login --password` keeps today's way, at a terminal. |
| OW11 | **An agent gets a token the owner approves, never a session or a welcome.** `avioos token create --name <agent> [--permissions …] [--places …]` (DI5) opens the same approval, saying what the token may do and where, in words. The token is shown once to the CLI that asked, for the agent's configuration (MCP, MC4). Welcome links, recovery and sessions are refused to tokens (A34). |
| OW12 | **The words of the first minute are a person's, and are tested.** Every sentence the welcome, the sign-in screen while not set up, `avioos start`, `avioos open`, `avioos setup` and `avioos recover` say is in `src/shell/wording.ts` or `src/cli/wording.ts`. A test fails if one says "setup code" where the link is the way, a failure's name, a path longer than the profile's own, or "Atom" where a person reads the product's name (avioos). |

## What it is not

| | |
| --- | --- |
| **A weaker first minute.** | The link is good once, for ten minutes, on this machine only, and is kept only as a digest. It is asked for only by the account that already holds the key. A setup code read from a file proves no more. |
| **Passwords removed.** | A password is a choice on the same screen, and stays a way to sign in (A11 to A16). |
| **Recovery from anywhere.** | `avioos recover` works on the machine only, over the profile's socket. Nobody reaches it from the network. |
| **Accounts in the cloud.** | No sign-in to a service of ours is asked or offered. The owner of an avioos is a person on their machine. A provider (A23) is a way in an owner may add later. |

## What other rules will say (when OW1 to OW12 are built)

- A38: the setup code is said for a store with no welcome possible (no socket, or `--no-browser` on a server); the welcome link is the way where a socket is.
- A39: "taking it" includes taking a welcome link (OW3).
- A55: names `avioos recover` as the way a profile's administrator is let back in.
- DI1: `avioos setup` and `avioos recover` among the commands; `avioos start` and `avioos open` as OW5 says.
- DI5: `avioos login` approves in the browser (OW10); `avioos token create` (OW11).
- UX (the shell for people): the welcome and the not-set-up sign-in (OW4).

## Where it is to be tested (when built)

- `src/server/welcome.test.ts`: OW1 to OW3, OW9; over the socket and refused over TCP, once, ten minutes, the digest, one transaction, the first administrator, recovery.
- `src/cli/*.test.ts`: OW5 to OW7, OW9 to OW11, with a browser opener the test replaces.
- `src/server/shell-welcome.test.ts` (Chrome): OW4, OW8, with a virtual authenticator for the passkey (CDP `WebAuthn.addVirtualAuthenticator`).
- `src/cli/wording.test.ts`, `src/shell/wording.test.ts`: OW12.

## Related

- [Who is asking](who-is-asking.md): sessions, passwords, passkeys, the second step, providers, the setup code and recovery (A1 to A56).
- [Installing, updating and removing avioos](the-distribution.md): profiles, their socket and key, `avioos login` and tokens (DI1 to DI5).
- [The MCP server](the-mcp-server.md): what an agent's token may do (MC4, MC8).
