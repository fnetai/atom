---
tags:
  - atom
  - plan
  - search
  - semantic
  - graph
  - find
  - query
  - ffi

summary: |
  Revised architecture and staged PR plan for Epic #233 ("Find anything — tree, words, meaning,
  and relations"), updated for the single-store design: no external Qdrant process and no separate
  graph database. Semantic vectors (`atom_vec`), `vec_state`, `vec_queue`, and relations
  (`atom_edge`, `atom_link_pending`, keeping `doc` free of `target_id`) live directly in Atom's
  own store (SQLite normal `ROWID` table and stock PostgreSQL 16+ `bytea`, zero required
  extensions), off by default with zero idle cost (`DI14`). A tiny `#![no_std]` zero-dependency Rust
  library (~33 KB macOS arm64, ~8.7 KB Linux x64) loaded via `bun:ffi` accelerates exact `Int8`
  vector scans with TypeScript as fallback and parity oracle. Embedding is always optional; every
  door — including `query` returning grounded passages with `sure` levels, deterministic word rescue,
  and up to 3 caller-visible `related` atoms — answers without a model. Documents the Flownet
  native-library question at the top, Qdrant source findings pinned to `59dc45d1027ff33546093a6448b28a53d719544b`,
  measured model/speed/memory tables with honest limits, the two-road filter, passage-only
  `content_hash` + `input_hash` verification, `probe_vec` cosine weight checks, and the small-PR
  sequence (a–g).

queries:
  - "How will avioos find anything by tree, words, meaning, and relations?"
  - "Why does Atom keep vectors and graph edges in one store without Qdrant?"
  - "How fast is exact Int8 scan with a zero-dependency Rust bun:ffi library?"
  - "How does the query tool work with and without an embedding model?"
  - "What did we take from Qdrant's source code?"
  - "How do atom_vec, vec_state, vec_queue, atom_edge, and atom_link_pending work on SQLite and PostgreSQL?"
  - "Why must atom_vec use a normal ROWID table in SQLite?"
  - "How does live content_hash checking avoid silent passages on small edits and renames?"
  - "Why does rank fusion hurt pure meaning queries?"
  - "When would Atom revisit an external vector index such as Qdrant?"
  - "How much disk and memory do 0, 1,000, and 100,000 atoms pay?"
  - "What is the PR sequence for meaning, graph, and query?"

  - "find-anything"
  - "the-meaning-and-relations"
  - "atom_vec"
  - "vec_state"
  - "vec_queue"
  - "atom_edge"
  - "atom_link_pending"
  - "query tool"
  - "bun:ffi"
  - "Int8 scalar quantization"
  - "qwen3-embedding:0.6b"
  - "nomic-embed-text"
  - "frontmatter queries"
---

# Find anything: plan and design (Epic #233)

> **Status:** Lexical search evaluation (`bench/find-eval/`, `#235`) and lexical improvements
> (`#236`: word forms, local band ordering, and partial word matching) are built. Relations
> (`#237`: Format **18** write-time links, background waking, sweep, daily round, outgoing `links`,
> `backlinks`, and `related` endpoints + MCP tools) are built on the server. Format **19** derived
> vector storage, `VectorIndex`, `vec-scan`, `embedder`, `passages`, background `VecFiller` /
> `VecSync` (`e5`), and server `VecRuntime` (`e6`: lazy native scanner, outage backoff,
> `needs_consent` fail-closed `/api/show` guard, and question path), `POST /api/v1/query`, and MCP
> `query` (step `f`), the Inspector Info sections (`d6`), and pressable note links in the reader
> (`d7`), **Settings › Search by meaning**, and the `⌘K` "Close in meaning" box (step `g`) are built, and Format **20** adds derived
> `atom_tag`, partial unique indexes `atom_edge_ix_quote_one` and `atom_edge_ix_supersedes_one`,
> `#` tag search, pressable tag chips, `common` on `/tags/notes`, `GR9` quoted titles, `GR10`
> `supersedes:` bonds, `SM16` ranking/signs, `SM17` public offline exam, `names` on `/links`, and
> the bonds screens (`Replaced by` / `Takes the place of` in Info, Read-mode newer-note strip,
> pressable `supersedes` head links, and Search detail `A newer note takes its place`,
> `src/server/shell-bonds.test.ts`; see `../contract/the-meaning-and-relations.md`, rules
> `SM1`–`SM17` and `GR1`–`GR10`).
> Priority: **English first**, keeping existing `SC9` Turkish `I/ı/İ/i` folding and pluggable
> embedder/model seams intact so other languages can follow without rework.

## Flownet question (checked before design)

Asked: *"How does a Flownet Rust node become a native library that Bun can load in the same process?"*

