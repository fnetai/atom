---
tags:
  - atom
  - plan
  - search
  - semantic
  - graph
  - find
  - ask
  - ffi

summary: |
  Revised architecture and staged PR plan for Epic #233 ("Find anything — tree, words, meaning,
  and relations"), updated for the single-store design: no external Qdrant process and no separate
  graph database. Semantic vectors (`atom_vec`), the newest-first embedding queue (`vec_queue`),
  and relations (`atom_edge`, consolidated with `FL17` links) live directly in Atom's own store
  (SQLite normal `ROWID` table and stock PostgreSQL 16+ `bytea`, zero required extensions), off by
  default with zero idle cost (`DI14`). A tiny zero-crate Rust library loaded via `bun:ffi`
  accelerates exact `Int8` vector scans (0.70 ms at 50k × 1024-d, 7.3 ms at 500k × 1024-d on M4
  Max) with TypeScript as fallback and parity oracle. Embedding is always optional; every door —
  including the planned `ask` tool returning grounded passages with `sure` levels and up to 3
  caller-visible `related` atoms — answers without a model using words, forms, and partial word
  matching. English first; `qwen3-embedding:0.6b` is the reference model, not a fixed rule.
  Documents the Flownet native-library question at the top, Qdrant source findings pinned to commit
  `59dc45d1027ff33546093a6448b28a53d719544b`, measured model/speed/memory tables with honest
  limits, the two-road filter, live `content_hash` verification, and the small-PR sequence (a–g).

queries:
  - "How will avioos find anything by tree, words, meaning, and relations?"
  - "Why does Atom keep vectors and graph edges in one store without Qdrant?"
  - "How fast is exact Int8 scan with a zero-crate Rust bun:ffi library?"
  - "How does the planned ask tool work with and without an embedding model?"
  - "What did we take from Qdrant's source code?"
  - "How do atom_vec, vec_queue, and atom_edge work on SQLite and PostgreSQL?"
  - "Why must atom_vec use a normal ROWID table in SQLite?"
  - "How does live content_hash checking avoid silent passages on small edits?"
  - "Why does rank fusion hurt pure meaning queries?"
  - "When would Atom revisit an external vector index such as Qdrant?"
  - "How much disk and memory do 0, 1,000, and 100,000 atoms pay?"
  - "What is the PR sequence for meaning, graph, and ask?"

  - "find-anything"
  - "the-meaning-and-relations"
  - "atom_vec"
  - "vec_queue"
  - "atom_edge"
  - "ask tool"
  - "bun:ffi"
  - "Int8 scalar quantization"
  - "qwen3-embedding:0.6b"
  - "nomic-embed-text"
  - "frontmatter queries"
---

# Find anything: plan and design (Epic #233)

> **Status:** Lexical search evaluation (`bench/find-eval/`, `#235`) and lexical improvements
> (`#236`: word forms, local band ordering, and partial word matching) are built or in review.
> Meaning (`#238`), relations (`#237`), the native scan library, and `ask` are **approved for
> design and rules first** (see `../contract/the-meaning-and-relations.md`, rules `SM*` and `GR*`
> marked designed, not built).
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

- **One store.** No Qdrant child process, no embedded graph database. Vectors (`atom_vec`), the
  embedding queue (`vec_queue`), and relations (`atom_edge`, consolidated with `FL17` links) live
  in Atom's own SQLite or stock PostgreSQL 16+ database (zero required extensions).
- **Embedding is always optional.** Core lexical search, relations/backlinks, and `ask` all answer
  without a model. Turning a model on enriches the same door and answer shape.
- **Core, off by default.** No package store is required. Unconfigured instances spend zero vector
  bytes, zero queue timers, zero model RAM, and zero idle CPU (`DI14`).
- **Exchangeable model.** `qwen3-embedding:0.6b` (`1024-d`, Apache-2.0) via local Ollama is the
  reference model for measurements, not a hard-coded requirement. Any loopback/Unix-socket (or
  explicitly opted-in HTTPS) OpenAI-compatible or Ollama endpoint works behind `model_fp`.
- **Native code for hot loops.** Exact `Int8` vector scanning uses a tiny zero-crate Rust library
  loaded via `bun:ffi` (equal speed to Node-API with far less upkeep; TypeScript stays as fallback
  and parity oracle in tests).
