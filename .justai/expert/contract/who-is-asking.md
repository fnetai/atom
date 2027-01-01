---
tags:
  - atom
  - contract
  - sign-in
  - sessions
  - tokens
  - passkeys
  - openid

summary: |
  Every request to Atom is asked by one user. Atom signs users in by itself, with nothing
  else installed: by password, by passkey, by an OpenID provider, with a second step when the
  user has one, and by token for programs. Ways to sign in, sessions and tokens are atoms
  in folders no request reaches; secrets are kept as digests or sealed with a key that is
  not in the store. Rules A1 to A56; how Atom starts and whom it answers is built (A37, A40
  to A43, A45, A47, A52), what a request about atoms keeps of a user
  (A3, A5, A48 to A50), setting up and signing in with a password, sessions, and tokens for
  programs, the second step, passkeys, OpenID providers, and proof by a passkey or a provider.
  A request may also be asked by an AI agent acting for one user, with the agent's own key
  (`the-agents.md`, AG1 to AG5, AG11: built in Part 1a); an agent is never an administrator.

queries:
  # Questions
  - "Can a request be asked by an agent?"
  - "The only administrator lost its authenticator app and its recovery codes"
  - "Sign in to Atom with a passkey"
  - "Remove a passkey"
  - "I lost the device that has my passkey"
  - "Which passkey algorithms does Atom take? ES256 EdDSA RS256"
  - "Does a passkey sign-in need the second step?"
  - "Does Atom check passkey attestation?"
  - "How do I add a passkey to Atom?"
  - "What is the avioos-known cookie?"
  - "I get sign_in.too_many with the right password"
  - "Someone keeps locking my account by guessing my password"
  - "How do I turn on two-factor authentication in Atom?"
  - "I lost my authenticator app"
  - "What if the only administrator loses its second step?"
  - "How do I sign in to Atom?"
  - "Which ways to sign in does Atom support?"
  - "Does Atom need Keycloak or another identity server?"
  - "Does Atom support passkeys?"
  - "Does Atom support sign-in with Google, Microsoft or GitHub?"
  - "Does Atom support two-factor authentication?"
  - "How does a program or the Flownet CLI sign in to Atom?"
  - "How do I make a token for a program in Atom?"
  - "Can a token be limited to some atoms?"
  - "What are the places of a token?"
  - "How many tokens may a user have?"
  - "How long does a token last?"
  - "Revoke a token"
  - "Authorization: Bearer"
  - "bearer token"
  - "atom_"
  - "token.too_many"
  - "a token gets 404 for an atom its user can read"
  - "How is a password stored in Atom?"
  - "How long does a session of Atom last?"
  - "How is the first user of an Atom made?"
  - "Who is asking when nobody is signed in?"
  - "Where does Atom keep the key that seals its secrets?"
  - "Can Atom be the sign-in for the applications it serves?"
  - "Does Atom need a certificate, and can I use it on my own machine without one?"
  - "How does the Flownet CLI or a build on a CI machine publish into Atom?"
  - "Why do passkeys not work on 127.0.0.1?"
  - "How is a user switched off?"
  - "Can someone take over an account through an OpenID provider?"
  - "What happens when the key of the installation is lost?"
  - "Where is Atom told its certificate, its origin and its front server?"
  - "Can I move a store of Atom to another machine?"
  - "Where does a user keep its own atoms?"
  - "user directory userdirs atom.user.directory"
  - "Can a user hide something from the administrators?"
  - "Can people register themselves in Atom?"
  - "What can a token do that is bound to some atoms?"

  # Noun/keyword phrases
  - "sign-in"
  - "authentication"
  - "session cookie"
  - "__Host- cookie"
  - "API token"
  - "personal access token"
  - "passkey WebAuthn"
  - "OpenID Connect OIDC"
  - "TOTP second step"
  - "recovery codes"
  - "avioos-known-<port>"
  - "AVIOOS_RECOVER"
  - "administrator locked out"
  - "__Host-avioos-known"
  - "guest user"
  - "argon2id"
  - "rules A1 to A56"
  - "Which systems does Atom run on?"
  - "Change my password in Atom"
  - "End my other sessions"
  - "sign_in.again"
  - "When are ended sessions removed?"
  - "How many sessions may a user have?"
  - "atom.user.session"
  - "atom.user.token"
  - "atom.user.password atom.user.passkey atom.user.idp atom.user.totp atom.user.recovery"
  - "atom.idp"
  - "authenticated and unauthenticated groups"
  - "installation key AVIOOS_KEY"
  - "setup code"
  - "DNS rebinding"
  - "Where are sessions kept?"
  - "Is the session token stored?"
  - "session/ urn"

  # Imperative/task forms
  - "Sign in to Atom with a password"
  - "Add a passkey to a user"
  - "Add an OpenID provider to Atom"
  - "Make an API token for a program"
  - "Sign a user out everywhere"
  - "Set up the first user of Atom"
  - "Switch a user off"

  # Symptoms
  - "avioos-passkey-<port>"
  - "__Host-avioos-passkey"
  - "passkey/ urn"
  - "Why can't I remove my last passkey?"
  - "Prove who I am with a passkey instead of my password"
  - "Prove who I am with a provider instead of my password"
  - "A user who signed in with a provider cannot make a token"
  - "avioos-provider-<port>"
  - "__Host-avioos-provider"
  - "idp/ urn"
  - "provider.unreachable"
  - "sign_in.refused after coming back from the provider"
  - "SecurityError on http://127.0.0.1"
  - "signature counter does not grow"
  - "input.invalid when adding a passkey"
  - "sign_in.refused"
  - "sign_in.too_many"
  - "sign_in.step_required"
  - "sign_in.way_off"
  - "session.ended"
  - "session.unknown"
  - "token.ended"
  - "token.unknown"
  - "password.invalid"
  - "setup.refused"
  - "store.key"
  - "request.forwarded"
  - "everyone has to wait after five wrong passwords behind a proxy"
  - "a request is answered as the guest"
  - "a token stopped working"
  - "nobody can sign in after a store was loaded from a snapshot"
  - "passkeys do not work when Atom is opened from another machine"
---

# Who is asking

The rules are here first, and their tests come with the code (`how-is-a-change-made.md`).
They are written against the server, not against `Model`: a test starts Atom and asks it by
HTTP, as a browser or a program would. Built so far, and tested in `src/server/*.test.ts`:
how Atom starts and whom it answers, A37, A40, A41, A45, A47, A52 and A55; of A42 the origin and
its default, the relying party of passkeys, and where providers send a user back; A43: where Atom may listen, and that plain `http` from elsewhere takes tokens and no
session (passwords, the setup code, the second step, passkeys and providers are off there). A user made, changed or removed by a request about atoms keeps A3, A5 and A48
to A50 (`changes.ts`): its membership of `authenticated`, its directory and the grants in
its list. Setting up and signing in with a password are built (`signin/`, `store/`,
`throttle.ts`): A1, A4, A6 to A15, A17, A38, A39, A53, A44 for
passwords, and of A27 to A30 what is of passwords, sessions and tokens
(`yours/`). Tokens for programs
are built (`store/`, `asker.ts`, `yours/`): A31 to A34 and A54. The second step is
built (`steps.ts`, `signin/`, `yours/`, `store/`, `secrets.ts`): A21 but for
passkeys, A22, of A27 and A44 what is of the second step, and of A36 the sealing of an
app's secret. A16 is built (`signin/`, `yours/`).
Passkeys are built (`passkeys.ts`, `cbor.ts`, `signin/`, `yours/`): A18 to A20, and
of A15, A16, A21, A43 and A44 what is of passkeys. Providers are built (`oidc.ts`,
`signin/provider.ts`, `store/providers.ts`, `yours/providers.ts`, `yours/ways.ts`): A23 to
A26, and of A15, A16, A21, A27, A35, A36, A43, A44 and A46 what is of providers. The
settings of sign-in (A44, with the numbers of A7 and A15), a user's last way kept (A38, A44)
and proof by a passkey or a provider (A27) are built (`yours/settings.ts`, `yours/kept.ts`,
`yours/proof.ts`, `signin/proof.ts`). How to start it is in `../how-do-i-start-atom.md`.

