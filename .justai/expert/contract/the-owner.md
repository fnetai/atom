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
  How a person becomes the owner of their avioos, signs in, and gets back in when a way in is
  lost (rules OW1 to OW15, designed, not built). avioos is a layer over the operating system that
  owns a person's apps, services, components and secrets, so its first minute is the machine's
  account handing ownership to a person, without a code to copy. On a desktop, `avioos start`
  opens a welcome link asked for over the profile's socket, good once for ten minutes, given to
  the browser without passing through any process's arguments. "Make avioos yours" asks a name
  (the machine's own suggested) and a way in: a passkey first, a password if wished. Signing in
  afterwards offers the passkey first. The way back is always the machine (`avioos recover`),
  and says what it changed. A server is set up at its terminal (`avioos setup`). The command
  line and agents are let in by an approval in the browser, with a secret only the asking
  program holds and the least it needs.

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
  - "avioos setup"
  - "approve the command line"
  - "the door"
  - "rules OW1 to OW15"

  # Imperative/task forms
  - "Set up avioos"
  - "Recover avioos"
  - "Give an agent a key"

  # Symptoms
  - "the sign-in screen has no place for the setup code"
  - "I cannot get into avioos after installing it"
  - "avioos isn't set up yet"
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

The person who typed `avioos start` on their own machine has already shown they own its
account. What the first minute has to do is let them choose a way in that is easy and strong,
and tell them calmly how they get back in if they lose it.

## What is decided, and why

| | Why |
| --- | --- |
| **The machine's account is the root of ownership, locally.** | The profile's socket is reachable only by the account that runs it (DI3, DI8), and its key is the account's too (A37), so that account can already read everything sealed. Asking it for a code it can read anyway protects nothing. "The account" means every program it runs: a flow (F5), a script, an agent at its terminal. That is said, not hidden (OW13). |
| **A link, not a code, on a desktop.** | A link opened for the person carries the proof, so there is nothing to copy. It is good once, for ten minutes, and taken only from this machine. It is said in the URL's fragment, which a browser sends to no server and puts in no `Referer`; the browser may keep it in its history, which is why it is good once and for ten minutes. It never passes through a process's arguments, which every account of the machine can read (DI5). |
| **A passkey first, a password if wished.** | A passkey (Touch ID, a phone, a security key) cannot be phished, reused or forgotten, and takes one touch. Some people want a password, or have a device that cannot make a passkey: then the password leads. The same order holds at every sign-in, not only the first. |
| **The way back is the machine.** | The owner of the machine can always get back in from it (`avioos recover`), so losing a passkey is never losing one's avioos. That is said once on the welcome and always under "Can't sign in?". Recovery replaces the password and removes the second step, shows every other way that still signs in, and leaves a mark every administrator sees. |
| **A server is set up at its terminal.** | A server reached by SSH has no browser of its own, and a tunnel would make it reachable by every account and program on the person's machine and give its session to every server on their `localhost`. So a server is set up with `avioos setup` over its socket, and a passkey is added later at its own address (A42). |
| **People and agents get in differently.** | A person signs in with a session, in a browser. A program (the command line, an agent) works with a key: a token that names what it may do and where (A33), approved by the person in the browser, with the least it needs unless more is said. |
| **One door.** | Signing in, the welcome, a link that has ended, avioos not set up, and approving a program are the same kind of screen: the mark, a title, at most one sentence, one main action and the rest quiet. A person learns it once. |

## The rules (OW1 to OW15, designed, not built)

### The welcome link

| Rule | |
| --- | --- |
| OW1 | **A welcome link is asked for only over the profile's socket.** `POST /api/v1/welcome` is answered only to a request that came over the profile's Unix socket, as told by the server the connection came to and kept with the request as A17 keeps its address, never by the address or `Host` (a socket's request is given `127.0.0.1`, so a test sends the same request, with the same headers, to the TCP port from `127.0.0.1` and gets `404 atom.not_found`). It is answered while no administrator can sign in (A38's condition), or for the administrator named by `{ "recover": "<name>" }` (OW9). Its body may say `{ "name": "<a suggested name>" }`, at most 64 characters, shown on the welcome and never taken without the person. A store started outside a profile, or in a container (DI12), has no socket and so no welcome: it has the setup code (A38). |
| OW2 | **A welcome link is good once, for ten minutes, and kept only as its digest.** It is 128 bits from the system's generator, answered as `{ "token": "<token>", "until": "<ISO time>", "purpose": "first" | "recover", "user"?: "<name>" }` and never again; OW5 builds the link from the profile's own origin and the token. Atom keeps only its SHA-256 (A36) with its end and its purpose (`first` or `recover:<user id>`) in memory (like A18's challenges and A27's proofs: a restart ends any waiting link), and writes it to no log. A new link ends the one before. Making an administrator's first way, by any way (a welcome, the setup code, `avioos setup`), ends every waiting `first` link and the setup code. |
| OW3 | **The welcome is taken on this machine only, in one transaction.** `POST /api/v1/welcome/take` with `{ token, name?, way }` is answered only from a loopback address with a loopback name in `Host` (A39, else `403 setup.refused`), as Atom's own request (W12), and never with a key (`401 session.unknown`, A34). A take whose token is the digest of no waiting link is `401 sign_in.refused` before any other work and counted by nothing (a 128-bit link needs no count, and a count by address would let any account of the machine hold the owner's out); a take of a waiting link is never held by a count. In one transaction it checks the link's digest, end and purpose, and again what OW1 asked: for `first`, that no administrator can sign in; for `recover:<id>`, that the user is still an administrator and not off. For `first` it makes the first administrator (in the administrators and `authenticated`, A39); for `recover` it does what OW9 says. It records the way (`way` is `{ kind: "password", password }` under A11 and A12, or `{ kind: "passkey", name?, response }` whose challenge was asked with the token, bound to the link, one per link, A18 and A19), removes the link, and answers a session (A6). A second take of the same link is `401 sign_in.refused`, saying nothing of why (A13). |
| OW4 | **The shell keeps the link only as long as the tab needs it.** Opened at `/welcome` with a fragment, the shell takes the token out of the address at once (`history.replaceState`, before any request) and keeps it in that tab's `sessionStorage` until it is taken or has ended, so a reload does not lose it. It asks whether the link is still waiting when the page opens and when the tab comes back to the front (`visibilitychange`), before offering any way, so that no passkey is made for a link that has ended. The token is removed as soon as the take succeeds or Atom says the link was taken or has ended, and is never put in `localStorage`, IndexedDB, a cookie or the address; the browser may keep it on disk for restoring the tab, as it keeps the history. |