- **No HNSW and no 1-bit quantization on day one.** Exact `Int8` scan via `bun:ffi` takes `7.3 ms`
  at 500k × 1024-d on M4 Max with zero recall loss; RAM, not CPU time, is the real limit.
- **No blind rank fusion by default.** In our trial, fusing meaning and word ranks hurt pure
  meaning queries sharply (rank 1 dropped from `6/12` to `1–2/12`). Meaning decides when a model is
  on, exact name hits go first, and words answer alone when the model is off.

---

## 2. What we learned from our own knowledge base and Qdrant

### 2.1 Lessons from another knowledge base of ours (internal lessons, general rules)

1. **Questions at the head of each document** (`queries:` in Markdown frontmatter) mattered more
   than the choice of embedding model. Each question is stored as its own `kind = 'question'`
   vector row that matches queries and points to the atom, and is never returned as a passage.
2. **Scores must reach the caller**, or nearest neighbours look like confident answers. We map
   calibrated per-model scores to three `sure` steps (`high`, `middling`, `low`) and lead with a
   plain warning when the best hit is `low`.
3. **At most two passages per document**, prefixed with the atom title and heading when embedded.
   Bullet lists of links make poor passages and are skipped during chunking; relations surface
   those links under `related` instead.
4. **Fusing with word search hurt pure meaning** (three regressions in that system, reproduced in
   our own trial below).

### 2.2 Qdrant source findings (pinned commit `59dc45d1027ff33546093a6448b28a53d719544b`)

Base URL: `https://github.com/qdrant/qdrant/blob/59dc45d1027ff33546093a6448b28a53d719544b/`

| Technique | Source lines | What Atom takes / skips |
| --- | --- | --- |
| Scalar `u8` / `Int8` quantization | `lib/quantization/src/encoded_vectors_u8.rs#L109-L117`, `#L215-L245`, `#L953-L959` | **Take:** aligned vector dimension padding + unsigned `[0, 127]` or signed `[-127, 127]` compact byte layout. **Adapt:** Qdrant uses a global `(alpha, offset)` per segment; Atom uses a **per-vector `float32` scale** (`dim + 4` bytes) so incremental writes need zero global calibration rebuilds when outliers arrive. |
| ARM NEON `u8` dot product | `lib/quantization/cpp/neon.c#L11-L29` (Rust: `lib/segment/src/spaces/metric_uint/neon/dot.rs`) | **Reference:** 18 lines (`vld1q_u8`, `vmull_u8`, `vpadalq_u16`, `vaddvq_u32`). On arm64 Rust auto-vectorizes this loop cleanly. |
| x86_64 AVX2 `u8` dot product | `lib/quantization/cpp/avx2.c#L25-L63` (Rust: `lib/segment/src/spaces/metric_uint/avx2/dot.rs#L9-L65`) | **Take pattern:** `_mm256_maddubs_epi16` (unsigned × signed avoids sign overflow when values sit in `[0, 127]`), widened to `i32`, 16-byte tail. |
| Runtime CPU dispatch | `lib/quantization/src/encoded_vectors_u8.rs#L917-L951` | **Take:** dispatch `avx2` on x86_64, `neon` on arm64, scalar fallback elsewhere. Skip AVX-512 VNNI until needed. |
| Binary quantization (1-bit) | `lib/quantization/src/encoded_vectors_binary.rs#L36-L68`, `#L102-L115`; `lib/quantization/cpp/neon.c#L31-L52` | **Skip for now:** branchless bit packing and `veorq_u8`+`vcntq_u8` are clean, and kept in reserve, but exact `Int8` via `bun:ffi` is already fast enough at 500k+ rows. |
| Plain-scan bypass | `lib/segment/src/index/hnsw_index/hnsw/read_view/dispatch.rs#L48-L85`; `lib/segment/src/index/hnsw_index/hnsw.rs#L193-L217` | **Take:** dense `u32` internal slot IDs and direct filtered plain scan. Skip HNSW entirely. |
| Payload filtering | `lib/segment/src/index/struct_payload_index/read_view/filtering.rs#L46-L75` | **Take:** compact bitset / sorted `u32` slot list handed into the scan loop before dot products. |
| Tombstone deletes | `lib/segment/src/segment/segment_ops.rs#L651-L674`, `#L709-L710` | **Take:** O(1) delete flips a bit in `deleted` bitset without shifting dense arrays; compact in background when dead ratio exceeds threshold (e.g. `> 20%` and `> 1,000` slots). Skip Qdrant's multi-segment proxy/CoW optimizer. |
| Oversampling | `lib/segment/src/index/vector_index_search_common.rs#L14-L44` | Not needed while scanning exact `Int8`; applies only if an approximate layer is ever added. |