Answer: Flownet's documentation describes Rust nodes as separate programs of their own, and projects
that pair a Bun Core with a Rust Core; it describes nothing about compiling a Rust library loaded
directly into Bun's process. We will share what we learn back with Flownet once the native scan
library and its cross-target build/signing are proven.

---

## 1. Decisions fixed for this design

- **One store.** No Qdrant child process, no embedded graph database. Vectors (`atom_vec`),
  `vec_state`, `vec_queue`, and relations (`atom_edge`, `atom_link_pending`) live in Atom's own
  SQLite or stock PostgreSQL 16+ database (zero required extensions).
- **Embedding is always optional.** Core lexical search, relations/backlinks, and `query` all answer
  without a model. Turning a model on enriches the same door and answer shape.
- **Core, off by default.** No package store is required. Unconfigured instances (and enabled
  instances with nothing waiting to be embedded) run zero background fill timers (`DI14`).
- **Exchangeable model.** `qwen3-embedding:0.6b` (`1024-d`, Apache-2.0) via local Ollama is the
  reference model for measurements, not a hard-coded requirement. Any loopback/Unix-socket endpoint,
  private-network plain HTTP from start settings (`A47`), or explicitly opted-in remote HTTPS
  endpoint works behind `model_fp` + server digest + `probe_vec` cosine check.
- **Native code for hot loops.** Exact `Int8` vector scanning uses a tiny `#![no_std]`
  zero-dependency Rust library loaded via `bun:ffi` (equal speed to Node-API with far less upkeep;
  TypeScript stays as fallback and parity oracle in tests).
- **No HNSW and no 1-bit quantization on day one.** Exact `Int8` scan via `bun:ffi` takes `7.3 ms`
  at 500k × 1024-d on M4 Max with zero recall loss; RAM, not CPU time, is the real limit.
- **No blind rank fusion by default.** In our trial, fusing meaning and word ranks hurt pure
  meaning queries sharply (rank 1 dropped from `6/12` to `1–2/12`). `query` still always runs words
  alongside meaning using a deterministic rescue join (`SM5`).

---

## 2. What we learned from our own knowledge base and Qdrant

### 2.1 Lessons from an earlier trial (general rules)

1. **Questions at the head of each document** (`queries:` in Markdown frontmatter) mattered more
   than the choice of embedding model. The **first 24** unique entries are stored as their own
   `kind = 'question'` vector rows (`SM15`) that raise the atom's rank, point to the atom's best live
   passage, and are never returned as a passage; the **words arm** reads up to **256** unique entries
   (capped at **32 KiB** UTF-8, `bm25_low_only`, also never returned as passage text). *(Door left
   open: later an agent or flow can propose `queries:` lines automatically when saving or updating
   notes.)*
2. **Scores must reach the caller**, or nearest neighbours look like confident answers. We map
   calibrated per-model scores to three `sure` steps (`high`, `middling`, `low`) and lead with a
   plain warning when the best hit is `low`. Unmeasured models self-calibrate from 24 public pairs at turn-on; when uncalibrated or unseparated, every meaning-only hit is `low` (`SM3`, exact name match stays lexical `high`).
3. **At most one passage per document**, prefixed with the atom title and heading when embedded.
   Bullet lists of links make poor passages and are skipped during chunking; relations surface
   those links under `related` instead.
4. **Fusing with word search hurt pure meaning** (three regressions in that earlier trial,
   reproduced in our own trial below).

### 2.2 Qdrant source findings (pinned commit `59dc45d1027ff33546093a6448b28a53d719544b`)

Base URL: `https://github.com/qdrant/qdrant/blob/59dc45d1027ff33546093a6448b28a53d719544b/`

