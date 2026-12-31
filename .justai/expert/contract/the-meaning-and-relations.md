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
  Contract rules for optional meaning search, relations (`atom_edge`, backlinks, related atoms),
  and the `ask` tool (rules SM1 to SM10 and GR1 to GR7 — **designed, not built**). Written in a
  person's words first, with storage, privacy, and operational mechanics after. Covers what stays
  unchanged without a model, what enabling a model costs in disk, memory, and time, what leaves
  the machine (nothing with a local model), how to turn it off (removing everything it made),
  write-time link resolution without secret-name oracles, live `content_hash` freshness, and
  caller-visible-only `related` links and `sure` confidence levels.

queries:
  - "What does turning on meaning search cost in disk, memory, and time?"
  - "Does my text leave this machine if I turn on meaning search?"
  - "How do I turn off meaning search, and what gets deleted?"
  - "What works when no embedding model is configured?"
  - "How does the ask tool answer questions in plain sentences?"
  - "What does sure mean in ask answers?"
  - "Why are frontmatter queries helpful for ask?"
  - "How do wiki-links and backlinks work without leaking hidden atoms?"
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
  background timers, and **zero** idle CPU (`DI14`).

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
- **What leaves the machine:**
  - With a **local** model (loopback HTTP `127.0.0.1`/`[::1]` or Unix socket): **nothing leaves
    the machine.**
  - With a **remote HTTPS** model (explicit opt-in only, start settings `A47` or administrator
    session with fresh `A27` proof, refused to agents and `/mcp`): **all users' searchable
    (`search: true`) atom text and every `ask`/search question are sent to that endpoint.** The
    admin screen states this plainly before enabling.
- **How to turn it off, and what happens:** an administrator (or start setting) disables the
  model. Atom immediately stops the queue worker, drops all rows from `atom_vec` and `vec_queue`,
  clears the in-memory vector matrix, and drops `store['vec_model']`. Turning it off removes
  everything it made. Exports (`ST8`) never contain derived vectors or edges.

---

## Meaning and `ask` rules (`SM1`–`SM10`, designed, not built)

| Rule | In a person's words (and mechanics after) |
| --- | --- |
| **SM1** | **Always optional, one door.** Search and `ask` always answer without a model, using words, forms, and partial word matching. Turning a model on enriches the same `ask` tool and `⌘K` box rather than adding a second search. *(Mechanics: `meaning` reports `"on" | "off" | "catching_up" | "unavailable"`.)* |
| **SM2** | **Plain questions in, usable passages out.** `ask` (`POST /api/v1/ask` and MCP `ask`) accepts `{ question, limit? (1..10, default 5), under?, type?, updated_since? }` (same `SR15` filter rules and non-oracle `404`). Each hit returns `id`, `path`, `name`, `heading`, `text` (whole paragraphs, up to ~1,500 code points), `updated_at`, `score`, `sure` (`high` / `middling` / `low`), `found_by` (`words` / `meaning` / `both`), and up to 3 `related` atoms. At most **two passages per atom**. |
| **SM3** | **Honest certainty (`sure`).** Nearest neighbours are not always answers. Each model carries calibrated three-step thresholds (`high`, `middling`, `low`) beside `model_fp`. When the best hit is `low`, `ask` says so first (*"Nothing sure was found."*). Without a model, `sure` never exceeds `middling` unless all query words appear in one passage. |
| **SM4** | **Questions at the head of a document.** A Markdown file may list `queries:` in its frontmatter. Each question is indexed as its own row (`kind = 'question'`, up to 24 per atom) to lead callers to the atom, and is never returned as a passage. Works as words even when no model is enabled. Bullet lists of links are skipped as passages. |
| **SM5** | **Meaning decides; exact names go first.** When a model is enabled, blind rank fusion with word search is skipped because it harms pure meaning queries. Exact name matches precede meaning hits; in the `⌘K` box, meaning hits sit below word hits under their own heading and never above an exact name. |
| **SM6** | **Never return stale or copied text.** Vector rows store **no text or heading copy** — only `path_key`, UTF-16 offsets (`start_u16`, `end_u16`, `heading_u16`), `vec`, and `content_hash`. Writes keep existing rows so small edits do not silence untouched passages. At read time, Atom re-cuts the passage from the live document under the caller's rights and compares `content_hash` (falling back to matching the hash across the live document's chunks if text shifted above it). Mismatched rows are dropped. |
| **SM7** | **Exact permissions, two-road scan, no secret leaks.** Only `SR4`/`FL9` `search: true` paths outside `SECRET_FOLDERS` and `governedSecret` enter `atom_vec` or leave toward an embedder (`settings/sign-in` banned on `/mcp` per `MC8`). Narrow scopes (`under`, small `scope.atoms`) pass allowed slot IDs into the scan; wide scopes scan all living slots and check `SC10`/`W3`/`W14`/`MC8` + `content_hash` live until `limit` hits are found or `LIST_LOOK_AT_MOST` (`2,000`) closed answers are spent. Drafts are never indexed. Turning off, deleting, moving into a secret folder, or sending to the Bin removes rows in the same transaction. |
| **SM8** | **Privacy-safe `catching_up` and timeouts.** `meaning: "catching_up"` is true only during a global model rebuild or when a bounded check (`<= 64` rows) finds an unembedded atom the caller may `atom.get` in their scope — never revealing another user's private write. The `⌘K` box waits at most **300 ms** for query embedding; `ask` waits at most **5 s** (covering cold local model load). On timeout or error, Atom answers with words and `meaning: "unavailable"`. |
| **SM9** | **Exchangeable model, newest-first fill, clean rebuild.** `store['vec_model']` records `(model_id, dim, quant, prefix_id)` plus calibrated `sure` thresholds. Changing any of the four identity fields clears `atom_vec` and refills `vec_queue` newest-first in bounded, stoppable, resumable batches outside write transactions. |
| **SM10** | **Single-store layout and fallback.** `atom_vec` is a normal `ROWID` table on SQLite (avoiding `WITHOUT ROWID` overflow bloat at `1024-d Int8`) and plain `bytea` on stock PostgreSQL 16+ (zero required extensions). Up to `128` rows per atom (`24` questions + body chunks). Exact `Int8` scan runs in the native `bun:ffi` library with TypeScript as fallback and parity check. Multi-replica RAM matrices tail `change.number` (`C1`–`C9`). |