---

## 3. Measured numbers and honest limits

### 3.1 Model trial (50 `docs` questions, 1,557 passages, local Ollama, exact scan)

Environment: Apple M4 Max, 64 GB RAM, macOS arm64, `127ef0cf`, frozen 50-document corpus cut at
headings with title and heading prefixed to each passage. Metric: wanted document in top `1 / 3 / 10`.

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
  uses three calibrated steps per `model_fp` (`high`, `middling`, `low`) rather than one cutoff.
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

### 3.2 Native scan benchmark (zero-crate Rust library, 398 KB, top-20, M4 Max, Bun 1.5.0)

One safe function validating slice lengths at entry, taking an allowed-row bit mask, matching
TypeScript results and scores identically across all 12 cases (medians):

| Case (`1024-d Int8`) | TypeScript | `bun:ffi` | Node-API |
| --- | ---: | ---: | ---: |
| `50,000` rows | `34.0 ms` | **`0.70 ms`** | `0.71 ms` |
| `500,000` rows | `350 ms` (1 run) | **`7.3 ms`** | `7.4 ms` |
| `500,000` rows (`1/20` allowed) | `19.3 ms` | **`1.4 ms`** | `1.6 ms` |

- **Binding choice:** `bun:ffi` and Node-API tie on speed. `bun:ffi` avoids a hand-written Node-API
  binding layer and Windows import-library plumbing. (We evaluate Bun's `"experimental"` label on
  measured behaviour and upkeep, not the label alone.)
- **Single-binary signing note (measured on macOS arm64, Bun 1.5.0):** a `.dylib` imported with
  `{ type: "file" }` and loaded via `dlopen` works inside `bun build --compile` even after the
  source file is removed. Under hardened runtime with `allow-jit` only, macOS rejects ad-hoc
  signed libraries (*"mapping process and mapped file have different Team IDs"*): the library must
  be signed with our Team ID before embedding. Linux `noexec` temp directories remain an open
  packaging check (fallback to TypeScript if loading fails).

### 3.3 SQLite schema cliff & graph benchmark (M4 Max, Bun 1.5.0, SQLite 3.54.0)

- **Critical SQLite finding (`dbstat`, 4 KiB pages):** `WITHOUT ROWID` caps inline cell payload
  below ~999 B and spills every `1024-d Int8` row (`1,028 B`) onto a 4 KiB overflow page
  (`4.47 MiB` vs `1.31 MiB` per 1,000 rows — **3.41× bloat**). **`atom_vec` MUST be a normal
  `ROWID` table.**
- **Graph snapshot benchmark (WAL SQLite + pure TS CSR typed arrays):** at **50,000 nodes /
  149,985 edges** (`5.09 MiB` DB): load `9.3 ms`, WCC `1.86 ms`, iterative Tarjan SCC `2.30 ms`,
  k-core `3.19 ms`, PageRank (20 iters) `15.26 ms` (**`22.6 ms` total compute**), and 6-step
  sparse PPR `8.61 ms` (`27,538` visited). Request-time `related`/`backlinks` use bounded indexed
  BFS / sparse PPR rather than per-request full CSR loads.

### 3.4 Disk and RAM budget (`Int8`, avg ~2.5 rows/atom)

| Atoms | Off (`DI14`) | On @ `768-d Int8` (`772 B/vec`) | On @ `1024-d Int8` (`1,028 B/vec`) |
| --- | --- | --- | --- |
| **0** | `0` disk / `0` RAM / `0` timers | `0` | `0` |
| **1,000** (~2,500 rows) | `0` | ~`2.0 MiB` DB / ~`1.9 MiB` RAM | ~`2.6 MiB` DB / ~`2.5 MiB` RAM |
| **100,000** (~250,000 rows) | `0` | ~`210 MiB` DB / ~`185 MiB` RAM | ~`275 MiB` DB / ~`250 MiB` RAM |