| Technique | Source lines | What Atom takes / skips |
| --- | --- | --- |
| Scalar `u8` / `Int8` quantization | `lib/quantization/src/encoded_vectors_u8.rs#L109-L117`, `#L215-L245`, `#L953-L959` | **Take:** aligned vector dimension padding + unsigned `[0, 127]` or signed `[-127, 127]` compact byte layout. **Adapt:** Qdrant uses a global `(alpha, offset)` per segment; Atom uses a **per-vector `float32` scale** (`dim + 4` bytes) so incremental writes need zero global calibration rebuilds. |
| ARM NEON `u8` dot product | `lib/quantization/cpp/neon.c#L11-L29` (Rust: `lib/segment/src/spaces/metric_uint/neon/dot.rs`) | **Reference:** 18 lines (`vld1q_u8`, `vmull_u8`, `vpadalq_u16`, `vaddvq_u32`). On arm64 Rust auto-vectorizes this loop cleanly. |
| x86_64 AVX2 `u8` dot product | `lib/quantization/cpp/avx2.c#L25-L63` (Rust: `lib/segment/src/spaces/metric_uint/avx2/dot.rs#L9-L65`) | **Take pattern:** `_mm256_maddubs_epi16` (unsigned × signed avoids sign overflow when values sit in `[0, 127]`), widened to `i32`, 16-byte tail. |
| Runtime CPU dispatch | `lib/quantization/src/encoded_vectors_u8.rs#L917-L951` | **Take:** dispatch `avx2` on x86_64 (`core::arch` `__cpuid` + `xgetbv` in `#![no_std]`), `neon` on arm64, scalar fallback elsewhere. Skip AVX-512 VNNI until needed. |
| Binary quantization (1-bit) | `lib/quantization/src/encoded_vectors_binary.rs#L36-L68`, `#L102-L115`; `lib/quantization/cpp/neon.c#L31-L52` | **Skip for now:** branchless bit packing and `veorq_u8`+`vcntq_u8` are clean, and kept in reserve, but exact `Int8` via `bun:ffi` is already fast enough at 500k+ rows. |
| Plain-scan bypass | `lib/segment/src/index/hnsw_index/hnsw/read_view/dispatch.rs#L48-L85`; `lib/segment/src/index/hnsw_index/hnsw.rs#L193-L217` | **Take:** dense `u32` internal slot IDs and direct filtered plain scan. Skip HNSW entirely. |
| Payload filtering | `lib/segment/src/index/struct_payload_index/read_view/filtering.rs#L46-L75` | **Take:** compact bitset / sorted `u32` slot list handed into the scan loop before dot products. |
| Tombstone deletes | `lib/segment/src/segment/segment_ops.rs#L651-L674`, `#L709-L710` | **Take:** O(1) delete flips a bit in `deleted` bitset without shifting dense arrays; compact in background when dead ratio exceeds threshold (`> 20%` and `> 1,000` slots). Skip multi-segment proxy/CoW optimizers. |
| Oversampling | `lib/segment/src/index/vector_index_search_common.rs#L14-L44` | Not needed while scanning exact `Int8`; applies only if an approximate layer is ever added. |

---

## 3. Measured numbers and honest limits

### 3.1 Model trial (50 `docs` questions, 1,557 passages, local Ollama, exact scan)

Environment: Apple M4 Max, 64 GB RAM, macOS arm64, partial word fallback enabled, frozen
50-document corpus cut at headings with title and heading prefixed to each passage. Metric: wanted
document in top `1 / 3 / 10`.

| Configuration | All 50 (`1 / 3 / 10`) | Pure `meaning` (12) (`1 / 3 / 10`) |
| --- | --- | --- |
| Words only (with partial word fallback) | `31 / 33 / 37` | `0 / 0 / 3` |
| Meaning: `nomic-embed-text` (`768-d`, Apache-2.0) | `32 / 39 / 49` | `2 / 4 / 11` |
| Meaning: `qwen3-embedding:0.6b` (`1024-d`, Apache-2.0) | `35 / 43 / 48` | `6 / 8 / 10` |
| `qwen` + frontmatter `queries:` rows (`2,935` rows) | `36 / 46 / 50` | `6 / 10 / 12` |
| **`qwen` + `queries:` + exact name first** | **`38 / 46 / 50`** | **`6 / 10 / 12`** |
| Words + `qwen` + heads fused by rank `1:1` | `36 / 43 / 49` | `1 / 6 / 11` |
| Words + `qwen` + heads fused by rank `1:2` | `36 / 46 / 50` | `2 / 9 / 12` |

Key findings:
- **Score spread (calibration):** right-answer-first scores spanned `0.36–0.80` (median `0.57`);
  15 out-of-corpus questions spanned `0.23–0.53` (median `0.34`). The ranges overlap, so `sure`
  uses three calibrated steps per `model_fp` (`high`, `middling`, `low`). Uncalibrated endpoints
  never emit `high` (`SM3`).
- **Indexing throughput (batches of 64, single run):** `qwen3-embedding:0.6b` embedded ~**19
  passages/s**; `nomic-embed-text` ~**66 passages/s**. At 250,000 passages, `qwen` needs hours:
  the initial fill MUST run newest-first, be stoppable/resumable across restarts, and keep word
  search answering immediately.
- **1-bit recall check (`qwen`):** keeps `93–99%` of true top-10 at `50–200` candidates — not
  needed because exact `Int8` is already fast enough.
- **Honest limits:** 50 questions over our own docs, one run, and the question author may have seen
  document headings. A **fresh blind question set over other texts** must confirm defaults before
  fixing `sure` thresholds or recommending a default model.

Earlier smoke benchmark (`Int8` symmetric per-vector quantization vs `Float32`, M4 Max):
`0.000` MRR/nDCG loss on `nomic-embed-text-v1.5`, `nomic-embed-text-v2-moe`, and
`qwen3-embedding:0.6b` across both English and small EN+TR checks.