### How the link reaches the person

| Rule | |
| --- | --- |
| OW5 | **On a desktop, `avioos start` and `avioos open` hand the link to the browser, never to an argument.** While no administrator of the profile can sign in, `avioos open` asks for a welcome link (OW1) with the account's full name as the suggestion (`id -F` on macOS, the account's GECOS name on Linux, else none) and gives it to the default browser without putting it in any process's arguments: on macOS, `/usr/bin/osascript` reads `open location "<link>"` from its standard input; on Linux, where no opener takes a link except as an argument, no browser is opened and the link is printed for the person to open ("avioos is running. To finish setting it up, open this link in your browser. It works once, for 10 minutes:"), since the bare address would show only that avioos is not set up. `<link>` is built by the command, never taken whole from an answer: the profile's own origin, `/welcome#` or `/approve#`, and a token or id checked first to be 16 to 64 characters of `[A-Za-z0-9_-]`; anything else is `response.invalid` (exit 1), and nothing is opened or printed. `avioos start` does the same after the profile starts, the first time. The link is printed only when the command's output is a terminal (as A38's code), so it reaches no log a service or a provisioning tool keeps. Where `$SSH_CONNECTION` is set, or no display is there (on Linux, both `$DISPLAY` and `$WAYLAND_DISPLAY` unset or empty), no browser is opened and no link is made: the command says `avioos setup` (OW7). `--json` answers `{ "welcome": { "url", "until" } }` and opens nothing. Once an administrator can sign in, `avioos open` opens the shell at its origin, as today (with `--json` answering `{ "origin" }`). |
| OW6 | **No process the CLI starts is given a link, a request's id, a secret or a token in its arguments.** A test runs `avioos start`, `open`, `recover`, `login` and `key create` (`token create`) with the opener replaced, and fails if any argument of any process they start holds one; and a server that answers an id holding `"`, `\`, a newline or an escape character, a malformed approval code, or a key not of A31's form makes them fail with `response.invalid` (exit 1) and open and print nothing. |
| OW7 | **`avioos setup` sets up at the terminal, on a server or wherever it is wanted.** It asks the name (the account's full name suggested) and a password twice, without echo. It reads the setup code itself from `<store>.setup` (A38, the account's own file) and calls `POST /api/v1/setup` over the socket. `--json` with `--password-stdin` is for scripts. It never prints the setup code. Where the start settings name no socket (`AVIOOS_SOCKET` unset, as in a container, DI12) it is run inside that machine (`docker exec <container> avioos setup`) and speaks to its own loopback port, which A39 takes; never because a socket the settings name is not answering, where it says to start the profile instead. It ends with "avioos is yours, <name>. If you ever forget your password, run avioos recover on <where>." and, on a server whose address allows a passkey (A20), "To sign in with a passkey, open <origin> and add one in You › Signing in." |