*(Includes ~10–15% SQLite index/page overhead on a normal `ROWID` table; RAM holds dense matrices
with `deleted` bitset. Cold load of 250k × 768-d rows is ~200–300 ms from SQLite on M4 Max — loaded
asynchronously so startup and word search are never blocked.)*

---

## 4. Storage, queue, lifecycle, and filtering

### 4.1 Store tables (next free format after Format 16)

Both tables are derived from `atom`, excluded from `ST8` exports/imports, and mirrored identically
on SQLite and PostgreSQL (`COLLATE "C"` on text keys, `bytea` for `vec`, `double precision` for
`weight`).

- **`atom_vec` (SQLite normal `ROWID` table, PG plain table):**
  `(atom_id, chunk_idx)` PK, `kind` (`'passage' | 'question'`), `path_key` (which `search: true`
  path the offsets count in), `start_u16`, `end_u16`, `heading_u16` (UTF-16 code units matching
  `SR8`/`SR9`), `vec` (`blob` / `bytea`), `content_hash` (`sha256` of embedded text).
  **No plaintext copy of passages or headings is stored.** Dense RAM `slot: 0..N-1` is assigned in
  memory (never tied to SQLite `rowid`, which shifts on `VACUUM` and does not exist on PG). Max
  **`128` rows per atom** (covering ~113 KB Markdown files at ~90 chunks plus up to `24`
  `kind = 'question'` frontmatter rows kept separate so questions never evict body passages).
- **`vec_queue` (`STRICT, WITHOUT ROWID` on SQLite):** `(atom_id PK, updated_at)`. Model state
  lives in `store['vec_model']` (`{ model_id, dim, quant, prefix_id, sure_high, sure_mid, version }`).
- **`atom_edge` (`STRICT, WITHOUT ROWID` on SQLite, consolidated with `FL17`):**
  `(from_id, to_id, kind)` PK with `check (from_id != to_id)` and `weight > 0`, plus index
  `atom_edge_ix_to (to_id, kind, from_id)`. Kinds: `'link'`, `'ref'`, `'trigger'` (`parent` is
  read directly from `atom.parent_id` without duplication). Hard exclusions enforced in-tx:
  `share` (`atom.rbac*`), `runs`, `firings`, all `SECRET_FOLDERS`, `governedSecret` grant lists.
  Capped at `<= 500` edges per atom per kind.

### 4.2 Lifecycle and live `content_hash` verification

- **Write (create/update):** keep existing `atom_vec` rows so a small edit never silences 89
  unchanged passages; enqueue `atom_id` in `vec_queue`. Words (`atom_text`) and `atom_edge`
  (`link` resolved **only against atoms the writer can `atom.get`**, preventing secret-name
  existence oracles) update in the same transaction.
- **Read-time freshness:** cut the live doc's chunks using the same O(n) chunker. Check
  `content_hash` at stored `(start_u16, end_u16)` first (fast path); if text shifted above it,
  match `content_hash` against the live doc's hashed chunks. Match → true live passage; miss →
  drop row. Zero stale text can ever be returned.
- **Move / Delete / Bin / Draft:** ordinary move touches neither `atom_vec` nor `atom_edge`.
  Move into `SECRET_FOLDERS`/`governedSecret`, delete, or `moveToBin` removes all `atom_vec`,
  `vec_queue`, and incoming/outgoing `atom_edge` rows in the same transaction. Move out of a
  secret folder or Bin restore enqueues into `vec_queue` and re-extracts outgoing edges. Drafts
  are never indexed.
- **Model change (`model_fp` mismatch):** clear `atom_vec`, update `store['vec_model']`, enqueue
  searchable non-secret atoms newest-first in bounded batches.
- **Multi-process RAM matrix sync:** each replica tails `change.number > lastSeq` (`C1`–`C9`) to
  flip `deleted` bits, load updated vectors, or reset on `vec_model` change. Live `content_hash`
  + `SC10` prevents wrong or hidden passages during brief lag.

### 4.3 Two-road filtering (filter cost matters more than scan cost)

