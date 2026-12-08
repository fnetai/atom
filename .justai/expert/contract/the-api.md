---
tags:
  - atom
  - contract
  - api
  - http

summary: |
  The HTTP surface of Atom: every operation of the model is one request, JSON in and JSON
  out, under /api/v1. Before an operation the API asks whether the user holds the permission
  for it, an atom the user may not see is answered like one that is not there, and a failure
  is answered with its name. Rules W1 to W15, designed and not built yet.

queries:
  # Questions
  - "What is the HTTP API of Atom?"
  - "Which permission does an operation of the API need?"
  - "How does the API of Atom answer a failure?"
  - "Can I find out through the API whether an atom exists that I may not see?"
  - "How do I page through a list in the API of Atom?"
  - "How do I avoid overwriting someone else's change through the API?"
  - "Does the API of Atom allow requests from other origins?"
  - "How large can a request to Atom be?"

  # Noun/keyword phrases
  - "HTTP API"
  - "/api/v1/atoms"
  - "ETag If-Match revision"
  - "after and limit"
  - "status codes"
  - "CORS"
  - "rules W1 to W15"
  - "Bun.serve"

  # Imperative/task forms
  - "Read an atom over HTTP"
  - "Create an atom over HTTP"
  - "List the children of an atom over HTTP"
  - "Move an atom over HTTP"

  # Symptoms
  - "404 for an atom that is there"
  - "412 atom.changed"
  - "401 session.ended"
  - "401 token.ended"
  - "401 token.unknown"
  - "403 permission.denied"
  - "413 atom.too_large"
  - "429 sign_in.too_many"
---

# The API

Designed, not built: the rules are here first, and their tests come with the code. The HTTP
API of the old Atom is not carried over (`the-contract-of-atom.md`); this is a new one, made
for the model as the contract states it.

The kernel answers whoever calls it. The API is where a request from outside becomes a call:
it finds out who is asking (`who-is-asking.md`), asks whether they may, calls the kernel,
and decides what of the answer is shown.

## The requests

| Request | Does | Asks for |
| --- | --- | --- |
| `GET /api/v1/atoms/:id` | `get` | `atom.get` on the atom |
| `GET /api/v1/atoms/:id/child/:name`, `GET /api/v1/roots/:name` | `child` | `atom.get` on the atom found |
| `GET /api/v1/urn/:urn` | `byUrn` | `atom.get` on the atom found |
| `GET /api/v1/atoms/:id/children`, `GET /api/v1/roots` | `childrenAs` | `atom.list` on the parent, and on each child that is shown |
| `GET /api/v1/atoms/:id/subtree` | `subtree` | `atom.list` on the atom, and on each atom that is shown |
| `POST /api/v1/atoms` | `create` | `atom.create` on the parent |
| `PATCH /api/v1/atoms/:id` | `update` | `atom.edit` on the atom |
| `POST /api/v1/atoms/:id/move` | `move` | `atom.edit` on the atom and `atom.create` on the new parent |
| `DELETE /api/v1/atoms/:id` | `remove` | `atom.delete` on the atom |
| `GET /api/v1/atoms/:id/can/:permission` | `can`, for the one who asks | nothing more: it says what they hold |
| `GET /api/v1/me` | who is asking (W15) | nothing |

For a system atom (`system: true`) the permission asked for is the `system.*` one of the
same name. Making a root asks for `system.create` on `system`. Who may do what on an atom
is itself atoms under `rbac`, and reading or changing those asks for `atom.share` on the
atom they are about.

## The rules