### The way back

| Rule | |
| --- | --- |
| OW8 | **The way back is said where a person will look for it.** On the welcome, under the way chosen and before it is made: "If you ever lose your passkey, you can always get back in from <where> by running `avioos recover` in <a terminal>." (in password mode, "If you ever forget your password, …"). Under the sign-in, a quiet "Can't sign in?" that says the same. `<where>` is where avioos runs, not where the browser is: "this Mac", "this computer", or "the computer avioos runs on" when the browser is not on it, with its name added only for a person signed in. `<a terminal>` is "Terminal" where avioos runs on a Mac and "a terminal" elsewhere. The first minute does not offer recovery codes: they are a second step (A21, A22) and open nothing alone. |
| OW9 | **`avioos recover` lets an administrator back in from the machine, removes the password and second step, and shows every other way in that stays.** Over the socket it asks for a welcome link for an administrator (`--user <name>`, or the only administrator) and hands it over as OW5 does; where OW5 makes no link (a server reached by SSH or with no display), it asks the new password twice at the terminal, without echo, takes the recovery over the socket as OW7 takes the setup code, and says what stays. Taking it (OW3) gives that administrator a new way to sign in alone (A38): its password is removed unless the new way is a password, which replaces it; its second step and recovery codes are removed; its sessions end (A28). If `settings/sign-in` had the chosen way turned off (A44), recovery turns that way on, says so, and the mark records it. Its passkeys, its links to providers and its keys that are on stay (A55's list of what stays). After the new way is made, the door shows them: "These can still sign in as <name>", each passkey (when added), provider and key (by its name) with a danger "Remove", a quiet "Remove all keys", and "Done" to Home; removing those ways there asks no further proof (ending keys already asks none, A27): only the ways this list shows, only by the session the take answered, only for sixty seconds after the take (never removing the session's own last way); everything else A27 asks of that session as of any (making a key, adding a way, revealing a secret, letting a version run, the settings of sign-in). It writes, outside the folders of signing in, an `atom.recovery` atom under the seed folder `system/recoveries` that the administrators can read (whom, when, "by the machine", which way it made, and whether it turned that way on) and that no request about atoms changes or removes (`atom.kept`, as W17 keeps the seed's folders). The shell shows it as a Banner, its time said as UX14 says a time inside a sentence ("today at 21:20", "on Friday at 23:20", "on 11 December 2026 at 23:20"): to the one recovered, "You got back into avioos from <where> <time>."; to every other administrator, "<name> got back into avioos from <where> <time>." with "OK". To a session begun by the way that recovery made, it is shown once. To a session begun by any other way of the one recovered, it is shown at every sign-in until dismissed there, with "OK" or "This wasn't me", which removes the way the recovery made and ends its sessions; and only a way that was there before the recovery may dismiss it, unless thirty days have passed, after which "OK" is offered in any session. A dismissal hides it only from the way that dismissed it, or, for another administrator, from that administrator; only "This wasn't me" acts for everyone. A55's start setting `AVIOOS_RECOVER` stays, for a store started outside a profile. |

### Signing in, and the door

| Rule | |
| --- | --- |
| OW10 | **The ways in are one door.** Signing in, the welcome, recovery, a link that has ended, avioos not set up, and approving a program are one component of the design system, `Door` (`src/shell/ui/door.tsx`): the mark, a title that takes the focus, at most two short sentences under it in `--soft`, one main control and the rest quiet under it. None shows a field it cannot use. Commands to type are shown by a `Command` component (`--mono`, selected whole, a quiet Copy that says "Copied" and selects the text where the clipboard is refused). |
| OW11 | **What each door says.**<br>- **Welcome:** "Make avioos yours"; "avioos runs on <where>. Choose your name and how you'll sign in."; "Your name" (the suggestion, `autocomplete="username"`, "You'll sign in with it."); "Create a passkey" as the main control, under it "Sign in with Touch ID or your Mac's password. Nothing to remember." on a Mac and "Sign in with your fingerprint, face or screen lock. Nothing to remember." elsewhere; "Use a password instead" quiet below. In password mode: "Password" and "Confirm password" (`new-password`), "Use at least 10 characters.", "The passwords don't match.", "Continue", and "Use a passkey instead". Where the device has no platform authenticator (`isUserVerifyingPlatformAuthenticatorAvailable()` false, or A20 refuses), the password leads and the passkey is the quiet "Use a passkey on your phone or a security key". A passkey sheet closed: "The passkey wasn't created. Try again, or use a password instead." After success, Home; the way chosen becomes this browser's first "last choice" for the sign-in.<br>- **Recovery:** "Get back into avioos"; the name as text; "Choose a new way to sign in as <name>. You'll be signed out everywhere else."; the new way first, then what still signs in (OW9).<br>- **Sign-in:** "Sign in to avioos"; "Sign in with a passkey" as the main control where the device can, and "Use your password instead" (name with `autocomplete="username webauthn"`, so the browser still offers the passkey); the browser keeps the last choice; a passkey sheet closed or finding none: "No passkey was used. Try again, or use your password instead."; "Can't sign in?" (OW8).<br>- **Link states:** signed in already: Home; the link ended or was taken while avioos is set up: the sign-in, with the Banner "This link has expired or was already used." and "Can't sign in?" open; ended while avioos is not set up: "This link has expired", "Links to set up avioos work once, for 10 minutes. To get a new one, run this in <a terminal> on <where>:" and `avioos open`. A reload never says "expired" for a link that is still waiting (OW4).<br>- **Not set up:** to a request from this machine (loopback or the socket) only: "avioos isn't set up yet", "To set it up, run this in <a terminal> on <where>:" and `avioos open`, with no fields; it turns into the sign-in when the tab comes back to the front after setup. Administrators there but none able to sign in (A38, a key replaced): "No one can sign in to avioos right now", "To get back in, run this in <a terminal> on <where>:" and `avioos recover`. To a request from elsewhere: the ordinary sign-in.<br>- **Approval**, in this order: the title, "Allow the command line?" (`login`), "Give \"<name>\" a key?" (`key create`), "Let the command line list your keys?" (`key list`), or "Remove key \"<name>\"?" (`key revoke`); the line of where (OW13) and, from elsewhere, its Banner; "Code", "It's in the terminal where you ran <the command>." (any case, the dash optional; `autocapitalize="characters"`, `autocomplete="off"`, `spellcheck="false"`), a wrong code "That code doesn't match. Check your terminal and try again."; a `Section` "This key can" with rows in words, at its foot "It can't change how anyone signs in or reveal your secrets." and "It works until <date>. You can take it back in You › Signing in."; "Allow" and a quiet "Don't Allow" ("Nothing was allowed. You can close this page."). An ended request: "This request has expired. Run <the command> again." |
| OW12 | **avioos is the name a person reads.** The tab's title, the side bar, Home's title ("<the name one signs in with up to any `@`>'s avioos"), every door, and a passkey's relying-party name (`rp.name`, shown by the system's own sheet) say avioos. A passkey of a profile other than `default` says its profile in its display name ("<name> (avioos <profile>)"), so the picker tells them apart. |

