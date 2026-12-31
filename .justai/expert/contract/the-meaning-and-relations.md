---
tags:
  - atom
  - contract
  - search
  - semantic
  - meaning
  - graph
  - relations
  - ask

summary: |
  Contract rules for optional meaning search, relations (`atom_edge`, `atom_link_pending`,
  backlinks, related atoms), and the `ask` tool (rules SM1 to SM10 and GR1 to GR7 — **designed,
  not built**). Written in a person's words first, with storage, privacy, and operational
  mechanics after. Covers what stays unchanged without a model, what enabling a model costs in
  disk, memory, and time, what leaves the machine (nothing with a local model), non-admin Settings
  visibility, Vault/CL16 key storage, turning it off in bounded batches (noting SQLite file size),
  live `content_hash` freshness on passage body text, deterministic word rescue alongside meaning,
  two-request ⌘K search, `anchor_key` + `atom_link_pending` wiki-links, and caller-visible-only
  `related` links and `sure` confidence levels.

queries:
  - "What does turning on meaning search cost in disk, memory, and time?"
  - "Does my text leave this machine if I turn on meaning search?"
  - "How do I turn off meaning search, and what gets deleted?"
  - "What works when no embedding model is configured?"
  - "How does the ask tool answer questions in plain sentences?"
  - "What does sure mean in ask answers?"
  - "What happens when a model has no calibrated certainty thresholds?"
  - "Which passage comes back when a frontmatter query matches?"
  - "How do wiki-links and backlinks survive renames without leaking hidden atoms?"
  - "Are meaning search and relations built yet?"

  - "SM1 to SM10"
  - "GR1 to GR7"
  - "ask"
  - "backlinks"
  - "related"
  - "sure"
  - "catching_up"
  - "atom_vec"
  - "atom_edge"
  - "atom_link_pending"
---

# Meaning, relations, and `ask`

> **Status: Designed, not built.** Nothing in this chapter is live in Atom yet. Rules `SM1`–`SM10`
> and `GR1`–`GR7` fix the promised behaviour before code begins. They build on top of
> `the-search.md` (`SR1`–`SR17`), `the-files.md` (`FL9`, `FL17`), `the-mcp-server.md` (`MC8`–`MC10`),
> and `who-is-asking.md` (`A27`, `A47`).

## What stays the same without a model

Nothing in Atom requires an embedding model:
- Name, text, English word-form, near-name, and partial word search (`the-search.md`) work exactly
  as they do today.
- `ask` (`POST /api/v1/ask` and MCP `ask`) answers using words, word forms, and partial word
  matching, reporting `meaning: "off"` and keeping `sure` at `middling` at most unless every word
  appears inside one passage.
- Wiki-links (`[[Name]]`), Markdown links, backlinks, and `related` atoms work purely from the
  store's edges and tree structure.
- Unconfigured instances spend **zero** extra disk for vectors, **zero** extra memory, **zero**
  background timers, and **zero** idle CPU (`DI14`). When a model is enabled and `vec_queue` is
  empty, the fill worker stops completely with zero polling timers (`DI14`).

## Turning meaning on and off (in plain words)

- **What it costs:**
  - *Disk:* about **2–2.6 MiB** per 1,000 atoms (~2.5 chunks/atom) for `768-d` to `1024-d` `Int8`
    vectors, or **210–275 MiB** per 100,000 atoms. With no model configured, cost is zero.
  - *Memory:* about **1.9–2.5 MiB** per 1,000 atoms, or **185–250 MiB** per 100,000 atoms, loaded
    asynchronously after opening.
  - *Time:* queries take under **1–8 ms** for the vector scan with the native library (up to
    500,000 rows on M4 Max). Embedding existing notes runs newest-first in the background
    (~19–66 passages/s on M4 Max depending on model) and can stop and resume across restarts while
    word search keeps answering immediately.
- **What leaves the machine (and who is told):**
  - With a **local** model (loopback HTTP `127.0.0.1`/`[::1]` or Unix socket): **nothing leaves
    the machine.**
  - With a **private-network plain HTTP** model (such as a cluster model service): allowed **from
    start settings (`A47`) only**, and counts as leaving the machine.
  - With a **remote HTTPS** model (explicit opt-in only, start settings `A47` or administrator
    session with fresh `A27` proof, refused to agents and `/mcp`): **all users' searchable
    (`search: true`) atom text and every `ask`/search question are sent to that endpoint.**
  - Any API key for a remote or private-network model lives in **Vault** or a `CL16` `*_FILE` start
    setting — never in `store['vec_model']`, never in logs, never in `ST8` exports. Question text
    is never logged.
  - **Every signed-in person** sees one plain status line in Settings saying whether meaning is on
    or off and whether text stays on this machine or leaves it (endpoints and keys are never shown
    to non-admins).