---

## Relations and link rules (`GR1`–`GR7`, designed, not built)

| Rule | In a person's words (and mechanics after) |
| --- | --- |
| **GR1** | **One relations table, built from what people actually write.** `atom_edge(from_id, to_id, kind, weight)` stores `'link'` (Markdown links and `[[Name]]` wiki-links, consolidating `FL17`), `'ref'` (type paths marked `ref: true`), and `'trigger'` (`urn: type/trigger` targets). `parent` is read directly from `atom.parent_id` without duplication. Self-loops and non-positive weights are refused; capped at `<= 500` edges per atom per kind. |
| **GR2** | **Links resolve safely without leaking hidden names.** When saving a document, `[[Name]]` resolves to a rename-safe `to_id` **only among atoms the writer can `atom.get`** (`SC10`/`W3`/`W14`). Ambiguous names prefer same parent, then the writer's own directory, else remain unresolved. Unmatched names create no edge. Renaming or moving a target preserves existing edges. |
| **GR3** | **Secret areas stay out completely.** Access grants (`atom.rbac*`), `runs`, `firings`, all `SECRET_FOLDERS`, `governedSecret` grant lists, and drafts never enter `atom_edge`. `settings/sign-in` is filtered on read for agents and unconditionally for `/mcp` (`MC8`). Delete, Bin, and move into a secret folder delete incoming and outgoing edges in the same transaction. Excluded from `ST8` exports. |
| **GR4** | **Backlinks never leak counts or hidden sources.** `GET /api/v1/atoms/:id/backlinks` and MCP `atom_backlinks` scan `atom_edge_ix_to` within `SC11`'s bound (`<= 1,000` scanned rows), check `SC10`/`W3`/`W14`/`MC8` live on every `from_id`, and never expose a raw `COUNT(*)` over `atom_edge`. |
| **GR5** | **Related atoms walk only what the caller may see.** `GET /api/v1/atoms/:id/related` and MCP `atom_related` run bounded 1–2 hop BFS or sparse Personalized PageRank (6 steps, bounded visited set) checking permissions *before* pushing each neighbour and normalizing probabilities strictly over caller-visible outgoing edges (never raw total out-degree). Works with no model. |
| **GR6** | **How `ask` uses relations.** Under each passage, `ask` shows at most **3 `related` atoms** (`{ id, name, why }`), where `why` is `"links to"`, `"linked from"`, `"references"`, `"referenced by"`, or `"same parent"` (explicit links first, siblings last). Every entry is checked live inside the same `kernel.reading` snapshot; `related` never displaces direct passage hits or carries a fabricated score. |
| **GR7** | **Untrusted content framing on `/mcp`.** Names, paths, passages, headings, and any link labels returned by `ask`, `atom_backlinks`, or `atom_related` are wrapped in `MC9` untrusted framing with `plainShown` / Unicode-Tag escaping and `64 KiB` caps. |

---

## Threat summary (checked against every rule above)

- **Hidden atom or secret-folder leak:** blocked by write-time `SECRET_FOLDERS`/`governedSecret`
  exclusion (`SM7`, `GR3`), writer-scoped link resolution (`GR2`), read-time `SC10`/`W3`/`W14`/`MC8`
  checks (`SM7`, `GR4`, `GR5`, `GR6`), and caller-scoped `catching_up` (`SM8`).
- **Stale passage after edit/delete/move:** impossible because `atom_vec` stores no text and
  every hit must pass live `content_hash` verification against the current document (`SM6`).
- **Remote embedder data disclosure:** disabled by default; remote HTTPS requires `A47` or admin
  `A27` proof, audit entry, refusal to agents/`/mcp`, and plain admin disclosure (`SM1`, `SM7`).
- **Existence oracle via scores, degrees, or counts:** no global IDF, no global PageRank, no raw
  `COUNT(*)`, no global `catching_up`, and PPR normalizes over caller-visible outgoing edges only
  (`SM3`, `SM8`, `GR4`, `GR5`). Residual bounded timing matches `SR12`.