**Model prefixes and licences to keep out (for step `e`):**

| Model | Prefix (query / document) | Licence / shipping rule |
| --- | --- | --- |
| `Qwen/Qwen3-Embedding-0.6B` (`1024-d`) | instruction prefix / empty | `Apache-2.0` (reference) |
| `nomic-ai/nomic-embed-text-v1.5` (`768-d`) | `search_query: ` / `search_document: ` | `Apache-2.0` |
| `nomic-ai/nomic-embed-text-v2-moe` (`768-d`) | `search_query: ` / `search_document: ` | `Apache-2.0` |
| `intfloat/multilingual-e5-small` (`384-d`) | `query: ` / `passage: ` | `MIT` |
| `google/embeddinggemma-300m` | — | **`gemma` (non-OSI Terms of Use)** — do not bundle; user-chosen external only |
| `jinaai/jina-embeddings-v5-text-small-retrieval` | — | **`cc-by-nc-4.0` (non-commercial)** — do not ship or recommend |

### 3.2 Native scan library (`#![no_std]` Rust, `bun:ffi`, M4 Max, Bun 1.5.0)

Initial prototype (standard library, 398 KB) validated slice lengths at entry, took an allowed-row
bit mask, and matched TypeScript results and scores identically across all 12 cases (medians):

| Case (`1024-d Int8`) | TypeScript | `bun:ffi` (std, 398 KB) | Node-API |
| --- | ---: | ---: | ---: |
| `50,000` rows | `34.0 ms` | **`0.70 ms`** | `0.71 ms` |
| `500,000` rows | `350 ms` (1 run) | **`7.3 ms`** | `7.4 ms` |
| `500,000` rows (`1/20` allowed) | `19.3 ms` | **`1.4 ms`** | `1.6 ms` |

- **No-`std` follow-up (trialled on macOS arm64 & cross-linked Linux x64):** removing `std` drops
  the library to **`~33 KB`** on macOS arm64 (no undefined symbols; `1.00 ms` at `50k × 1024`,
  same 20 rows — widening/unroll still to tune back toward `0.70 ms`) and **`~8.7 KB`** on
  Linux x64 (cross-linked with `rust-lld`, zero `libc.so.6`, zero `memcpy`, enabling one Linux
  binary per processor for both glibc and musl if load tests pass on glibc CI and Alpine).
- **Binding & safety choice:** `bun:ffi` ties Node-API on speed with no hand-written binding layer
  or Windows import-library plumbing. Bad input returns `-1` (per-call fallback to TypeScript,
  logged once); load failure latches TypeScript fallback for the process. All roads share the same
  tie-break order (lower row index first). Cloning/building/testing without Rust still works via
  TypeScript fallback.
- **Distribution & signing:** on macOS, the library ships as a **signed sibling inside the app
  bundle** (never extracted to `/tmp`; hardened runtime with `allow-jit` rejects ad-hoc libraries).
  In the bare Linux single-file program, it is embedded and unpacked once into Atom's own `0700`
  data directory keyed by its `sha256` (verified before each load, old copies pruned at start —
  never `/tmp`). Released programs load only from beside/inside the program (never `cwd`, `PATH`,
  or env vars).

### 3.3 SQLite schema cliff & graph benchmark (M4 Max, Bun 1.5.0, SQLite 3.54.0)

- **Critical SQLite finding (`dbstat`, 4 KiB pages):** `WITHOUT ROWID` caps inline cell payload
  below ~999 B and spills every `1024-d Int8` row (`1,028 B`) onto a 4 KiB overflow page
  (`4.47 MiB` vs `1.31 MiB` per 1,000 rows — **3.41× bloat**). **`atom_vec` MUST be a normal
  `ROWID` table.**
- **Graph snapshot benchmark (WAL SQLite + pure TS CSR typed arrays):** at **50,000 nodes /
  149,985 edges** (`5.09 MiB` DB): load `9.3 ms`, WCC `1.86 ms`, iterative Tarjan SCC `2.30 ms`,
  k-core `3.19 ms`, PageRank (20 iters) `15.26 ms` (**`22.6 ms` total compute**), and 6-step
  sparse PPR `8.61 ms` (`27,538` visited). Step **d** ships bounded BFS first; PageRank stays in
  reserve until it shows a measured gain.

### 3.4 Disk and RAM budget (SQLite `dbstat` measured, `Int8`, avg ~2.5 rows/atom)