### Programs: the command line and agents

| Rule | |
| --- | --- |
| OW13 | **A program is let in by an approval in the browser, with a secret only it holds.** `avioos login` (DI8), `avioos key create --name <program> [--permissions …] [--places …]`, `avioos key list`, and `avioos key revoke <id>` (`avioos token create|list|revoke` kept as their other names, so passkey-only owners never need a password; `--password` keeps terminal password sign-in) make a request by `POST /api/v1/approvals`, answered `{ id, secret, code, until }`. Waiting approval requests are kept only in memory as digests of `id` and `secret` (a restart ends them). `id` names it in the link (`<origin>/approve#<id>`, handed over as OW5 does); `secret`, 128 bits kept as its digest, stays in the program, never in an address, an argument or a log, and only a `POST /api/v1/approvals/:id/poll` carrying it is answered the result, once. A local profile's request is made over the socket only; a request from elsewhere is counted by address under A15, and at most ten of one address and ten thousand in all wait. The request is good for ten minutes. The program polls at most every five seconds (`429 approval.slow_down` sooner); past ten thousand waiting, a new request is refused (`429 sign_in.too_many`). `code` is eight unambiguous characters (`[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]`) formatted `XXXX-XXXX`; the page accepts any case and an optional dash, counts wrong codes under A15 (`400 approval.wrong_code`), and ends the request after five wrong codes (`410 approval.ended`). The page, a shell page (SH3, never framed), says where the request came from as Atom saw it, never a name the request gave, in one line: "Asked from the command line on <where>, <time>." only for a request that came over the socket (OW1's test); for any other, "Asked from this browser's network, <time>." or "Asked from a different network, <time>.", by whether its address is the browser's; one from a loopback address not over the socket, "avioos can't tell where this request came from.". Under it, for any request not over the socket, an info Banner: "Only allow a request you started yourself, just now. avioos never asks you to allow one someone sent you." The CLI checks `code` against `^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$` before printing it, and `key create` prints the returned key only if it has A31's form (`response.invalid`, exit 1 otherwise); a name, from the program or the server, has no control or bidirectional characters (refused with `400 input.invalid` when the request is made) and at most 64 characters. It asks the person to type the code the program shows; it says what the key may do and where in words, never permission ids, and "It can't change how anyone signs in or reveal your secrets." Approving asks A27's proof. A program that runs as the machine's account can do what the account can, `avioos recover` among it, as it can read the key (A37); one that does not gets only its key. |
| OW14 | **A key has the least it needs unless more is said.** `avioos login`'s key names what DI8 says (`atom.get`, `atom.list`, no atoms) unless `--permissions` names more, each said on the page in words. A request not made over the socket is never given `flow.run`, `vault.*`, `changes.read`, `app.grant`, `atom.share` (a key that may share can give the guest a grant, A2, that outlives it) or `system.*`; asking for one off-socket is refused with `403 permission.denied` naming that permission. The words of every permission of the seed are in `src/shell/words.ts`, and a test (`src/server/shell-words.test.ts`) fails for one without them. Keys never make sessions, welcome links, recoveries, or approvals (A34). You gains a section "Signing in" that lists passkeys, the password, and the keys of the command line and agents, each removable, so that "You can take it back in You" is true. |
| OW15 | **The words of the first minute are a person's, and are tested.** Every sentence the doors, `avioos start`, `avioos open`, `avioos setup`, `avioos recover`, `avioos login` and `avioos key create` say is in `src/shell/words.ts` or `src/cli/words.ts`. A test fails if one says a failure's name, a path longer than the profile's own, "Atom" where a person reads the product's name, "Terminal" where avioos does not run on a Mac, or any of "setup code" (where a link is the way), "token" (a person reads "key"), "session", "socket", "administrator", "welcome link"; the names of commands are not words to read and are exempt. The CLI's sentences: on a Mac's first start, "avioos is running. Finish setting it up in your browser." and, at a terminal, "If the page didn't open, use this link. It works once, for 10 minutes:" and the link; on Linux, OW5's sentence and the link; on a server, "avioos is running on <its name>. Set it up here with: avioos setup"; after, "avioos is running at <origin>." (the profile named only when it is not `default`); `avioos open` while setup waits, "Opened avioos in your browser to finish setting it up." (on Linux, "To finish setting up avioos, open this link in your browser. It works once, for 10 minutes:"); `avioos recover`, "Opened avioos in your browser. Choose a new way to sign in as <name>." (on Linux, "To get back in, open this link in your browser. It works once, for 10 minutes:"; at a server's terminal, after the new password, "These can still sign in as <name>: <list>. Remove them in You › Signing in."); `avioos login` and `avioos key create`, "Opened avioos in your browser. Type this code there: <code>" (on Linux, "Open this link in your browser and type this code there: <code>"), then for `login` "The command line is signed in as <name>. It can see what you can, and change nothing." (or what `--permissions` named), for `key create` "Here is the key for \"<name>\". It's shown only once:" and the key, or "The request wasn't allowed."; on the approval page after allowing, "Done. You can go back to your terminal." |

