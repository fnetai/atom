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
  own, never sent Atom's cookie; an address opens to who holds `address.open` on its atom,
  and serves no more than who last wrote it may get. Rules GW1 to GW17, the first of the
  three parts of step 5, built: a page packed for npm, published into the registry, opens in
  a browser at an address. Of the two parts after it, running a flow at an address
  (`the-flows-atom-runs.md`) and triggers (`the-triggers.md`) are built too.

queries:
  # Questions
  - "How does a published flow open at an address?"
  - "How do I serve the page of a flow from Atom?"
  - "How do I host a static website on Atom?"
  - "What is an address in Atom?"
  - "Where does Atom keep what a host serves?"
  - "Can Atom serve a site under my own domain?"
  - "Is a page served by Atom sent Atom's cookie?"
  - "Can a served page read the API of Atom?"
  - "Who may open an address?"
  - "How do I make an address private?"
  - "Who may make a host?"
  - "Can a visitor read what an address is set to serve?"
  - "Does an address follow the newest version by itself?"
  - "How do I pin an address to one version?"
  - "Why does my address answer 404?"
  - "Does Atom unpack an archive to serve it?"
  - "Can Atom proxy an address to another server?"
  - "Does the gateway run flows?"
  - "Is the gateway built?"
  - "Can I make a host or an address in Atom yet?"
  - "Which names may a host have?"
  - "Why is my host address.refused?"
  - "How do I turn the gateway off?"
  - "How do I redirect a path and everything below it?"
  - "Which folder do I put in serves.files for an archive packed with npm pack?"
  - "Every path of my host is 404 but served shows a version"
  - "ETag 304 If-None-Match of a served file"
  - "My file downloads instead of showing: application/octet-stream, Content-Disposition attachment"
  - "429 files.busy Retry-After when a page is opened"
  - "405 method.unknown on a host"
  - "How do I open a private address with a token?"
  - "Why does my token get 404 on a public address?"
  - "What is role/public for?"
  - "GET /api/v1/urn/gateway answers 404"
  - "type.unknown gateway.host"
  - "What are the three parts of step 5 of Atom?"
  - "What happened to atom.gateway.path?"
  - "Which Content-Type does a served file get?"
  - "Does Atom need a certificate for each host?"
  - "Does the page of a Flownet build open when Atom serves it?"
  - "Does Atom send a Content-Security-Policy for a served page?"
  - "Why does my page ask for /favicon.ico and get 404?"

  # Noun/keyword phrases
  - "gateway"
  - "address"
  - "gateway.host gateway.address"
  - "serves files"
  - "serves redirect"
  - "AVIOOS_GATEWAY_HOSTS"
  - "AVIOOS_GATEWAY_UNPACKED_LIMIT"
  - "hello.localhost:4280"
  - "SPA single page application fallback index.html"
  - "address.unknown address.refused"
  - "address.open role/visitor"
  - "static hosting"
  - "custom domain wildcard subdomain"
  - "GET /api/v1/gateway/served"
  - "GET /api/v1/gateway/lets"
  - "Is a host name one the gateway may answer?"
  - "308 trailing slash"
  - "Range 206 416"

  # Imperative/task forms
  - "Serve the app of a published version at an address"
  - "Redirect an address to another"
  - "Find out what an address serves"

  # Symptoms
  - "421 request.misdirected for my host"
  - "404 address.unknown"
  - "my page asks for a file of the version before"
  - "507 files.no_space when a page is opened"
---

# The gateway

The registry keeps what Flownet builds (`the-registry.md`). The gateway opens it: a request
that comes under a name which is not Atom's own is answered by what an atom says is served
there. All of it is built: a host and an address are made and held to the rules below when
they are written, and a request under a host finds the address that serves it and is
answered a file of a version, read out of its archive, or a redirect.

```text
gateway                         the root, one in a store
  hello.localhost               a host: gateway.host, named by the name a request comes under
    (serves the files of @acme/hello, ^1.0.0, folder package/dist/app/esm)
    docs                        an address: gateway.address, named by one part of a path
      (serves the files of @acme/hello-docs)
    old                         (serves a redirect to /docs/)
```

`http://hello.localhost:4280/` opens the page of the newest `1.x` of `@acme/hello`,
`/docs/guide.html` a file of another entry, and `/old` goes to `/docs/`.

In this document a host is a name requests come under, and the atom that stands for it; the
process that serves it is called Atom.