### How it is kept

- A user's ways to sign in are in a folder named by its id under `sign-in`; its password is
  the atom `password` there, of type `atom.user.password`, holding the hash.
- A user's sessions are in a folder named by its id under `sessions`. A session is an
  `atom.user.session` whose urn is `session/<the SHA-256 of its token, in hex>`, so that it
  is found by the token without knowing whose it is; it holds when it began, was last used,
  ends at the latest, how it began, and, once ended, when and why. The token is kept
  nowhere.
- The guard of a session against forged requests (W11) is an HMAC of the session's digest
  with the key of the installation; a browser's change carries it as `X-Atom-Guard`, and
  signing in and `/api/v1/me` give it.
- A token is an `atom.user.token` whose urn is `token/<the SHA-256 of the token, in hex>`;
  the token itself is kept nowhere. An ended token goes once it has been remembered ninety
  days, or once a hundred of its user's tokens ended after it (A32, A54): when its user next
  makes one, those are removed.
- An ended session goes once it has been remembered ninety days, or once a hundred of its
  user's sessions ended after it (A8, A53): when its user next signs in, those are removed.
- A user's authenticator app is the atom `totp` in its folder under `sign-in`, of type
  `atom.user.totp`, holding its sealed secret (A36) and the last step taken (A22); one being
  added is `totp-pending` until a code of it confirms it. Its recovery codes are the atom
  `recovery`, of type `atom.user.recovery`, holding the digests of those not yet used.
- A passkey is an `atom.user.passkey` in the user's folder under `sign-in`, whose urn is
  `passkey/<the SHA-256 of the id its device gives it, in hex>` and whose name is `passkey-`
  and the first 16 hex digits of that digest; it holds the id itself (in base64url, so that
  a device is told which it has), its public key, its algorithm, its counter, its name, when
  it was made and last used. Nothing in it signs.
- A provider is an `atom.idp` under `idps`, named as the administrator named it: its label,
  its issuer, its client id, whom it lets in (`admits`), and its client secret sealed (A36)
  when it has one. A user's link to a provider is an `atom.user.idp` in the user's folder
  under `sign-in`, whose urn is `idp/<the SHA-256 of the issuer, a newline and the subject,
  in hex>` and whose name is `idp-` and the first 16 hex digits of that digest; it holds the
  provider it was made by, the issuer it was made under (a link made before links said it does not), its label, the address the provider
  vouched for then, and when it was made. A sign-in is found by the issuer and the subject, not by the provider's atom: a
  provider removed and made again with the same issuer signs its users in again.
- What a provider says of itself and the keys it publishes are kept in the process for five
  minutes; a token that no key it keeps verifies makes it ask for the keys again, once.
- The setup code, the counts of tries (A15), the sign-ins waiting for their second step
  (A21), the challenges of passkeys (A18), the sign-ins gone to a provider (A23) and the tickets of proof (A27) are kept in the process on SQLite (a new start gives a new code, begins the counts again, and forgets what was waiting); on PostgreSQL, short-lived multi-step state moves to the sealed `ephemeral` table shared across replicas (`the-cloud.md`, `CL9`), while per-address/name try counts remain per-replica.

The old Atom is not the reference for this chapter. It signed nobody in itself: it took a
token from an identity server that had to be installed beside it. What is kept from it: a
user is an `atom.user` under `users`, and a request that nobody signed is asked by the guest.

Atom signs users in by itself. A machine with Atom on it and nothing else is enough.

## What it is made of