## What it is not

| | |
| --- | --- |
| **A weaker first minute.** | The link is good once, for ten minutes, taken only on this machine, kept only as a digest, never in an argument, and asked for only by the account that already holds the key. A setup code read from a file proves no more. |
| **Passwords removed.** | A password is a choice on the same door, and stays a way to sign in (A11 to A16). |
| **Recovery from anywhere.** | `avioos recover` works on the machine only, over the profile's socket. Nobody reaches it from the network. |
| **Recovery out of reach of the account's own programs.** | A program that runs as the machine's account can recover, as it can read the key (A37). Recovery by request leaves a mark every administrator sees (OW9); one that writes the store itself leaves none. |
| **A tunnel to a server.** | A server is set up at its terminal (OW7). |
| **Approvals from elsewhere that cannot be phished.** | A person can be talked into typing a code someone else's program shows; such a key gets at most OW14's least, never sharing, and the page says to approve only what one started oneself. |
| **Accounts in the cloud.** | No sign-in to a service of ours is asked or offered. The owner of an avioos is a person on their machine. A provider (A23) is a way in an owner may add later. |

## Requests and failures (to be added to `the-api.md`, `failures.md`, and `ErrorCode` when built)

Every welcome and approval route refuses `Origin: null` before authentication (including on `OPTIONS`, `403 request.forged`, never setting `ACAO: null`), and refuses bearer tokens (`401 session.unknown`, A34; over TCP on `POST /api/v1/welcome`, `404 atom.not_found`).

