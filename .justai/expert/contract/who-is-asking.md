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
  user has one, and by token for programs. Ways to sign in, sessions and tokens are atoms;
  secrets are kept as digests or sealed with a key that is not in the store. Rules A1 to
  A21, designed and not built yet.

queries:
  # Questions
  - "How do I sign in to Atom?"
  - "Which ways to sign in does Atom support?"
  - "Does Atom need Keycloak or another identity server?"
  - "Does Atom support passkeys?"
  - "Does Atom support sign-in with Google, GitHub or Microsoft?"
  - "Does Atom support two-factor authentication?"
  - "How does a program or the Flownet CLI sign in to Atom?"
  - "How is a password stored in Atom?"
  - "How long does a session of Atom last?"
  - "How is the first user of an Atom made?"
  - "Who is asking when nobody is signed in?"
  - "Where does Atom keep the key that seals its secrets?"
  - "Can Atom be the sign-in for the applications it serves?"
  - "Does Atom need a certificate, and can I use it on my own machine without one?"
  - "How does the Flownet CLI or a build on a CI machine publish into Atom?"

  # Noun/keyword phrases
  - "sign-in"
  - "authentication"
  - "session cookie"
  - "API token"
  - "personal access token"
  - "passkey WebAuthn"
  - "OpenID Connect OIDC"
  - "TOTP second step"
  - "recovery codes"
  - "guest user"
  - "argon2id"
  - "CSRF"
  - "rules A1 to A21"
  - "atom.user.session"
  - "atom.user.token"
  - "atom.user.password atom.user.passkey atom.user.idp atom.user.totp"
  - "atom.idp"
  - "authenticated and unauthenticated groups"
  - "installation key"
  - "setup code"

  # Imperative/task forms
  - "Sign in to Atom with a password"
  - "Add a passkey to a user"
  - "Add an OpenID provider to Atom"
  - "Make an API token for a program"
  - "Sign a user out everywhere"
  - "Set up the first user of Atom"

  # Symptoms
  - "sign_in.refused"
  - "sign_in.too_many"
  - "sign_in.step_required"
  - "sign_in.way_off"
  - "session.ended"
  - "a request is answered as the guest"
  - "a token stopped working"
  - "token.ended"
  - "token.unknown"
  - "nobody can sign in after a store was loaded from a snapshot"
  - "passkeys do not work when Atom is opened from another machine"
---

# Who is asking

Designed, not built: the rules are here first, and their tests come with the code
(`how-is-a-change-made.md`). The old Atom is not the reference for this chapter. It signed
nobody in itself: it took a token from an identity server that had to be installed beside
it, and made a user of whoever came with one. What is kept from it: a user is an
`atom.user` under `users`, named by an e-mail address, and a request that nobody signed is
asked by the guest.

Atom signs users in by itself. A machine with Atom on it and nothing else is enough.

## What it is made of

| Thing | Is | Lives |
| --- | --- | --- |
| user | an `atom.user` | under `users` |
| way to sign in | an atom of the type of its kind: `atom.user.password`, `atom.user.passkey`, `atom.user.idp` (the user as an OpenID provider knows them; the seed has this type already), `atom.user.totp`, `atom.user.recovery` | under `sign-in/<id of the user>` |
| session | an `atom.user.session`: when it began, when it was last used, when it ends at the latest, how the user signed in | under `sessions/<id of the user>` |
| token | an `atom.user.token`: a name, what it may do, when it ends | under `tokens/<id of the user>` |
| provider | an `atom.idp`: an OpenID issuer, the client Atom is to it, who may come in by it | under `idps` |
| settings | one atom with the urn `sign-in`: which ways are on, how long a session lasts, who may register | under `system` |