| Atoms | Off (`DI14`) | On @ `768-d Int8` (`1,114 B/row` DB) | On @ `1024-d Int8` (`1,460 B/row` DB) |
| --- | --- | --- | --- |
| **0** | `0` disk / `0` RAM / `0` timers | `0` | `0` |
| **1,000** (~2,500 rows) | `0` | ~`2.66 MiB` DB / ~`1.9 MiB` RAM | ~`3.48 MiB` DB / ~`2.5 MiB` RAM |
| **100,000** (~250,000 rows) | `0` | ~`266 MiB` DB / ~`185 MiB` RAM | ~`348 MiB` DB / ~`250 MiB` RAM |

*(DB figures come from SQLite `dbstat` measurements on 4 KiB pages incl. all indexes, `vec_state`,
and `vec_queue`; raw vector payloads alone are ~`2.0`/`3.3 MiB` per 1,000 atoms and
`210`/`327 MiB` per 100,000. RAM holds dense matrices with `deleted` bitset. Cold load of 250k ×
768-d rows is ~200–300 ms from SQLite on M4 Max — loaded asynchronously in keyset slices of
`<= 2,000` rows on SQLite and `<= 5,000` rows on PostgreSQL.)*

---

## 4. Storage layout (separate format steps for links and vectors)

All tables below are excluded from `ST8` exports/imports except `links: [{ from, key, to }]`
(because `anchor_key -> to_id` survives renames and cannot be re-derived from text alone).
Mirrored identically on SQLite and PostgreSQL (`COLLATE "C"` on text keys, `bytea` for `vec`,
`double precision` for `weight`).

### 4.1 Format 17 / 18 / 20 (steps d, GR8–GR10 — links, tags, quotes, and supersedes)

- **`atom_edge`:** PK **`(from_id, kind, anchor_key, to_id)`**, index
    **`atom_edge_ix_to (to_id, kind, from_id, anchor_key)`** (`link` = `[[Name]]`,
    `[[Name|Display]]`, Markdown links; `quote` = single-line quoted note titles, max `64`/note, no
    pending rows, `GR9`; `supersedes` = frontmatter `supersedes:` targets, max `32`/note scanning
    `256`, pending + wake, `GR10`; `ref` = `ref: true` paths; `trigger` = trigger target/type;
    `parent` read straight from `atom.parent_id`). Format **20** adds `atom_tag`,
    `atom_edge_ix_quote_one`, and `atom_edge_ix_supersedes_one`.
- **`atom_link_pending`:** `(from_id, key)` PK, index `(key, from_id)`.
- **`link_wake`:** `(key, atom_id, by, by_via, by_token, after_from_id)` durable key-based wake queue using `"/running"` / `"/again"` sentinels in `atom_id` (`by`, `by_via`, `by_token` are unused; wakes resolve strictly under `atom.text_by`/`atom.text_via`, `GR1`/`GR2`).
- **Format 17 `atom.text_by` / `atom.text_via`:** nullable columns updated only when `doc` text changes (never on
  moves) and re-attributed to the retyper when a non-Markdown atom is retyped into Markdown (`GR10`); the initial sweep takes `updated_by` / `updated_via` as the nearest known for existing notes.