| Thing | Is | Lives |
| --- | --- | --- |
| user | an `atom.user`, named by an e-mail address | under `users` |
| way to sign in | an atom of the type of its kind: `atom.user.password`, `atom.user.passkey`, `atom.user.idp` (the user as an OpenID provider knows them), `atom.user.totp`, `atom.user.recovery` | in the folder of the user under `sign-in` |
| session | an `atom.user.session`: when it began, when it was last used, when it ends at the latest, how the user signed in, the digest of its token | in the folder of the user under `sessions` |
| token | an `atom.user.token`, named by the first 16 hex digits of its digest: the name it was given (`label`), what it may do (permissions, and the atoms it is bound to), when it was made, last used and ends, and, once ended, when and why; the digest of the token (for an app's token, also `app`, `place`, `mode`, `exact`, `session`, and `pending_consent` while awaiting `POST /api/v1/apps/keep`, SH10, SH13) | in the folder of the user under `tokens` |
| provider | an `atom.idp`: an OpenID issuer, the client Atom is to it, who may come in by it | under `idps` |
| settings of sign-in | one atom, `settings/sign-in`: which ways are on, and the numbers (the idle time and the latest end of a session, the waits of A15); what A12 and A32 fix is not a setting | under `settings`, under `system` |
| start settings | what Atom is started with (A47): never in the store | the environment, or a file of Atom's owner |

The folders `sign-in`, `sessions`, `tokens` and `idps` lie under `system` and are made by
the seed; so are the settings and the types above. No request of the API reaches what is
in those folders (W14): a user sees and ends what is theirs through requests of their own
(A30), which answer only what A35 allows.

The seed gains, with this step: those folders and types, the settings atom, and `user/root`
as a member of `authenticated` (A3).

## Who asks

| Rule | |
| --- | --- |
| A1 | **Every request is asked by one user.** By the user of the token when the request carries `Authorization: Bearer`, and then its cookie is not read; else by the user of its session cookie; else by the guest (`user/guest`). A request under a host of the gateway is asked by the user of its token or by the guest: its cookie is not read there (GW3 in `the-gateway.md`). `/mcp` takes bearer keys only (a person's own token or an agent's key, AG5): cookies are ignored, the guest is refused, and app tokens are refused (`MC4` in `the-mcp-server.md`). AG2, AG5: a request with an agent's key is asked by the agent, for its owner: what the key, the agent and the owner allow together (`the-agents.md`). |
| A2 | **What the guest may do is data.** A grant to the guest, or to the group `unauthenticated` it is in, makes something public. Nothing else gives the guest anything. |
| A3 | **Every user but the guest is in `authenticated`.** Atom makes the membership in the transaction that makes a user by a request; the seed holds it for the users of the seed. A request cannot remove it, nor make the guest a member. A grant to `authenticated` reaches everyone who is signed in, and every user that comes in by a provider (A25). |
| A4 | **A user who is switched off, or removed, is asked by nobody.** A user is switched off by `off: true` in its doc. Switching off ends the user's sessions and tokens at once; switching back on does not bring them back. Removing a user removes its sessions, tokens, ways to sign in, drafts, and recently-opened rows with it; its directory stays and its Bin entries transfer to the administrators' Bin (A50). AG11: switching a user off stops its agents (their keys end); removing a user removes its agents and their keys, and its held calls. |
| A5 | **A user's name and whether it is off are changed only with `system.edit` on `users`.** A user cannot rename itself to another address, or switch itself back on. |

## Sessions

| Rule | |
| --- | --- |
| A6 | **A session is known by a token that is shown once.** Signing in makes a session and answers with its token. Atom keeps the SHA-256 digest of the token and finds the session by that digest; the token itself is kept nowhere. |
| A7 | **A session ends.** When the user signs out; when it was not used for the idle time (14 days unless set, A44); at its latest end whatever its use (90 days unless set, A44); when it is removed; when its user is switched off. The sessions of a user that is removed go with it (A4), and their tokens are then unknown (A8). What ends a user's sessions writes those that already lapsed as ended when they lapsed, so a longer idle time set later brings none of them back; one that lapsed and that nothing ended since is judged by the idle time as it is set now. |
| A8 | **An ended session is told from one that never was.** A request with the token of a session that ended answers `session.ended`, one with a token Atom never gave, or no longer remembers, `session.unknown`; both clear the cookie, and neither is answered as the guest. An ended session is remembered for 90 days, or until a hundred of its user's sessions ended after it (A53). |
| A9 | **The cookie is `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, and names no domain.** |
| A10 | **When Atom's origin (A42) is `https`, the cookie is `__Host-avioos-session`.** When it is `http://localhost`, the cookie is `avioos-session-<port>`, has no `Max-Age` (it ends with the browser), and Atom says when it starts that the other servers on `localhost` receive it and can set it: a browser does not keep cookies apart by port. (Why not `__Host-` there: the measurement below.) Over TLS the cookie lasts until the session's latest end. |
| A53 | **A user has at most a hundred sessions on.** Signing in past that ends the session used longest ago; and at most a hundred ended ones are kept, the one that ended longest ago going first, so that what one user keeps of its sessions stays small. |

## Passwords

| Rule | |
| --- | --- |
| A11 | **A password is kept as argon2id of its HMAC with the key of the installation.** With 64 MiB of memory and two passes (Bun's own settings). A hash made with other settings is made again at the next sign-in that succeeds. Whoever holds the store without the key cannot guess passwords from it. |
| A12 | **A password is at least 10 characters and at most 1,024 bytes.** Nothing else is asked of it; another is refused with `password.invalid`. |
| A13 | **A sign-in that fails says one thing.** A wrong password, a name that is no user's, a user without a password and a user who is switched off are all `sign_in.refused`; the password function runs once in each of these cases. |
| A14 | **At most as many password checks run at once as the machine has cores.** A try beyond that is answered `sign_in.too_many` before any work is done. |
| A15 | **Trying is limited by the name and by the address.** Tries are counted by the name as it was typed, whether or not a user has it, and by the address (an IPv6 address by its /64). A try counts when it begins. After five failures the next try waits one second, and each failure after that doubles the wait, up to fifteen minutes (unless set, A44: 0 to 100 free tries, a first wait of 1 to 3600 seconds, a longest of 1 to 86400, so that the count is always a limit): `sign_in.too_many`, with how long. A success clears the count of that name it was counted by (in a marked browser, the count of the user's marked browsers, A16), not of the address. A try that succeeds is counted when it begins and then taken back: it is no failure. A name is counted by its digest, and at most a hundred thousand names, and as many addresses, are counted at once: past that, what was tried longest ago is forgotten first. |
| A16 | **The count of a name does not hold its user out.** A browser that has signed in as a user carries a mark of that, and its tries for that name are counted apart: those of a password, of the second step and of the code that confirms an app, and of a proof (A27); the count built up elsewhere stays for every other browser. Every mark of a user counts as one, so that there are two counts of a name, not one for each mark. The mark is a cookie, `avioos-known-<port>` on this machine or `__Host-avioos-known` over TLS, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, kept by the browser for a year and given anew at every sign-in, setting up included: the user, when it was given, a value from the system's generator, and an HMAC of these and of how the user signs in now (its password and its second step) with the key of the installation. So only Atom makes one; one made for one user counts as none for another; it counts as none a year after it was given, whatever the browser keeps; and a new password (or its hash made again, A11), or a second step added or removed, makes every mark given before it count as none. It signs nobody in, and Atom keeps nothing of it. Passkey and provider sign-ins are never held by the count of a name. |
| A17 | **The address of a request is the one its connection came from.** A forwarded address is believed only when the connection came from a front server the settings name (`AVIOOS_FRONT`, accepting single IPs and IPv4/IPv6 CIDRs, `CL16`), and only from `X-Forwarded-For`, to which that server adds the address it was asked from; then it is the right-most address there that is not that server's (an IPv4 address mapped into IPv6, dotted-quad or hex, is the IPv4 address). No front server is named at the start. A request that carries `Forwarded`, `X-Forwarded-For` or `X-Real-IP` on a connection from no named front server is refused with `request.forwarded`, which says that the front server has to be named. |

## Passkeys

| Rule | |
| --- | --- |
| A18 | **A passkey signs in without a name and without a password.** Only passkeys that the device can find by itself are used, so nothing is asked that tells whether a user exists: a challenge to sign in names no passkey. A challenge is 32 bytes from the system's generator, good once and for five minutes; to sign in it is bound to the browser that asked for it by a cookie (`avioos-passkey-<port>`, or `__Host-avioos-passkey` over TLS, `HttpOnly`, `Secure`, `SameSite=Strict`), to add a passkey to the user and the session that asked for it with proof (A27), and for a welcome or recovery link (`purpose: "welcome"`, OW3) to that waiting welcome link alone, one per link. At most ten challenges of one address or user, and ten thousand in all, wait at once: past that, the one that waited longest goes. The session it makes says it began by `passkey`. A passkey is found by the id its device gives it, kept once (an id Atom keeps already is `input.invalid`; the options name the user's ids, so that its devices make no second), and the user the device names, which a passkey a device finds by itself always names, has to be the one Atom keeps it for. When a passkey is created without a name (welcome, recovery, or adding one), the server names it inside the writing transaction from the browser and system that created it (e.g. `"Chrome on Mac"`, `"Safari on a Mac or iPad"`, or `"Phone or security key"` when `authenticatorAttachment` is `"cross-platform"`, never storing the raw `User-Agent`, version, address, or profile name), picking the lowest unused bracketed number (`"Chrome on Mac (2)"`, `"Chrome on Mac (3)"`, …). An explicit name is trimmed to 1 to 100 well-formed visible code points with no control, bidirectional, line-separator, or BOM characters (`400 input.invalid`); duplicate explicit names are allowed. Existing passkeys keep the names they were given. |
| A19 | **A passkey is checked as WebAuthn says.** The origin and the relying party come from the settings, never from the request; the user is present and verified by the device; the signature, ES256, EdDSA (Ed25519) or RS256 (with a modulus of 2048 to 8192 bits and the exponent 65537), is checked against the key Atom kept; a counter that is not zero has to grow, and a counter of zero, kept and given, is taken as a device that does not count. An attestation is not asked for and not trusted: the key is the user's because the user, signed in, made it. |
| A20 | **Passkeys are offered only where Atom's origin is a name.** `https://<name>`, or `http://localhost`; never an IP address, where browsers make no passkey (the WebAuthn standard refuses one as a domain). |

A user adds a passkey with `POST /api/v1/me/ways/passkey/options` (with its password as
proof), gives what it answers to `navigator.credentials.create`, and sends the device's
answer to `POST /api/v1/me/ways/passkey`. It then signs in with
`POST /api/v1/sign-in/passkey/challenge` and the answer of `navigator.credentials.get` to
`POST /api/v1/sign-in/passkey`, with no name and no password, and no second step. A passkey
is removed with proof, by its user (`DELETE /api/v1/me/ways/:id`) or by an administrator
(`DELETE /api/v1/users/:id/ways/:way`), for one who lost the device. The requests are in
`the-api.md`.

## The second step

| Rule | |
| --- | --- |
| A21 | **A user with a second step gets no session for a password alone.** A password that holds answers `sign_in.step_required` with a handle, and a cookie that binds the handle to this browser for five minutes; the session comes after the step, and says how it began (`password+totp`, `password+recovery`). A password that holds counts as a try of the name (A15) until the step holds, which clears the count, so that a known password opens no more tries of the step. A password changed, or the user switched off, between the password and the step gives no session. A passkey or a provider sign-in is both steps at once. An authenticator app becomes a user's second step once a code of it confirms it, within ten minutes of being added. An app added takes the place of one being added before it, and once confirmed, of the app the user had and of its recovery codes. At most ten sign-ins of one user, and ten thousand in all, wait for their step at once: past that, the one that waited longest goes. |
| A22 | **A code is good once.** A code from an authenticator app is the six digits of RFC 6238 (HMAC-SHA-1, thirty seconds), taken for the step before now, now or after now, and only for a step after the last one taken; a wrong one counts under A15 with the tries of signing in as that user, and by its address; so does a wrong one that confirms an app. A user gets ten recovery codes of 80 bits each from the system's generator, shown once when its app is confirmed and again when it asks for new ones, which take the place of the old; each is good once, typed with or without its dashes, in either case. |

A user turns its second step on with `POST /api/v1/me/ways/app` (with its password as
proof), adds the secret or the `otpauth://` link it is answered to its app, and confirms it
with `POST /api/v1/me/ways/app/confirm` and a code; the answer holds its ten recovery codes,
shown that once. A user who lost its app signs in with a recovery code, and then removes the
app (`DELETE /api/v1/me/ways/:id`) or asks for new codes (`POST /api/v1/me/ways/recovery`);
an administrator removes another's app with `DELETE /api/v1/users/:id/ways/:way`. The
requests are in `the-api.md`; an only administrator who lost both is let back in from this
machine (A55).

## Providers

| Rule | |
| --- | --- |
| A23 | **An OpenID provider signs in for Atom by the authorization-code flow with PKCE.** The state and the nonce are bound to the browser that began it. The provider's token is checked against the keys the provider publishes, for its one exact issuer, for this client, at this moment within a minute; its algorithm is the key's, and `none` and HMAC are refused. Atom asks for `openid email`, with a state, a nonce and the challenge of a PKCE verifier (S256), each from the system's generator; it keeps them for ten minutes by the digest of the state, taken once, bound by a cookie to the browser that left (`avioos-provider-<port>` on this machine or `__Host-avioos-provider` over TLS, `HttpOnly`, `Secure`, `SameSite=Lax` so that it comes back with the provider's link, `Path=/`). The provider sends the browser back to Atom's origin (A42); Atom gives the code, the verifier and its client secret, when it has one, in the form (`client_secret_post`). A token is taken in RS256, ES256 or EdDSA, signed by a published key of that type whose own algorithm, when it says one, is the token's, and without a header Atom does not understand (`crit`); it has to say when it was made (`iat`), and when it says from when it holds (`nbf`), that is now within a minute too; its subject is at most 255 characters. At most ten sign-ins of one address or of one user, and ten thousand in all, wait at a provider: past that, the one that waited longest goes. A start is counted by the address as a try (A15), as its return is, and is followed only from Atom's own page or an address typed: a browser that says it comes from another site is `request.forged` (W12), so that no site signs a browser in. Atom asks a provider what it is once at a time, however many wait for it; a failure is the answer for ten seconds, and is in the log once (W5). A provider that cannot be reached within ten seconds, that sends Atom elsewhere (a redirect is not followed), that answers with a failure of its own (`5xx`, and `4xx` but from its token endpoint), what is not JSON (or, for what it says of itself, not a JSON object), or more than a mebibyte (read as it comes, and given up past that), or that does not say it is its issuer, with endpoints Atom would take as an issuer and of its issuer's scheme (where they are, the provider an administrator added is trusted to say), is `provider.unreachable`; a code it refuses is `sign_in.refused`. |
| A24 | **A user is known to a provider by issuer and subject.** A provider identity is linked to an existing user only from a session of that user (A27). When a provider vouches for an address that is an existing user's and there is no link for that issuer and subject, the answer is `sign_in.refused`, and nothing is linked or made. An address is an existing user's in any letters. A link is asked for with a session, its guard and proof; it is made when the browser comes back, only while that session is on, and an identity linked to another user is not linked again. A link is removed with proof, as a passkey is (except during the 60 seconds after taking a recovery welcome link for links in that recovery's `stays` list, OW9). |
| A25 | **Who may come in by a provider is said by the provider's atom.** Nobody new (the start); or anyone the provider vouches for; or only addresses of named domains. An address counts only when the provider's token says it is verified (`email_verified` is `true`). A user who comes in new is named by the address, trimmed and in lower case, and linked to the identity in the same transaction; a domain is named whole, and one that only ends as it does is another. Whoever comes in new is a user in `authenticated` and holds what that group holds (A3), and has a directory to write in (A48): letting anyone in gives that to anyone, and nothing yet limits how much a user writes. |
| A26 | **A provider's issuer is one exact value.** Never a pattern that stands for many tenants: an `https` address of at most 255 characters, without a query, a fragment, a user or a password, and without `{` or `}`; plain `http` only on this machine (`127.0.0.1`, `localhost`, `[::1]`), for a provider that runs beside Atom. A provider that does not say an address is verified, such as GitHub's, can let in users it has linked (A24) and nobody new by address. |

## Changing how one signs in

| Rule | |
| --- | --- |
| A27 | **What changes how a user signs in carries proof in the same request.** But for the token opening an atom in an app makes, which gives no more than the session, names one atom and ends with the session (SH10 in `the-shell-and-its-apps.md`). So do letting a version be run by Atom (F2 in `the-flows-atom-runs.md`), writing, removing, or revealing a vault secret or version (VT3, VT14 in `the-vault.md`), and updating avioos from the shell (`POST /api/v1/system/update`, DI10 in `the-distribution.md`), and changing Search by meaning to a typed or outside address (`POST /api/v1/system/meaning` with `action: "enable_typed"`, SM11 in `the-meaning-and-relations.md`), each asked as this rule asks and saying so itself. Setting a password, adding, renaming, or removing a way or a second step, making a token, linking a provider, and an administrator's changes to the providers and to the settings of sign-in carry what signs the user in: its current password, and a code of its second step when it has one; a session alone is not enough, because on this machine other servers receive the cookie (A10). Ending a session or a token (including `DELETE /api/v1/me/tokens`, OW9) takes none, and during the 60 seconds after taking a recovery welcome link, that recovery session may remove ways in its `stays` list without further proof (OW9). Without it: `sign_in.again`. A wrong proof counts under A15 with the tries of signing in as the one who asks, and by its address. For a user with a second step, the proof is what signs it in: the password and a code of the step (`code`), which is taken as A22 says. The proof can also be given just before, by what else signs the user in, as a ticket (`proof` in the body, in place of `current` and `code`): a passkey of its own answering a challenge bound to the user and the session (`POST /api/v1/me/proof/passkey/options`, then `POST /api/v1/me/proof/passkey`, answered `{ proof, until }`, `until` the time it is good to), or a provider it is linked to (`POST /api/v1/me/proof/provider/:id`, answered `{ location }`), which is asked to sign the person in anew (`prompt=login`, `max_age=0`) and has to say it did so after the browser left (`auth_time`, within a minute), for the user's own identity, while the session that asked is on; the browser comes back to Atom's origin with the ticket in the part of the address that stays in the browser (`#atom-proof=`). A ticket is both steps at once (A21), good once, for five minutes, for the user and the session it was given to; at most ten of one user, and ten thousand in all, wait: past that, the one that waited longest goes. A challenge to prove names the user's own passkeys. A challenge to prove does nothing else: it neither signs in nor adds a passkey, and a challenge to add one does not prove. To add a passkey, the proof goes with the request for its options, and binds the challenge its device answers (A18). AG4, AG5, AG11: so do making an agent, widening it, making its key and starting it again (`the-agents.md`). The permission an administrator needs (W4) is asked before the proof and again within the write. |
| A28 | **A new password ends the user's other sessions.** Tokens stay, so that a program does not stop because a person changed a password; passkeys stay too; the answer lists the tokens made, and the passkeys added, since the password before. A sign-in whose password changed while it was checked gets no session, and writes nothing back. What is asked with a session or a token is written only while that session or token stands: asked again within the write, else `session.ended` or `token.ended` (a provider's link answers `sign_in.refused`, A24), and nothing is written. A draft is asked just before its write (FL15), the Bin before each of the steps it is emptied in, and a flow before it runs (F13): a run once begun goes on, and is kept where it waits (RN3). An administrator who sets their own password keeps the session they asked with. |
| A29 | **One request ends every session and every token of the user.** It answers how many of each it ended. |

## Seeing what is yours

| Rule | |
| --- | --- |
| A30 | **A user can see and end what is theirs.** Their sessions (this one marked), their tokens with their names, ends and last use, their ways to sign in; any one of them, or all sessions but this one. `GET /api/v1/me/ways` marks the way this session began with (`this: true`; it does not say where a passkey is kept, and one without the mark may be on this device too) — told to that session's own user alone, never on another user's view — reports per-way `active` and `removable` and top-level `can_add_passkey` / `can_set_password` (reflecting `settings/sign-in`, `A20`, and dead links), and returns each passkey's `used` (last used to sign in or to confirm it's you). When a session or a token was last used is written at most once a minute (never by `GET /api/v1/watch`, by `GET /mcp` SSE, or by read-only `GET` requests carrying `X-Atom-Passive: 1`, LV2, MC4; live app tokens on `/mcp` are refused before writing `used`). Using a session, a token or an agent key never undoes its end. Ending the session one asks with clears its cookie; ending one that already ended ends none; a session that is not one's own is not there (`404`). An administrator who ends their own sessions as another's keeps the one they asked with, as all but this one does. A token is shown as its name, what it may do, when it was made, last used and ends; never as the token. |