All of it is atoms, so it is managed like everything else, and a permission decides who may
(a user manages their own ways, sessions and tokens; `system.*` on the folders manages
everyone's). What is in `sign-in`, `sessions` and `tokens` is shown only in a form made for
showing (A17).

## The rules

| Rule | |
| --- | --- |
| A1 | **Every request is asked by one user.** By the user of its session or of its token; by the guest (`user/guest`) when it carries neither. What the guest may do is data, like for any user: a grant to the guest, or to the group `unauthenticated` it is in, makes something public. |
| A2 | **A session is known by a token that is shown once.** Signing in makes a session and answers with its token. Atom keeps a digest of the token, never the token, and compares in constant time. |
| A3 | **A session ends.** When the user signs out; when it was not used for the idle time (14 days unless set); at its latest end whatever its use (90 days unless set); when the user or someone who may removes it. One that has ended is refused with `session.ended`, and the request is not answered as the guest. |
| A4 | **In a browser the token is a cookie nobody else can read or send.** `HttpOnly`, `Secure`, `SameSite=Lax`, for this host only. Where Atom is reached over TLS its name carries the `__Host-` prefix; on this machine over plain `http` it does not, because not every browser keeps a cookie of that name there. A request with a cookie that changes something has to come from Atom's own origin and carry the token Atom gave that session against forged requests. |
| A5 | **A password is kept as an argon2id hash.** It is at least 10 characters and at most 1,024 bytes; nothing else is asked of it. A hash made with weaker settings than today's is made again at the next sign-in. |
| A6 | **A sign-in that fails says one thing.** A wrong password, a user that does not exist, a user without a password and a user who is switched off are all `sign_in.refused`, and take the same time: the work of checking a password is done also when there is none to check. |
| A7 | **Trying is limited.** After five failures for one user or from one address, the next try has to wait, twice as long each time, up to fifteen minutes: `sign_in.too_many`, with how long. A success does not clear what the address did to other users. The address is the one the request came from; a server in front of Atom is believed about another address only when the settings name it, and none is named at the start. |
| A8 | **A passkey signs in without a password.** Registering and signing in follow WebAuthn: a challenge that is good once and for five minutes, the origin and the host checked, the user verified by the device, the signature checked against the key Atom kept, the counter never going back. |
| A9 | **A second step, when the user has one.** A user with a second step (a code from an authenticator app, or a passkey) gets no session for a password alone: `sign_in.step_required`, and a session after the step. A recovery code is a second step that is good once. |
| A10 | **An OpenID provider signs in for Atom.** By the authorization-code flow with PKCE, state and nonce; the token of the provider is checked against the provider's published keys, for this issuer, this client, this moment. A user is known by issuer and subject, never by an e-mail address alone. |
| A11 | **Who may come in by a provider is said by the provider's atom.** Nobody who is not a user already; or anyone the provider vouches for, as a new user; or only addresses of named domains. A new user holds what the guest holds, until someone grants more. |
| A12 | **A token is a user with less.** A token for programs belongs to a user, is shown once, is kept as a digest, ends (a year at most unless set), and can do what its user can and no more: within the permissions it names, and within the atoms it names when it names any. It is sent as `Authorization: Bearer`, needs no cookie and no browser, and is asked no second step when it is used: that is asked when it is made (A13). It can be told from other text: it begins with `atom_` and ends with a check of itself, so that a mistyped one is refused before anything is looked up. One that is over answers `token.ended`, one that never was `token.unknown`. |
| A13 | **What changes how a user signs in asks again.** Setting a password, adding or removing a way, a second step or a token needs a sign-in no older than ten minutes, with the second step when the user has one. A new password ends the user's other sessions; tokens stay, so that a program does not stop because a person changed a password. |
| A14 | **The first user is made by whoever started Atom.** While no user has a way to sign in (a new store, or one loaded from a snapshot, which carries no secrets), Atom prints a setup code where it was started. Whoever brings the code makes the first user, who is put in the administrators, or gives an administrator a way to sign in again. The code is good once and for an hour, is held in memory only, and a new start gives a new one. |
| A15 | **The ways that are on are data.** The atom `sign-in` says which ways can be used and whether someone can register themselves. A way that is off answers `sign_in.way_off`. Passwords and passkeys are on at the start; registering oneself is off. |
| A16 | **Secrets are digests, or sealed.** What only has to be compared (a password, a token, a recovery code) is kept as a hash or a digest. What has to be read back (the secret of an authenticator app, the secret of a client at a provider) is sealed with the key of the installation, which is not in the store. |
| A17 | **Nothing secret leaves.** What is below `sign-in`, `sessions` and `tokens` is never sent as it is: a session is shown as when and how, a token as its name and its end, a way as that it is there. No secret is in a log, a failure, or a snapshot. |
| A18 | **A user can see and end what is theirs.** Their sessions (this one marked), their tokens with when each was last used, their ways to sign in; and end any of them, or all sessions but this one. |
| A19 | **A user who is switched off is asked by nobody.** Switching a user off ends their sessions and makes their tokens answer `session.ended`, at once. |
| A20 | **A user that is made is in `authenticated`.** Every user but the guest is a member of that group from the moment it is made, so a grant to `authenticated` reaches everyone who is signed in. It is a membership like any other: data, and `can` answers from it. |
| A21 | **Atom speaks TLS when it is given a certificate, and without one answers this machine only.** With a certificate and its key in the settings, Atom serves `https`. Without one it listens on the loopback address alone, where a browser treats `http://localhost` as safe enough for a passkey; reaching it from another machine then needs a server in front that speaks TLS, or the settings saying that plain `http` from elsewhere is meant. |

## On one's own machine

Atom at home is `http://localhost`, with no certificate. That is the first picture to get
right, and three rules meet in it: the cookie (A4), passkeys (A8), and TLS (A21).

- On this machine, by `http://localhost` or `http://127.0.0.1`: a browser counts it as a
  safe place, so a passkey works, and a `Secure` cookie is kept. Measured with
  `bench/cookies-on-loopback.ts` on macOS on 2026-12-08:

  | Browser | Safe place, passkeys there | `Secure` cookie | `__Host-` cookie |
  | --- | --- | --- | --- |
  | Chrome 158 | yes | kept | kept |
  | Firefox 156 | yes | kept | kept |
  | Safari 27.2 | yes | kept | not kept |

  So the cookie is `Secure` everywhere, and carries the `__Host-` prefix only over TLS (A4).
- From another machine on the same network, by `http://192.168...`: no browser gives a
  passkey there, and a password would cross the network as it is. So Atom does not listen
  there unless it is told to (A21).
- Atom cannot make a certificate for itself with what Bun brings; it serves one that it is
  given. For a home network that is a certificate from a server in front, or one a person
  made.

## For programs

A program signs in with a token (A12): the Flownet CLI publishing from a person's machine,
a build on a CI machine. It holds the address of Atom and one token, and nothing else: no
client, no exchange, no browser. Before it does anything it can ask who it is
(`GET /api/v1/me`, W15): the user, the name of the token, its end, the permissions and the
atoms it is bound to. So it can stop with a sentence a person understands instead of
failing half way.

## The key of the installation

One key, 32 bytes from the system's generator. Atom reads it from `ATOM_KEY`, or from a
file beside the store that it makes the first time and that only its owner can read
(ST14). It seals what A16 names. It is not in the store, not in a snapshot, and not in a
copy of the store: whoever holds the store file without the key reads no secret that could
be used elsewhere. Losing the key loses those secrets and nothing else: authenticator apps
are set up again, the secret of a client is entered again.

## What it is built with

Only what Bun brings: `Bun.password` (argon2id), `crypto.subtle` (the signatures of
passkeys and of providers' tokens), `Bun.CSRF` (the token against forged requests),
`Bun.CookieMap` (cookies), `node:crypto` (digests, sealing, constant-time comparison,
random values), `fetch` (a provider's published keys). No package is added.

## Not in this step

| | Why not now |
| --- | --- |
| Signing in by a link or a code sent by e-mail | Atom cannot send mail yet. It comes when a flow can be the sender (step 5). |
| Signing a person in from the command line without copying a token (the device flow: the tool shows a short code, the person confirms it in the browser) | One more way under A15, when the registry is there to publish into (step 4). |
| Atom as the OpenID provider of the applications it serves | Applications served by Atom on its own host use Atom's session, and so are trusted like Atom itself: one of them can do with the session whatever the person can. Giving an application less than that, and signing in elsewhere with Atom, are for the gateway (step 5). |
| SAML, LDAP | A provider that speaks OpenID covers them (most identity servers do). Asked for, they are further kinds of `atom.idp`. |
| A record of who signed in when | With the record of changes (see [Open](open-questions.md)). Until then, sign-ins are in the log of the process. |

## Related

- `permissions.md`: what a user may do, once Atom knows who is asking
- `the-api.md`: the requests, and how a failure is answered
- `the-store-and-its-upgrades.md`: who can read a store (ST14)