| Rule | |
| --- | --- |
| W1 | **Every operation of the model is one request.** JSON in, JSON out, under `/api/v1`. An atom is answered in the shape the model gives it. |
| W2 | **The API asks before it calls.** Each request asks the kernel whether the user holds the permission the table names, on the atom the table names, and calls the operation only then. |
| W3 | **What the user may not see is not there.** A request about an atom on which the user does not hold `atom.get` is answered like one about an atom that does not exist: `404 atom.not_found`, for every operation, also where the kernel would have answered `atom.name_taken`, `atom.urn_taken` or `atom.parent_not_found`. |
| W4 | **What the user may see and may not do is refused by name.** `403 permission.denied`, with the permission that was asked for. |
| W5 | **A failure is answered with its name.** `{ "error": "atom.name_taken" }` and the status that goes with it. What the failure was about is sent only where it is something the request itself said. Nothing of the store, of a path or of a stack is sent. |
| W6 | **A list comes in pages.** `?limit=` and `?after=` are the page request of the model; the answer is `{ "atoms": [...], "next": ... }`. A child or an atom of a subtree on which the user holds `atom.list` and not `atom.get` is shown as its id, its name and its type, and nothing else. |
| W7 | **A change can say what it expects.** An answer with an atom carries its revision as `ETag`. An update with `If-Match` is the update that expects that revision: `412 atom.changed` when the atom has been changed since. |
| W8 | **A request about an atom has a size.** A body of more than 2.5 mebibytes is refused before it is read whole: `413 atom.too_large`. A request that is not JSON, or JSON in a shape it cannot have, is `400 input.invalid`. The files of a published version are not atoms and are megabytes: how they are sent, and how large they can be, is a rule of the registry (G7). |
| W9 | **Who asks is found first.** A request with a session that has ended is `401 session.ended`, one with a token that has ended `401 token.ended`, one with a token Atom never gave `401 token.unknown`, whatever it asks for; none of them is answered as the guest (A3, A12). |
| W10 | **A request from a browser that changes something is Atom's own.** With a cookie, the origin of the request has to be Atom's and the request has to carry the token of its session against forged requests (A4); otherwise `403 request.forged`. A request with a bearer token needs neither. |
| W11 | **Other origins are let in by data.** No other origin may read an answer unless the settings name it. Named origins never get to send the cookie. |
| W12 | **What is secret is never an answer.** The atoms below `sign-in`, `sessions` and `tokens` are not reached by these requests, by anyone; they have requests of their own that show what A17 allows. |
| W13 | **Atom says that it is up without being asked who asks.** `GET /health` answers whether the process is up and whether its store answers, and nothing else. |
| W14 | **The API answers a version of itself.** A change that would break a client of `/api/v1` is a new `/api/v2` beside it. |
| W15 | **A request can ask who it is.** `GET /api/v1/me` answers the user; for a token also its name, its end, the permissions it names and the atoms it is bound to. For the guest it says so. |

## Failures and statuses

| Status | Failures |
| --- | --- |
| 400 | `input.invalid`, `page.invalid`, `atom.name_required`, `atom.type_required`, `atom.name_invalid`, `atom.type_invalid`, `atom.urn_invalid`, `permission.unknown` |
| 401 | `session.ended`, `token.ended`, `token.unknown`, `sign_in.refused`, `sign_in.step_required` |
| 403 | `permission.denied`, `request.forged`, `sign_in.way_off` |
| 404 | `atom.not_found` (and what W3 turns into it) |
| 409 | `atom.name_taken`, `atom.urn_taken`, `atom.cycle`, `atom.too_deep`, `atom.too_many` |
| 412 | `atom.changed` |
| 413 | `atom.too_large` |
| 429 | `sign_in.too_many` |
| 503 | `store.busy`, `store.too_new`, `store.closed` |
| 500 | `store.failed`, and anything without a name; the name is sent, what it was about is not |

## What the kernel has to give for this

Two things the kernel does not have yet, each a rule of its own before the API is written:

- `childrenAs` and a `subtreeAs` that answer, for each atom shown, whether the user also
  holds a second permission (`atom.get`), so that W6 does not ask once more for every atom.
- A permission asked for a system atom: whether `system.*` is asked instead of `atom.*` is
  decided by the atom (`system: true`), and is cheaper asked inside the kernel, from the
  same state.

## What it is built with

`Bun.serve` with its `routes`, on HTTP/1.1 and HTTP/2; `req.cookies`; `Response.json`.
One process. No package is added.

## Related

- `who-is-asking.md`: sign-in, sessions and tokens
- `permissions.md`: the permission rule, and what whoever answers requests has to mind
- `failures.md`: the names