## Tokens

| Rule | |
| --- | --- |
| A31 | **A token can be told from other text.** It is `atom_`, 32 bytes from the system's generator, and a check of those; one whose check fails is `token.unknown` before anything is looked up. It is shown once, and kept as its SHA-256 digest. AG5: an agent's key is a token of its owner that names its agent, told and kept the same way. |
| A32 | **A token ends.** At the time given when it is made, in whole days: ninety unless said, a year at most; when it is removed; when its user is switched off. An ended token answers `token.ended`, one never given or no longer remembered `token.unknown`. An ended token is remembered for 90 days, or until a hundred of its user's tokens ended after it (A54); the tokens of a user that is removed go with it (A4), and are then unknown. What ends a user's tokens writes one already past its end as ended then. AG5, AG11: an agent's key also ends no later than its agent's `until`, and ends for good when its agent is stopped or removed. |
| A33 | **A token is its user with less.** It names the permissions it may use and, when it names atoms, may use them only on those atoms and on what lies below them — or on those exact atoms alone, never their descendants (nor creating/copying children under them or watching children), when `exact: true` (`SH10`): every atom a request asks a permission on (both places of a move, the parent of a new atom) lies there. When a token names atoms (`scope.atoms !== null`), its places are the maximal readable atoms among them (for `exact: true`, each readable atom stays its own place because it opens nothing below it), ordered by `(sort_key, name, id)` (H14, breaking ties by id), and list doors derive pagination from those places alone without reading roots (`W7`, `MC5`, `MC6`, `FL11`). A place needs `atom.get` to be named, and `atom.list` before anything below it is shown. So a place it may list and not read is not in the list of its places, unlike an atom in any other list. It needs no browser, and is asked no second step when it is used. A permission is named as the kernel asks it: on a system atom `atom.*` is `system.*` (P18), so a token that is to touch system atoms names those. In a list or a subtree, what the token may not list is not there, nor what lies below it, and what it may list and not read is its id, its name and its type (W7). A token is made with the permissions it names and the atoms its user may read; one that names a permission that does not exist is `permission.unknown`, an atom its user may not read `atom.not_found`. A permission that is not about atoms is asked the same: a token opens an address of the gateway only when it names `address.open`, a public one too, which the guest opens without (GW7 in `the-gateway.md`); and it lets a version run, or writes an address that runs a flow or a trigger, only when it names `flow.run` and its user is a member of the administrators (F1, F2 in `the-flows-atom-runs.md`, TR4 in `the-triggers.md`); and it reads the record of changes only when it names `changes.read`, names no atoms, and its user is a member of the administrators (C8 in `the-record-of-changes.md`). A message to a run that waits, and asking what it is at, is asked the same (`the-runs-that-wait.md`, RN7, RN15): of a run begun at an address, a token has to name `address.open` and reach the address — or, for an active administrator's own token (never an agent, AG3), name `flow.run` and reach the address (matching AC3); of one begun by a trigger, it has to be an active administrator's own token naming `flow.run` and reaching the trigger. Personal tokens and agents limited to places naming `atom.get` may search within those live places with `path` and `names` clipped to the highest readable place (`SC8`, `SR14`); app frame tokens (`SH10`, `SH18`) remain refused. A token watches `GET /api/v1/watch` only when it names both `atom.get` and `atom.list` and names no atoms (LV2). Activity read routes follow the same rules (`the-activity.md`): `GET /api/v1/activity/runs*` and `/triggers*` take an unbound token naming `atom.get` and `atom.list` (enforcing `P18` `system.*` on `system: true` atoms, AC1, AC2, AC4); `POST /api/v1/runs/<id>/cancel` takes an active administrator's token naming `flow.run` reaching `run.source` (AC3); and `GET /api/v1/activity/processes` takes an unbound token of an active administrator naming `system.get` (AC5). Vault routes follow the same unbound administrator token model (`the-vault.md`, VT3, VT5): `GET /api/v1/vault` (and `runs.secrets` in G12) takes an unbound admin token naming `vault.read`, `PUT`/`DELETE /api/v1/vault*` takes an unbound admin token naming `vault.write`, and `PUT .../runs` with `secrets` takes an unbound admin token naming both `flow.run` and `vault.write` (revealing a secret version, `POST /api/v1/vault/:name/versions/:n/reveal`, is session-only and never granted to any token, A34, VT14). Similarly, `GET /api/v1/system/update` (`the-distribution.md`, DI9) takes an unbound token of an active administrator naming `system.get`. A key requested off-socket through browser approval (`POST /api/v1/approvals`, OW14) is never given `flow.run`, `vault.*`, `changes.read`, `app.grant`, `atom.share`, or `system.*` (`403 permission.denied`). On `/mcp` (`the-mcp-server.md`, MC4, MC5, MC8), only personal bearer tokens are accepted, honoring declared permissions, `P18` `system.*`, and `scope.atoms` (with `atom_search` supporting unbound and place-scoped `atom.get` tokens/agents per `SR14`, and `MC8` hiding `vault` / `settings/sign-in` and banning privileged operations). AG2, AG5: a key may be an agent's: it is asked as the permissions and atoms the key and the agent both name, of the owner as the owner is now, and never as a member of the administrators (AG3). |
| A34 | **A token does not change how anyone signs in.** It makes no token, changes no way, and does not end sessions or tokens: those requests need a session, and a token is answered `session.unknown` there. The ask routes (`GET /api/v1/me/asks`, `GET /api/v1/me/asks/<id>`, `POST /api/v1/runs/<id>/answer`, AS5 and AS7 in `the-asks.md`), revealing a vault secret version (`POST /api/v1/vault/:name/versions/:n/reveal`, VT14 in `the-vault.md` — not even an administrator's token naming `vault.read`), and updating avioos (`POST /api/v1/system/update`, DI10 in `the-distribution.md`), as well as welcome, recovery, recovery-mark, and approval routes (`the-owner.md`, OW1 to OW3, OW9, OW13, OW14) are session-only or keyless the same way (a bearer token answers `401 session.unknown`; and `watch: { asks: true }` and `watch: { activity: true }` on `GET /api/v1/watch` are session-only, closing `4400` for a token, AS10, AC6). That holds of the requests about atoms too: a token does not switch a user off or on, rename it, or remove it, and does not change or remove `settings/sign-in`; what else it may change of a user it changes. What is in the folders of signing in, one's own or another's, is seen with a session only, but for what `GET /api/v1/me` says of the token that asks (W15), and for what a token that reads the record of changes can count: the changes of those folders are left out of what it is answered, and the numbers they took are seen to be missing, so how many writes were made there, when, and between which other changes can be told, and nothing else of them (C8 in `the-record-of-changes.md`). AG4, AG11: requests about agents and their keys are session-only too: an agent's key, like any token, makes, changes and stops no agent and no key. Bin routes (`/api/v1/me/bin*`, `/api/v1/bin*`, `/api/v1/bin/:id/undo`) are session-only the same way: neither personal tokens, app tokens, nor agent keys may list, undo, restore, delete for good, or empty the Bin. |
| A54 | **A user has at most a hundred tokens on.** Making one past that is refused (`409 token.too_many`): a program's token is not ended to make room for another. At most a hundred ended ones are kept, the one that ended longest ago going first. An app's tokens are counted apart in two separate pools of at most a hundred each — `mode: "read"` walking tokens and edit/legacy tokens — plus at most 8 unused built-in spare frames (`the-shell-and-its-apps.md`, SH9, SH10). AG5: an agent's keys are counted apart, at most 8 on for each agent, and 8 ended kept. |

## Secrets and the key

| Rule | |
| --- | --- |
| A35 | **Nothing secret leaves.** What is in `sign-in`, `sessions`, `tokens` and `idps` is never answered as it is, and no list or subtree shows it: a session is shown as when and how, a token as its name, what it may do, when it was made, last used and ends, a way as that it is there (recovery codes as how many are left, a passkey with its name and when it was last used, a provider's link with the provider's label and the address it vouched for), a provider without its secret, saying only whether it has one. No secret, and no name that was typed into a sign-in that failed, is in a log or a failure, but for the handle of a second step that `sign_in.step_required` gives the browser that holds its cookie (A21), which is not logged. A snapshot of all atoms (ST8) leaves out what is in those four folders, plus `vault` and `runs` (VT1, VT5, VT10 in `the-vault.md`). AG1: so do `agents` and `held` (W14). |
| A36 | **What only has to be compared is a digest; what has to be read back is sealed.** A password, a token, a recovery code: a hash or a digest. The secret of an authenticator app and a provider's client secret: AES-256-GCM with a key made of the key of the installation for sealing alone, bound to the atom and the field it is for, so that a sealed value copied to another atom does not open there; a client secret is bound to its provider's issuer too, and a provider given a new issuer is given its secret with it (or `""` for none), so that a secret is never sent to an issuer it was not given for. Vault secret versions are sealed the same way with AES-256-GCM under a vault-specific key (`HMAC-SHA-256(key, "atom vault\n")`) bound to `atom:vault:v1\0<secretId>\0<version>` (`the-vault.md`, VT2). |
| A37 | **The key of the installation is not in the store.** 32 bytes from the system's generator. From `AVIOOS_KEY` (64 hex digits, refused — along with credential-bearing `AVIOOS_STORE`, `AVIOOS_S3_SECRET_ACCESS_KEY`, and `AVIOOS_RUNNER_SECRET` — when `AVIOOS_KEY_IN_ENVIRONMENT=no`, DI12, CL16), which Atom takes out of its environment once read; or from the macOS login keychain when `AVIOOS_KEY_FILE` is `keychain:<profile>` (DI3, handed to `/usr/bin/security -i` on stdin, never as an argument); or from the file named by `AVIOOS_KEY_FILE` (for a local profile on Linux or a dev macOS build, `$XDG_CONFIG_HOME/avioos/keys/<profile>.key`, DI3), or by default `<name of the store file>-<the first 16 hex digits of the SHA-256 of its folder>.key` in `$XDG_CONFIG_HOME/atom` (`~/.config/atom` when unset), which only its owner can read (or, when running non-root with mounted container secrets, UID 0 `0440` matching the service GID/supplementary groups, following volume symlinks; world-readable files remain refused, `CL16`). A store in memory has a key in memory only. Everything Atom starts is given its environment by Atom, never the one Atom has: the process of a flow gets none of it (F5 in `the-flows-atom-runs.md`). What was in the environment Atom was started with is still shown by the system to a process of the same account, a flow's among them, after Atom took it out of its own: a key given so is read by code an administrator let run, as the file of the key is. |

## Setting up

| Rule | |
| --- | --- |
| A38 | **While no administrator has a way to sign in, there is a setup code.** A way to sign in, here, is one that signs in alone: a password, a passkey, a provider link; recovery codes and authenticator apps are second steps. 128 bits from the system's generator, written to `<store>.setup` (for a store in memory, printed only), which only its owner can read, and printed only when Atom's output is a terminal. It is good for an hour and once; a new start gives a new one. A store just made, one loaded from a snapshot, and one whose key was replaced (A45) while its administrators had only passwords are such stores. On a desktop with a profile socket, the first-run welcome link (`the-owner.md`, OW1 to OW5) is the primary path; `avioos setup` reads `<store>.setup` on a server or in a container (OW7). At a start that gives no code, the file of one a start before gave, not taken, is removed. |
| A39 | **The setup code is taken only on this machine.** From a request whose direct TCP/Unix peer address and resolved client address are both loopback (`CL16` — never trusting `X-Forwarded-For: 127.0.0.1` from `AVIOOS_FRONT`) with a loopback name in its `Host`; its tries count under A15 (taking a welcome link, `POST /api/v1/welcome/take`, OW3, is checked the same way on loopback, with unknown-token tries uncounted and a second take `sign_in.refused`). Taking it makes the first user, in the administrators and in `authenticated`, or gives an administrator a password again; it is one transaction, a second one fails with `setup.refused`, and the file is removed (ending every waiting `first` welcome link too, OW2). |
| A55 | **An administrator who lost its way in is let back in from this machine.** For a profile with a socket, `avioos recover` (`the-owner.md`, OW9) recovers an administrator over the socket, removing its password (or replacing it) and second step, turning on the chosen way if `settings/sign-in` had it off (A44), listing every way that stays with 60-second removals, and writing an `atom.recovery` mark under `system/recoveries` every administrator sees. For a store started outside a profile, the start setting `AVIOOS_RECOVER`, said in the environment for one start and never kept, names an administrator and how it signs in now: `<name>:<the first 16 hex digits of a digest of its password and its second step>`. Said by the name alone (a name that has a colon in it is taken whole when it is a user's), Atom does not start and says the whole value to start with (`settings.invalid`), as it does for a key replaced (A45); a name alone that names no administrator does not start it either. Said whole, it gives a setup code for that administrator alone, as A38 gives one, though administrators can sign in. Taking it (A39) sets that administrator's password, removes its second step with its recovery codes (and an app being added), and ends its sessions, as a new password does (A28); its tokens and passkeys stay, and the answer lists them as `stays` (its tokens that are on, and its passkeys), for it to look at; nothing of another user changes. Until its code is taken, each start with the value gives a new code; once it is taken, the value left behind, one said for how the administrator signed in before, or one with a stamp that names no administrator (as one left behind for an administrator removed since), gives nothing and stops nothing: Atom says so and starts. Who can start Atom owns its store and its key: that is the proof asked here, as the systems that run on a machine of their own ask it. |
| A56 | **Atom runs on Linux, and on macOS 26 (Tahoe) or later on Apple silicon.** Elsewhere — an Intel Mac, an older macOS, or another operating system — Atom started from its code or as one program (SH21) does not start: before it reads its settings or opens its store it says `system.unsupported` and why (`"avioos runs on Macs with Apple silicon."` on Intel Macs; `"avioos needs macOS 26 or later."` on macOS below 26, i.e. Darwin below 25), and stops. The macOS 26 floor is set for FSKit: Atom will expose its tree as a real mounted file system so agents and ordinary tools (`ls`, `cat`, `grep`, `git`) work on atoms as files; macOS 15.4's FSKit mounts only block devices, whereas macOS 26 added `FSGenericURLResource` and `FSPathURLResource` to mount a virtual resource (`avioos://<profile>`) with no disk behind it (File Provider's cloud-sync/local-copy semantics and third-party macFUSE/FUSE-T do not fit). Keeping one baseline avoids splitting mount support by OS version (Linux will use FUSE with shared platform-neutral logic). Every Apple silicon Mac can run macOS 26, which also ships SQLite 3.51+ (well above the 3.43 FTS5 floor enforced separately by `store.unsupported`, SC13), layered `.icon` icons, and a modern WebKit. |

## On this machine, and from elsewhere

| Rule | |
| --- | --- |
| A40 | **Atom speaks TLS when it is given a certificate.** With a certificate and its key in the settings, Atom serves `https`. Atom cannot make a certificate for itself with what Bun brings. |
| A41 | **Without a certificate Atom answers this machine only.** It listens on `127.0.0.1` and `::1`, on port 4280 unless the settings say another; on a system without IPv6, which has no `::1`, on `127.0.0.1` alone. A port that is taken on either address, by another Atom too, stops it from starting. When `AVIOOS_SOCKET` (`socket`) is set, Atom also listens on that Unix socket (0600, inside an owner-only folder, DI8), sharing the same handler and answering requests there as coming from this machine (identified by the server connection itself, never by IP address or `Host`, OW1, OW13, and never trusting `X-Forwarded-For`). Wherever it listens, it answers only requests whose `Host` is `localhost`, `127.0.0.1` or `[::1]` with its port, or a name the settings give (with the sole exception of exact `GET`/`HEAD` `/health/live` and `/health/ready` probes outside gateway hosts, `CL14`): a page elsewhere that points its own name at this machine gets nothing (`421 request.misdirected`). A name that is none of these and that the settings let the gateway answer (GW2) is the gateway's: a request under it is answered by what an atom says is served there (GW3 in `the-gateway.md`), and by nothing of the API. `/mcp` is served on Atom's own names and `AVIOOS_SOCKET` the same way, never under a host of the gateway (`MC2`, `GW3`). |
| A42 | **Atom's own origin comes from the settings.** The origin, the relying party of passkeys and the address providers send a user back to are set, never read from `Host` or `Origin`. On this machine the default is `http://localhost:<port>` (`https` with a certificate); elsewhere there is none, and Atom does not start without one. |
| A43 | **Plain `http` from elsewhere signs nobody in.** When Atom's origin is plain `http` and a request comes from another machine (the settings say plain `http`, or a front server speaks `http` to its clients), only tokens are taken there; passwords, the setup code, passkeys, providers, a session's cookie, and `POST /api/v1/vault/:name/versions/:n/reveal` (VT14, checked before `askerOf`) are off (`sign_in.way_off`), because a password would cross the network as it is, and so would a session's cookie, and with it the proof of A27, and no browser keeps a `Secure` cookie there. Requests arriving over the profile's local Unix socket (`AVIOOS_SOCKET`, DI8) count as coming from this machine (never honoring forwarded headers). Atom does not start on another address without a certificate unless a front server is named or this is said. |
| A44 | **The ways that are on are data.** `settings/sign-in` says which ways can be used. A way that is off answers `sign_in.way_off`. Passwords, passkeys and the second step are on at the start; providers are off until the settings turn them on. An administrator sees the settings and changes them with `GET` and `PUT /api/v1/sign-in/settings` (with proof, A27), and in no other way (W17). A change is refused (`input.invalid`) that would leave the administrator who makes it no way of their own to sign in alone: their password with passwords on, a passkey of theirs with passkeys on where passkeys are offered (A20), or a link of theirs to a provider there is with providers on. A user does not take away its own last such way either: remove its last passkey, password (OW14), or link (an administrator acting on itself as on another, too), nor, as an administrator, remove the provider of its last link or give that provider another issuer, which makes the link no one's (A24). When the way chosen during `avioos recover` is off in `settings/sign-in`, recovery turns that way back on, says so, and records it in the `atom.recovery` mark (OW9). What takes away nothing it signs in with (an app, which is a second step; a provider it has no link to; a provider's new label) is never refused for this. A link counts as a way only while its provider has the issuer it was made under (one made before links said their issuer, while its provider is there). Each of these refusals, and that of a change of the settings, comes before the proof is taken, so that it takes no code (A22). Other users are not asked about: turning passwords off is for an installation whose users have another way. Registering oneself is not in this step (see below). The second step that is off is not added nor confirmed; one a user has is still asked, and a step waiting when passwords are turned off is not taken, so that turning it off lets nobody in with a password alone. |
| A45 | **A store knows its key.** The server keeps in the store a fingerprint of the key of the installation (an HMAC of a fixed text). A store that has none yet, as one made before this step, gets it at the first start of the server, with the key found then; Atom makes a key only for a store without a fingerprint that holds no ways to sign in and no sealed secrets, and for a replacement said as below. Another store without a fingerprint and without a key found is one whose key does not match. A store whose key cannot be found, or does not match, stops Atom from starting, with `store.key`, unless the start settings say for that one start and that store that the key was replaced on purpose, by the first 16 hex digits of the store's fingerprint (`none` for a store without one), which the refusal shows: then the key found, or one made when none is found, is the key; the passwords, the secrets of authenticator apps with their recovery codes, the client secrets of providers, and every vault secret version (`vault.version`, VT2 in `the-vault.md`) in that store count as gone (removed on startup, so revealing one afterward answers `404 atom.not_found`, while any surviving version whose ciphertext cannot be opened answers `410 vault.gone`, VT15), and the store gets the new fingerprint. When the key found matches, or is found for a store that has no fingerprint, nothing is replaced, whatever is said; so a replacement left behind after it was done replaces nothing. One said for another store, or left behind when the key is lost again, names a fingerprint the store does not have, replaces nothing, and stops Atom. The kernel opened alone, without the server, does not read the key. |
| A46 | **Every other failure of a sign-in is `sign_in.refused`.** A challenge that is wrong or old, a provider's answer whose state, nonce, issuer, audience, time or algorithm is not what A23 asks, an address of a domain that is not let in, and a setup code that is wrong. |
| A47 | **What decides how Atom is reached is a start setting.** The certificate and its key, the file or keychain entry of the key of the installation, `key_in_environment` (`AVIOOS_KEY_IN_ENVIRONMENT`, DI12), a replaced key, where Atom listens, its Unix socket (`AVIOOS_SOCKET`, DI8), its profile name (`AVIOOS_PROFILE_NAME` / `profile_name`, OW12), its daily log folder (`AVIOOS_LOGS`, DI5), whether the update check is on (`AVIOOS_UPDATES`, DI9), the names it answers in `Host`, plain `http` from elsewhere, the front server, the origin and the other origins that may read answers (W13), where the registry keeps its archives and what they are held to (G18, G19, G21), the names the gateway may answer and how much it keeps unpacked (GW2, GW12), and how many processes of flows Atom keeps and how long a run may take (`AVIOOS_FLOWS`, `AVIOOS_FLOW_SECONDS`: F6, F10, F14 in `the-flows-atom-runs.md`), and how many runs that wait it keeps and for how many days (`AVIOOS_RUNS`, `AVIOOS_RUN_DAYS`: RN13, RN14, RN19 in `the-runs-that-wait.md`), plus the Cloud settings in `the-cloud.md` (`CL16`), and the Search by meaning settings (`AVIOOS_MEANING_PROTOCOL`, `AVIOOS_MEANING_URL`, `AVIOOS_MEANING_MODEL`, `AVIOOS_MEANING_API_KEY_FILE`, `AVIOOS_MEANING_ALLOW_REMOTE_HTTPS`, `AVIOOS_MEANING_RAM_MB`: `SM11` in `the-meaning-and-relations.md`), are read when Atom starts, from its `AVIOOS_` environment or a file of its owner or UID 0 (`AVIOOS_SETTINGS`, DI2, CL16), never from the store, and no request changes them. An old `ATOM_` start-setting name in the environment stops Atom (`settings.invalid`, DI2). A file that others than its owner can write, or that names what is not a setting, is refused. A replaced key is said for one start and one store (A45), and is not kept; nor is the administrator let back in (A55), who is named for one start and not kept either. Where these rules say "the settings" of these things, they mean the start settings. Nothing of the folder Atom starts in sets it: no `.env` is read (SH21). What Bun itself reads of the environment acts on Atom too (`BUN_BE_BUN` makes the built program `bun`, `BUN_OPTIONS` adds to how it starts; `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` and `NODE_TLS_REJECT_UNAUTHORIZED` change how it asks other servers, its providers among them): the environment Atom is started with is to be its own. |
| A48 | **Making a user makes its directory.** When a user other than the guest is made (by a request, by a provider, at setup), Atom makes in the same transaction an `atom.user.directory` named by the user's id, without a urn, under `user.directories` (urn `userdirs`), with a grant list in which the user and the administrators are owners. It is where a user keeps what is its own. A user is made in `users` by a create and in no other way: a request does not make an `atom.user` elsewhere, move one, or make or unmake one by a change of type (`atom.kept`), so every user is welcomed so. |
| A49 | **A user's directory stays where it was made.** The type `atom.user.directory` is Atom's: no request makes an atom of it, anywhere, or changes an atom's type to it or from it, the administrators' neither (Atom makes a directory with its user, A48), so that an atom of it is always a user's directory (in a store kept since; one made before may hold one elsewhere); one is put away by a rename or a move. A request of anyone but the administrators does not move, rename or remove a user's directory, change its urn, remove its grant list, or change, move or remove the user's own grant in that list (so that one the user shared it with, or the user, does not shut them out of it), and is refused with `atom.kept`; what is in it, other grants among it, is the user's to arrange. While a directory is put away (renamed or moved from its place, or named for a user who was removed, A50), every grant in its list, to a user or a group, is the administrators' alone to make, change or remove. A directory under `user.directories` is named for a user only where its grant list holds that user's own grant, as `role/owner`, by a rename or a move alike, the administrators' too; one put away is put back for its own user, and none is named for a user who does not own it (`atom.kept`). That is asked when it is named: the administrators may still change the grants of one in its place (A51), and one whose list makes another user its owner too may be renamed for them. The administrators may, so that the directory of a removed user can be put away. The directory of `user/root`, which the seed makes, keeps the urn the seed gives it (`userdir/root`). |
| A50 | **What a removed user had stays with the administrators.** Removing a user removes its grant in the list of its directory, clears its `draft` and `opened` rows, and transfers its Bin entries to the administrators' Bin (`owner_id = NULL`, preserving `was_owner`); the directory and what is in it stay, governed by that list, which still names the administrators (W21). A user made later with the same address is another user, with another directory. |
| A51 | **Atom keeps nothing from its administrators.** What any user has, in its directory or elsewhere, the administrators may read, change and remove, but for what W17 and W21 keep for everyone; only what A35 keeps is out of their reach. |
| A52 | **A store no server has started gets the seed.** When the server starts on a store that has no fingerprint (A45), no `seed_revision` (SU2), no user other than `root` and the guest, and nothing sealed (A36), it loads the seed (`seed/system.yaml`, as it was when Atom was built or, run from its code, started, SH21) and records its `revision` in one transaction before Atom looks for the key. A store that already has a fingerprint, or a store without one that holds another user or anything sealed, is never given the seed whole again: once the key matches, it is brought forward to the seed's revision as `the-seed-upgrades.md` says (SU2 to SU7). A store without a fingerprint whose `seed_revision` is above this Atom's seed is left as it is. The kernel opened alone does not load or upgrade the seed. |