| Request | Who / where | Body | Answer | Refusals |
| --- | --- | --- | --- | --- |
| `POST /api/v1/welcome` | profile Unix socket only (no key) | `{ name?: string, recover?: string \| true }` | `201`: `{ token, until, purpose: "first" \| "recover", user? }` | `404 atom.not_found` (not on socket); `401 session.unknown` (key); `403 setup.refused` (admin already can sign in for `first`, or `recover` names no active admin, or `recover: true` with 0 active admins); `400 input.invalid` (`name` > 64 chars or control/bidi, or `recover: true` when multiple active admins exist) |
| `POST /api/v1/welcome/check` | loopback + loopback `Host`, `W12` (no key) | `{ token }` | `200`: `{ waiting: true, purpose, name, until, ways: { passkey, password }, platform, profile }` or `{ waiting: false }` | `403 setup.refused` (non-loopback); `401 session.unknown` (key); `400 input.invalid` |
| `POST /api/v1/welcome/passkey/options` | loopback + loopback `Host`, `W12` (no key) | `{ token, name? }` | `200`: WebAuthn creation options (`rp.name = "avioos"`, one challenge per link, A18) | `403 setup.refused` (non-loopback); `401 sign_in.refused` (unknown/expired/taken link); `403 sign_in.way_off` (origin disallows passkeys, A20); `401 session.unknown` (key); `400 input.invalid` |
| `POST /api/v1/welcome/take` | loopback + loopback `Host`, `W12` (no key) | `{ token, name?, way: { kind: "password", password } \| { kind: "passkey", name?, response } }` | `201` (`first`) / `200` (`recover`): `{ user, guard, stays?, way_enabled? }` + session cookie | `403 setup.refused` (non-loopback); `401 sign_in.refused` (unknown/expired/taken/replayed token, before other work, uncounted); `400 password.invalid`; `400 input.invalid`; `403 sign_in.way_off` (A20); `401 session.unknown` (key) |
| `GET /api/v1/me` (addition) | guest on loopback or socket only | — | existing guest answer + `setup: "none" \| "recover" \| "ready"`, `platform`, `local: true` (omitted off-loopback) | unchanged |
| `GET /api/v1/me/recoveries` | session | — | `200`: `{ recoveries: [{ id, user, at, by, way, way_id?, way_enabled?, can_dismiss, can_revoke }] }` (`[]` for non-admins) | `401 session.unknown` (guest or key) |
| `POST /api/v1/me/recoveries/:id/dismiss` | admin session + guard (`W11`) | `{}` | `200`: `{ dismissed: true }` | `401 session.unknown`; `404 atom.not_found`; `403 permission.denied` (recovered user dismissing with recovery-made way before 30 days) |
| `POST /api/v1/me/recoveries/:id/revoke` | recovered admin session + guard (`W11`) | `{}` | `200`: `{ revoked: true, sessions_ended }` | `401 session.unknown`; `404 atom.not_found`; `403 permission.denied` (not recovered user, or signed in by the recovery-made way itself) |
| `DELETE /api/v1/me/ways/:id` (addition) | session + guard (`W11`) | `{ recovery?: true }` (omits A27 proof ONLY within 60 s of `recover` take, for that session, and only for ways in its `stays` snapshot) | `200`: `{ removed: true }` | `401 sign_in.again` (past 60 s or way not in `stays`); `400 input.invalid` (last way, A44); `404 atom.not_found`; `401 session.unknown` |
| `DELETE /api/v1/me/tokens` | session + guard (`W11`) | — (ending keys takes no A27 proof, A27, as `DELETE /api/v1/me/tokens/:id` already does) | `200`: `{ ended: number }` | `401 session.unknown`; `403 request.forged` |
| `POST /api/v1/approvals` | socket, loopback, or HTTPS origin (no key) | `{ kind: "login" \| "key" \| "key_list" \| "key_revoke", name?, permissions?, atoms?, days?, token_id? }` (`name` required for `login`/`key`; `token_id` required for `key_revoke`) | `201`: `{ id, secret, code, until }` (`code` = `XXXX-XXXX`) | `401 session.unknown` (key); `403 sign_in.way_off` (plain HTTP off-loopback); `400 input.invalid` (bad `name`, control/bidi, > 64 chars, invalid shape); `400 permission.unknown`; `403 permission.denied` (OW14 never-given permission off-socket, naming permission); `429 sign_in.too_many` (A15 / > 10 per address / > 10,000 total) |
| `GET /api/v1/approvals/:id` | session | — | `200`: `{ id, kind, name, permissions, atoms, days, source, at, until, ends, token_id? }` | `401 session.unknown` (guest or key); `404 atom.not_found` |
| `POST /api/v1/approvals/:id/allow` | session + guard (`W11`) | `{ verify, current?, code?, proof? }` (`verify` = typed code; `current`/`code`/`proof` = A27 proof) | `200`: `{ allowed: true }` | `401 session.unknown`; `404 atom.not_found`; `410 approval.ended` (expired, resolved, or 5 wrong codes); `400 approval.wrong_code` (counted under A15; 5th ends request); `401 sign_in.again` (A27); `429 sign_in.too_many`; `409 token.too_many` (A54) |
| `POST /api/v1/approvals/:id/deny` | session + guard (`W11`) | `{}` | `200`: `{ denied: true }` | `401 session.unknown`; `404 atom.not_found`; `410 approval.ended` |
| `POST /api/v1/approvals/:id/poll` | socket, loopback, or HTTPS origin (no key) | `{ secret }` | `202`: `{ status: "pending", interval: 5 }`; `200` (once): `{ status: "approved", user, token?, id?, name?, permissions?, atoms?, ends?, tokens?, ended? }` | `404 atom.not_found` (unknown id or wrong secret); `429 approval.slow_down` (`Retry-After: 5`, `{ error, wait: 5 }`); `403 approval.denied`; `410 approval.ended`; `401 session.unknown` (key); `403 sign_in.way_off` |