Step 5 has three parts. This document is the first, the gateway: hosts, addresses, the files
of a version and redirects. It is what "a published flow opens at an address" needs: a
version's doc names the page of its build (`entries.app`, `the-registry.md`), which is files
with nothing to install. The second part runs a flow at an address (`the-flows-atom-runs.md`), the third fires one by a
trigger (`the-triggers.md`); what was decided of them here is at the
[end](#the-two-parts-of-step-5-after-this-one).

## What one does

Someone who published `@acme/hello` (`the-registry.md`), with the address
of an Atom in `ATOM` and in `TOKEN` a token of a user who may create under `gateway` and get
the entry (a token bound to atoms has to reach both, A33):

```sh
# the root is found by its urn
curl "$ATOM/api/v1/urn/gateway" -H "Authorization: Bearer $TOKEN"     # { "id": "<id>", ... }

# a host is made by a request about atoms
curl -X POST "$ATOM/api/v1/atoms" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"parent_id":"<id>","doc":{"name":"hello.localhost","type":"gateway.host",
       "serves":{"files":{"of":"@acme/hello","version":"^1.0.0","folder":"package/dist/app/esm"}}}}'

# and it is open
curl -H 'Host: hello.localhost:4280' http://127.0.0.1:4280/
```

The archive of a Flownet build is packed as for npm, so its paths begin with `package/`, and
its page is where the version's doc says (`entries.app`: `dist/app/esm/index.html`): hence
the `folder`. The next `fnet deploy` of a `1.x` is what the address serves from then on;
nothing is sent to the gateway for it.

When every path answers `404`: `GET /api/v1/gateway/served?at=hello.localhost/` (GW14) says
which version the address gives, or why it gives none (`nothing`). A `folder` that is none
of the archive is the commonest reason: it is taken when the address is written, as the next
version may have it, every path is then `404`, and `served` says `nothing: "folder"` once a
path was asked. `tar tzf <archive>.tgz` shows the paths an archive holds.

Tried on 2026-12-13 on macOS: a package with a page in `dist/app/esm/` (an `index.html`
that loads `./index.js` as a module), packed with `bun pm pack`, sent and published into an
Atom started with `try/local.ts`, served by a host made as above, and opened by name in
Chrome 159 without a window: the page's script ran.

## Tried with the Flownet CLI

On 2026-12-13 the Flownet CLI 1.38.1 published four flow projects into an Atom on the same
machine, started with `try/local.ts` on this repository's main (cef31ec), and their pages
were opened by name under hosts made as above, in Chrome 159 without a window, with every
request, console line and exception recorded. It was run and reported from the CLI's side,
and not repeated here.

| | |
| --- | --- |
| What was published | a flow with three form steps, built with the bun runtime and with the node runtime; a project of twelve screens with nine published forms (fnetai/damage-report); a form that imports a picture, a drawing, a JSON file and a style sheet and loads a part of itself late. Each as `fnet.flow`, with `entries.app` `dist/app/esm/index.html`. |
| What happened | Every page opened and ran, at the root of a host and below an address: the forms were walked to their end. No exception. |
| What a build's page folder holds | `index.html`, `index.js` (everything in it), a source map with the bun runtime, and, when the project imports files, pieces and pictures named by what is in them, and a style sheet. Each was answered with its type from GW11's table; nothing the CLI writes there is missing from it. |
| Addresses in a build | all relative (`./index.js`, `./chunk-<hash>.js`): no origin, no absolute path. So the `308` to a folder's `/` (GW10) is what lets a page below an address find what lies beside it. A Flownet page keeps its address when it moves on, so it needs no `fallback`. |
| The next deploy | was served with nothing sent to the gateway: the request after it gave the new page, and `served` said the new version. |
| What did not answer `200` | `GET /favicon.ico`, which a browser asks of a host by itself (`404 address.unknown`); and, from the large project's page, `POST /api/claims` to an API it expects beside it on the same host (`405 method.unknown`: the page took it as a server that is down). That is what running a flow at an address is for (`the-flows-atom-runs.md`). |
| Not tried | Firefox, Safari, a window, TLS, a private address. |

A page of a Flownet build has one inline module script, a `<style>` element and `style=`
attributes, and may show a picture from a `data:` address: Atom sends no
`Content-Security-Policy` on a host, and a policy that allowed scripts of the host alone
would stop such a page at its first line.

## The rules

### Hosts and addresses

| Rule | |
| --- | --- |
| GW1 | **An address is an atom, and its place is its path.** The root `gateway` (urn `gateway`, type `gateway`, one in the store) holds hosts and nothing else: atoms of the type `gateway.host`, each named by the name requests come under. A host holds addresses, atoms of the type `gateway.address`, each named by one part of a path, and an address holds more of them. `https://docs.example.com/guide/start` is asked of the host `docs.example.com`, then of its child `guide`, then of that one's child `start`. They are made, changed, moved and removed by the requests about atoms and by nothing else: the gateway has no request that writes. Moving or renaming one changes the address it is; removing one removes what is below it, as of any atom (H12). |
| GW2 | **A host is a name the start settings let the gateway answer.** `AVIOOS_GATEWAY_HOSTS` (`gateway_hosts` in the file) is a list of names, and of patterns `*.<name>`, which stand for every name that is one label more than `<name>`. When it is not said and Atom answers this machine only (A41, without a certificate), it is `*.localhost`; anywhere else it is empty, and the gateway answers nothing. An empty list, which the file of settings can say (`"gateway_hosts": []`; an empty value in the environment is one not said), lets no name there either. A name is labels of `a` to `z`, `0` to `9` and `-`, none beginning or ending with `-`, each of 1 to 63 bytes, at least two of them, the last beginning with a letter (so no address of a machine, which ends in a number however it is written, `0x7f` too), 253 bytes at most, and without a port. A name is never the gateway's when, the ports left off, it is one of Atom's own names (A41), the name of Atom's origin (A42) or of an origin that may read the API (W13): pages under one name share its cookies whatever the port. Said in the list by itself, such a name is `settings.invalid`; under a pattern it stays what it was. A request about atoms that leaves a host named otherwise, or by a name the settings do not let, is `400 address.refused` with `field: "name"`: one that makes it, changes any part of it, moves it, or makes an atom a host by its type (GW6). A host the settings let no more, after a start with others, answers nothing until they do. |
| GW3 | **A request is the gateway's by its `Host`, and then nothing of the API is there.** A request whose `Host` is one of Atom's own names is the API's, as before, and no address is served there. Else its name is read from the `Host` header and from nothing else: the header in lower case, a port after a `:` left off (1 to 65535, written without a zero before it). When that is a name the settings let (GW2), the request is the gateway's, whether or not a host of that name is there. Any other, a `Host` that is no such name among them (two names, a dot at its end, anything before an `@`), is `421 request.misdirected`, as it was (A41), or `400` when the HTTP parser refuses malformed framing (such as duplicate `Host` header lines under RFC 9112 §3.2) before the handler runs; either way, nothing is served. On a host `/api/v1/…`, `/health` and `/mcp` (MC2) are paths as any other; no request signs in there; no cookie is read (A1) and none is set; and no other origin is answered about (W13): `OPTIONS` is a method as any other, and no answer says `Access-Control-*` or that it differs by `Origin`. Every answer under a host says `X-Content-Type-Options: nosniff`, and a failure there is answered as the API answers one (W5): its name, as JSON, kept by nothing (`Cache-Control: no-store`). The address a request comes from is found as for the API (A17). |
| GW4 | **The deepest address that serves, and that the one who asks may open, is asked.** The path is the one the platform gives: `.` and `..` are taken out of it as a browser does, and a `\` is a `/`. It is cut at each `/`, and a part is read after its percent-encoding is taken off once, as UTF-8. The host is the atom of a host's type right under `gateway` that has the request's name; from it down, each part names a child (GW5) that is of an address's type (GW16), for as long as there is one, at most 32 parts deep. Of the atoms on that way, the host among them, the deepest whose doc says `serves` (GW6) and that the one who asks may open (GW7) is the one that serves, and what is left of the path after it is what is asked of it. An atom on the way that says no `serves` serves nothing and hides nothing: what is above it is asked. One that says `serves` and may not be opened covers its path: what is above it and may be opened is asked as if it had nothing of its own at that path, so files there answer their `fallback` or nothing (GW10), never a file, and a redirect answers as it would. It is so not told from a name nobody made, but where what is above holds a file or a folder of its own at that very path, which is then seen to be covered. How many permissions a request is asked is said by its path alone: one for the host and one for each part that could name an address (GW5), four at most. They are asked of the deepest atoms that say `serves` first, and where none of those opens, nothing serves: what one request makes Atom ask is bounded, whatever was made on its way. Where the way ends at what serves nothing, a part that names no address or an atom that says no `serves`, one of them is asked of the atom it ended at, as it would be of an address that may not be opened; and what is left of the number is asked of the host, or of `gateway` where no host has the name. So neither how many are asked nor where they end tells a name nobody made from one that may not be opened. Where none serves, and where no host of that name is there, the answer is `404 address.unknown`. No answer is made to take a fixed time: asking a grant list takes longer the more grants it holds, so the time of an answer can still tell a private address with a long list from a name nobody made (`open-questions.md`, how much the time of an answer can tell). |
| GW5 | **A part of a path is a name, byte for byte.** An address is named by one part: 1 to 255 bytes (R13) of text in the form NFC, not `.` or `..`, and without `/`, `\`, a control character, the character that stands for what could not be read (U+FFFD), or one a reader passes over (`Default_Ignorable_Code_Point`, as G18 says of a path). A request's part is the child of that name and no other: `Guide` is not `guide`, and a part that is no such name (one that holds `/` once it is read, or is not UTF-8, which the platform hands on as U+FFFD when the bytes came as they are) names no child, so the way ends above it. A request about atoms that leaves an address named otherwise is `400 address.refused` with `field: "name"`. |
| GW6 | **What an address serves is one thing, said in its doc.** `serves` is an object with one key and no more: `files` (GW10), `redirect` (GW13) or `flow` (F1 in `the-flows-atom-runs.md`), each as its rule says. A request about atoms that leaves a host or an address with a `serves` that is anything else is `400 address.refused`, with the `field` that is wrong (`serves`, `serves.files.version`). This, GW2, GW5 and GW9 are asked after what the types ask (T12) and before what the kernel asks of an atom (a name that is taken), of the atom as the request leaves it: when it is made; when any part of it changes, its doc, its config or its urn (of the whole doc it then has, T8); when its type changes, into a host's or an address's or one that extends them (T2); and when it is moved, of which the types alone ask only where an atom may lie. What reaches the store another way (the kernel, a snapshot, T15) and says a `serves` Atom cannot read serves nothing, as if it said none. |

### Who

| Rule | |
| --- | --- |
| GW7 | **An address opens to who holds `address.open` on its atom.** A request on a host is asked by the user of its token (`Authorization: Bearer`), else by the guest; a token that ended or is unknown is answered so (`401`, W10), and a token opens only with the permissions and on the atoms it names (A33): one that does not name `address.open` opens nothing, a public address neither. `address.open` is a permission of the gateway's own, asked of the atom that serves. The seed gives `gateway` a grant list in which the administrators are owners and `unauthenticated` and `authenticated` hold `role/visitor`, which holds `address.open` and nothing else; `role/owner` holds it too. So every address is public until it, or one above it, is given a grant list of its own, which then decides alone (P4): such a list keeps an address public by granting `role/visitor` to those two groups, and makes it private by not doing so (how a grant list is made is in `permissions.md`). Opening gives nothing of the atom: its doc, which says what it serves and of which entry, is read by `atom.get`, as any atom's, and the seed gives that on `gateway` to the administrators alone. |
| GW8 | **Who may write an address is who may write its atom.** An address that serves a flow asks more: only a member of the administrators writes one (F1 in `the-flows-atom-runs.md`). A host asks `atom.create` on `gateway`, an address on the atom it is made in, each changed with `atom.edit`, moved and removed as any atom is; the seed gives all of it to the administrators alone. A host is given to others by a grant list on it, which is data. And who may share an address, or what governs it (`atom.share` on the atom a grant list is for, W16; the nearest list above governs, P21), decides who opens it, as for any atom: a private address whose list is removed is as public as what is above it. |
| GW9 | **What an address serves is no more than who last wrote it may get.** `serves.files` names an entry of the registry (G1). A request about atoms that leaves an address serving files (GW6: making it, changing any part of it, changing its type, moving or renaming it) is asked `atom.get` on that entry (G11), as the request is asked, a token within what it names (A33): an entry that is not there and one that may not be got are the same `400 address.refused` with `field: "serves.files.of"`, found by the same lookups and one permission asked, so that the time does not tell them apart. And at every request the gateway asks it again, of the user the atom says wrote it last: the one who made it, changed it or moved it (R10), as that user is then, with all that user holds. Where the atom names no such user, or that user is no more, is off, or may no more get the entry, the address serves nothing (`404 address.unknown`). So who may read an entry decides whether its files are shown at an address, and taking that back closes what was opened with it; a visitor needs nothing on the entry. Who the address is shown to is not the writer's to say but GW8's; and moving what is above an address does not make the mover answer for it. An address that serves a flow is asked the same of its entry (`field: "serves.flow.of"`), and more of its writer, who has to be an administrator (F1). AG12: an atom an agent wrote last gives no authority: it answers as one with no writer. |

### Files

| Rule | |
| --- | --- |
| GW10 | **Files are a folder of a version.** `serves: { files: { of, version?, folder?, index?, fallback? } }` and nothing else in it. `of` is a name (`@scope/name`, G1). `version` is a version (G3) or a range (G14), `*` when it is not said: a version is served taken back or not; a range gives the highest that satisfies it and is neither taken back nor withdrawn, found again at each request, so that publishing is all a new version takes to be served. `folder` is a path in the archive, as G18 says a path is, without a `/` at its ends (`package/dist/app/esm`), the archive's root when it is not said; `index` (`index.html` when not said) is a path below a folder that is asked, and `fallback` (none when not said) one below `folder`. What is left of the request's path (GW4), each part read as GW5 says, is looked for below `folder` among the paths the archive holds, which are paths as G18 says one is: what is none names nothing. A file there is answered. A folder there (the folder itself when nothing is left) answers its `index` when the path ends with `/`; when it does not, the answer is `308` to the same path with a `/` after it and the same query, with `Cache-Control: no-cache`, so that what a page names beside itself is found (a path that names a folder has no empty part, so this never leads to another host). Anything else, and a path that an address below covers (GW4), answers `fallback`, with `200`, when one is said and is a file, as a page that reads the path itself needs. Where none of these gives a file, where no version satisfies, and where the version has no archive or is withdrawn, the answer is `404 address.unknown`. Files are answered to `GET` and `HEAD`; another method is `405 method.unknown`, with `Allow`. The query is not read. |
| GW11 | **A file is answered as what its name says it is.** The type is always said, from the end of the file's name after its last `.`, whatever its case, by a list of Atom's own, the same on every system ([the types](#the-types-of-gw11)); a name that ends in none of them, or that is an ending and nothing before it (`.html`), is `application/octet-stream` with `Content-Disposition: attachment`: bytes to keep, not to show. Every answer says `nosniff` and never `Set-Cookie`, as GW3 says of a host. A file has `Content-Length`, `Accept-Ranges: bytes`, an `ETag` that is another when the address was changed, when another version or another archive is served, and for another file, and `Cache-Control: no-cache` (`private, no-cache` to a token): it may be kept, and is asked again each time. `If-None-Match` that names that `ETag`, alone or in a list, as it is or as a weak one (`W/`), or says `*`, is `304` without a body or a type, after who may is asked. `Range` with one range of bytes (`bytes=a-b`, `bytes=a-`, `bytes=-n`) is `206` with that part and its `Content-Range`, to a `HEAD` too; one that begins past the end is `416 range.unsatisfiable` (with how long the file is, `Content-Range: bytes */<length>`); and several ranges, or what is no range, are answered with the whole: the ranges are Atom's own to answer, and what the platform would say by itself of a part of a file, or to a `Range`, is kept out: Atom says the status, the type and the `Content-Range` of every answer. Nothing is compressed on the way. |
| GW12 | **A file is read out of the archive where it lies; no name in an archive becomes a name on Atom's disk.** The first request for a file of an archive unpacks its gzip once, into one file in a folder `unpacked` in the folder of the archives (G21), made when the first archive is unpacked, its owner's alone as that folder is. It is read by the reader that judged it when it was sent (G18), which says where each file lies in it and how long it is, and a file is then answered from its place in that one file. What is unpacked is made under a name of its own and, when it is whole, named by its archive's digest and the SHA-256 of its own bytes; once though many ask at once. It is derived: it goes with its archive (G21), whichever Atom on the store made it or read it, one being made when its archive goes too; one that is missing, or not as long as it was made, is made again before a file is answered from it; and one that is there already, left by an earlier run or made by another Atom on the same store, is read again where it lies and nothing is unpacked for it, but only when its bytes are the bytes its name says, to the last: what a disk lost of one, zeros among it, is so removed and made again. The sum is against what is lost, not against who can write the folder, who could as well put other bytes under an archive's name (G21). When Atom starts, one whose archive is gone is removed, what a making left behind more than an hour ago, and, of those that are left, the ones made longest ago past the limit, so that what earlier runs unpacked does not gather there; anything else is left. What stands in the folder's place and is no folder of its own, a link among them, is not followed: Atom does not start (`settings.invalid`). Making one asks the room G21 asks (`AVIOOS_FILES_FREE`): without it, and when the disk fills while one is made, the answer is `507 files.no_space`; reading one that is there asks none. All that an Atom keeps unpacked is at most 1,024 MiB together, or four times what one archive may unpack to where that is more (G18), unless the start settings say otherwise (`AVIOOS_GATEWAY_UNPACKED_LIMIT`, in whole mebibytes, at most 1,048,576; one that is less than four times what an archive may unpack to is `settings.invalid`, and Atom does not start: a quarter of it holds any one archive); each Atom on a store counts what it has read. Past the limit, of those made ten minutes ago or more, the one read longest ago goes first, and is made again when it is next asked for. So that asking in turn does not make Atom unpack without end, what was made within the last ten minutes is not removed for room (counted from when it was made, not from when it was read, so that nobody keeps one there by asking), and at most two archives are being unpacked at once. And so that nobody keeps the others out by it, this holds of each scope of the registry for a quarter of the limit: its newest first, up to the first that would pass the quarter, and nothing it made before that one; what a scope has unpacked past that goes as if it were made long ago, whoever asks for it. An archive that does not fit then is unpacked once to learn how much it unpacks to, which Atom remembers of the last ten thousand archives, and not again while it does not fit. A request for one that does not fit, and one that would begin a third unpacking, is `429 files.busy` with `Retry-After` and `{ error, wait }` in seconds: one second for a third unpacking; for one that does not fit, the seconds until the one made longest ago that is kept from going may go, one at least. What is served past the limit at once, by more than four scopes each with a quarter, needs a higher limit. The limit is of what is kept: while one is made it is not counted yet, and one that goes while a file of it is being sent takes its room on the disk until that is sent; what bounds the disk is the room G21 asks. One that goes after an answer was made and before the platform has opened it for sending fails that one answer; the next is answered from one made again. What is asked is found in the list of the archive's own paths, so a file is the one named exactly, on a system that takes two spellings for one name too, and a link has no way in, as an archive holds none. A store in memory keeps what is unpacked in memory, held to the same limit. |
| GW13 | **A redirect names where to go.** `serves: { redirect: { to, status?, rest? } }` and nothing else in it. `to` is at most 2,048 of the characters `!` to `~`, as a `Location` carries them (no space, no control character, nothing past ASCII, which is written percent-encoded), and without a `\`: an address that begins with `https://` or `http://` and names a host and no user (no `@` stands where the host is named, with nothing before it neither), or a path on the same host that begins with one `/` and not two. `status` is 301, 302, 307 or 308, 302 when not said. With `rest: true`, `to` ends with `/` and says no query and no `#`, and what is left of the request's path is added to it as GW4's path has it (the platform's, where a `\` is a `/` already), its percent-encoding kept and the `/` it begins with left off, then the request's query; when what is left begins with a second `/`, or what results, read as an address, is not of the host `to` names (the request's, for a path) and below the path `to` names, the answer is `404 address.unknown`. The answer is that status with `Location`, without a body, with `Cache-Control: no-cache`, to any method. Where it goes is the choice of who wrote the address, and nothing of the request but what is left of its path, and its query, is in it. |

### Asking and keeping

| Rule | |
| --- | --- |
| GW14 | **An address can be asked what it serves.** `GET /api/v1/gateway/served?at=<host and path>` is a request of the API, asked as any is, with a session too. `at` is a name in the form GW2 says, whether or not the settings let it, without a port, and a path after it that begins with `/` (`docs.example.com/guide/start`; the name alone is its `/`), read as a request's path is (GW4: `.` and `..` taken out, a `\` a `/`, each part's percent-encoding off once; what follows a `?` or a `#` is none of it); anything else is `input.invalid`. It answers of the deepest atom on the way that says `serves` and that the one who asks may get (`atom.get`), whoever may open it; one that may not be got is passed over as if it were not there, covering nothing, and where there is none the answer is `404 address.unknown`; as many permissions are asked as of a request under a host (GW4), of what is not there as of what may not be got. The answer is `{ address: { id }, serves, open: { guest } }`, `serves` being `"files"`, `"redirect"` or `"flow"` and `guest` whether the guest may open it, with what it gives now: `to` and `status` of a redirect, as they are written; of files, the `version` they are of, said only to who may get the entry (G11); or, when files give nothing, `nothing`, one of `writer` (who wrote it last is no user that is on and may get the entry, or the entry is not there, GW9), `version` (none satisfies, or the one named is not there), `archive` (the version has none, or is withdrawn). And `nothing: "folder"`, with the `version`, where the archive holds no such folder as `folder` says: known, and said, only while the archive is unpacked, as it is once a file of it was asked for, and to who may get the entry. Of a flow, the `version` that runs now and the `flow`, said only to who may get the entry; or `nothing`, one of `writer` (who wrote it last is no administrator that is on and may get the entry, or the entry is not there, F1), `version` (none that satisfies was let run, or the one that was is taken back, F4), `flow` (the version that may run was not let run of that flow), `unloadable` (its process is not started again yet, F11); to who may not get the entry, `nothing` is `entry` and no more. Which file a path gives is seen by asking it. It changes nothing, unpacks nothing and starts nothing. |
| GW15 | **What a gateway request is asked, in order.** The `Host` (`421`, GW3) and where it comes from (`400 request.forwarded`, A17); who asks (`401`, GW7); the address that serves for the one who asks (`404`, GW4). A redirect is answered there. Of files: the method (`405`, GW10), after who may, so that a method tells nothing of an address that may not be opened; then the archive it gives now (`404`, GW9, GW10); then its unpacking (`507`, `429`, GW12), which is asked before whether the path names a file, as the paths are known from what is unpacked; then the file (`404`, `308`, GW10); and last whether it changed (`304`) and which part (`206`, `416`, GW11). Of a flow: where the request comes from (`403`), the method, what is left of the path, the version that may run, the query and the body, a process for it, and the run, as F13 in `the-flows-atom-runs.md` says. |
| GW16 | **The gateway's own atoms are kept.** `gateway` is one of the atoms of the seed that stay (W17): not moved, renamed or removed, and its grant list stays as the registry's does. Its types, `gateway`, `gateway.host` and `gateway.address`, are Atom's own (T11): `gateway` holds hosts alone; a host lies under `gateway` and holds addresses alone; an address lies under a host or an address and holds addresses alone (T6); and `serves` is an object where it is said (T4). Hosts and addresses are no system atoms, so they are asked as `atom.*` (P18). |
| GW17 | **Whether a name is the gateway's can be asked.** `GET /api/v1/gateway/lets?name=<name>` is a request of the API, asked as any is (a token that ended or is unknown is answered so, W10), and of anyone: it answers `{ name, lets }`, `lets` being whether a host may be named so (GW2): a name the start settings let, and none of Atom's own. A name not in the form GW2 says, in lower case and without a port, is `400 input.invalid`. It tells nothing a request under that name would not, to who reaches Atom itself: one the settings do not let is `421 request.misdirected` (GW3). Behind a front server (A17) that hands Atom only some of the names the settings let, it tells the others too: that the gateway would answer them, nothing of what is there. A deploy asks it before it writes a host. It changes nothing. |