### What a browser does on this machine

Measured with `bench/cookies-on-loopback.ts` on macOS on 2026-12-08; the answers are in
`bench/cookies-on-loopback.answers.jsonl`.

| Browser | Host | A safe place (`isSecureContext`) | `Secure` cookie | `__Host-` cookie |
| --- | --- | --- | --- | --- |
| Chrome 158 | `localhost`, `127.0.0.1` | yes | kept | kept |
| Firefox 156 | `localhost`, `127.0.0.1` | yes | kept | kept |
| Safari 27.2 | `localhost`, `127.0.0.1` | yes | kept | not kept |

So the cookie is `Secure` everywhere, and carries the `__Host-` prefix only over TLS (A9,
A10). Passkeys were not measured: the WebAuthn standard refuses an IP address as the
domain of a passkey, and Chrome answers `SecurityError` on `http://127.0.0.1` (A20). Atom
on this machine is opened as `http://localhost:<port>`.

### Providers that are known

Google's issuer is one value and says when an address is verified, so it can let in users
by domain (A25). GitHub's sign-in gives no address, and Microsoft's common
sign-in stands for many tenants under one pattern: with these, Atom lets in users it has
linked (A24), and nobody new by address; a Microsoft tenant of one's own has an issuer of
one value.

## For programs