- **Bin anchors:** keeps **both outgoing and incoming `'link'` anchors** `(bin_id, from_id, key, to_id)` and
  `text_by` / `text_via` so restoring puts both back (keeping waiting links' rights), restores links
  whose pending row still waits, and re-enqueues restored Markdown notes' `supersedes:` keys into
  `atom_link_pending` + `link_wake` (`GR2`, `GR10`).
- **Copy:** a copied note keeps its links' targets (or the copied target when copied together); the
  copy's `text_by` is the copier, and a target they may not `atom.get` is answered as unresolved
  (`GR2`).
- **Snapshot export/import (`ST8`):** atoms first, then `links` (only when both ends are in the
    stream, hash-covered; import validates and never fails on a bad link; sweep keeps them).
- **Existing notes:** Format 17 creates empty tables; resumable `SR5`-style sweep (`50` atoms,
    `256 KiB` of docs, and `2,000` resolved links per tx, parser fingerprint in `store`, using who
    last wrote the note's text) fills them.
- **Delete / kept-out:** outgoing edges deleted first, then incoming `'link'` and `'supersedes'` rows demoted to
    `atom_link_pending` in-tx (`'quote'` rows are dropped without pending; measured on SQLite: `141 ms` for 100k incoming, `602 ms` for a 100k
    subtree).
- **Waking & ambiguity:** look up note's parent and writer's dir directly first; only writer-
    visible atoms count toward `64` candidates (after `<= 2,000` closed answers). A write
    resolves no waiting link of another note; it leaves a key in `link_wake`, and a background
    worker does what the author's own next save would do (`GR2` in
    `../contract/the-meaning-and-relations.md`). At most `2,000` candidates per 500-link save.

### 4.2 Format 19 (step e — vectors and queue; Format 18 is reserved for `d3a` link writes)

- **`atom_vec` (SQLite normal `ROWID`, `STRICT`; PG plain table, `COLLATE "C"`, `bytea`):**
  `(atom_id, chunk_no)` PK, `gen`, `kind` (`'passage' | 'question'`), `path_key` (`SR4` field path
  key, not folder path), `start_u16`,
  `end_u16`, `heading_u16` (UTF-16 offset **hints** only — never rewritten when earlier passages
  shift; fallback cuts live text once — measured **`71.4 ms`** worst-case for 100 × 64 KiB notes),
  `vec` (`blob` / `bytea`, `dim + 4` B), **`content_hash`** (passage body text only),
  **`input_hash`** (exact embedded input incl. title/heading; moving a note leaves it unchanged,
  renaming changes it and re-embeds all passages — 90 passages ≈ `1.4 s` on `nomic-embed-text` / `4.7 s` on `qwen3-embedding:0.6b` per §3.1).
  Indexes: **`atom_vec_ix_gen (gen, atom_id, chunk_no)`** for bounded old-gen drains and keyset
  first-load slices, and unique **`atom_vec_ix_input (atom_id, kind, input_hash)`** across all rows
  for the atom (no `gen` column; lets duplicate passages share one row and keeps a 1-line edit to
  **1 row**). When `gen` advances, a note shrinks, or a changed cutter shifts `chunk_no`/`kind` for
  the same input, the writer **deletes any stale row not matching the new set (old `gen`, removed,
  or changed `chunk_no`/`kind`/`input_hash`) and inserts the new set in the same transaction** (one
  atom at a time), leaving zero doubled rows and avoiding both PK and `input_hash` collisions.
  Measured SQLite `dbstat` (4 KiB pages, incl. all indexes + `vec_state` + `vec_queue`):
  **`1,114 B/row`** (`768-d`) and **`1,460 B/row`** (`1024-d`, 3 rows/page, zero overflow).
  **Aligns to `SR4`/`FL9`'s `64 KiB` per-atom text ceiling** and indexes only atoms with text
  (`search: true` path yielding at least one passage).
- **`vec_state` (`STRICT, WITHOUT ROWID` on SQLite; PG plain table, `bigint` `seq`):**
  `(atom_id PK, seq, gen, rows)` with **`store['vec_seq']`** incremented under `STORE_WRITE_LOCK`,
  a **unique index on `seq`**, and pruning **only `rows = 0` entries** up to **`store['vec_floor']`**
  (replicas behind `vec_floor` reload). Subtree deletes bump `vec_seq` in **one statement**
  (`row_number()`). Replicas catch up bounded before each scan (no timer); RAM slots carry `seq` (initial load uses `startSeq >= st.seq`),
  dropping hits where `vec_state.seq` has moved past the slot's `seq` (`st.seq > hit.seq`). First load uses keyset slices over `atom_vec_ix_gen`
  (**`<= 2,000` rows on SQLite** — measured `0.77 ms` on M4 Max — and **`<= 5,000` rows on PG**
  outside `STORE_WRITE_LOCK`).
- **`vec_queue` (`STRICT, WITHOUT ROWID` on SQLite; PG plain table):**
  `(atom_id PK, updated_at, token, attempts, retry_at)`, index **`(updated_at desc, atom_id)`**.
  Quiet time **`5 s`** (tunable in step `e`); claiming pushes `retry_at` ahead by **`60 s`** so
  dead replicas release work automatically. Write transactions check **`store['vec_model']`**
  inside the transaction (single condition in PG statement; never a stale in-memory flag). Existing
  stores backfill via bounded **`store['vec_fill_after']`** cursor (serving `vec_queue` first).
- **RAM budget:** default cap `clamp(floor(machineBytes * 0.25), 64 MiB, 2 GiB)` (using container
  cgroup limits where present, overrideable via `A47` start setting only). Settings shows
  `"Nearly full"` from ~80%; exceeding the cap drops all RAM segments immediately, stops the
  filler, serves words (`meaning: "unavailable"`), and shows `"Needs more memory"`.
- **Model state:** `store['vec_gen']` lives on its own (monotonically increasing, never cleared).
  `store['vec_model']` holds `{ model_id, dim, quant, prefix_id, digest, probe_vec, sure_high,
  sure_mid, calibrated }`. Compare `probe_vec` by **cosine similarity** (`< 0.99` triggers rebuild,
  tolerating 1-bit GPU/Ollama rounding differences). Keys live in **Vault** or origin-bound `CL16`
  `*_FILE` start settings. *(Settings note: with Ollama, cloud-tagged models are forwarded by the
  local server to an outside service; Settings must query `/api/show` and check `remote_host` /
  `remote_model` before claiming a model stays in this avioos.)*
- **No lock across model calls:** embed first, then open one `kernel.reading` snapshot for words,
  catch-up, scan, live `content_hash`, permissions, and `related`.
- **Two-road filter:** narrow road whenever caller's places hold `<= 20,000` atoms (counted as
  `SR11` does, including closed folders via cheap range count; passes those places' slots and
  checks rights on hits only within `2,000`); wide road checks up to `1,000` candidates and
  `SR16`'s `100` docs / `2 MiB` (plus `LIST_LOOK_AT_MOST = 2,000` closed answers), then `more: true`.