## The types of GW11

| A name that ends in | Is answered as |
| --- | --- |
| `.html` | `text/html; charset=utf-8` |
| `.css` | `text/css; charset=utf-8` |
| `.js`, `.mjs` | `text/javascript; charset=utf-8` |
| `.json`, `.map` | `application/json; charset=utf-8` |
| `.webmanifest` | `application/manifest+json; charset=utf-8` |
| `.txt` | `text/plain; charset=utf-8` |
| `.xml` | `application/xml; charset=utf-8` |
| `.svg` | `image/svg+xml` |
| `.png`, `.jpg` and `.jpeg`, `.gif`, `.webp`, `.avif`, `.ico` | `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/x-icon` |
| `.woff2`, `.woff`, `.ttf` | `font/woff2`, `font/woff`, `font/ttf` |
| `.wasm`, `.pdf` | `application/wasm`, `application/pdf` |
| `.mp4`, `.webm`, `.mp3` | `video/mp4`, `video/webm`, `audio/mpeg` |
| anything else | `application/octet-stream`, with `Content-Disposition: attachment` |

## What a served page can and cannot do

A page that Atom serves is code of whoever published it, run by the browser of whoever opens
it. What keeps it from Atom, and one host from another, is the browser's rule of origins, so
the rules above are made to stand on it:

- **A host is never Atom's own origin, nor under one of Atom's names on another port** (GW2,
  GW3). So no page Atom serves is sent Atom's cookie, and none can read an answer of the
  API: another origin reads one only when the start settings name it, and then with a token
  and never the cookie (W13). Being a host of the gateway names nothing there.
- **One host is one origin, and so one trust.** Two addresses on a host can read each
  other's pages and what those keep in the browser. Publishers who should not reach each
  other get a host each; a grant list on a host says who writes there (GW8).
- **Hosts beside Atom's own name share a domain with it.** A page at `shop.example.com` can
  set a cookie for all of `example.com`, which the browser then sends to an Atom at
  `atom.example.com`. Atom's own cookie cannot be replaced so over TLS (`__Host-`, A10), but
  an installation that serves what others publish is better given hosts under another
  domain than its own.
- **Names under `localhost` set no cookie for `localhost`.** On this machine Atom's cookie is
  `avioos-session-<port>`, without `__Host-` (A10). Tried on 2026-12-13 in Chrome 159 on macOS, with
  `bench/cookies-under-localhost.ts` (its answers are beside it): a page on `x.localhost`
  that sets a cookie for `localhost`, by a header or by a script, has it refused, and its own
  cookie is sent neither to `localhost` nor to `y.localhost`. The
  sources of Chromium and Firefox say the same of any name without a registered domain;
  Firefox and Safari were not tried. A browser found to take such a cookie would let a page
  choose which session a tab on Atom uses, though not read or use the visitor's own (a change
  with a session has to come from Atom's origin, W11): the default of `*.localhost` goes if
  one is found.
