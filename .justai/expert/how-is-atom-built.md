---
tags:
  - atom
  - architecture
  - bun
  - flownet
  - decisions

summary: |
  Atom is written for Bun, its server on Bun's built-in modules and nothing else (its shell on
  Preact and its signals, bundled), in one repository, as
  one process with its store inside it. Its rules are defined in the kernel, not in the database.
  The kernel is not a Flownet project; Flownet makes the small applications that Atom keeps,
  serves and runs. The earlier Atom repositories are the reference for the model, not the base
  of the code.

queries:
  # Questions
  - "How is Atom built?"
  - "Why is Atom written for Bun?"
  - "Does Atom have dependencies?"
  - "Is Atom a Flownet project?"
  - "How do Atom and Flownet work together?"
  - "Why is Atom one repository?"
  - "Does Atom need PostgreSQL, Redis or Keycloak?"
  - "What happened to atom-api, atom-db and atom-gateway?"
  - "How fast does Atom have to be?"

  # Noun/keyword phrases
  - "Atom architecture"
  - "Bun built-in modules"
  - "bun:sqlite"
  - "Bun.SQL"
  - "one process"
  - "built-in gateway"
  - "kernel"
  - "atom-api atom-db atom-gateway atom-ui"
  - "CodeMirror"
  - "marked"
  - "DOMPurify"
  - "performance targets of Atom"

  # Imperative/task forms
  - "Decide whether something belongs in the kernel of Atom"
  - "Add a capability to Atom without a dependency"
  - "Understand where Flownet meets Atom"
  - "Check a Bun API before using it in Atom"

  # Symptoms
  - "A change to Atom wants to add a package"
  - "A rule of Atom is being written as a trigger or a view"
---

# How is Atom built?

## The decisions

| Decision | Because |
| --- | --- |
| **Bun, on its built-in modules only.** The server has no runtime dependency. | One thing to install and to upgrade. What Bun brings (an HTTP server, SQLite, a SQL client, hashing, YAML, workers, a test runner, a compiler to one file) covers what Atom needs. Two browser-side bundles are the only exceptions, both kept in `devDependencies` at exact pinned versions (zero server runtime dependencies, zero runtime network fetches): (1) the shell, Atom's page in a browser, uses Preact and its signals (three small MIT packages), bundled into the program so its views draw what changed and keep what a person was doing (`contract/the-shell-for-people.md`); and (2) the built-in `@avioos/editor` app (`FL13`, `FL15`, `FL16`, `contract/the-files.md`), lazy-loaded and code-split inside its own `<= 512 KiB` gzipped app archive (`<= 64 KiB` gzipped in read mode with zero CodeMirror loaded while reading; zero bytes added to the shell's `SH4` Home budget), bundles CodeMirror 6 (`@codemirror/{state,view,commands,language,lang-markdown}`, `@codemirror/streamparser`, `@lezer/highlight` — MIT, plus zero-dependency `StreamLanguage` JSON/YAML highlighters on `@codemirror/language`) loaded lazily on edit for accessible Markdown, JSON, YAML, and plain-text editing with explicit LF line-separator handling, `marked` (MIT, zero runtime deps) for CommonMark + GFM parsing, and `dompurify` (MPL-2.0 OR Apache-2.0) for strict HTML sanitization; full third-party copyright and license notices for all bundled packages live in `apps/editor/THIRD_PARTY_LICENSES.txt` and inside the archive at `package/THIRD_PARTY_LICENSES.txt`. Running Atom from its code needs `bun install` for them. |
| **One repository, one process.** A flow that Atom runs has a process of its own, which Atom starts and ends (`contract/the-flows-atom-runs.md`). | The earlier Atom was four services and needed three more beside it. Most of what a request cost was the way between them. |
| **The store is inside the process: SQLite.** PostgreSQL is the second store, for several Atoms as a cluster in a cloud, under the same contract. | Local is the point: an Atom is a folder on a machine. The two together cover what Atom is for. |
| **The kernel defines every rule; the store may help to keep it.** | Two kinds of store have to obey the same rules, and a rule should be changed by changing code. Where several kernels share one store, the store backs the rules that are about more than one row (`contract/the-store-and-its-upgrades.md`). |
| **The kernel is not a Flownet project.** | Atom is the most critical piece and should not be bent to the shape of a build tool. Neither needs the other. |
| **Flownet makes what Atom hosts.** Viewers, editors, forms, flows and services are built by Flownet, published into Atom's registry and attached to types and addresses. | Each does what it is for. |
| **The gateway, the running of flows and the triggers are parts of Atom**, not services beside it. | What an address serves is said by atoms; a flow that Atom runs is started, called and ended by Atom itself; and a trigger is fired by each Atom itself, with no scheduler beside it: the store is where several Atoms agree who fires a time (`contract/the-triggers.md`). It runs in a process of its own and not inside Atom's: calling into it costs microseconds, and it shares neither Atom's memory nor its environment (`contract/the-flows-atom-runs.md`, "What is decided, and why"). |
| **Isolation is the job of the container**, not of the kernel. | Atom does not sandbox what it runs. A flow's process can do what the account Atom runs as can, which is why a version runs only when an administrator said so (F2 in `contract/the-flows-atom-runs.md`). |

## The earlier Atom

`atom-api`, `atom-db`, `atom-gateway` and `atom-ui` are the earlier Atom. They stay as they
are and are read as the reference for the **model**: the record, the hierarchy, permissions,
the snapshot. Their HTTP API is not carried over. What they did is asked through the oracle
(`how-do-i-ask-the-old-atom-what-it-did.md`), not remembered.

## What fast means

On one machine, with a million atoms, at the 99th of a hundred answers:

| Operation | Target |
| --- | --- |
| read an atom by id | under 1 ms |
| list 100 children with the permission check | under 5 ms |
| move a subtree of 10,000 atoms | under 100 ms |

The kernel is measured against them with `bun bench/targets.ts`, and meets them;
`how-is-the-kernel-made.md` has the numbers.

## Working rules

- **Before a Bun API is used or ruled out, it is checked**: against the installed version and
  the page for it (`https://bun.com/llms.txt` lists them). Bun moves fast.
- **A built-in before a helper, a helper before a package.** A package needs a reason that is
  written down.
- **A behaviour is a rule first.** It gets an id, a sentence and a test in the contract, then code.
- **A change is read by someone who did not write it** before it reaches `main`, and is
  tested on Linux and on macOS: `how-is-a-change-made.md`.

## Related

- `what-is-atom.md`
- `how-is-the-kernel-made.md`
- `how-is-a-change-made.md`
- `where-is-atom-today.md`
- `contract/the-contract-of-atom.md`