A program signs in with a token (A31 to A34): the Flownet CLI publishing from a person's
machine, a build on a CI machine. It holds the address of Atom and one token, and nothing
else: no client, no exchange, no browser. Before it does anything it can ask who it is
(`GET /api/v1/me`, W15).

## Not in this step

| | Why not now |
| --- | --- |
| Signing in by a link or a code sent by e-mail | Atom cannot send mail yet. A flow could be the sender: Atom runs flows now (`the-flows-atom-runs.md`), but only for a request to an address; what is missing is Atom running one of its own accord, with a secret for the mail server handed to it (neither is there: "What is not here" in that document). |
| Signing a person in from the command line without copying a token (the device flow) | One more way under A44, with no step of its own yet. The Flownet CLI publishes with a token that is copied from where it was made (`contract/the-registry.md`). |
| Atom as the OpenID provider of the applications it serves | Applications served by Atom on its own origin use Atom's session, and so are trusted like Atom itself. What the gateway serves is given less than that: it is on a host of its own, another origin, and is not sent the session (`the-gateway.md`). Signing in on such a host with Atom comes with the interface (step 7), the first to need it. |
| Registering oneself | Users are named by an e-mail address, and Atom cannot send mail yet to see that an address is the registering person's. Without that, anyone could take another's address, who could then never come in by a provider (A24). It comes with mail, which is not there yet (the row above). Until then an administrator makes users. |
| SAML, LDAP | A provider that speaks OpenID covers them (most identity servers do). |
| A record of who signed in when | Not decided. The record of changes (`the-record-of-changes.md`) is not it: what lies in the folders of signing in is left out when it is read (C8), and it forgets (C6). Sign-ins are in the log of the process, without the names typed. |