- **Who may share an address shows what it serves.** The writer of an address answers for
  what it serves (GW9); who it is shown to is said by its grant list, and whoever may change
  that list (GW8) makes the files of the entry public without holding anything on the entry.
  And a grant that lets the guest create below a host lets anyone put a redirect, or the
  pages of any public entry, on that host's origin.
- **A served page is public where its address is** (GW7). Signing a visitor in on a host, so
  that a page there is opened by some and not by others in a browser, is not here: a token
  opens a private address, and a browser has none.

## The failures it adds

They are in `failures.md`, as every name is.

| Name | When | Status |
| --- | --- | --- |
| `address.unknown` | a request under a host where no address serves that the one who asks may open, a name without a host among them (GW4, GW7); a redirect that what is left of the path would lead away from where it names (GW13); files that give nothing now, or no file for the path (GW9, GW10); `served` asked where no address is that the one who asks may get (GW14) | 404 |
| `address.refused` | a request about atoms that leaves a host or an address with a name or a `serves` that is not one, or serving the files of an entry the one who asks may not get (GW2, GW5, GW6, GW9); answered with `field` | 400 |
| `range.unsatisfiable` | a part of a file asked for that begins past its end (GW11) | 416 |

And of the names there are: `request.misdirected` (GW3), `request.forwarded` (GW15),
`method.unknown` (GW10), `files.no_space` and `files.busy` (GW12, each an answer and not
logged, as G21 says of the first), `settings.invalid` (GW2), `input.invalid` (GW14), and the `401`s of a token (GW7).

