---
tags:
  - atom
  - contract
  - gateway
  - addresses
  - hosting
  - flownet

summary: |
  The gateway is how what is published in Atom is opened in a browser. An address is an atom:
  a host under `gateway`, and under it one atom for each part of a path, so the place of an
  atom is its address. What an address serves is said in its doc: the files of a version of
  the registry, read out of its archive, or a redirect. A host is another origin than Atom's
  own, never sent Atom's cookie; an address opens to who may get its atom, and serves no more
  than who last wrote it may get. Rules GW1 to GW16, the first part of step 5: designed, not
  built. Running a flow at an address and triggers are the parts after it, not designed here.

queries:
  # Questions
  - "How does a published flow open at an address?"
  - "How do I serve the page of a flow from Atom?"
  - "What is an address in Atom?"
  - "Where does Atom keep what a host serves?"
  - "Can Atom serve a site under my own domain?"
  - "Is a page served by Atom sent Atom's cookie?"
  - "Can a served page read the API of Atom?"
  - "Who may open an address?"
  - "How do I make an address private?"
  - "Who may make a host?"
  - "Does an address follow the newest version by itself?"
  - "How do I pin an address to one version?"
  - "Why does my address answer 404?"
  - "Does Atom unpack an archive to serve it?"
  - "Can Atom proxy an address to another server?"
  - "Does the gateway run flows?"
  - "Is the gateway built?"
  - "What is step 5 of Atom made of?"
  - "What happened to atom.gateway.path?"

  # Noun/keyword phrases
  - "gateway"
  - "address"
  - "gateway.host gateway.address"
  - "serves files"
  - "serves redirect"
  - "ATOM_GATEWAY_HOSTS"
  - "hello.localhost:4280"
  - "single page application fallback index.html"
  - "address.unknown address.refused"
  - "role/public"
  - "static hosting"
  - "custom domain wildcard subdomain"

  # Imperative/task forms
  - "Serve the app of a published version at an address"
  - "Redirect an address to another"
  - "Find out what an address serves"

  # Symptoms
  - "421 request.misdirected for my host"
  - "404 address.unknown"
  - "my page asks for a file of the version before"
---

# The gateway

The registry keeps what Flownet builds (`the-registry.md`). The gateway opens it: a request
that comes under a name which is not Atom's own is answered by what an atom says is served
there.

```text
gateway                         the root, one in a store
  hello.localhost               a host: gateway.host, named by the name a request comes under
    (serves the files of @acme/hello, ^1.0.0, folder package/dist/app/esm)
    docs                        an address: gateway.address, named by one part of a path
      (serves the files of @acme/hello-docs)
    old                         (serves a redirect to /docs/)
```

`http://hello.localhost:4280/` opens the page of the newest `1.x` of `@acme/hello`,
`/docs/guide.html` a file of another entry, `/old` goes to `/docs/`.