New failure names to add to `failures.md` and `ErrorCode` when built:
- Server (`ErrorCode`): `approval.wrong_code` (`400`), `approval.denied` (`403`), `approval.ended` (`410`), `approval.slow_down` (`429`, with `wait` and `Retry-After`).
- CLI (`src/cli/errors.ts`, exit 1): `response.invalid` (malformed or hostile token, approval id, code, or key answered by a server; OW5, OW6, OW13).

## What other rules will say (when OW1 to OW15 are built)

- `A18`: a third kind of passkey challenge (`welcome`), bound to a waiting welcome link, one per link.
- `A24` and `A27`: the 60-second post-recovery no-proof removals of ways (`DELETE /api/v1/me/ways/:id`) on the recovery list (ending keys already takes no proof under A27), and "This wasn't me" (OW9).
- `A33`: the permissions never given to a key requested off-socket (`flow.run`, `vault.*`, `changes.read`, `app.grant`, `atom.share`, `system.*`), refused with `403 permission.denied` (OW14).
- `A34`: welcome, recovery, recovery-mark, and approval requests are never taken from a key (`401 session.unknown`).
- `A38`: the setup code is said where there is no socket (outside a profile, a container) and read by `avioos setup`; the welcome link is the way on a desktop.
- `A39`: "taking it" includes taking a welcome link (OW3), its tries counted by nothing, a second take `sign_in.refused`.
- `A41` and `DI8`: the profile's Unix socket is told apart from TCP loopback by the server connection that received the request, never by address or `Host` (OW1, OW13).
- `A44`: "has a way to sign in alone (A38)"; when the way chosen during recovery is off in `settings/sign-in`, recovery turns it on, says so, and the recovery mark records it (OW9).
- `A47`: a start setting (`AVIOOS_PROFILE_NAME` / `profile_name` in `settings.json`) carrying the profile's name for OW12's non-`default` passkey display name.
- `A55`: names `avioos recover`, and what recovery removes, keeps, lists, and marks (OW9).
- `DI1`: `avioos open` takes `--json`; JSON shapes for `avioos setup`, `avioos recover`, `avioos login`, and `avioos key create|list|revoke` (`token` alias); `response.invalid` added to the CLI failure list; `avioos setup-code` stays for scripts and containers without a browser.
- `DI5` and `DI8`: `avioos start` and `avioos open` are DI5's commands; DI5's "never a token in the address" allows the welcome/approval link handed over stdin or terminal without ever passing through process arguments (OW5, OW6); `avioos setup`, `avioos recover`, `avioos login` by approval, `avioos key create|list|revoke` (`token` kept as alias).
- `W17` and a seed revision (`SU`): `system/recoveries` and `atom.recovery` hold recovery marks outside the sign-in folders, readable by administrators and never changed or removed by requests about atoms (`atom.kept`).
- `UX12`, `UX14`, and a new UX rule: Home's title (OW12), UX14's time-inside-a-sentence form ("today at 21:20", "on Friday at 23:20", "on 11 December 2026 at 23:20"), and the `Door` / `Command` components (OW10, OW11).
- `SC1`: `/welcome` and `/approve` are shell addresses.
- `SH3`: `/welcome` and `/approve` are shell pages (never framed).
- `the-api.md`, `failures.md`, and `ErrorCode`: rows for every new request and failure above.
- `open-questions.md`: "Shut out by another" answered by OW9's recovery mark, 60-second removals, and "This wasn't me".