## What other rules gain

Said in their own chapters, with the atoms:

- R10: a move records who made it, as an update does, of the atom moved alone; GW9 rests on it.
- W2: the checks of GW2, GW5, GW6 and GW9 on a host or an address come with the types',
  and are asked of a move too, where the types ask only where an atom may lie (T8).
- W17: `gateway` stays, with its grant list. Its urn is Atom's, as every urn without a
  slash is (W18).
- T11: the gateway's types have urns of `type/`, as every type of the seed now has: the
  seed's type without one (`atom.gateway.path`) is gone, and with the folder of it the
  seed's one atom that narrowed what it holds.
- A47: the start settings have `AVIOOS_GATEWAY_HOSTS` (GW2).
- `permissions.md`: `address.open` is one more permission there is (P8).

Said in their own chapters, with the answering:

- A1: on a host a request is asked by its token or by the guest; its cookie is not read (GW3).
- A41: the names Atom answers gain those of the gateway, which a start setting bounds and
  atoms say (GW2, GW3).
- W1, W13, W22: a request under a host is none of the API's; its answer is a redirect or a
  failure, no origin is answered about there, and a redirect has no body and may be kept.
- A33: `address.open` is asked of a token as any permission: one that does not name it
  opens nothing.
- W16: `role/owner` holds `address.open`, so that an owner can grant it; who grants
  `role/owner` has to hold it too, as a grant gives no more than its maker holds.