## What changes on main with this step

- ST8 says all atoms can be written as a snapshot; with this step, all but what is in the
  four folders of A35. That is a rule on main promising less, said here first.
- The seed gains the folders, types and settings of this chapter, `user/root` in
  `authenticated`, and a grant list of its own for the directory of `user/root`, which the
  seed has already (A48). Done: `sign-in`, `sessions`, `tokens`, `idps` and `settings`
  under `system`, the types of the ways, of sessions, of tokens and of providers, and
  `settings/sign-in` with the numbers of this chapter.
- ST2 says what a store keeps about itself: with this step also the fingerprint of the key
  of the installation (A45). Done: the kernel keeps it.
- "The files beside the store" says that the store file alone can be moved and opens where
  it is put. With this step the server opens a moved store only with its key: given as
  `AVIOOS_KEY`, or as the key file moved with it to the name of its new folder (A37). The
  kernel opened alone still opens it.
- `contract/model.ts` and `failures.md` gain the names of this chapter and of the API, all
  of them here: `session.ended`, `session.unknown`, `token.ended`, `token.unknown`, `token.too_many`,
  `sign_in.refused`, `sign_in.too_many`, `sign_in.step_required`, `sign_in.again`,
  `sign_in.way_off`, `password.invalid`, `setup.refused`, `store.key`, `request.forwarded`, `provider.unreachable`,
  `permission.denied`, `request.forged`, `request.too_large`, and, for how Atom starts and
  what it answers before anything else, `settings.invalid`, `request.misdirected`,
  `path.unknown`, `method.unknown` and `server.failed`. Done for `store.key`, those five,
  `permission.denied`, `request.too_large`, `session.ended`, `session.unknown`,
  `token.ended`, `token.unknown`, `token.too_many`, `sign_in.refused`, `sign_in.again`, `sign_in.step_required`, `sign_in.too_many`,
  `sign_in.way_off`, `password.invalid`, `setup.refused`, `request.forged`,
  `request.forwarded` and `provider.unreachable`.

## Where it is tested

- `src/server/places.test.ts` and `src/server/agent-door.test.ts`: `A33` maximal readable places (doc-free, `(sort_key, name, id)` order, `exact: true` clipping), `atom.get` vs `atom.list` on list doors, and empty `200` when a limited key has no readable place.

## Related

- `permissions.md`: what a user may do, once Atom knows who is asking
- `the-api.md`: the requests, and how a failure is answered
- `the-store-and-its-upgrades.md`: who can read a store (ST14)