- **Fair turns:** alternate across people, person's question before their agents', `4` in flight,
  waiting inside `5 s`, at most **`8` waiting per person** (tunable in step `e`), filler gets a
  batch at least every few seconds.

---

## 5. When we would revisit an external vector index (Qdrant / `pgvector`)

Qdrant (`#239`) and the earlier package-store delivery model are deferred and kept off the
critical path. We would revisit an external vector index or optional `pgvector` HNSW accelerator
only if a **measured** limit fires on real workloads: a single workspace grows past what fits
comfortably in RAM (roughly `> 500k–1M` `Int8` chunks, `~0.5–1 GiB` per replica), sustained
concurrent semantic queries push `p99 > 250 ms` even with the native `bun:ffi` scan, or a
multi-replica PostgreSQL cluster exceeds per-pod vector memory or `bytea` scan bandwidth. Until
then, keeping a thin `VectorIndex` seam (`upsert`, `remove`, `search` returning opaque
`{ atom_id, chunk_no, score }` IDs only) leaves that door open with zero extra machinery today.

---

## 6. Staged PR sequence

Small PRs, rules first, each reviewed and preflighted before merge:

| Step | Scope | Note |
| --- | --- | --- |
| **a** | Pure code-move split of search code out of `src/kernel/kernel.ts` and `src/kernel/postgres.ts` into `src/kernel/search/` (`sqlite*.ts` / `postgres*.ts`), zero behaviour change | Implemented in `src/kernel/search/` (5 SQLite + 5 PostgreSQL modules) |
| **b** | Design & rules: this updated `plan/find-anything.md`, new `contract/the-meaning-and-relations.md`, and aligned cross-references in sibling docs | **Built** (docs reviewed by roles before code) |
| **c** | `#![no_std]` zero-dependency Rust native scan library (`bun:ffi`, arm64 + x86_64 AVX2 runtime dispatch + scalar fallback), Linux/musl proof, CI builds, macOS signed sibling, TS parity tests | Implemented (packaged and signed, `DI6`/`DI12`/`DI15`) |
| **d1** | Pure link parser (`src/kernel/links.ts`, path-link rules) + remove `doc.links[].target_id` rewriting in `src/server/types/fields.ts` | Implemented (first graph PR; works without a model) |
| **d2** | Format 17 schema (final once on `main`): internal nullable `atom.text_by`, `atom.text_via`, `bin_atom.text_by`, `bin_atom.text_via`, empty `atom_edge` (`(from_id, kind, anchor_key, to_id)`), `atom_link_pending`, `link_wake`, and `bin_link` tables with indexes (`atom_edge_ix_to`, `atom_edge_ix_link_one`, `atom_link_pending_ix_key`, `link_wake_ix_atom`), and `ST8` atom lines carrying `text_by`/`text_via` | Implemented (empty tables superseded by `d3a`–`d5`) |
| **d3a** | Write-time edges (`'link'`, `'ref'`, `'trigger'`), resolution, copy, Bin/kept-out demotion, and `ST8` link lines — as format 18, so that an Atom of format 17 stops (`ST12`) rather than writing notes without their links; with the fixture of format 17 (1 MiB / 500-link save bench) | Implemented |
| **d3b** | Bounded waking with `link_wake` (own security read) | Implemented |
| **d4** | `SR5`-style sweep | Implemented |
| **d5** | `links`, `backlinks` & `related` HTTP; `backlinks` & `related` MCP | Implemented |
| **d6** | Info sections (`"Replaced by"`, `"Takes the place of"`, `"Links to"`, `"Linked from"`, `"Related"`) | **Built** |
| **d7** | Pressable `[[Plan]]` note links in the sandboxed Markdown reader (blue resolved, dashed unresolved only when complete, `Create “<Name>”?` app `Sheet`, non-shifting bottom status, focus return on Cancel) | **Built** |
| **e** | Format 19: pluggable embedder config (default local Ollama no `A27`; typed/private-HTTP `A47`; outside HTTPS `A27`), Vault/`CL16` origin-bound keys, `store['vec_gen']`, `probe_vec` cosine check, `vec_queue` (`retry_at` +60 s) + `vec_state`, `atom_vec` (normal `ROWID` / `bytea`), two-road scan + live `content_hash` + `input_hash`, background `VecFiller`/`VecSync`, and server `VecRuntime` | **Built** (off by default, `DI14`; Settings › Search by meaning built) |
| **f** | `query` (`POST /api/v1/query` and MCP `query` tool): passages up to ~1,500 cp, `score`, 3-step `sure` (unmeasured models self-calibrate from 24 public pairs; `calibrated: false` keeps meaning-only hits `low`), deterministic word rescue (measured on the 50-question set), `found_by`, `meaning` status, up to 3 `related` atoms | **Built** — renamed from `ask` in one cut with no alias (`SM14`); works with or without a model |
| **g** | `⌘K` shell box integration (two-request flow with `~500 ms` pause; `"Close in meaning"`; pictures approved by owner before code) | **Built** — only calibrated `high`/`middling`, max 5, no scores/badges/yellow marks, silent on `off` (0 `/api/v1/query` calls via `meaningStatus`), `unavailable` (no rows, no notice), `catching_up` (ready rows shown, no notice) |
| **h** | Follow-on epic work (`SM13`–`SM17`, `GR8`–`GR10`, Format 20): door calibration, `ask` → `query` one-cut rename, lean 24/256 `queries:` split, offline public exam, visible-only tags + `#` tag search + pressable tag chips + `common`, quoted note titles, `supersedes:` bonds + `SM16` ranking/signs, `names` on `/links`, and bonds screens (`shell-bonds.test.ts`) | **Built** |