Said in their own chapters, with the files of a version:

- A47: the start settings have `AVIOOS_GATEWAY_UNPACKED_LIMIT` (GW12).
- W1, W22: an answer on a host is also a file, with GW11's headers.
  `GET /api/v1/gateway/served` is one more request of the API, in its table (GW14).
- G21: the folder `unpacked` among the archives is the gateway's. The registry's table of
  failures, and `failures.md`, say that `files.busy` and `files.no_space` are also answers
  to a visitor (GW12).
- G18, G20: which paths of an archive are served is GW10's `folder`; the one file out of an
  archive that G20 left to the gateway is GW12's.

## What the seed has for it

- A root `gateway` (urn `gateway`, type `gateway`, one in the store by T7, no system atom),
  with a grant list: the administrators as owners, `unauthenticated` and `authenticated`
  with `role/visitor`.
- The permission `address.open`, a role `role/visitor` that holds it alone, and
  `role/owner` holding it too.
- The types `gateway`, `gateway.host` and `gateway.address` (GW16).
- The old layout is gone: the application `atom-gateway`, its folder `paths` and the type
  `atom.gateway.path`, which were in the seed only because it was taken from the old Atom.
  `role/public`, which the seed has without a permission and nothing grants, stays as it is.

A store that a server started before the seed had the gateway (revision 5) gains `gateway`,
its types, its grant list, `address.open`, and `role/visitor` at the next start of an Atom
whose seed has them (`the-seed-upgrades.md`, SU5, SU9), while leaving any old layout atoms
untouched (SU5 f). Only a store where `gateway` or its types were removed answers
`type.unknown`, `421`, or `404`.