- **How to turn it off, and what happens:** an administrator (or start setting) disables the
  model. Readers stop using old vectors immediately and the in-memory matrix clears at once. Atom
  increments the generation (`gen`), stops the queue worker, clears `store['vec_model']`, and
  removes old rows from `atom_vec` and `vec_queue` in bounded background batches (`<= 2,000`
  rows/tx) so large stores do not stall. On SQLite, freed pages are reused internally and the
  file on disk does not shrink automatically without a manual compact (`VACUUM`). Exports (`ST8`)
  never contain derived vectors or edges.

---

## Meaning and `ask` rules (`SM1`–`SM10`, designed, not built)

| Rule | In a person's words (and mechanics after) |
| --- | --- |
| **SM1** | **Always optional, one door.** Search and `ask` always answer without a model, using words, forms, and partial word matching. Turning a model on enriches the same `ask` tool and `⌘K` box rather than adding a second search. *(Mechanics: `meaning` reports `"on" | "off" | "catching_up" | "unavailable"`.)* |
| **SM2** | **Plain questions in, usable passages out.** `ask` (`POST /api/v1/ask` and MCP `ask`) accepts `{ question, limit? (1..10, default 5), under?, type?, updated_since? }` (same `SR15` filter rules and non-oracle `404`). Permissions match `atom_search` (`SR14`, `AG2`, `MC8`, `MC9`, `SH10`/`SH18`): requires `atom.get`, supports unbound and place-scoped personal/agent tokens (`scope.atoms`), refuses guests and sandboxed app frame tokens, unconditionally excludes `settings/sign-in` on `/mcp`, shares `SearchRate` / `MC10` / `AG17` limits, and records `agentReads`. Each hit returns `id`, `path`, `name`, `heading`, `text` (whole paragraphs, up to ~1,500 code points), `updated_at`, `score`, `sure` (`high` / `middling` / `low`), `found_by` (`words` / `meaning` / `both`), and up to 3 `related` atoms. At most **two passages per atom**. |
| **SM3** | **Honest certainty (`sure`), including uncalibrated models.** Nearest neighbours are not always answers. Known, measured models ship with calibrated `(sure_high, sure_mid)` beside `model_fp`. When the best hit is `low`, `ask` says so first (*"Nothing sure was found."*). Without a model, `sure` never exceeds `middling` unless all query words appear in one passage. For any **uncalibrated** model endpoint, `ask` returns raw `score` verbatim, **never reports `high`** (capped at `middling`, with `low` below a conservative floor `0.25`, and reports `calibrated: false`) rather than guessing `high` from store-noise self-calibration. |
| **SM4** | **Questions at the head of a document.** A Markdown file may list `queries:` in its frontmatter. Each question is indexed as its own row (`kind = 'question'`, up to 24 per atom) to lead callers to the atom, and is never returned as a passage. When a `kind = 'question'` row matches atom `A`, Atom scores `A`'s live `kind = 'passage'` rows against the query vector and returns **`A`'s highest-scoring live passage** (or its opening passage if none). **`max(question_score, best_passage_score)`** decides `sure`. Works as words even when no model is enabled. Bullet lists of links are skipped as passages. |
| **SM5** | **Meaning plus deterministic word rescue; two-request `⌘K`.** `ask` **always runs words too** alongside meaning so unembedded atoms (just written, past 128 rows, or waiting during a fill) are never hidden. Joining avoids blind rank fusion: **(1)** exact name hits (folded/stripped name equals or holds all query words) come first (`found_by: "words"` or `"both"`); **(2)** when the best meaning hit is not `high` and a word-matched passage holds **all** meaningful query words (IDs, error text, file names), that passage sits ahead of `middling`/`low` meaning hits; **(3)** meaning passages follow by score (`found_by: "meaning"` or `"both"`); **(4)** any remaining visible word-matched atom with **no valid live vector row** is answered from words (all-words-in-one-passage ahead of partial hits). This join is measured on the 50-question set before shipping (nothing may drop). **In `⌘K`:** words answer immediately by themselves. Meaning is a **separate second request** sent only after a typing pause (`~500 ms` settle delay, aborting prior requests so keystrokes never leave the machine on remote endpoints) with a `5 s` timeout (tolerating cold local model load). When it arrives, hits appear below word hits under `"By meaning"` without moving anything above them or stealing focus. |
| **SM6** | **Never return stale or copied text.** Vector rows store **no text or heading copy** — only `gen`, `path_key`, UTF-16 offsets (`start_u16`, `end_u16`, `heading_u16`), `vec`, and `content_hash`. `content_hash` hashes **the passage body text only** (not the atom title), so renaming an atom keeps all existing rows valid and serving while enqueuing a background refill with the new title prefix. Writes keep existing rows so small edits do not silence untouched passages. At read time, Atom re-cuts the passage from the live document under the caller's rights and compares `content_hash` (falling back to matching the hash across the live document's chunks if text shifted above it). Mismatched rows are dropped. |
| **SM7** | **Exact permissions, two-road scan, no secret leaks.** Only `SR4`/`FL9` `search: true` paths outside `SECRET_FOLDERS` and `governedSecret` enter `atom_vec` or leave toward an embedder (`settings/sign-in` banned on `/mcp` per `MC8`). Narrow scopes (`under`, small `scope.atoms`) pass allowed slot IDs into the scan; wide scopes scan all living slots and check `SC10`/`W3`/`W14`/`MC8` + `content_hash` live until `limit` hits are found or `LIST_LOOK_AT_MOST` (`2,000`) closed answers are spent. Drafts are never indexed. Deleting, moving into a secret folder, or sending to the Bin removes rows in the same transaction. |
| **SM8** | **Privacy-safe `catching_up`, single filler, query priority, and `DI14`.** `meaning: "catching_up"` is true only during a global model rebuild or when a bounded check (`<= 64` rows) finds an unembedded atom the caller may `atom.get` in their scope — never revealing another user's private write. In a multi-replica cluster, **at most one replica** fills `vec_queue` at a time via an operational lease (`CL9`/`CL10` `process_state`/`ephemeral` with TTL + heartbeat). Live `ask`/`⌘K` embedding calls take priority over background fill batches (filler pauses while queries are active) and enforce a strict concurrency/wait cap (`<= 4` in flight, `<= 16` waiting; excess answers immediately with words + `meaning: "unavailable"`). When `vec_queue` is empty, the fill worker stops with zero polling timers (`DI14`). `ask` and the second `⌘K` meaning request wait up to **5 s**; on timeout or error, callers keep the words answer with `meaning: "unavailable"`. |
| **SM9** | **Weight-change detection, clean rebuild, and bounded deletion.** `store['vec_model']` records `(model_id, dim, quant, prefix_id)`, server model digest (when reported), **and** `probe_hash` (hash of the `Int8` vector produced for one fixed ASCII probe sentence at startup/config change), plus `gen` and calibrated `sure` thresholds. A change in any identity field, digest, or `probe_hash` increments `gen` immediately (so readers ignore stale-`gen` rows at once), refills `vec_queue` newest-first in bounded, stoppable, resumable batches outside write transactions, and drains prior-`gen` rows in bounded background batches (`<= 2,000` rows/tx). On SQLite, freed pages are reused internally and disk file size drops only on manual `VACUUM`. |
| **SM10** | **Single-store layout and fallback.** `atom_vec` is a normal `ROWID` table on SQLite (avoiding `WITHOUT ROWID` overflow bloat at `1024-d Int8`) and plain `bytea` on stock PostgreSQL 16+ (zero required extensions). Up to `128` rows per atom (`24` questions + body chunks). Exact `Int8` scan runs in the native `bun:ffi` library with TypeScript as fallback and parity check. Multi-replica RAM matrices tail `change.number` (`C1`–`C9`). |