## Open questions for the owner

None blocking steps **a**–**g** or **d7**.

### Short-note / short-query margin calibration (`qwen3-embedding:0.6b`)

On short personal notes with 2–4 word queries, raw cosine scores sit lower than on long
documents, so the `0.55` floor alone hid clearly top-ranked matches. Adding a caller-scoped
relative lift (`score >= 0.35` and `score - fifth >= 0.15`, where `fifth` is the best score of
the fifth best distinct live-verified, post-filter visible atom; `low -> middling`, never `high`)
was measured first on the existing short/blind sets and then verified once on a fresh frozen
blind set authored independently (40 short English notes across 8 shared subjects of 5 notes each;
50 short 3–5 word queries: 22 EN answerable, 12 TR answerable, 11 EN unanswerable, 5 TR
unanswerable):

| Bucket | n | First right | `>= 0.55` shown | `>= 0.55` or `>= 0.35` & gap `>= 0.15` | Wrong shown |
| --- | ---: | ---: | ---: | ---: | ---: |
| EN answerable | 22 | 22/22 | 15/22 (68%) | 22/22 (100%) | 0 → 0 |
| TR answerable | 12 | 10/12 | 3/12 (25%) | 7/12 (58%) | 0 → 0 |
| Absent (right doc removed) | 34 | — | 0/34 | 3/34 (8.8%, all sibling-subject notes) | — |
| EN unanswerable | 11 | — | 0/11 | 1/11 (same-subject dough/starter) | — |
| TR unanswerable | 5 | — | 0/5 | 1/5 (same-subject fermentation/starter) | — |

One calibration check remains before fixing defaults for additional models:
1. Run a **fresh blind question set over documents other than our own** when certifying any new
   model's `(sure_high, sure_mid, sure_margin_floor, sure_margin_gap)` thresholds (and measure how
   `probe_vec` cosine moves across cold/warm and batch sizes).

### `SM15` measurement: 24 meaning doors + 256 words doors

Measured on the frozen public exam (`bench/find-eval/public-query-exam/`, `embeddinggemma-2:latest`,
16 docs / 56 queries; `372` door vectors at `q@24` vs `809` at `q@256`, `+117.5%`):

- **`q@24` baseline:** `34/47/48`, `nothing_sure=9`, `cw_top1=9`, `any_cw=29` (`un=6/7`).
- **`q@256` baseline:** `33/48/48`, `nothing_sure=8`, `cw_top1=11`, `any_cw=30` (`un=6/7`) —
  worse rank 1 and more confident-wrong hits for `+117.5%` door vectors.
- **Hybrid (`24` meaning doors + `256` words doors, `bm25_low_only`):** meaning-on unchanged
  (`34/47/48`, `ns=9`, `cw1=9`, `acw=29`), words-only improved rank 1 (`23/36/39` → `24/36/39`,
  zero extra `cw`).
- **Body-proximity door gate (left out):** gating door-triggered `middling` on
  `bestBody >= sureMid - m` was a wash on the public exam (`0/9` `cw_top1` hits on `q@24` came from
  `found_by: "queries"`; all 9 already had `bestBody >= sureMid`).
- **Fair RAM eviction (left out):** not needed while meaning stays capped at the first `24` listed
  doors per note.