## Where it is to be tested (when built)

- `src/server/welcome.test.ts`: OW1 to OW3, OW9 (over the socket, and the same request to TCP from 127.0.0.1 is `404`; bearer token refused; once; ten minutes; the digest in memory; no count for an unknown token, and a waiting link never held by one; the checks again in the take; `GET /api/v1/me` `setup` signal on loopback/socket only; the first administrator; recovery removing the password, the second step and the codes, turning on a disabled way under A44, keeping and listing the rest, 60-second no-proof removals scoped to the recovery session and `stays`, leaving an `atom.recovery` mark under `system/recoveries` no request removes, dismissed per-way/per-admin only by a pre-existing way until 30 days, and "This wasn't me" acting for everyone; after a passkey recovery the old password is `sign_in.refused`).
- `src/server/approvals.test.ts`: OW13, OW14 (the secret; once; 5-second poll interval / `approval.slow_down`; wrong code / 5-try termination; `deny` / `approval.denied`; the counts; the page's words of where; the least by default; `key_list` and `key_revoke`; what a request from elsewhere is never given -> `403 permission.denied`).
- `src/cli/*.test.ts`: OW5 to OW7, OW9, OW13, with a browser opener the test replaces; OW6's arguments and hostile id/code/key (`response.invalid`, exit 1); Linux `$DISPLAY`/`$WAYLAND_DISPLAY` unset fallback.
- `src/server/shell-welcome.test.ts` (Chrome, with a virtual authenticator, CDP `WebAuthn.addVirtualAuthenticator`): OW4, OW8, OW9 (recovery door, "These can still sign in", 60-second removal, recovery Banner, "OK", "This wasn't me"), OW10 to OW12, OW14 (`You › Signing in` listing and removing passkeys, password, and keys).
- `src/cli/words.test.ts`, `src/server/shell-words.test.ts`: OW15 (every sentence of the doors and CLI) and OW14 (every seed permission has plain-English words in `src/shell/words.ts`).

## Related

- [Who is asking](who-is-asking.md): sessions, passwords, passkeys, the second step, providers, the setup code and recovery (A1 to A56).
- [Installing, updating and removing avioos](the-distribution.md): profiles, their socket and key, the commands (DI3, DI8, DI12).
- [The shell for people](the-shell-for-people.md): Home, the design system (UX12).
- [The MCP server](the-mcp-server.md): what an agent's key may do (MC4, MC8).