Step 5 has three parts. This document is the first: hosts, addresses, the files of a version
and redirects. It is what "a published flow opens at an address" needs: the page of a flow
(`dist/app/esm/` of its build) is files, with nothing to install. The second part runs a flow
at an address, the third fires one by a trigger; what is decided of them so far is at the
[end](#the-parts-of-step-5-after-this-one).

## What one does

Someone who published `@acme/hello` (`the-registry.md`), with a token of a user who may write
under `gateway`:

```sh
# a host, by a request about atoms; the id of `gateway` is found by its urn
curl -X POST "$ATOM/api/v1/atoms" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"parent_id":"<id of gateway>","doc":{"name":"hello.localhost","type":"gateway.host",
       "serves":{"files":{"of":"@acme/hello","version":"^1.0.0","folder":"package/dist/app/esm"}}}}'

# and it is open
curl -H 'Host: hello.localhost:4280' http://127.0.0.1:4280/
```

A browser on the same machine opens `http://hello.localhost:4280/` itself. The next
`fnet deploy` of a `1.x` is what the address serves from then on; nothing is sent to the
gateway for it.

## The rules

### Hosts and addresses

| Rule | |
| --- | --- |
| GW1 | **An address is an atom, and its place is its path.** The root `gateway` (urn `gateway`, type `gateway`, one in the store) holds hosts, atoms of the type `gateway.host`, each named by the name requests come under. A host holds addresses, atoms of the type `gateway.address`, each named by one part of a path, and an address holds more of them. `https://docs.example.com/guide/start` is asked of the host `docs.example.com`, then of its child `guide`, then of that one's child `start`. They are made, changed, moved and removed by the requests about atoms and by nothing else: the gateway has no request that writes. Moving or renaming one changes the address it is; removing one removes what is below it, as of any atom. |
| GW2 | **A host is a name the start settings let the gateway answer.** `ATOM_GATEWAY_HOSTS` (`gateway_hosts` in the file) is a list of names, and of patterns `*.<name>`, which stand for every name that is one label more than `<name>`. When it is not said and Atom answers this machine only (A41, without a certificate), it is `*.localhost`; anywhere else it is empty, and the gateway answers nothing. A name of Atom's own (A41) is never the gateway's: said in the list by itself it is `settings.invalid`, and under a pattern it stays Atom's. A host's atom is named as `Host` carries the name, without a port: labels of `a` to `z`, `0` to `9` and `-`, none beginning or ending with `-`, each of 1 to 63 bytes, at least two of them, 253 bytes at most, and no address of a machine (`127.0.0.1`). A request about atoms that makes a host, or renames or moves an atom into one, under another name, or under one the settings do not let, is `400 address.refused` with `field: "name"`. A host the settings let no more, after a start with others, answers nothing until they do. |
| GW3 | **A request is the gateway's by its `Host`, and then nothing of the API is there.** A request whose `Host` is one of Atom's own names is the API's, as before, and no address is served there. One whose `Host`, its port left off and in lower case, is the name of a host there is and the settings let, is the gateway's. Any other is `421 request.misdirected`, as it was (A41): a name without a host's atom, too. On a host, `/api/v1/…` and `/health` are paths as any other, asked of the addresses; no request signs in there, no cookie is read and none is set. The address a request comes from is found as for the API (A17). |
| GW4 | **The deepest address that serves is asked.** The path is cut at each `/`; a part is read after its percent-encoding is taken off once, as UTF-8. From the host down, each part names a child (GW5) for as long as there is one, at most 32 parts deep. The deepest atom on that way whose doc says `serves` (GW6) is the one that serves, the host itself when no address below it does, and what is left of the path after it is what is asked of it. An atom on the way that says no `serves` serves nothing and hides nothing: what is above it is asked. Where none serves, the answer is `404 address.unknown`. |
| GW5 | **A part of a path is a name, byte for byte.** An address is named by one part: 1 to 255 bytes (R13) of text in the form NFC, not `.` or `..`, and without `/`, `\`, a control character or a character a reader passes over (`Default_Ignorable_Code_Point`, as G18 says of a path). A request's part is the child of that name and no other: `Guide` is not `guide`, and a part that is no such name (one that holds `/` once it is read, or is not UTF-8) names no child, so the way ends above it. A request about atoms that gives an address another name is `400 address.refused` with `field: "name"`. |
| GW6 | **What an address serves is one thing, said in its doc.** `serves` is an object with one key and no more: `files` (GW10) or `redirect` (GW13), each as its rule says. A request about atoms that writes a host or an address whose `serves` is anything else is `400 address.refused`, with the `field` that is wrong (`serves`, `serves.files.version`); this is asked with what the types ask (T12), of the whole doc the atom then has (T8). What reaches the store another way (the kernel, a snapshot, T15) and says a `serves` Atom cannot read serves nothing, as if it said none. |

### Who

| Rule | |
| --- | --- |
| GW7 | **An address opens to who may get its atom.** A request on a host is asked by the user of its token (`Authorization: Bearer`), else by the guest; a token that ended or is unknown is answered so (`401`, W10), and one bound to atoms reaches only those (A33). The one who asks has to hold `atom.get` on the atom that serves. Without it the answer is `404 address.unknown`, the same as where nothing serves, and found at the same cost: what is above is not asked in its place. The seed gives `gateway` a grant list in which the administrators are owners and `unauthenticated` and `authenticated` hold `role/public`, which holds `atom.get` and nothing else: so every address is public until it, or one above it, is given a list of its own (P4), and nobody but the administrators lists what is there. |
| GW8 | **Who may write an address is who may write its atom.** A host asks `atom.create` on `gateway`, an address on the atom it is made in, each changed with `atom.edit`, as any atom; the seed gives all of it to the administrators alone. A host is given to others by a grant list on it, which is data. Only one who is signed in, or a token, writes a `serves`: the guest does not, whatever it is granted (`403 permission.denied`). |
| GW9 | **An address serves no more than who last wrote it may get.** What `serves.files` names is an entry of the registry (G1). A request that writes it is asked `atom.get` on that entry (G11): an entry that is not there and one the writer may not get are the same `400 address.refused` with `field: "serves.files.of"`. And at every request the gateway asks it again of the user the atom says changed it last (R10), as that user is then: where that user is no more, is off, or may no more get the entry, the address serves nothing (`404 address.unknown`). So who may read an entry decides where its files are shown, and taking that back closes what was opened with it; a visitor needs nothing on the entry. Who changes an address, in any part, is the one who answers for it from then on. |

### Files

| Rule | |
| --- | --- |
| GW10 | **Files are a folder of a version.** `serves: { files: { of, version?, folder?, index?, fallback? } }` and nothing else in it. `of` is a name (`@scope/name`, G1). `version` is a version (G3) or a range (G14), `*` when it is not said: a version is served taken back or not; a range gives the highest that satisfies it and is neither taken back nor withdrawn, found again at each request, so that publishing is all a new version takes to be served. `folder` is a path in the archive, as G18 says a path is, without a `/` at its ends (`package/dist/app/esm`), the archive's root when it is not said; `index` (`index.html` when not said) and `fallback` (none when not said) are paths below `folder`. What is left of the request's path (GW4), each part read as GW5 says and the whole a path as G18 says one is, is looked for below `folder`: a file there is answered; a folder there (the folder itself when nothing is left) answers its `index` when the path ends with `/`, and when it does not, `308` to the same path with `/` and the same query, so that what a page names beside itself is found; anything else answers `fallback` when one is said and is a file, as a page that reads the path itself needs. Where none of these gives a file, where no version satisfies, and where the version has no archive or is withdrawn, the answer is `404 address.unknown`. The methods are `GET` and `HEAD`; another is `405 method.unknown`. The query is not read. |
| GW11 | **A file is answered as what its name says it is.** The type is from the end of the file's name, by a list of Atom's own, the same on every system (`.html`, `.css`, `.js` and `.mjs`, `.json`, `.map`, `.svg`, `.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.ico`, `.woff2`, `.woff`, `.ttf`, `.txt`, `.xml`, `.wasm`, `.pdf`, `.webmanifest`, `.mp4`, `.webm`, `.mp3`; text as UTF-8), and a name that ends in none of them is `application/octet-stream` with `Content-Disposition: attachment`. Every answer says `X-Content-Type-Options: nosniff` and never `Set-Cookie`. A file has `Content-Length`, `Accept-Ranges: bytes`, an `ETag` that is another when the address was changed, when another version or archive is served, and for another file, and `Cache-Control: no-cache` (`private, no-cache` to a token): it may be kept, and is asked again each time. `If-None-Match` with that `ETag` is `304` without a body, after who may is asked. `Range` with one range of bytes is `206` with that part, one that begins past the end `416 range.unsatisfiable`, and several ranges are answered with the whole. Nothing is compressed on the way. A failure on a host is answered as the API answers one (W5, W22): its name, as JSON, kept by nothing. |
| GW12 | **A file is read out of the archive where it lies; no name in an archive becomes a name on Atom's disk.** The first request for a file of an archive unpacks its gzip once, into one file beside the archives (G21), read by the reader that judged it when it was sent (G18), with where each file lies in it and how long it is. A file is then answered from its place in that one file. It is made under a name of its own and given its name when it is whole, once though many ask at once; it is derived: it goes with its archive (G21), one whose archive is gone is removed when Atom starts, and one that is missing is made again. Making it asks the room G21 asks (`ATOM_FILES_FREE`): without it the answer is `507 files.no_space`, and logged. What is asked is found in the list of the archive's own paths, so a file is the one named exactly, on a system that takes two spellings for one name too, and a link has no way in, as an archive holds none. A store in memory keeps it in memory. |
| GW13 | **A redirect names where to go.** `serves: { redirect: { to, status?, rest? } }` and nothing else in it. `to` is at most 2,048 bytes without control characters: an address that begins with `https://` or `http://`, or a path on the same host that begins with one `/` and not two. `status` is 301, 302, 307 or 308, 302 when not said. With `rest: true` what is left of the request's path, and its query, are added to `to`, which then says no query and no `#` of its own. The answer is that status with `Location`, without a body, to any method, and `Cache-Control: no-cache`. Where it goes is the choice of who wrote the address, and nothing of the request but what is left of its path and its query is in it. |

### Asking and keeping

| Rule | |
| --- | --- |
| GW14 | **An address can be asked what it serves.** `GET /api/v1/gateway/served?at=<host and path>`, of the API, asked as any request of it (a session too): it answers what a `GET` there would be answered by, for the one who asks. `{ address: { id }, serves: "files", entry, version, file, type }` or `{ address: { id }, serves: "redirect", to, status }`; or, where an address is there and gives nothing, `{ address: { id }, serves, nothing }` with `nothing` one of `writer` (GW9), `version`, `archive` (no archive, or withdrawn), `file`. `entry`, `version` and `file` are said only to who may get the entry (G11), and `nothing` only to who holds `atom.edit` on the address; anyone else who may get the address is answered `{ address: { id }, serves }`. Where no address serves, or the one that does may not be got, `404 address.unknown`; an `at` that is no host and path is `input.invalid`. It changes nothing, and makes nothing unpacked. |
| GW15 | **What a gateway request is asked, in order.** The `Host` (`421`, GW3) and where it comes from (`400 request.forwarded`, A17); who asks (`401`, GW7); the address that serves, and whether it may be got (`404`, GW4, GW7); the method (`405`, GW10), so that a method tells nothing of an address that may not be got; then what it serves now (`404`, GW9, GW10; `507`, GW12); and last whether it changed (`304`) and which part (`206`, `416`, GW11). A redirect is answered where a file would be looked for. |
| GW16 | **The gateway's own atoms are kept.** `gateway` is one of the atoms of the seed that stay (W17): not moved, renamed or removed, and its grant list stays as the registry's does. Its types, `gateway`, `gateway.host` and `gateway.address`, are Atom's own (T11): a host lies under `gateway` and holds addresses, an address lies under a host or an address and holds addresses (T6), and `serves` is an object where it is said (T4). Hosts and addresses are no system atoms, so they are asked as `atom.*` (P18). |

## What a served page can and cannot do

A page that Atom serves is code of whoever published it, run by the browser of whoever opens
it. What keeps it from Atom, and one host from another, is the browser's rule of origins, so
the rules above are made to stand on it:

- **A host is never Atom's own origin** (GW2, GW3), so no page Atom serves is sent Atom's
  cookie, and none can read an answer of the API: another origin reads one only when the
  start settings name it, and then with a token and never the cookie (W13). Being a host of
  the gateway names nothing there.
- **One host is one origin, and so one trust.** Two addresses on a host can read each
  other's pages and what those keep in the browser. Publishers who should not reach each
  other get a host each; a grant list on a host says who writes there (GW8).
- **Hosts beside Atom's own name share a domain with it.** A page at `shop.example.com` can
  set a cookie for all of `example.com`, which the browser then sends to an Atom at
  `atom.example.com`. Atom's own cookie cannot be replaced so over TLS (`__Host-`, A10), but
  an installation that serves what others publish is better given hosts under another
  domain than its own. Names under `localhost` cannot set a cookie for `localhost` in a
  browser that keeps the public suffix rules; this is tried when the part is built.
- **A served page is public where its address is** (GW7). Signing a visitor in on a host,
  so that a page there is opened by some and not by others in a browser, is not here: a
  token opens a private address, a browser has none.

## The failures it adds

They go into `failures.md` with the part that builds them.

| Name | When | Status |
| --- | --- | --- |
| `address.unknown` | a request on a host where no address serves, where the one that would may not be got, or where what it serves gives nothing now (GW4, GW7, GW9, GW10); `served` asked of such a place (GW14) | 404 |
| `address.refused` | a request about atoms that writes a host or an address with a name or a `serves` that is not one, or with files of an entry the writer may not get (GW2, GW5, GW6, GW9); answered with `field` | 400 |
| `range.unsatisfiable` | a part of a file asked for that begins past its end (GW11) | 416 |

And of the names there are: `request.misdirected` (GW3), `request.forwarded` (GW15),
`method.unknown` (GW10), `permission.denied` (GW8), `files.no_space` (GW12),
`settings.invalid` (GW2), `input.invalid` (GW14), and the `401`s of a token (GW7).

## What other rules gain

In their own chapters, with the part that builds this one:

- A41, A47: the names Atom answers gain those of the gateway, which a start setting bounds
  (`ATOM_GATEWAY_HOSTS`) and atoms say (GW2).
- W1, W22: an answer on a host is a file, a redirect or a failure, with GW11's headers; the
  API's own answers stay JSON that nothing keeps.
- W2: the checks of GW2, GW5, GW6 and GW9 on a host or an address come with the types'.
- W17, W18: `gateway` stays, with its grant list; the urn `gateway` is Atom's.
- T11: the gateway's types have urns of `type/`; the seed's type without one
  (`atom.gateway.path`) goes.
- G20, G21: what G20 left to the gateway is GW12; what is unpacked goes with its archive.
- A2: `role/public` holds `atom.get`; granted to `unauthenticated`, it is what makes an
  address, or an entry, public.

## What the seed has for it

- A root `gateway` (urn `gateway`, type `gateway`, one in the store by T7, no system atom),
  with a grant list: the administrators as owners, `unauthenticated` and `authenticated`
  with `role/public`.
- `role/public`, which the seed has without a permission, holds `atom.get`.
- The types `gateway`, `gateway.host` and `gateway.address` (GW16).
- The old layout goes: the application `atom-gateway`, its folder `paths` and the type
  `atom.gateway.path`, which were in the seed only because it was taken from the old Atom.

A store that a server started before the seed had these has no `gateway`: every name but
Atom's own is `421` there, as it is today, until the seed is loaded into it again
(`open-questions.md`, a newer seed).

## The parts of step 5 after this one

Not designed here. What is decided, because this part is shaped by it:

| Part | Decided so far |
| --- | --- |
| Running a flow at an address | A third thing an address serves (`serves: { flow }`, GW6): a request there runs a flow of a version and is answered with what it returns. Code that Atom runs is Atom: a worker is no wall, and neither is a process of the same user. So who may make an address run code is asked a permission of its own, which the seed gives to the administrators alone, and GW9 is asked of it too. What Atom runs has to be one file with nothing to install: the library of a build today imports packages by name, so this is asked of the Flownet side first (an entry of a version made for a host). What Atom asks of a flow it runs is in `open-questions.md`. |
| Triggers | A flow run by a time or by a change, said by atoms; a webhook is an address that runs a flow. |
| Signing in on a host | Atom as the OpenID provider of what it serves (`who-is-asking.md`, "Not in this step"), so that a page on a host has a visitor who is someone. With the interface (step 7), which is the first to need it. |

## What is not here

| | Why not |
| --- | --- |
| Sending a request on to another server (a proxy) | The old gateway did, to any address an atom named: whoever could write a path could reach every machine beside it. It needs a list in the start settings of where Atom may go, and what of a request goes on; it comes when something needs it. |
| An address on Atom's own origin | A page there holds the session of whoever opens it, and is Atom itself (`who-is-asking.md`). The interface (step 7) says what is served there. |
| A page of its own for a failure | A failure on a host is its name, as JSON. `fallback` gives a page to a path that names nothing below an address that serves files. |
| Compressing on the way, and keeping a file long | A file is sent as it is and asked again each time (GW11). Which files of a build never change is the build's to say; nothing reads it yet. |
| Files of two versions at once | A page opened before a publish may ask for a file only the version before had (the pieces of a build are named anew each time), and is answered `404`, or `fallback`. An address pinned to one version does not change under a page; keeping the version before open for a while comes if it is needed. |
| A bound on all that is unpacked | Each archive unpacks to at most what G18 allows and only while G21's room is left; how much all of them may take together comes with how much a scope may keep (`the-registry.md`). |
| Certificates for the hosts | Atom has one certificate, from the start settings (A40): one that names every host, or a server in front (A17). |
| A host for each user, made by Atom | Hosts are made by who may; a name given to every user's directory comes with registering oneself. |
| A limit on how often an address is asked | As for the API, where only signing in is counted (A15). |

## Related

- `the-registry.md`: what is served, its versions and archives (G14, G18, G20, G21)
- `who-is-asking.md`: Atom's own names and origin (A41, A42), tokens (A31 to A34), the guest (A2)
- `the-api.md`: other origins (W13), how a failure looks (W5)
- `permissions.md`: the nearest grant list decides (P4)
- `the-types.md`: where an atom may lie (T6)
- `open-questions.md`: what Atom asks of a flow it runs