## The two parts of step 5 after this one

Running a flow is in `the-flows-atom-runs.md` and triggers are in `the-triggers.md`, both built. What was
decided here, because this part is shaped by it:

| Part | Decided so far |
| --- | --- |
| Running a flow at an address | A third thing an address serves (`serves: { flow }`, GW6): a request there runs a flow of a version and is answered with what it returns. Code that Atom runs is Atom: a worker is no wall, and neither is a process of the same account. What followed from it is in `the-flows-atom-runs.md`: a version runs only when an administrator said so, and what is run is one file of the archive that imports nothing but what Bun has, as Atom installs nothing. |
| Triggers | A flow run by a time, said by an atom (`the-triggers.md`); a webhook is an address that runs a flow. A flow run by a change of an atom is not in step 5: it takes the store keeping what changed, which it does since step 6 began (`the-record-of-changes.md`); the trigger that fires by it is in `the-triggers-by-a-change.md`. |

## What is not here

| | Why not |
| --- | --- |
| Signing in on a host | A page on a host has no visitor who is someone: it is not sent Atom's session, and a browser has no token. Atom as the OpenID provider of what it serves (`who-is-asking.md`, "Not in this step") comes with the interface (step 7), the first to need it. |
| Sending a request on to another server (a proxy) | The old gateway did, to any address an atom named: whoever could write a path could reach every machine beside it. It needs a list in the start settings of where Atom may go, and what of a request goes on; it comes when something needs it. |
| An address on Atom's own origin | A page there holds the session of whoever opens it, and is Atom itself (`who-is-asking.md`). The interface (step 7) says what is served there. |
| A page of its own for a failure | A failure on a host is its name, as JSON. `fallback` gives a page to a path that names nothing below an address that serves files. |
| Compressing on the way, and keeping a file long | A file is sent as it is and asked again each time (GW11). Which files of a build never change is the build's to say; nothing reads it yet. |
| Files of two versions at once | A page opened before a publish may ask for a file only the version before had, when a build names its pieces by what is in them, and is answered `404`, or `fallback`. An address pinned to one version does not change under a page; keeping the version before open for a while comes if it is needed. |
| Certificates for the hosts | Atom has one certificate, from the start settings (A40): one that names every host, or a server in front (A17). |
| A host for each user, made by Atom | Hosts are made by who may; a name given to every user's directory comes with registering oneself. |
| A limit on how often an address is asked | As for the API, where only signing in is counted (A15). |
| A share of what is unpacked for each host, or each publisher | A scope has a quarter of the limit kept from going (GW12); who may make scopes can make four and fill it, as can what many scopes serve at once: the others are then `429` for up to ten minutes at a time. It comes with how much a scope may keep (`the-registry.md`); until then, who may make scopes is trusted with it, and the seed lets the administrators alone. |
| Names under `localhost` for every program | A browser and `curl` take a name under `localhost` for this machine by themselves, and so does macOS; other programs on a Linux without a resolver that does (systemd-resolved and nss-myhostname do) have to be told, or send the name as `Host` to `127.0.0.1`. |

## Related

- `the-registry.md`: what is served, its versions and archives (G14, G18, G20, G21)
- `who-is-asking.md`: Atom's own names and origin (A41, A42), tokens (A31 to A34), the guest (A2)
- `the-api.md`: other origins (W13), how a failure looks (W5)
- `permissions.md`: the nearest grant list decides (P4)
- `the-types.md`: where an atom may lie (T6)
- `the-flows-atom-runs.md`: an address that runs a flow, and what Atom asks of a flow it runs