---

## Relations and link rules (`GR1`–`GR7`, designed, not built)

| Rule | In a person's words (and mechanics after) |
| --- | --- |
| **GR1** | **One relations table, keeping `doc` free of hidden IDs.** `doc` stays pure Markdown text (**no `target_id` stored inside `doc.links`**, so a reader of `doc` never sees an unreadable `target_id`). `atom_edge(from_id, to_id, kind, weight, anchor_key)` stores resolved edges for `'link'` (Markdown links and `[[Name]]` wiki-links, consolidating `FL17`), `'ref'` (type paths marked `ref: true`), and `'trigger'` (`urn: type/trigger` targets); `anchor_key` holds the folded link name written in `from_id` (empty for `ref`/`trigger`). Derived `atom_link_pending(from_id, key)` stores unresolved folded link names. `parent` is read directly from `atom.parent_id` without duplication. Self-loops and non-positive weights are refused; capped at `<= 500` edges per atom per kind. |
| **GR2** | **Links wake when created and survive renames without leaking hidden names.** When saving `from_id`, for each `[[Text]]` in the note: **(1)** if `fold(Text)` matches an existing `atom_edge.anchor_key` for `from_id` whose `to_id` still exists and the **writer can `atom.get(to_id)`**, preserve that `to_id` even if the target was renamed; **(2)** otherwise resolve `fold(Text)` **only among atoms the writer can `atom.get`** (`SC10`/`W3`/`W14`) — preferring same parent, then writer's own directory, then a unique match; **(3)** unmatched or ambiguous names store a row in `atom_link_pending(from_id, fold(Text))`; **(4)** removed `[[Text]]` drops the edge or pending row. When a new atom is created (or renamed/moved out of a secret folder) with folded name `K`, Atom promotes `atom_link_pending` rows with `key = K` **only where the creator/actor holds `atom.get` on `from_id`** (never revealing hidden notes) and resolves `to_id = newAtom.id`. Backlinks and `related` still enforce `SC10`/`W3`/`W14`/`MC8` live on every read. |
| **GR3** | **Secret areas stay out completely.** Access grants (`atom.rbac*`), `runs`, `firings`, all `SECRET_FOLDERS`, `governedSecret` grant lists, and drafts never enter `atom_edge` or `atom_link_pending`. `settings/sign-in` is filtered on read for agents and unconditionally for `/mcp` (`MC8`). Delete, Bin, and move into a secret folder delete incoming and outgoing edges and pending rows in the same transaction. Both tables are excluded from `ST8` exports. |
| **GR4** | **Backlinks never leak counts or hidden sources.** `GET /api/v1/atoms/:id/backlinks` and MCP `atom_backlinks` scan `atom_edge_ix_to` within `SC11`'s bound (`<= 1,000` scanned rows), check `SC10`/`W3`/`W14`/`MC8` live on every `from_id`, and never expose a raw `COUNT(*)` over `atom_edge`. |
| **GR5** | **Related atoms walk only what the caller may see.** `GET /api/v1/atoms/:id/related` and MCP `atom_related` run bounded 1–2 hop BFS or sparse Personalized PageRank (6 steps, bounded visited set) checking permissions *before* pushing each neighbour and normalizing probabilities strictly over caller-visible outgoing edges (never raw total out-degree). Works with no model. |
| **GR6** | **How `ask` uses relations.** Under each passage, `ask` shows at most **3 `related` atoms** (`{ id, name, why }`), where `why` is `"links to"`, `"linked from"`, `"references"`, `"referenced by"`, or `"same parent"` (explicit links first, siblings last). Every entry is checked live inside the same `kernel.reading` snapshot; `related` never displaces direct passage hits or carries a fabricated score. |
| **GR7** | **Untrusted content framing on `/mcp`.** Names, paths, passages, headings, and any link labels returned by `ask`, `atom_backlinks`, or `atom_related` are wrapped in `MC9` untrusted framing with `plainShown` / Unicode-Tag escaping and `64 KiB` caps. |