Because the native exact scan takes only `0.7–7.3 ms`, pre-resolving permissions across 20k–100k
atoms would dominate latency. Search therefore takes two roads:
- **Narrow road** (`under`, narrow `scope.atoms`, or place count below threshold): resolve
  allowed atoms first and hand a sorted `Uint32Array` of slots (or compact bitset) to the scan.
- **Wide road** (whole store or large place): scan **all** living slots, pull top candidates in
  chunks, and check `SC10`/`W3`/`W14`/`MC8` + live `content_hash` in score order until `limit`
  visible passages are collected or `LIST_LOOK_AT_MOST` (`2,000`) closed answers are spent.
  Discloses only what `SR12` already admits (bounded latency and `more: true` if cut short);
  never emits hidden counts or pre-filter ranks.

### 4.4 `catching_up` and embedder timeouts

- Never expose global `EXISTS (SELECT 1 FROM vec_queue)`. Report `meaning: "catching_up"` only
  when a global `vec_model` rebuild is running OR a bounded check (`<= 64` rows) finds a dirty
  atom the caller can `atom.get` inside their scope.
- Status enum: `"on" | "off" | "catching_up" | "unavailable"`.
- Query embedding timeout: **`300 ms`** in the `⌘K` box (returns words immediately); **`5 s`** in
  `ask` (tolerating cold local Ollama model load). On timeout/error, answer with words and
  `meaning: "unavailable"`.

---

## 5. When we would revisit an external vector index (Qdrant / `pgvector`)

Qdrant (`#239`) and the earlier package-store delivery model are deferred and kept off the
critical path. We would revisit an external vector index or optional `pgvector` HNSW accelerator
only if a **measured** limit fires on real workloads: a single workspace grows past what fits
comfortably in RAM (roughly `> 500k–1M` `Int8` chunks, `~0.5–1 GiB` per replica), sustained
concurrent semantic queries push `p99 > 250 ms` even with the native `bun:ffi` scan, or a
multi-replica PostgreSQL cluster exceeds per-pod vector memory or `bytea` scan bandwidth. Until
then, keeping a thin `VectorIndex` seam (`upsert`, `remove`, `search` returning opaque
`{ atom_id, chunk_idx, score }` IDs only) leaves that door open with zero extra machinery today.

---

## 6. Staged PR sequence

Small PRs, rules first, each reviewed and preflighted before merge:

| Step | Scope | Owner / Note |
| --- | --- | --- |
| **a** | Pure code-move split of search code out of `src/kernel/kernel.ts` and `src/kernel/postgres.ts` into `src/kernel/search/` (`sqlite*.ts` / `postgres*.ts`), zero behaviour change | Starts right after partial word fallback lands on `main`, so `atom_vec` and `atom_edge` land in small focused modules |
| **b** | Design & rules: this updated `plan/find-anything.md` and new `contract/the-meaning-and-relations.md` (designed, not built) | Docs only; reviewed by roles before code |
| **c** | Zero-crate Rust native scan library (`bun:ffi`, arm64 + x86_64 AVX2 runtime dispatch + scalar fallback), CI builds, macOS signing, TS parity tests | Release workflow and cross-target packaging |
| **d** | Text link parsing (`[[names]]` + Markdown links, `FL17` consolidated) and `atom_edge`, backlinks, `related` (works without a model) | First graph PR; writer-visible resolution |
| **e** | Pluggable HTTP/Unix embedder config, newest-first resumable `vec_queue`, `atom_vec` (normal `ROWID` / `bytea`), two-road scan with live `content_hash` | Off by default (`DI14`), remote HTTPS explicit opt-in with `A27` proof |
| **f** | `ask` (`POST /api/v1/ask` and MCP `ask` tool): passages up to ~1,500 cp, `score`, 3-step `sure`, `found_by`, `meaning` status, up to 3 `related` atoms | Works with or without a model |
| **g** | `⌘K` shell box integration (pictures approved by owner before code) | Meaning hits below word hits under their own heading, never above an exact name |

## Open questions for the owner

None blocking steps **a**–**f**. Two checks remain before fixing defaults:
1. Run a **fresh blind question set over documents other than our own** to confirm `sure`
   thresholds and the default recommended model.
2. Approve pictures for step **g** (`⌘K` box layout with meaning hits) before shell code starts.