---

## Threat summary (checked against every rule above)

- **Hidden atom or secret-folder leak:** checked by write-time `SECRET_FOLDERS`/`governedSecret`
  exclusion (`SM7`, `GR3`), writer-scoped link resolution and pending promotion (`GR2`), read-time
  `SC10`/`W3`/`W14`/`MC8` checks inside the `kernel.reading` snapshot (`SM7`, `GR4`, `GR5`, `GR6`),
  and caller-scoped `catching_up` (`SM8`).
- **Stale passage after edit/delete/move:** `atom_vec` stores no text, and every hit is checked
  live against `atom.doc` via `content_hash` and `SC10`/`W3`/`W14`/`MC8` inside the same
  `kernel.reading` snapshot (`SM6`, `SM7`).
- **Remote or private-network embedder disclosure:** disabled by default; private-network plain
  HTTP is start-settings-only (`A47`); remote HTTPS requires `A47` or admin `A27` proof, audit
  entry, refusal to agents/`/mcp`, Vault or `CL16` key storage (never `store['vec_model']` or logs),
  never logs question text, and displays one plain status line in Settings for every signed-in
  person (`SM1`, `SM7`).
- **Existence oracle via scores, degrees, `target_id`, or counts:** no `target_id` inside `doc`,
  no global IDF, no global PageRank, no raw `COUNT(*)`, no global `catching_up`, and PPR
  normalizes over caller-visible outgoing edges only (`SM3`, `SM8`, `GR1`, `GR2`, `GR4`, `GR5`).
  Residual bounded timing matches `SR12`.
