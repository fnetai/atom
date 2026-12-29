---
tags:
  - atom
  - plan
  - search
  - semantic
  - graph
  - find
  - qdrant
  - package-store
  - contribution-points

summary: |
  Analysis and staged implementation plan for Epic #233 ("Find anything — the tree, search,
  meaning and relations"), prioritized **English first** with pluggable adapter and per-language
  analyzer seams, and aligned with the VS Code package-store model in
  `plan/store-and-repositories.md` (`PK1`–`PK22`): a small core (lexical search, scoped tree,
  place-scoped agent search, host contribution-point interfaces, live `W3`/`W14`/`SC10`/`SR12`/
  `MC8`/`MC9` enforcement, and generic shell discovery chrome) plus on-demand, full-trust packages
  (until a sandbox exists per `PK14`; only `app` frames are isolated today) behind declarative
  contribution points (`search.provider`, `embedder`, `service`, `mcp.tools`) for graph (`#237`),
  semantic search (`#238`), embedders (`#238`), and optional Qdrant (`v1.20.4`, `Apache-2.0`,
  `#239`, superseding `avioos vector install`).
  Audits today's SQLite and PostgreSQL search stack (`SR1`–`SR12`, `SC6`–`SC13`, and
  `FL1`–`FL4`/`FL9`/`FL11`–`FL12`/`FL17` from `the-files.md`), documents gaps, compares local
  embedding models (English-first benchmark plus a small non-blocking EN+TR smoke check, with
  verified licenses), exact KNN in SQLite/PostgreSQL vs optional Qdrant, snapshot graph
  algorithms (WCC, SCC, k-core, PageRank, PPR), the full threat model, the built Part 1
  evaluation harness (`bench/find-eval/`), and the six-part PR roadmap.

queries:
  # Questions
  - "How will avioos find anything by tree, words, meaning and relations?"
  - "What is the plan for Epic #233?"
  - "Which parts of find-anything are in the core and which are packages?"
  - "What contribution points do find packages use in avioos?"
  - "What does each find package manifest declare?"
  - "How does find-anything align with store-and-repositories.md and PK1-PK22?"
  - "Why is avioos vector install superseded by a Qdrant service package?"
  - "Why are embedder, Qdrant, and graph packages full trust under PK14?"
  - "Why are find and service packages never auto-updated under PK15?"
  - "Do search.provider and mcp.tools packages run in Atom's process?"
  - "Why does Qdrant exceed G19's 10 MiB default archive limit?"
  - "Should atom_edge and atom_vec live in the core store or package-owned SQLite files?"
  - "When do semantic search, embedder, Qdrant, and graph packages activate (PK21)?"
  - "Which local embedding models are fastest and strongest for English in avioos?"
  - "How can multilingual support be added later without reworking English-first search?"
  - "What is the license of each embedding model considered for avioos?"
  - "How does avioos run local embeddings with zero dependencies?"
  - "How fast is exact KNN in SQLite vs Qdrant?"
  - "Should avioos use a normal ROWID table or WITHOUT ROWID for vector BLOBs in SQLite?"
  - "Should avioos use an embedded graph database or compute graph algorithms on SQLite?"
  - "Why can't place-scoped agents call atom_search today?"
  - "Why does mixed-accent search miss café öğrenci?"
  - "Why does Turkish search miss suffixed words?"
  - "How are Markdown files chunked for semantic search?"
  - "How does Qdrant run as an optional service package in avioos?"
  - "How does semantic search avoid violating W3 and W14 permissions?"
  - "Why is global BM25 or global PageRank unsafe in avioos?"
  - "How does find-anything coordinate with FL1-FL4, FL9, and FL17 in the-files.md?"
  - "How does the search evaluation benchmark (bench/find-eval/) work?"
  - "How will optional Qdrant be configured in a PostgreSQL cluster?"

  # Noun/keyword phrases
  - "find-anything"
  - "Epic #233"
  - "search.provider"
  - "embedder contribution point"
  - "mcp.tools contribution point"
  - "Qdrant service package"
  - "PK14 full trust"
  - "PK20 contribution points"
  - "PK21 activation on demand"
  - "AVIOOS_FILES_LIMIT"
  - "413 files.too_large"
  - "exact KNN"
  - "Int8 scalar quantization"
  - "WITHOUT ROWID overflow"
  - "Qwen3-Embedding-0.6B"
  - "nomic-embed-text-v1.5"
  - "nomic-embed-text-v2-moe"
  - "multilingual-e5-small"
  - "reciprocal rank fusion"
  - "atom_edge"
  - "atom_vec"
  - "Personalized PageRank"
  - "WCC SCC k-core PageRank"
  - "caller-visible ranking"

  # Imperative/task forms
  - "Add semantic search to Atom"
  - "Add graph relations and backlinks to Atom"
  - "Search inside one folder or subtree"
  - "Enable scoped search for agents"

  # Symptoms
  - "English-only embedding models miss Turkish queries"
  - "Recently touched trivial notes outrank older relevant notes in search"
  - "PostgreSQL text search sorts large GIN matches by seq DESC"
  - "Agent receives permission.denied when calling atom_search with a place-scoped token"
  - "1024-d Int8 vectors bloat SQLite when stored in a WITHOUT ROWID table"
---

# Find anything: analysis and plan (Epic #233)

> Status: **Part 1 (`#235`) and its `FL9` `files` slice (`#249`) are built** in `bench/find-eval/`.
> **Parts 2–6 (`#236`–`#240`) are design-only and on hold** pending the package-store contract
> and Package Store Part 6 contribution points (`store-and-repositories.md`, `PK1`–`PK22`, designed
> and kept by the owner on 2026-12-21; no `PK*` rule is built yet).
> Priority: **English first** — optimize and measure for English; keep the `Embedder` adapter and
> per-language analyzer seams pluggable so multilingual support (Turkish and others) adds cleanly
> later without rework. Existing `SC9` Turkish `I/ı/İ/i` folding remains intact.
> Coordinates with `store-and-repositories.md` (`PK1`–`PK22`), `../contract/the-files.md`
> (`FL1`–`FL18`), `../contract/the-search.md` (`SR1`–`SR12`), and
> `../contract/the-shell-screens.md` (`SC6`–`SC13`).

## Goal and non-negotiable principles

A person or an agent finds what they look for in avioos — by **where it lives** (the tree), by
**its words** (lexical search), by **its meaning** (semantic vectors), and by **what it is related
to** (graph) — fast, private, and never showing or leaking what they may not see.

Every stage obeys the six principles fixed in Epic #233:

1. **The tree is the source of truth.** Every index (words, vectors, graph views, Qdrant) is
   derived from atoms, excluded from `ST8` exports/imports (`CL6`), and can be dropped and rebuilt
   from atoms.
2. **Permissions hold at every layer.** `W3`/`W14`/`SC10`/`SR12` apply to every result, snippet,
   vector neighbour, graph edge, centrality score, and count; protected folders are never indexed
   for words, meaning, or relations; no layer becomes an existence oracle.
3. **Small core, packages through one door.** Word search, the scoped tree, and the host
   contribution-point interfaces stay in the small core on the existing store (SQLite on one node,
   PostgreSQL 16+ in a cluster with zero required extensions). Meaning, embedders, optional Qdrant
   (`Apache-2.0`), and graph algorithms are optional, on-demand **packages** installed and updated
   through the package store (`PK11`, `PK13`–`PK15`, `PK20`–`PK22`, `DI14`) behind contribution
   points (`search.provider`, `embedder`, `service`, `mcp.tools`). The core knows no package by
   name.
4. **One store, graph algorithms on it.** No embedded graph database. Relations live in the store;
   WCC, SCC, k-core, PageRank, and Personalized PageRank run on an in-memory snapshot.
5. **Measured (English first).** A fixed English-first evaluation set (plus a small non-blocking
   multilingual regression slice) and hard metrics (recall@k, MRR, nDCG@k, p50/p99, index size,
   rebuild time, idle cost, privacy gate) decide every change before and after.
6. **Agents are first-class finders.** MCP tools for scoped tree search, meaning, and relations run
   under the same places (`AG2`), holds (`AG9`), rates (`AG17`/`SR11`/`MC10`), hard bans (`MC8`),
   and untrusted framing (`MC9`).

---

## 1. Today (verified against `main` at `b9d9265`)

### 1.1 Store schema and write path (SQLite Formats 12–13 & PostgreSQL)

| Component | SQLite (`src/kernel/store.ts`, `src/kernel/kernel.ts`) | PostgreSQL (`src/kernel/postgres.ts`) |
| --- | --- | --- |
| Folded / stripped name keys (`SC9`, `SR1`) | `name_key (word, key, id)` `STRICT, WITHOUT ROWID` (`word`: `0`=folded whole, `1`=folded word suffix, `2`=stripped whole, `3`=stripped word suffix) | `name_key (word smallint, key text COLLATE "C", id text COLLATE "C")` PK `(word, key, id)` |
| Substring name index (`SC9`, `SR1`) | `name_text` FTS5 virtual table (`name, plain, content='', contentless_delete=1, tokenize='trigram'`) + `name_row (id, row)` + `atom_ix_name_row` | `name_text (id, name, plain, name_trgm text[], plain_trgm text[])` with GIN indexes `name_text_ix_trgm` and `name_text_ix_plain_trgm` (exact 3-codepoint trigrams from `trigramsOf` in `src/kernel/text.ts`) |
| 1-edit typo keys (`SR2`) | `name_del (del, id)` `STRICT, WITHOUT ROWID` (words 3–25 chars, stripped) | `name_del (del text COLLATE "C", id text COLLATE "C")` PK `(del, id)` |
| Body text word index (`SR4`, `SR5`) | `atom_text` FTS5 virtual table (`body, content='', contentless_delete=1, prefix='3', tokenize="unicode61 remove_diacritics 0 categories 'L* N* Co M*'"`) + `atom_text_row (id, row)` + `atom_ix_text_row` | `atom_text (id, seq bigint, tsv tsvector)` with GIN index `atom_text_ix_tsv` (bounded tokens `<= 2,000` UTF-8 bytes via `pgTokensOf` + `array_to_tsvector`) |
| Type search sweep state (`SR5`) | `type_search (type, fingerprint)` `STRICT, WITHOUT ROWID`; async sweeper `src/server/search/sweep.ts` using bounds in `src/kernel/text.ts` (`SWEEP_ATOMS_LIMIT = 1000`, `SWEEP_TEXT_BYTES = 4 MiB`, `SWEEP_DOC_BYTES = 64 MiB`) | `type_search (type text COLLATE "C", fingerprint text COLLATE "C")` PK `(type)` |
| Secret exclusion (`SC12`, `W14`) | `SECRET_FOLDERS` (`src/server/atoms.ts`: `sign-in`, `sessions`, `tokens`, `idps`, `uploads`, `archives`, `firings`, `runs`, `vault`, `agents`, `held`) excluded on write and filtered on read | Identical exclusion and read-time check |
| Recent Format & Files progress (`the-files.md`) | **Format 12** (`FL5`–`FL9` and `FL10` Part 3, built in `#248`): closed 5-URN allowlist (`type/atom.file`, `.markdown`, `.text`, `.json`, `.yaml`) + bounded `doc.fields` frontmatter projection. MCP file tools (`FL11`–`FL12`, built in `#250`). Part 1 evaluation harness (`#235`) + `FL9` `files` slice built in `bench/find-eval/` (`#246`, `#249`). **Format 13** (`FL10` Part 5 / `FL14`, built in `#254`): reserved `@avioos` scope and built-in Text/JSON/YAML apps. | Same Format 12 and Format 13 steps (`FL9`, `FL10`, `FL14`). |

### 1.2 Query pipeline, ranking, limits, and doors

- **Kernel (`#findAsInner` in `src/kernel/kernel.ts`, `#findAsPg` in `src/kernel/postgres.ts`):**
  1. Validates `q` (1..100 code points after trim, no control chars `U+0000..001F`/`U+007F`), `in` (`"names" | "text" | "all"`), `limit` (1..50, default 20), and at most **8 words** (`SEARCH_WORDS_MAX = 8`, checked even when `in: "names"`).
  2. Folding (`src/kernel/fold.ts`): NFC compose, simple case fold aligned with SQLite FTS5 (`UNLIKE` table), Turkish `I`/`ı`/`İ`/`i` → `i`. `SR1` accent stripping applies one-way to Latin, Greek, and Cyrillic scripts (`Mn` marks only) for the **whole query** (`hasAccents(said)`).
  3. **Tier order (hard):** (1) name exact (`equal`), (2) name prefix (`begins`), (3) name word-prefix (`word`), (4) name substring (`holds`, `q >= 3` chars), (5) body text (`atom_text`, all words required, last word `>= 3` chars is a prefix), (6) near tier (1-edit Damerau-Levenshtein via `name_del` for single word 4..24 chars).
  4. **Within-tier order (`SR3`, `SR7`):** caller's own directory (`from`) first, then shorter name length (name & near tiers only), then newest `updated_at`, then `id`. Body text rows are read in `rowid desc` / `seq desc` order (last written first). **Zero global corpus statistics (no BM25/IDF).**
  5. **Budget (`SC11`, `SR11`):** shared cap `FIND_READS = 1000` visible matches from at most `LIST_LOOK_AT_MOST = 2000` index rows across all tiers, `<= limit` docs parsed for `buildPassage` (`PASSAGE_LIMIT = 160` code points in `src/kernel/text.ts`).
- **HTTP (`src/server/search/find.ts`, `src/server/search/routes.ts`):** `POST /api/v1/search` with `{ q, limit?, in? }`, `Cache-Control: no-store`, `nosniff`, `W11` origin/guard check for sessions, `SearchRate` (`10/s` per user per Atom, `429 search.too_many`). Refuses guests and any token with `scope.atoms !== null` (both place-scoped personal/agent tokens and sandboxed app frame tokens, `SH10`/`SH18`) or missing `atom.get` (`403 permission.denied`). Excludes `settings/sign-in` when `asker.agent !== undefined` (`find.ts:169`).
- **MCP (`src/server/mcp/tools.ts`):** `atom_search` (`{ q, limit?, in? }`) shares `SearchRate`, omits itself from `tools/list` when `scope.atoms !== null` (`tools.ts:310-311`), returns `toolDomainError("permission.denied", { permission: "atom.get" })` on direct call (`tools.ts:660`), excludes `SECRET_FOLDERS`/`governedSecret`, **unconditionally** excludes `settings/sign-in` for **all** `/mcp` callers (`tools.ts:673`, stricter than `find.ts:169` per `MC8`), records `agentReads`, and wraps results in `MC9` untrusted framing (`frameListPayload`).
- **Shell (`src/shell/views/find.tsx`):** `⌘K` / `Ctrl+K` modal dialog with instant local matching for Places, Actions (`Stop all agents`), and Apps; `DEBOUNCE_MS = 120` ms with `AbortController` for `POST /api/v1/search`; `<Marked>` slices UTF-16 ranges before applying `plainShown` (`MK13`) inside `<bdi dir="auto">`; zero browser storage.

### 1.3 Existing edge sources (for graph work)

Atom holds these natural relation classes in the store:
1. **Containment (`parent`):** `atom.parent_id` and materialized `atom.path` (`H1`–`H20`).
2. **Typed references (`ref`):** `doc.paths` entries with `ref: true` (`T1`, `T5`, `T10` in `the-types.md`).
3. **Wiki-links (`link`):** planned `doc.links: Array<{ target_id: Id, label?: string }>` (`<= 500` per note, `FL17` in `the-files.md`, deferred until after Part 6 of Files).
4. **Triggers (`trigger`):** `trigger` seed atoms (`urn: type/trigger` in `seed/system.yaml`) targeting places/flows (`TR1`–`TR24`). Note: `triggers` is **not** in `SECRET_FOLDERS`, whereas `firings` and `runs` (`urn: type/run`) **are** in `SECRET_FOLDERS` (`src/server/atoms.ts:17`).
5. **Access grants (`atom.rbac`, `atom.rbac.user`, `atom.rbac.group`):** kept separate from the general graph table (see §4.1).

---

## 2. Gaps vs. "excellent"

| Dimension | Today's limitation | Impact on users and agents | Plan |
| --- | --- | --- | --- |
| **English morphology & later locales** | No English stemming/inflection (`running`/`runs`/`run`, `deploying`/`deployment`) exists today. `SC9` already folds `I`/`ı`/`İ`/`i` → `i` and `SR1` strips `ç/ğ/ö/ş/ü` for Latin/Greek/Cyrillic, though `hasAccents` is all-or-nothing across the whole query (`café ogrenci` misses `café öğrenci`), `ß`/`æ`/`ø`/`ł`/`đ` do not fold, Turkish agglutination fails exact match, and CJK/Thai lack segmentation (`the-search.md`). | Inflected English queries miss relevant documents; additional locales will need pluggable analysis later. | Part 2 (pluggable per-language analyzer seam starting with **English stemming/inflection**; keep existing `SC9` folding intact). Deferred later: mixed-accent per-term `SR1` refinement, Turkish agglutinative morphology, and CJK/Thai segmentation. |
| **Typos** | `SR2` only forgives 1 edit on a **single-word** query (4..24 chars) against **names** only. Multi-word queries (`kira sozlesmsi`) and body text get zero typo forgiveness. | Everyday typing slips in notes or multi-word searches fail completely. | Part 2 (bounded per-word deletion lookup with a hard cap on total deletion keys and rows under `FIND_READS = 1000`, ranked strictly below exact matches). |
| **Prefixes & SQL parity** | Only the **last** word (`>= 3` chars) is a prefix. On PostgreSQL, `SELECT id FROM atom_text WHERE tsv @@ ... ORDER BY seq DESC LIMIT N` (`src/kernel/postgres.ts:3065-3070`) uses GIN on `tsv` **without** `seq` ordering (line `323` intentionally avoids a competing `seq DESC` B-tree index that invites backward full-table scans). | Slow p99 tail on common terms in PostgreSQL clusters; `doc inv` fails to prefix-match `document invoice`. | Part 2 (bounded zero-extension PostgreSQL candidate strategy matching `CL2`/`CL4`; optional extensions like `pg_trgm`/`RUM` are **never** baseline requirements — `RUM` is not shipped with stock PG 16 and `pg_trgm` requires `CREATE EXTENSION`). |
| **Ranking quality** | `SR7` returns body matches strictly newest-written-first to avoid leaking hidden-atom counts via global BM25. A trivial note touched today always beats the authoritative guide written last month. | Search feels random once a workspace holds more than a few hundred notes. | Part 2 (caller-safe **local** scoring over the fetched visible set: title/heading/tag/field weights, per-atom normalized TF, term proximity, exact-accent bonus — zero global or cross-user IDF) & Part 3/4 (RRF hybrid with caller-visible PPR + vectors). |
| **Snippets & file content** | `buildPassage` returns one 160-code-point window collapsed to spaces, ignoring Markdown headings/lines. `FL9` caps indexed text at 64 KiB/atom, so long documents lose their tail. No structured filters (`type`, `under`, `updated_after`). | Long Markdown files appear without the matching heading/section; users cannot narrow to a folder or type. | Part 2 (`under` / `type` / `updated_after` filters, heading-aware multi-span passage, shared permission helper preserving `MC8` unconditional `settings/sign-in` ban); Part 4 (section-aware chunking for semantic search). |
| **Tree scoping & discovery** | No `under: <id>` scope in `POST /api/v1/search` or `atom_search`. Hidden system roots (`FL2`) and locked protected folders (`FL4`) must stay consistent with search. `⌘K` cannot browse related atoms. | A user inside a large project folder cannot restrict search to that folder without burning `FIND_READS = 1000` on unrelated atoms. | Part 2 (indexed subtree-scoped search, never post-filtering global `FIND_READS`) & Part 6 (shell `Related` + filter chips). |
| **Agents & MCP** | `scope.atoms !== null` **blocks** `POST /api/v1/search` and MCP `atom_search` completely (`src/server/search/find.ts:90`, `src/server/mcp/tools.ts:660`). Agents have no semantic, relation, or backlink tools. | Least-privilege place-scoped agents (`AG2`) must crawl `atom_list_children` one folder at a time instead of searching their allowed place. | Part 2 (place-scoped `atom_search` restricted strictly inside `scope.atoms`, keeping `SH10`/`SH18` app frame tokens refused!) & Part 6 (`atom_find_semantic`, `atom_related`, `atom_backlinks`). |
| **Findability modes** | Structured answer sheets (`.justai/` with `queries`, `tags`, `summary`) distinguish `semantic`, `text`, `glob`, and `list` modes so agents never confuse "ranked low" with "does not exist." | Agents cannot tell whether an empty/partial Atom search hit `FIND_READS` or matched nothing. | Part 2 (explicit `in` mode + clear `more` / truncation indicator) & Part 6 (MCP parity). |

---

## 3. Meaning (semantic search)

### 3.1 Candidate local embedding models and verified licenses (English first)

Because avioos's documents and primary corpus are **English first**, candidate defaults are ranked
for **English quality, size, and speed** behind a pluggable `Embedder` adapter (`model_fp` rebuild
tracking in `store`) so swapping in a multilingual model later requires zero schema or architecture
rework. Every license, parameter count, dimension, and context length below was verified against the
Hugging Face Hub API / model README on 2026-12-21 (except `google/embeddinggemma-300m`, whose
`config.json` returned HTTP 401/gated; its license and parameter count came from the public HF API).

#### English-first candidates (primary evaluation pool for `#235` / `#238`)

| Model | Params | Dim (MRL) | Max ctx | License (verified) | Role / Status |
| --- | --- | --- | --- | --- | --- |
| `nomic-ai/nomic-embed-text-v1.5` | 137M | 768 (MRL) | 2,048 | **Apache-2.0** | **Fastest measured local OSI candidate** (Ollama blob 274 MB; 2.2× faster batch than Qwen3). |
| `BAAI/bge-small-en-v1.5` | 33.4M | 384 | 512 | **MIT** | **Ultra-light CPU candidate** — benchmark on Part 1's English eval set. |
| `Snowflake/snowflake-arctic-embed-s` | 33.2M | 384 | 512 | **Apache-2.0** | **Ultra-light CPU candidate** — benchmark on Part 1's English eval set. |
| `thenlper/gte-small` | 33.4M | 384 | 512 | **MIT** | **Ultra-light CPU candidate** — benchmark on Part 1's English eval set. |
| `Snowflake/snowflake-arctic-embed-m-v1.5` | 108.9M | 768 | 512 | **Apache-2.0** | Strong compact English baseline — benchmark in Part 1 / Part 4. |
| `BAAI/bge-base-en-v1.5` | 109.5M | 768 | 512 | **MIT** | Strong compact English baseline — benchmark in Part 1 / Part 4. |
| `Qwen/Qwen3-Embedding-0.6B` | 596M | 1024 (MRL 32–1024) | 32,768 | **Apache-2.0** | **Top quality measured** (Ollama blob 639 MB; also multilingual-ready for later). |

#### Multilingual candidates (reference for later swap via the same `Embedder` adapter)

| Model | Params (active) | Dim (MRL) | Max ctx | License (verified) | Languages / Note |
| --- | --- | --- | --- | --- | --- |
| `nomic-ai/nomic-embed-text-v2-moe` | 475M (305M active MoE) | 768 (MRL 256–768) | 512 (README trained max) | **Apache-2.0** | ~100 langs incl. Turkish (Ollama blob 957 MB). |
| `intfloat/multilingual-e5-small` | 118M | 384 | 512 | **MIT** | Lightest multilingual OSI option (incl. `tr`). |
| `Snowflake/snowflake-arctic-embed-m-v2.0` | 305M | 768 (MRL) | 8,192 | **Apache-2.0** | Long-context multilingual (74+ langs incl. `tr`). |
| `BAAI/bge-m3` | ~568M | 1024 (+ sparse/ColBERT) | 8,192 | **MIT** | Heavyweight multilingual; dense + learned sparse. |
| `google/embeddinggemma-2` | 744M | Multimodal (`audio_config` + `image_token_id`) | — | **Apache-2.0** | Newer multimodal release; deferred benchmark. |
| `google/embeddinggemma-300m` | 303M | 768 (gated) | — | **`gemma` (non-OSI Terms of Use)** | User-chosen external only; not bundled. |
| `jinaai/jina-embeddings-v5-text-small-retrieval` | 596M | — | — | **`cc-by-nc-4.0` (non-commercial)** | **Do not ship/recommend for commercial self-hosted use** without a separate license. |

Sources: `https://huggingface.co/api/models/<repo>` and `raw/main/{config.json,README.md}` checked 2026-12-21.

### 3.2 Measured embedding smoke benchmarks (English first, plus non-blocking EN+TR check)

Environment: Apple M4 Max, 64 GB RAM, macOS arm64, local Ollama (`http://127.0.0.1:11434/api/embed`).
`Int8` uses symmetric per-vector scalar quantization (`1 byte/dim + 4-byte float32 scale`).

#### Primary: English-first benchmark (40 docs, 30 semantic/paraphrase/technical queries)

| Model | Dim | Size (Ollama) | Batch docs/s | Query p50 / p99 | R@1 | R@3 | R@5 | MRR@10 | nDCG@10 | Int8 Δ | MRL-256 R@1 / MRR@10 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `nomic-embed-text:latest` (v1.5) | 768 | **274 MB** | **176.1** | **5.12 / 9.32 ms** | 0.833 | 0.933 | 0.967 | 0.884 | 0.905 | 0.000 | 0.833 / 0.887 |
| `nomic-embed-text-v2-moe:latest` | 768 | 957 MB | 140.2 | 8.93 / 11.96 ms | 0.867 | 0.967 | **1.000** | 0.914 | 0.935 | 0.000 | 0.800 / 0.869 |
| `qwen3-embedding:0.6b` | 1024 | 639 MB | 79.3 | 13.92 / 14.31 ms | **0.933** | 0.967 | **1.000** | **0.958** | **0.969** | 0.000 | 0.867 / 0.908 |

#### Non-blocking multilingual smoke check (28 docs: 14 EN + 14 TR, 20 queries)

Queries: 5 EN→EN, 5 TR→TR accented, 4 TR→TR ASCII/unaccented, 3 EN→TR cross-lingual, 3 TR→EN
cross-lingual; `strict` ranks within the target language slice.

| Model | Dim | Strict R@1 | Strict MRR | EN→EN R@1 | TR→TR R@1 | TR-ASCII R@1 | EN→TR R@1 | TR→EN R@1 | Int8 Δ | MRL-256 R@1 / MRR |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `nomic-embed-text:latest` (v1.5) | 768 | 0.60 | 0.743 | 1.00 | 0.20 | 1.00 | 0.33 | 0.33 | 0.000 | 0.70 / 0.782 |
| `nomic-embed-text-v2-moe:latest` | 768 | 0.95 | 0.975 | 1.00 | 0.80 | 1.00 | **1.00** | **1.00** | 0.000 | **0.95 / 0.975** |
| `qwen3-embedding:0.6b` | 1024 | **1.00** | **1.000** | 1.00 | **1.00** | 1.00 | **1.00** | **1.00** | 0.000 | 0.95 / 0.975 |

**Takeaways (and honest caveat):**
- These smoke sets are small and **not** statistically decisive; Part 1 (`#235`) builds the fixed
  `>= 200`-atom English-first evaluation harness and adds the smaller 33M–109M English candidates
  (`bge-small-en-v1.5`, `snowflake-arctic-embed-s`, `gte-small`, `snowflake-arctic-embed-m-v1.5`,
  `bge-base-en-v1.5`).
- Clear speed/quality trade-off on English today: `nomic-embed-text-v1.5` is `2.2×` faster at batch
  indexing and `2.7×` faster at query `p50` (`274 MB`, `R@5 0.967`), while `qwen3-embedding:0.6b`
  leads English quality (`MRR@10 0.958`, `nDCG@10 0.969`, `R@5 1.000`, `32K` ctx, `639 MB`) **and**
  keeps future multilingual quality open with zero swap cost.
- Symmetric `Int8` scalar quantization loses **`0.000`** MRR/nDCG across all three models on both
  benchmarks while dramatically reducing storage (see §3.4).

Note on model prefixes: `Qwen3-Embedding-0.6B` uses an instruction prefix on queries (empty on
docs); `nomic-embed-text-v1.5` and `nomic-embed-text-v2-moe` use `search_query: ` /
`search_document: `; `multilingual-e5-*` uses `query: ` / `passage: `; BGE/Arctic/GTE English
candidates follow their HF model cards (`prefix_id` captured in `model_fp`). Atom's embedder adapter
must record `(model_id, dim, quant, prefix_id)`
in the `store` table so changing any of them triggers a clean rebuild (mirroring `FOLDING` in `SC12`).

### 3.3 How Atom executes embeddings (`embedder` package, `PK20`, `PK21`, `PK14`, `DI14`)

Per `../how-is-atom-built.md`, Atom's core stays **zero runtime dependencies** and meets `DI14`
(zero idle CPU/timers/child processes when no `embedder` package is enabled). Embedders ship as
**packages** contributing `contributes.embedder` (and optionally `contributes.service` for a
managed local runtime) behind the core's `embedder` host interface (`PK20`, `PK21`). Because they
run on the server in a process of their own (never inside Atom's) under Atom's own account (`F5`,
`A37`), they are **`PK14` full trust** until a sandbox exists: admin-only install with session guard
and `A27` proof (`PK13`), refused to members/tokens/agents (`AG3`), never auto-updated (`PK14`,
`PK15`). Two opt-in shapes fit behind that `embedder` contract (the network rules below bind only
where Atom makes the call itself, §7.2):

1. **Local HTTP `embedder` package (default when enabled):** OpenAI-compatible `POST /v1/embeddings`
   or Ollama `POST /api/embed` endpoint bound strictly to loopback (`127.0.0.1` / `[::1]`) or Unix
   socket (`fetch(..., { unix })`, Bun built-in — **refusing Atom's own `avioos.sock` (`DI8`)** and
   verifying `O_NOFOLLOW`/socket ownership), optional API key from `*_FILE` (`CL16`), strict
   `redirect: "error"`, **`PK9` single-resolve DNS pinning** (blocking private/link-local addresses
   unless admin-typed), no embedded URL credentials/query/fragment (`CL8`), bounded response/batch
   bytes, strict JSON shape + host-capped `dim` + finite non-zero vector checks, mandatory 4-field
   `model_fp` (`model_id`, `dim`, `quant`, `prefix_id`), concurrency cap, and zero outbound requests
   unless activated (`PK21`).
   - **Remote URLs (explicit opt-in only):** start-settings-only (`A47`) or admin-only with fresh
     `A27` proof (never writable via `/mcp`, `MC8`, or agents, `AG3`), **HTTPS required** (`CL8`),
     `PK9` DNS pinning + private/link-local rejection, `PK19` audit entry on endpoint change (no
     keys), and a clear disclosure that enabling a remote embedder sends **all users' non-secret
     `search: true` atom text and search queries** to that external endpoint.
2. **Optional managed local runtime (`service` + `embedder` package, later):** like `avioos`
   managing a flow process (`src/server/flows/process.ts`), an opt-in helper binary installed and
   updated through the package store (`PK11`, `PK13`–`PK15`: admin-only with `A27` proof, never
   auto-updated), started on demand (`PK21`) and stopped after idle timeout (`DI14`).

**Default policy:** no `embedder` package is enabled by default. Unconfigured Atoms spend 0 bytes
of vectors, 0 MB of model RAM, and 0 timers.

### 3.4 Exact KNN baseline in SQLite (measured, Bun 1.5.0, SQLite 3.54.0)

Probe confirmed `bun:sqlite` returns `Uint8Array` for `BLOB` columns (`byteOffset: 0` on fresh
reads; always guard `byteOffset % 4 === 0` before constructing a `Float32Array` view, and use
`DataView.getFloat32(offset, true)` for the little-endian `Int8` scale header). Every read must also
validate exact `byteLength` (`dim + 4` for `Int8`, `dim * 4` for `Float32`) and finite `scale > 0`.
Bun 1.5.0 provides `Bun.CryptoHasher`, `Bun.SQL`, and `Bun.spawn`.

Benchmark: synthetic unit vectors in `CREATE TABLE atom_vec (id TEXT PRIMARY KEY, vec BLOB NOT NULL) STRICT, WITHOUT ROWID`,
WAL mode, Apple M4 Max, Bun 1.5.0, top-K = 20 dot product.

| Vectors (`N`) | Dim | Format | DB size | Contiguous RAM | Insert + checkpoint | SQLite scan p50 / p99 | Warm RAM scan p50 / p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 384 | Float32 | 4.47 MiB | 1.46 MiB | 20.1 ms | 1.83 / 3.02 ms | 0.58 / 2.43 ms |
| 1,000 | 384 | **Int8** | **0.44 MiB** | **0.37 MiB** | 6.9 ms | **0.86** / 3.25 ms | 0.61 / 2.30 ms |
| 10,000 | 256 | **Int8** | **3.02 MiB** | **2.48 MiB** | 22.6 ms | 6.91 / 9.79 ms | 4.13 / 14.36 ms |
| 10,000 | 384 | Float32 | 44.65 MiB | 14.65 MiB | 129.9 ms | 11.59 / 15.92 ms | 2.61 / 2.83 ms |
| 10,000 | 384 | **Int8** | **4.34 MiB** | **3.70 MiB** | 31.5 ms | **5.17 / 5.45 ms** | **2.54 / 2.63 ms** |
| 10,000 | 768 | Float32 | 44.65 MiB | 29.30 MiB | 139.5 ms | 15.62 / 16.86 ms | 5.14 / 5.25 ms |
| 10,000 | 768 | **Int8** | **7.83 MiB** | **7.36 MiB** | 52.2 ms | **8.29 / 8.56 ms** | **5.15 / 5.30 ms** |
| 50,000 | 384 | **Int8** | 21.71 MiB | 18.50 MiB | 143.1 ms | 30.05 / 30.57 ms | **12.61 / 12.89 ms** |
| 50,000 | 768 | **Int8** | 39.08 MiB | 36.81 MiB | 240.5 ms | 47.58 / 69.25 ms | **25.77 / 29.44 ms** |
| 100,000 | 256 | **Int8** | 30.06 MiB | 24.80 MiB | 209.0 ms | 42.73 / 45.24 ms | **16.30 / 17.06 ms** |
| 100,000 | 384 | **Int8** | 43.41 MiB | 37.00 MiB | 281.0 ms | 58.05 / 59.26 ms | **25.05 / 25.57 ms** |

**Critical SQLite schema finding (`dbstat`, 4 KiB page size):**
SQLite `WITHOUT ROWID` caps local cell payload below ~999 B on 4 KiB pages. Above that threshold,
it packs **8 rows per leaf page** and spills **every row** onto a separate **4 KiB overflow page**
(`1,144` pages / 1k rows = `4.47 MiB` / 1k = **`~44.7 MiB` / 10k**). That hits **`1024-d Int8`**
(`1,028 B` blob for `Qwen3-Embedding-0.6B` default dim) and all `Float32` blobs:

| 1,000 rows (`dbstat`) | `WITHOUT ROWID` | Normal `ROWID` table |
| --- | --- | --- |
| `384-d Float32` (1,536 B) | 1,144 pages (`4.47 MiB`) | **501 pages (`1.96 MiB`)** |
| `768-d Float32` (3,072 B) | 1,144 pages (`4.47 MiB`) | **1,003 pages (`3.92 MiB`)** |
| `768-d Int8` (772 B) | **201 pages (`0.79 MiB`)** (0 overflow) | ~201 pages |
| `1024-d Int8` (1,028 B) | **1,144 pages (`4.47 MiB`, 3.41× bloated!)** | **335 pages (`1.31 MiB`)** |

**Part 4 decision:** use a **normal `ROWID` table** for `atom_vec` (never `WITHOUT ROWID`) whenever
`dim >= 1024` or `Float32` is supported.

**Inflection point:**
- Up to **~50,000 chunks** (warm RAM Int8: `12.6 ms` at 384-d, `25.8 ms` at 768-d; SQLite scan:
  `30–48 ms`), exact KNN in SQLite needs **zero** external binaries and gives 100% exact recall.
- Above **~100,000 chunks**, or when many concurrent queries arrive on lower-power CPUs, or when a
  cluster needs dedicated horizontal vector memory, optional **Qdrant** (`HNSW`) becomes worthwhile.

**PostgreSQL baseline:** `atom_vec (atom_id, chunk_idx, vec bytea, dim, model_fp, content_hash, updated_at)`
works on stock PostgreSQL 16+ without extensions (exact KNN over bounded candidate sets or optional
cache); an optional `pgvector` HNSW index can be added later when installed on a cluster without
requiring it as a hard dependency.

### 3.5 Optional Qdrant `service` package (verified: `v1.20.4`, `Apache-2.0`)

> **Superseded delivery (`store-and-repositories.md`):** the earlier `avioos vector install`
> command is **superseded**. Qdrant ships instead as an optional **`service` package** installed,
> verified, updated, and removed through the package store (`PK11`, `PK13`–`PK15`, `PK17`, `PK20`,
> `PK21`). The core knows the `service` contribution point, never Qdrant by name.

Verified from `https://api.github.com/repos/qdrant/qdrant/releases/latest` (published `2026-12-15`):
- **License:** `Apache-2.0` (`https://qdrant.tech`, `https://github.com/qdrant/qdrant`).
- **Official compressed release assets (`v1.20.4`):**
  - `qdrant-aarch64-apple-darwin.tar.gz`: `28.5 MiB`
  - `qdrant-x86_64-apple-darwin.tar.gz`: `32.0 MiB`
  - `qdrant-aarch64-unknown-linux-musl.tar.gz`: `30.8 MiB`
  - `qdrant-x86_64-unknown-linux-musl.tar.gz`: `33.9 MiB`
  - `qdrant-x86_64-unknown-linux-gnu.tar.gz`: `33.8 MiB`
  - `qdrant-x86_64-pc-windows-msvc.zip`: `31.0 MiB` (POSIX supervision in Atom covers macOS and Linux)
- **Package-store size & archive-format note (`PK11`, `G18`, `G19`, `G21`):** `G19`'s default
  compressed archive cap is `10 MiB` (`AVIOOS_FILES_LIMIT`, configurable `1` to `1,024 MiB`),
  `G18`'s default unpacked cap is `128 MiB` (`AVIOOS_FILES_UNPACKED_LIMIT`), and `G21` enforces the
  `AVIOOS_FILES_FREE` disk-space floor (default `1 GiB`, `507 files.no_space`). Qdrant `v1.20.4` is
  `28.5–33.9 MiB` compressed (its unpacked size must also be verified against `G18`'s `128 MiB`
  default). **Do not raise `G19`/`G18` globally for ordinary `role/publisher` uploads (`G8`)** —
  higher bounds belong only on admin-initiated `PK11` installs or explicit operator settings.
  Because `G18` accepts **POSIX `ustar` only** (refusing GNU tar headers, symlinks, hardlinks,
  extra pax keys, and `.zip`) and **discards file modes**, upstream archives must be
  verified/repackaged as `G18`-compliant `ustar`, and the installer must explicitly `chmod 0700`
  the single verified binary after extraction.
- **Strict payload contract (no plaintext, no ACLs):** Qdrant stores **opaque IDs and metadata
  only**: `{ atom_id, chunk_idx, model_fp }`. **Never** store atom names, paths, body text,
  headings, or cached ACLs (`user_ids`/`group_ids`) in Qdrant — that prevents plaintext mirroring
  outside the store and keeps `P4`/`P6`/`P7`/`P18`/`A33`/`AG2` enforced live in `kernel.reading`.
  Atom deletes, edits removing text, and retypes **enqueue immediate point deletion**, paired with
  a background reconciliation sweep that removes orphaned points so stale vectors never eat
  `VEC_OVERFETCH` slots.
- **Transport constraint (verified from Qdrant docs):** Qdrant listens on **TCP** (`6333` REST,
  `6334` gRPC, `6335` cluster P2P); it does **not** natively bind a Unix domain socket. Locally,
  Atom MUST bind Qdrant **strictly to `127.0.0.1`** on a random ephemeral port (CORS disabled,
  **never `0.0.0.0`**), authenticate with a CSPRNG per-profile `QDRANT__SERVICE__API_KEY` read via
  `CL16` file-mode checks (`openSync` → `fstatSync(fd)` → `<= 64 KiB`, `0400`/`0600` owner or
  UID `0` + `0440` group, `O_NOFOLLOW`, never passed on CLI argv), send `api-key` header with
  `redirect: "error"`, and verify authenticated health before sending vectors.
- **Privacy:** always set `QDRANT__TELEMETRY_DISABLED=true` (or `--disable-telemetry`).
- **Package-store install & supervision (modeled on `src/server/flows/process.ts`):**
  - **Install & trust (`PK1`–`PK6`, `PK8`, `PK11`, `PK13`–`PK15`, `PK17`):** fetched only from a
    trusted repository pinned by its full 256-bit root key fingerprint (`PK8`) with a signed version
    statement (`PK3`) and fresh audience-bound listing (`PK4`, `PK5`). The package store checks exact
    `size` and digest before reading, enforces `G18` safe tar extraction (tar-slip, symlink,
    hardlink refusal) and `unpacked_size`, and stores the copy **outside the registry** per source
    so it is never re-served under this avioos's key (`PK11`). Installing is **admin-only** in a
    session with guard + `A27` proof (`PK13`), shows the `PK14` **full-trust** warning (*"can read
    and change everything in this avioos"*), is refused to members/tokens/agents (`AG3`), and is
    **never auto-updated** (`PK14`, `PK15`). Updates keep the previous copy until the new one has
    started (rollback, `PK15`). Under `PK17`, a withdrawal without *"may stop my copies"* blocks
    new activations/queries and surfaces a loud admin notice (stopping immediately only when that
    flag is set on the source).
  - **Clean environment & process group:** `Bun.spawn` with stripped `env` (no `AVIOOS_KEY`, no
    `AVIOOS_STORE`, no DB credentials; only explicit `QDRANT__*` vars), `detached: true`,
    `stdin: "ignore"`, stdout/stderr kept in memory only, the last 64 KiB, for an administrator who
    proves it again (`PT6` in `processes.md`; **never on disk, never on `AC5`**), `exited`-guarded
    process-group kill (avoiding PID reuse as `kill` in `src/server/flows/process.ts` does) with **graceful `SIGTERM` →
    timeout → `SIGKILL` fallback** (as `process.ts` does for flows, `F6`), plus bounded crash-loop backoff.
  - **Data directory:** host-allocated `<profile>/services/<source_id>/<pkg_id>/qdrant/` (`0700`),
    strictly disposable/derived (`ST8`-excluded); never a free-form manifest path colliding with
    `store`, `keys`, `archives`, `running`, or `unpacked`.
  - **Lifecycle, observability & upgrades:** off by default (`PK21`, `DI14`: zero process/RAM/timers
    unless activated). When enabled, report status, RAM, and index lag on
    `GET /api/v1/activity/processes` (`AC5` — **never exposing OS `pid`, process group ID, or local
    paths**, honoring `AC5`/`W5`!). Upgrades build into a new collection and swap alias cleanly, or
    drop and rebuild from `atom_vec`.
- **PostgreSQL cluster story (`CL8`, `CL16`):**
  - Atom server pods **never** spawn local Qdrant in cluster mode. Operators pass
    `AVIOOS_QDRANT_URL` (**`https://` required** for non-loopback endpoints, rejecting embedded
    credentials/query/fragment per `CL8`, `redirect: "error"`) and `AVIOOS_QDRANT_API_KEY_FILE`
    (`CL16` file permissions; inline `AVIOOS_QDRANT_API_KEY` refused when
    `AVIOOS_KEY_IN_ENVIRONMENT=no`).
  - Qdrant distributed mode uses `QDRANT__CLUSTER__ENABLED=true` with Raft consensus (3+ nodes for
    quorum, metadata/placement only) on P2P port `6335`, plus `shard_number` and
    `replication_factor`. Because Atom remains the source of truth, a lost Qdrant cluster degrades
    gracefully to lexical + optional exact KNN and is rebuilt from `atom_vec` / `atom`.

### 3.6 Chunking and privacy-safe hybrid ranking

- **Input allowlist (strict):** semantic extraction reads **exclusively** from `SR4`/`FL9`
  `search: true` paths (and the closed 5-URN `type/atom.file*` allowlist; never raw docs, never
  non-`search` metadata, never `settings/sign-in`, never `SECRET_FOLDERS`). Part 4 may read past
  `FL9`'s 64 KiB cap asynchronously outside write transactions (up to `DOC_LIMIT = 1 MiB`) strictly
  from those same `search: true` paths. Any write/delete/retype removes stale `atom_vec` rows **in
  the same transaction** (matching `SR5`) and queues Qdrant deletion.
- **Chunking:** O(n) non-backtracking parser (zero ReDoS risk on `1 MiB` docs) splitting Markdown on
  heading boundaries (`#`–`######`) then paragraph windows (~300–450 tokens, ~50-token overlap),
  keeping heading trails solely in SQLite/PG (never in Qdrant). Hard cap: `<= 64` chunks/atom.
  Bounded async indexing queue drops and marks atoms pending on overflow (backpressure).
- **Hybrid ranking (post-permission RRF with re-numbered ranks):**
  1. Collect bounded candidate lists **independently**: lexical (`L`, already `W3`/`W14`-filtered),
     semantic (`S`, over-fetched up to `VEC_OVERFETCH`, then **every hit** filtered live through
     `SC10`/`W3`/`W14` inside `kernel.reading`), and optional caller-visible graph PPR (`G`).
  2. **Re-number `rank_m(d)` sequentially `1, 2, 3, ...` after filtering out hidden hits.** Never
     use pre-filter Qdrant/KNN rank positions — that leaks the exact count of hidden atoms ranked
     above `d`.
  3. Fuse using Reciprocal Rank Fusion: `score(d) = Σ w_m / (k + rank_m(d))` (default `k = 60`,
     weights tuned by the Part 1 eval set; exact name matches remain pinned above via tier order).

---

## 4. Relations (graph)

### 4.1 Edge taxonomy and derived `atom_edge` schema (graph package, `PK20`, `PK21`)

Graph traversal, backlinks, sparse PPR, and snapshot algorithms ship as an optional **package**
behind `search.provider` + `mcp.tools` (`PK20`, `PK21`, `DI14`); the derived `atom_edge` table is
populated **only when that package is enabled** (zero idle indexing cost when off; see §7.1 and Open
decisions for schema ownership vs. package-local storage).

Do **not** duplicate `FL17`'s `atom_links`. Generalize cleanly with one derived edge table once
`FL17` is built (after `the-files.md` Part 6):

```sql
-- SQLite (Store format proposed after the-files.md Formats 12 and 13; e.g. Format 14+)
create table atom_edge (
  from_id  text not null,
  to_id    text not null,
  kind     text not null, -- 'parent' | 'link' | 'ref' | 'trigger'
  weight   real not null default 1.0 check (weight > 0),
  primary key (from_id, to_id, kind),
  check (from_id != to_id)
) strict, without rowid;
create index atom_edge_ix_to on atom_edge (to_id, kind, from_id);
```

PostgreSQL mirrors the exact columns with `COLLATE "C"` and `(to_id, kind, from_id)` B-tree index.
- **`parent`:** derived directly from `atom.parent_id` (or queried from `atom` during snapshot
  load so edges are not duplicated unnecessarily).
- **`link`:** from `FL17`'s `doc.links: Array<{ target_id: Id, label?: string }>` (`<= 500`/note).
- **`ref`:** from `T1`/`T5` type paths declared `ref: true` (bounded at `<= 500` edges/atom).
- **`trigger`:** from `trigger` seed atoms (`urn: type/trigger`, not in `SECRET_FOLDERS`).
- **Explicitly excluded from `atom_edge`:**
  - **`share` (`atom.rbac` / `atom.rbac.*`):** handled by dedicated `atom.share`/`system.get` live
    queries (`MC8`-banned on MCP/agents), never mixed into general graph traversal or backlinks.
  - **`run` / `firing`:** `runs` and `firings` are in `SECRET_FOLDERS` (`src/server/atoms.ts:17`),
    so `W14` excludes them completely.
- **Write-time `W14` invariant:** no edge where `from_id` or `to_id` is at or below
  `SECRET_FOLDERS` **or** is a `governedSecret` grant list under `rbac` (nor `settings/sign-in` on
  read for agents and **unconditionally** for all `/mcp` callers per `MC8`) enters or leaves
  `atom_edge`. Reject self-loops and non-finite/`<= 0` weights. Excluded from `ST8` exports.

### 4.2 Snapshot graph algorithms (measured, Bun 1.5.0, SQLite 3.54.0)

Benchmark: synthetic Atom-shaped graph (tree `parent` edges + power-law `link`/`ref`/`trigger`
edges) in WAL SQLite, pure TypeScript CSR typed arrays (`Int32Array`, `Float64Array`), Apple M4 Max:

| Nodes (`V`) | Edges (`E`) | DB size | Load | WCC | Tarjan SCC (iter.) | k-core | PageRank (20 iters) | Sparse PPR (6 steps) | RSS delta |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10,000 | 29,989 | 0.99 MiB | 2.6 ms | 0.64 ms | 0.96 ms | 1.22 ms | 4.40 ms | 4.36 ms (`9,755` visited) | 8.59 MiB |
| 50,000 | 149,985 | 5.09 MiB | 9.3 ms | 1.86 ms | 2.30 ms | 3.19 ms | 15.26 ms | 8.61 ms (`27,538` visited) | 33.89 MiB |

Total compute for **all four global structural algorithms** on 50,000 nodes / 150,000 edges is
**22.6 ms** (**31.9 ms** including full SQLite load). Zero embedded graph DB dependency is needed;
SQLite WAL gives crash-safe drop-and-rebuild durability (WCC/SCC/k-core/PageRank over SQLite edges
with zero data loss across forced kills).

**Concurrency / memory bound:** never load a full CSR snapshot per HTTP/MCP request (20 concurrent
50k loads would spike ~680 MiB). Request-time `atom_related` and `atom_backlinks` use bounded
indexed BFS / sparse PPR. Snapshot global algorithms (WCC/SCC/k-core/PageRank) enforce max
node/edge bounds and single-flight execution.

### 4.3 Privacy-safe graph uses

**Critical security rule:** global PageRank, WCC/SCC IDs, and k-core numbers computed over the
whole store **leak hidden edges** (a secret note linking to a visible note raises the visible note's
score, turning centrality into an existence oracle). Therefore:
- **Per-user "Related to this" & backlinks:** bounded 1–2 hop BFS and sparse **Personalized PageRank
  (PPR)** that **checks `SC10`/`W3`/`W14` before traversing each edge**. Hidden nodes are never
  pushed into the queue, and **transition probabilities are normalized strictly over the
  caller-visible outgoing edges** of each expanded node (never dividing by total `atom_edge`
  out-degree). `atom_backlinks` never returns a raw `COUNT(*)` over `atom_edge`.
- **Ranking boost & topic clusters (WCC/SCC/k-core):** computed strictly over the
  **caller-visible subgraph** — **no flat role-keyed global cache**, because Atom's visibility
  depends on `P4` nearest grant lists, `P2`/`P3` user/group grants, `P18` `system.*`, `A33`/`AG2`
  token scopes, and `settings/sign-in`. Never expose a raw global degree, backlink count, or
  cluster ID from atoms the caller cannot `atom.get`.

---

## 5. Threat model

| Threat | Layer(s) | Required invariant | Enforcement / Test |
| --- | --- | --- | --- |
| **Hidden atom leaked in results or snippets** | Words, Vectors, Qdrant, Graph, Backlinks | `W3`, `SC10`, `SR12`: caller must hold `atom.get` on the atom **and** every ancestor (from own dir or matching `scope.atoms` entry down) before counting, returning, or reading a snippet/passage. App frame tokens (`SH10`/`SH18`) stay refused on `POST /api/v1/search`. | Dedicated tests with sibling/parent/child revoke and `scope.atoms` trimming across lexical, KNN, Qdrant, PPR, and backlinks. |
| **Protected folder or non-`search` content indexed or sent out** | `atom_text`, `atom_vec`, Qdrant, `atom_edge`, Embedder | `W14`, `SC12`, `SR4`, `FL9`: only `search: true` paths (and closed 5-URN `type/atom.file*` allowlist) enter `atom_text`/`atom_vec`/Qdrant. `SECRET_FOLDERS`, `governedSecret` grant lists under `rbac`, and `settings/sign-in` (agents + all `/mcp` callers, `MC8`) never enter indexes or leave the process. `atom_vec`/`atom_edge` excluded from `ST8` exports; stale rows deleted in-tx on write/delete/retype. | Sentinel secret string in every `SECRET_FOLDERS` folder + `governedSecret` + `settings/sign-in`; assert 0 rows in derived tables, 0 embedder calls, 0 Qdrant points, 0 hits even as root. |
| **Qdrant plaintext / stale ACL mirror** | Qdrant | Payload holds `{ atom_id, chunk_idx, model_fp }` only (no names, text, headings, or ACLs). Live `SC10`/`W3`/`W14` check on every returned ID; delete/update point removal + orphan reconciliation sweep. | Inspect stored Qdrant payload schema; test revoke/edit/delete removes hits immediately and cleans stale points. |
| **Existence oracle via scores, ranks, counts, or `under`** | BM25/IDF, RRF, PageRank, PPR, backlinks, `under`, `more` | No global BM25/IDF, no global PageRank, no raw `COUNT(*)`. RRF `rank_m(d)` re-numbered **after** filtering. PPR normalizes over caller-visible outgoing edges only. Unreadable/missing/out-of-scope `under: <id>` collapses to `404 atom.not_found`. Note `SR12`'s existing caveat: within a shared bounded scan (`LIST_LOOK_AT_MOST = 2000` index rows), non-visible rows can stop a search early and set `more: true`. | Two-user oracle probe (within the scan bound, adding/removing hidden atoms leaves visible ordering, RRF scores, and snippets identical); `under` non-oracle test. |
| **Timing side channel** | All layers | Acknowledge residual timing proportional to scanned hidden rows up to the fixed bound (`SR12`, `permissions.md`). Mitigate with `SR11` (`10/s`), `MC10` (`120/min`), and `AG17` (`120/240 min`) across REST + MCP + semantic + graph. | Combined rate-limit test covering all find endpoints and MCP tools. |
| **Cross-user Qdrant / remote embedder SSRF or cleartext** | Qdrant & Embedder packages | Package supply chain (`PK1`–`PK19`): trusted repository pinned by full 256-bit root key fingerprint (`PK8`), signed version statements (`PK3`), fresh audience-bound listings (`PK4`, `PK5`), source-bound dependencies (`PK10`), archive digest/`size`/`unpacked_size`/`G18` (`ustar`-only + `chmod 0700`)/`G19`/`G21` checks copied outside the registry (`PK11`). Local Qdrant: `127.0.0.1` ephemeral port only, CORS off, `QDRANT__SERVICE__API_KEY` via `CL16` file checks (`O_NOFOLLOW`, no argv), `QDRANT__TELEMETRY_DISABLED=true`, `0700` host-allocated dir. Cluster/remote: **`https://` required** (`CL8`), `PK9` single-resolve DNS pinning, `redirect: "error"`, no creds/query/fragment, reject private/link-local (`169.254.169.254`) unless admin-typed, refuse Atom's own `avioos.sock` (`DI8`) on Unix sockets, `AVIOOS_QDRANT_API_KEY_FILE` (`CL16`), remote embedder requires `A47` or admin `A27` proof + all-user text disclosure + `PK19` audit entry (no secrets). These hold where Atom makes the call itself; an embedder that calls from its own process is only trusted to keep them (§7.2, `PK14`). | Config & package-store tests refusing bad fingerprints/signatures, expired/mismatched-audience listings, tar-slip/GNU-tar archives, `0.0.0.0`, `http://` remote URLs, DNS rebinding, redirects, `avioos.sock`, and missing/world-readable keys. |
| **Process & server-side package full trust (`PK14`)** | `service`, `embedder`, `search.provider`, `mcp.tools` packages | Until a sandbox exists, any package contributing `service`, `embedder`, `search.provider` or `mcp.tools` runs in a process of its own as Atom's account (`F5`, `A37`) and **can read or change the store, and read `AVIOOS_KEY` and so everything sealed with it: every Vault secret, a repository's version and freshness keys (`PK2`), the tokens for other repositories (`PK8`)**. Consent screen states *"can read and change everything in this avioos"* (`PK14`); admin-only session + guard + `A27` proof (`PK13`); refused to members, tokens, and agents (`AG3`, `MC8`); **never auto-updated** (`PK14`, `PK15`); core derives trust from `contributes` (never self-declared); signing avioos advised against remote process packages; `PK19` audit trail for install, update, stop, remote-embedder endpoint change, and `onCommand:*.rebuild` (no keys or atom text; rotated logs off `AC5`/`/api/v1`). **Boundary honesty:** host-boundary `SC10`/`W3`/`W14`/`MC8`/`MC9`/`SR4`/`FL9` checks, and `PK9`/`CL8` where Atom makes the call itself (and re-reading atom docs/passages from `kernel.reading`, never trusting package-supplied text/headings) protect against accidental bugs in **cooperative** packages only — **not** against malicious `PK14` code. **Crash isolation** (a crash or a hang, not exhausted memory or disk, `F12`) holds for all four, because none is loaded into Atom's own process and Atom's wait for it is bounded (`PK14`). | Install/consent tests confirming member/token/agent refusal, missing-`A27` refusal, auto-update blocked, `PK19` audit entries written without secrets, and cooperative-provider text/ID mismatch dropped at host boundary. |
| **Untrusted content / prompt injection via agents** | MCP `atom_search`, `atom_find_semantic`, `atom_related`, `atom_backlinks` | `MC9`: names, paths, passages, **heading trails, chunk text, and `doc.links[].label`** wrapped in `untrusted_data` with `plainShown`/`plainTextShown` + Unicode-Tag (`U+E0000–U+E007F`) escaping and **`64 KiB`** cap. `MC8` unconditional `settings/sign-in` ban for all `/mcp` callers. `W11`/`W22` on new REST endpoints. | MCP test suite with RTL/Tag injection payloads, `scope.atoms`-bound agent probes, empty `scope.atoms = []`, and `settings/sign-in` probes. |
| **Resource exhaustion (DoS)** | Embedder queue, KNN, Graph, Qdrant | `64` chunks/atom cap, O(n) non-backtracking chunker (no ReDoS on `1 MiB` doc), bounded async queue backpressure, `Int8` `byteLength`/`scale > 0` check, multi-word typo key cap under `FIND_READS = 1000`, bounded indexed BFS/PPR (no per-request full CSR), single-flight global snapshot algorithms, Qdrant timeout + `exited`-guarded `SIGTERM → SIGKILL` + crash backoff + lexical fallback, `DI14` zero idle cost. | Stress test with `1 MiB` note, cyclic 50k link graph, corrupted `atom_vec` blob, and killed Qdrant process. |

---

## 6. Evaluation harness and decision gates

Before changing any ranking, model, or backend, build a **fixed, checked-in synthetic evaluation
suite** (`bench/find-eval/` — zero real user data, zero private text). **Status:** Part 1 (`#235`,
merged in `#246`) and its `FL9` `files` slice (`#249`) are **built** (`240` visible English atoms,
`122` blocking English queries across 10 slices, `24` non-blocking multilingual atoms / `16` queries,
`41` canary probes, `6` oracle probes, and the 6-check non-vacuous privacy gate).

- **Primary corpus (English, blocking — `>= 200` atoms):** prose, Markdown with frontmatter (`FL9`),
  code/JSON/YAML, nested folders (`under:` scoping), and `[[links]]`/refs/triggers, plus a
  **hidden/protected slice** (`48` atoms built in `bench/find-eval/`: `35` `HIDDEN_CANARY_ATOMS`
  across restricted RBAC folders, blocked parents, and `SECRET_FOLDERS`, `10` `ORACLE_HIDDEN_ATOMS`,
  plus `3` nested/`sign-in` canaries added by `run.ts`) for adversarial testing.
- **Multilingual smoke slice (non-blocking — ~20–30 atoms):** includes Turkish `İ`/`ı` and accented
  Latin, reported separately as a "don't make it worse" regression check on existing `SC9`/`SR1`
  behavior.
- **Query set:**
  - **Primary (English, blocking — `>= 100` queries):** exact name, prefix, substring, 1-typo
    (single & multi-word), English stemming/inflections, English paraphrases, code identifiers,
    scoped-folder queries, graph "related" seeds, and **adversarial oracle probes** (0 leaks;
    rank-shift check accounts explicitly for `SR12`'s bounded-scan caveat).
  - **Multilingual smoke slice (non-blocking — ~15 queries):** reported separately.
- **Hard metrics (JSONL + summary table, compared before/after each PR):**
  - **Quality:** `Recall@5`, `Recall@10`, `MRR@10`, `nDCG@10` — overall and per English slice (exact,
    prefix, typo, stemming, paraphrase, code, scoped), plus non-blocking multilingual slice.
  - **Performance:** `p50` / `p99` query latency at `10k`, `50k`, and `100k` atoms on SQLite and
    PostgreSQL; indexing throughput (atoms/s); full rebuild time.
  - **Footprint:** DB size delta (MiB), warm RAM delta (MiB), `DI14` idle CPU/timers/processes (`0`
    when optional features are off).
  - **Privacy gate (pass/fail, blocks merge):** `0` secret-folder/non-`search` rows in any derived
    index, `0` unauthorized hits/snippets/neighbours, `0` pre-filter rank or out-degree leaks.

**Gate rule:** no PR in Parts 2–6 merges if it regresses the privacy gate, `DI14` idle bound, or
overall `MRR@10` / `p99` on the fixed set without an explicit written trade-off approved by the owner.

---

## 7. Package-store shape, manifests, coordination, and staged plan

### 7.1 Core vs. packages boundary (`PK20`–`PK22`, `PK14`)

Aligned with `store-and-repositories.md` (`PK1`–`PK22`), the core stays small and knows **only**
contribution points — never any package by name. Built-in packages (`@avioos/*`, `PK22`) use the
exact same manifest and door as third-party repository packages.

| Concern | Lives in | Contribution point(s) | Trust & activation |
| --- | --- | --- | --- |
| Tree, permissions, record, word search, scoped tree (`under`/`type`/`updated_after`), place-scoped `atom_search`, English-first lexical ranking (`#236`) | **Core** | Core baseline (always present) | Zero external packages; `DI14` baseline |
| Host interfaces & boundary guards: provider registry, post-filter `W3`/`W14`/`SC10`/`SR12` gating (re-reading atom docs/passages from `kernel.reading`, never trusting package-supplied text), post-filter RRF rank re-numbering, `MC8` `settings/sign-in` ban, `MC9` `untrusted_data` framing, shared rates (`SR11`/`MC10`/`AG17`) | **Core** | Hosts `search.provider`, `embedder`, `service`, `mcp.tools` | Protects against bugs in **cooperative** packages (not malicious `PK14` code) |
| Generic shell discovery chrome (`#240`): `⌘K` `in:` chips, match-reason badges, `"Related"` inspector slot, Store/Settings enable toggle | **Core** | Renders generic metadata from active providers | Knows **no package by name** (`PK20`) |
| Relations, backlinks, sparse PPR, bounded snapshot WCC/SCC/k-core/PageRank (`#237`) | **Package** | `search.provider`, `mcp.tools` | `PK14` full trust (a process of its own, `F5`/`A37`; crash-isolated); admin-only with `A27` proof, never auto-updated (`PK14`, `PK15`); off until activated (`PK21`, `DI14`) |
| Semantic chunking, `atom_vec` exact KNN, RRF vector candidate provider (`#238`) | **Package** | `search.provider`, `mcp.tools` (requires `embedder`, optional `service`) | `PK14` full trust (a process of its own, `F5`/`A37`; crash-isolated); admin-only with `A27` proof, never auto-updated (`PK14`, `PK15`); off until activated (`PK21`, `DI14`) |
| Pluggable embedding backend(s) — loopback/Unix HTTP, optional remote HTTPS, or later local runtime (`#238`) | **Package** | `embedder` (+ optional `service`) | `PK14` full trust (a process of its own, `F5`/`A37`; crash-isolated); admin-only with `A27` proof, never auto-updated (`PK14`, `PK15`); off until activated (`PK21`, `DI14`) |
| Optional Qdrant vector index (`v1.20.4`, `Apache-2.0`, `#239`) — **supersedes `avioos vector install`** | **Package** | `service` | `PK14` full trust (OS process, `F5`/`A37`; crash-isolated); admin-only with `A27` proof, never auto-updated (`PK14`, `PK15`); off until activated (`PK21`, `DI14`) |

> **Honest trust note (`PK14`, `PK15`):** a package contributing `service`, `embedder`,
> `search.provider` or `mcp.tools` runs in a process of its own, never inside Atom's, so one that
> crashes or hangs does not take Atom with it (what it uses of memory, disk and processor is not
> bounded, `F12`). That is no wall against a hostile one: until a sandbox exists the process runs
> under Atom's own account (`F5`, `A37`) and can read or change the store, and read `AVIOOS_KEY` and
> so everything sealed with it: every Vault secret, a repository's version and freshness keys
> (`PK2`), the tokens for other repositories (`PK8`). All four, dependencies included, are therefore
> admin-only (session + guard + `A27`, `PK13`), refused to members, tokens, and agents (`AG3`), and
> never auto-updated. Core **always** derives trust from `contributes` (never self-declared).

### 7.2 Proposed package manifests (`PK20`, `PK21`)

Illustrative shapes only — **final JSON schemas belong to Package Store Part 1 (manifest) and
Part 6 (`search.provider`, `embedder`, `service`, `mcp.tools`)**. Per `PK20`, unknown `contributes`
keys are refused at publish (`400`, matching `SH5`). Exact `@scope/name` values are illustrative
placeholders (any `@avioos/*` package may come only from the built-in source per `PK10`).

**Host-owned invariants (never declared in manifests):** the package-store loader rejects any
self-declared `trust`, `untrusted`, `searchPathsOnly`, `excludeFromExport`, `activity.redact`, or
`payloadContract` keys. Atom derives `PK14` trust itself, and applies `MC9` untrusted
framing/escaping/64 KiB cap, `SR4`/`FL9` `search: true` path allowlists, `ST8` export exclusion,
`AC5`/`W5` redaction (no `pid`, `pgid`, or paths), and payload-key allowlists to everything it hands
to a package or takes from one. A hostile process can go around them (`PK14`).

**Host-enforced manifest constraints for Package Store Part 6:**
- **Dependencies (`PK10`):** `requires` / `optional` bind to `(source_id, @scope/name)` (or explicit
  admin binding in settings) — never bare string IDs resolved across sources.
- **`mcp.tools` (`PK10`, `MC8`, `MC9`, `MC10`, `AG9`):** core/built-in `@avioos` reserves `atom_*`,
  `flow_*`, `file_*`, `tree`, `grep`, `held_call_*`; third-party tools must be namespaced by
  source/package. Manifest validation rejects `MC8`-banned permissions (`vault.*`, `flow.run`,
  `changes.read`, `app.grant`, `atom.share`), requires host-sanitized static descriptions/schemas
  (`plainShown` + Tag escaping, capped, shown on `PK13` consent screen), `readOnlyHint` /
  `destructiveHint`, `AG9` hold class, and `SR11`/`MC10` rate/body-size class.
- **`service` (`PK11`, `G18`, `F5`):** `binary` must be a single relative regular-file name inside
  the unpacked package dir (no `/`, no `..`, no symlinks, no `PATH` lookup; `chmod 0700` applied by
  installer). `secretEnv` is restricted to a strict allowlist (blocking `LD_PRELOAD`,
  `DYLD_INSERT_LIBRARIES`, `PATH`, `NODE_OPTIONS`, `BUN_BE_BUN`, `AVIOOS_KEY`). Data directories
  and derived tables are **host-allocated and namespaced** (e.g.
  `<profile>/services/<source_id>/<pkg_id>/`). `network` defaults are clamped to loopback,
  ephemeral port, CORS off, telemetry off (any deviation blocked or explicitly flagged in `PK13`).
  `shutdown.signal` is allowlisted (`SIGTERM`) and `timeoutMs` is clamped.
- **`activationEvents` (`PK21`, `W14`):** wildcard `onOpen:*` counts as always-on and must be
  explicitly disclosed at install (`PK13`/`PK21`), and never fires for `SECRET_FOLDERS`,
  `governedSecret`, or `settings/sign-in` (`W14`/`MC8`). `onCommand:*.rebuild` is admin-only
  (refused to members, tokens, and agents), single-flight, and rate-limited.
- **`embedder` (`PK9`, `CL8`):** Atom checks what comes back: caps on `dim` and batch bytes, and all
  4 `model_fp` fields (`model_id`, `dim`, `quant`, `prefix_id`). `PK9` pinning, `redirect: "error"`,
  HTTPS and the refusal of `avioos.sock` (`DI8`) are enforced only where Atom itself makes the call,
  to the endpoint an administrator set; where the package's own process makes it, they are what a
  cooperative package does, and Atom cannot hold it to them. To decide in Package Store Part 6: an
  HTTP embedder described only by data, which Atom calls itself, needs no process at all.

1. **Graph & relations package (`#237`, built-in `@avioos/*` tool names shown; third-party tools must be namespaced):**

```json
{
  "contributes": {
    "search.provider": {
      "id": "relations",
      "modes": ["related", "backlinks", "graph_boost"]
    },
    "mcp.tools": [
      {
        "name": "atom_related",
        "permission": "atom.get",
        "readOnlyHint": true,
        "destructiveHint": false,
        "rateClass": "search"
      },
      {
        "name": "atom_backlinks",
        "permission": "atom.get",
        "readOnlyHint": true,
        "destructiveHint": false,
        "rateClass": "search"
      }
    ]
  },
  "activationEvents": ["onSearch", "onOpen:*", "onCommand:relations.rebuild"]
}
```

2. **Semantic search package (`#238`, `<source_id>` / `@scope/name` placeholders bound per `PK10`):**

```json
{
  "contributes": {
    "search.provider": {
      "id": "semantic",
      "modes": ["semantic", "hybrid"],
      "requires": [{ "source": "<source_id>", "package": "@scope/embedder", "point": "embedder" }],
      "optional": [{ "source": "<source_id>", "package": "@scope/vector-index", "point": "service" }]
    },
    "mcp.tools": [
      {
        "name": "atom_find_semantic",
        "permission": "atom.get",
        "readOnlyHint": true,
        "destructiveHint": false,
        "rateClass": "search"
      }
    ]
  },
  "activationEvents": ["onSearch", "onCommand:semantic.rebuild"]
}
```

3. **Embedder package (`#238` — HTTP adapter or optional managed runtime):**

```json
{
  "contributes": {
    "embedder": {
      "id": "http-embedder",
      "protocol": "openai-v1 | ollama",
      "transport": ["loopback-http", "unix-socket", "https-remote-opt-in"],
      "maxDim": 4096,
      "quant": ["int8", "float32"]
    }
  },
  "activationEvents": ["onSearch", "onCommand:semantic.rebuild"]
}
```

4. **Qdrant `service` package (`#239`, supersedes `avioos vector install`):**

```json
{
  "contributes": {
    "service": {
      "id": "vector-index",
      "binary": "qdrant",
      "version": "1.20.4",
      "license": "Apache-2.0",
      "network": { "bind": "127.0.0.1", "port": "ephemeral", "cors": false, "telemetry": false },
      "auth": { "secretEnv": "QDRANT__SERVICE__API_KEY", "mode": "cl16-file" },
      "shutdown": { "signal": "SIGTERM", "timeoutMs": 10000 }
    }
  },
  "activationEvents": ["onSearch", "onCommand:vector.rebuild"]
}
```

### 7.3 Coordination with `the-files.md` and `store-and-repositories.md`

| Overlapping rule | What the sibling design owns | What Epic #233 does (zero duplication) |
| --- | --- | --- |
| `FL1`–`FL4` (tree, hidden system roots, locked protected folders) | Inspector Info/Content split, `show_system_atoms` pref, `GET /api/v1/protected/:id/children` | Keeps `W14` absolute; search never loosens `FL3`/`FL4`; Part 2 respects `show_system_atoms` subtly in `⌘K` without hiding deep links (`SC2`). |
| `FL9` (file content & frontmatter in search, Format 12, **built** in `#248`) | Closed 5-URN `atom.file*` allowlist, bounded `doc.fields` projection, `64 KiB` text cap | Builds **on top of** `FL9` (never re-implements it); adds chunking beyond `64 KiB` (strictly on `search: true` paths) for semantic vectors in Part 4 and heading-aware passages in Part 2. |
| `FL17` (`[[links]]` and `atom_links`, deferred post-Part 6) | `doc.links: Array<{ target_id, label? }>` (`<= 500`/note) and planned `atom_links` | **Proposed adjustment for the Files chapter:** introduce `atom_edge(from_id, to_id, kind, weight)` **once** in Part 3 (covering `parent`, `link`, `ref`, `trigger`; excluding `share` and `run`) instead of creating a separate `atom_links` table first and migrating it later. |
| `PK1`–`PK19` (package store, trust, install copies, audit) | Repository keys (`PK1`–`PK6`), reader tokens (`PK7`), pinned fingerprints (`PK8`), safe fetch (`PK9`), source-bound deps (`PK10`), archive copy outside registry (`PK11`), consent/proof (`PK13`), full trust (`PK14`), updates (`PK15`), marks (`PK17`), policy (`PK18`), audit (`PK19`) | Qdrant (`#239`) uses the package store instead of `avioos vector install`. Package Store Part 6 must address `G19`/`G18`/`G21` size bounds (`10 MiB` compressed / `128 MiB` unpacked / `1 GiB` free-space floor) without raising `G19`/`G18` globally for unprivileged `role/publisher` uploads (`G8`), POSIX `ustar` packaging + `chmod 0700`, and how Atom and a package's process speak (Open decision 4). |
| `PK20`–`PK22` (manifest, activation, built-ins) | `contributes` schema (Package Store Part 1), activation events (`PK21`), built-ins through same door (`PK22`), find contribution points (Package Store Part 6) | Package-store search is find's first real customer (all bound sources, locally). `#237`–`#239` wait for Package Store Part 6; `#236` prepares the core lexical/RRF seam. |
| Store formats | Format 12 (`FL9`, built), Format 13 (`FL10` Part 5 / `FL14`, built) | Derived tables for Parts 3 and 4 take the **next free format numbers** (starting at **Format 14+**), never colliding with Formats 12–13 (see Open decision #2 on core schema vs. package-owned DB). |

### 7.4 Staged PR roadmap

Each part ships rules first (contract doc + rule tests), then code, then `.justai/` updates,
reviewed by the listed roles, with full `bun run preflight`. **Parts 2–6 remain on hold** pending
the package-store contract and Package Store Part 6 (`search.provider`, `embedder`, `service`,
`mcp.tools`).

| Part | Layer | Title & scope | Store format | Rule prefix proposal | Key reviewer roles |
| --- | --- | --- | --- | --- | --- |
| **Part 1** (`#235`) | Bench *(built)* | **Evaluation harness & baseline metrics (English-first).** Merged in `#246` + `FL9` `files` slice in `#249` (`bench/find-eval/`: `240` visible EN atoms, `122` blocking EN queries across 10 slices, `48` hidden/canary/oracle atoms, 6-check non-vacuous privacy gate, SQLite/PG scale runner). | None | None (measurement) | `atom-kernel-reviewer`, `atom-knowledge-keeper`, `atom-security-reviewer` |
| **Part 2** (`#236`) | **Core** *(hold)* | **Excellent lexical search (English-first), scoped tree & `search.provider` seam.** Shared permission predicate (preserving `MC8`'s unconditional `settings/sign-in` ban for `/mcp`); place-scoped `atom_search` (`AG2`, trimming `path`/`names` to `scope.atoms`, short-circuiting empty `scope.atoms = []`, keeping `SH10`/`SH18` app tokens refused); indexed `under`/`type`/`updated_after` filters (`404` non-oracle on unreadable `under`); pluggable per-language analyzer seam starting with **English stemming/inflection** (keeping `SC9` Turkish `i` folding intact); bounded multi-word 1-edit typo fallback; caller-safe local ranking; heading-aware passages; zero-extension PostgreSQL `atom_text` `seq DESC` tail fix (`CL2`/`CL4`); core lexical/RRF seam ready for `search.provider` (`PK20`). | None (or bump only if folding changes) | Extend `SR*` | `atom-contract-keeper`, `atom-kernel-reviewer`, `atom-security-reviewer`, `atom-platform-verifier`, `atom-knowledge-keeper` |
| **Part 3** (`#237`) | **Package** (`search.provider`, `mcp.tools`; *hold on PK Part 6*) | **Relations, backlinks & snapshot graph.** Package using single derived `atom_edge` table (coordinated with `FL17`, excluding `share`/`run`/`SECRET_FOLDERS`/`governedSecret`, `ST8`-excluded, self-loops rejected, `ref` capped `<= 500`/atom), bounded indexed BFS backlinks & `"Related to this"` endpoints (`W11`/`W22`, no raw `COUNT(*)`), caller-visible-only sparse PPR (normalized over visible out-edges only), single-flight bounded snapshot algorithms (WCC, iterative Tarjan SCC, k-core, PageRank — no role-keyed cache), privacy-safe graph ranking boost. `PK14` full trust; admin-only, never auto-updated (`PK14`, `PK15`); `PK21`/`DI14` on-demand. | Next free after `the-files.md` (e.g. **Format 14** if in core schema; see Open decision #2) | `FL17` + new `GR*` (+ `PK20`/`PK21`) | `atom-contract-keeper`, `atom-kernel-reviewer`, `atom-security-reviewer`, `atom-knowledge-keeper` |
| **Part 4** (`#238`) | **Packages** (`search.provider`, `embedder`, `mcp.tools`; *hold on PK Part 6*) | **Semantic core & pluggable `embedder` package(s) (English-first).** Opt-in `embedder` package (loopback/Unix HTTP refusing `avioos.sock`, `PK9` DNS pinning, `redirect: "error"`, `CL8` remote HTTPS + `A47`/`A27` + disclosure + `PK19` audit, 4-field `model_fp` rebuild tracking) + semantic `search.provider` package (O(n) heading/window chunking strictly over `SR4`/`FL9` `search: true` paths, `<= 64` chunks/atom, backpressure queue, **`atom_vec` normal `ROWID` table** with `Int8` + float32 scale validated on read, avoiding the `WITHOUT ROWID` 1024-d overflow cliff, `ST8`-excluded, in-tx delete on write/delete/retype, PostgreSQL `bytea` baseline, post-W3/W14 RRF hybrid fusion with **re-numbered post-filter ranks**). Both `PK14` full trust, admin-only, never auto-updated (`PK14`, `PK15`), `PK21`/`DI14` on-demand. Eval gate ranks English-first OSI candidates (`bge-small-en-v1.5`, `snowflake-arctic-embed-s`, `gte-small`, `snowflake-arctic-embed-m-v1.5`, `bge-base-en-v1.5`, `nomic-embed-text-v1.5`, `Qwen3-Embedding-0.6B`). | Next free (e.g. **Format 15** if in core schema; see Open decision #2) | Extend `SR*` / new `SM*` (+ `PK20`/`PK21`) | `atom-contract-keeper`, `atom-kernel-reviewer`, `atom-security-reviewer`, `atom-platform-verifier`, `atom-knowledge-keeper` |
| **Part 5** (`#239`) | **Package** (`service`; *hold on PK Part 6*) | **Optional Qdrant `service` package & cluster story.** Supersedes `avioos vector install`. Qdrant `v1.20.4` (`Apache-2.0`) packaged and installed/updated via the package store (`PK11`, `PK13`–`PK15`, `PK17`, `PK20`, `PK21`; `G18` `ustar` + `chmod 0700`, `G19`/`G21` bounds noted for `28.5–33.9 MiB` compressed binary). IDs-only payload contract + orphan reconciliation sweep, supervised child process (`127.0.0.1` ephemeral port, CORS off, `CL16` `QDRANT__SERVICE__API_KEY`, telemetry off, host-allocated `0700` dir, clean env, `exited`-guarded `SIGTERM → SIGKILL`, crash backoff, lexical/KNN fallback), Activity status on `GET /api/v1/activity/processes` (`AC5` — omitting OS `pid`, `pgid`, paths, and logs per `W5`), alias-swap rebuild/upgrade, and `CL8`/`CL16` cluster settings (`AVIOOS_QDRANT_URL`, `AVIOOS_QDRANT_API_KEY_FILE`). `PK14` full trust; admin-only, never auto-updated. | None (derived from `atom_vec`) | Extend `SM*` / `PK*` / `CL*` / `AC5` | `atom-contract-keeper`, `atom-security-reviewer`, `atom-platform-verifier`, `atom-install-keeper`, `atom-knowledge-keeper` |
| **Part 6** (`#240`) | **Core** host & shell *(hold on PK Part 6)* | **Generic MCP host for contributed tools & shell discovery polish.** Core `/mcp` host exposes package-contributed `mcp.tools` (namespaced for third-party sources; `atom_*` reserved for core/built-ins per `PK10`) under `AG2`/`AG9`/`AG17`/`SR11`/`MC10`/`MC8` unconditional `settings/sign-in` ban/`MC9` framing of heading trails, chunks, and `doc.links[].label` with `64 KiB` cap. Core shell `⌘K` filter chips (`in:`), generic provider match-reason badges, generic `"Related"` panel in atom inspector, Store/Settings opt-in activation toggle — knowing **no package by name** (`PK20`). `UX2`–`UX4` mobile/desktop light/dark check. | None | Extend `MC*` / `SC*` / `UX*` / `PK20` | `atom-contract-keeper`, `atom-security-reviewer`, `atom-design-director`, `atom-knowledge-keeper` |

*(Final rule-ID prefixes — `SR*`, `GR*`, `SM*`, and `PK*` — will be confirmed with
`atom-contract-keeper` in each part's rule-first PR.)*

## Open decisions for the owner

1. **Part 3 table consolidation:** confirm replacing `FL17`'s planned `atom_links` with the unified
   `atom_edge(from_id, to_id, kind, weight)` table (covering `parent`, `link`, `ref`, `trigger`,
   and avoiding a separate migration later).
2. **Derived table placement (`atom_edge`, `atom_vec`):** keep empty derived tables in the core
   store schema (populated only when the package is enabled, giving atomic in-transaction deletes on
   write/delete/retype), or isolate them in package-owned SQLite files with core change-stream
   hooks (`C1`–`C9`)?
3. **`PK11` / `G18` / `G19` / `G21` archive size bounds for binary `service` packages:** `G19`
   defaults to `10 MiB` compressed (`AVIOOS_FILES_LIMIT`), `G18` defaults to `128 MiB` unpacked
   (`AVIOOS_FILES_UNPACKED_LIMIT`), and `G21` enforces the `1 GiB` free-space floor
   (`AVIOOS_FILES_FREE`, `507 files.no_space`), while Qdrant `v1.20.4` is `28.5–33.9 MiB`
   compressed. **Avoid raising `G19`/`G18` globally for unprivileged `role/publisher` uploads
   (`G8`)**: should higher bounds apply only to admin-initiated `PK11` installs, or require
   explicit operator start settings?
4. **Answered by `PK14`: server code of packages.** Every package that runs code on the server
   (`search.provider` and `mcp.tools` included) runs it in a process of its own and is full trust;
   nothing is loaded into Atom's process. Still open, for Package Store Part 6:
   - how Atom and that process speak, and how long a search waits for it before answering without it;
   - how the process is given only what the asker may see (the visible part of the graph, or a check
     per edge, §4.3), without opening the store itself: Atom can drop hidden ids from what comes
     back, but not see that a score passed through a hidden atom;
   - who writes and deletes `atom_edge` and `atom_vec`, now that a package cannot do it inside Atom's
     transaction (§3.6);
   - where that process runs in a cluster: with a runner, Atom's pods start no flow process (`CL11`),
     and nothing says it yet for other packages;
   - whether an HTTP embedder described only by data, which Atom calls itself, needs no process at
     all (§7.2); `PK14` and `PK20` would then say so.
5. **Default recommended local embedding model (Part 4, `#238`):** pick for **English quality,
   size, and speed** after running the Part 1 `bench/find-eval/` suite across the 33M–137M OSI
   English models (`bge-small-en-v1.5`, `snowflake-arctic-embed-s`, `gte-small`,
   `snowflake-arctic-embed-m-v1.5`, `bge-base-en-v1.5`, `nomic-embed-text-v1.5`) against
   `Qwen/Qwen3-Embedding-0.6B` (Apache-2.0, top measured quality + 32K ctx + multilingual-ready).
6. **Rule-ID prefixes:** approve extending `SR*` for lexical improvements and introducing `GR*`
   (graph/relations) and `SM*` (semantic/meaning) alongside `PK*` (package store).

## Related

- `store-and-repositories.md`: package store ("Store"), repositories, keys, manifest, contribution points, `PK14` full trust, and activation on demand (`PK1`–`PK22`, PR `#252`)
- `processes.md`: how a service is started, checked, limited and ended (`PT4`–`PT12`)
- `../contract/the-search.md`: today's word index, accent stripping, typo tier, passages, rate limit (`SR1`–`SR12`)
- `../contract/the-shell-screens.md`: `⌘K` box, `POST /api/v1/search`, `findAs`, formats 4–8 (`SC6`–`SC13`)
- `../contract/the-files.md`: One tree and Files (`FL1`–`FL4`, `FL9`, `FL11`–`FL12`, `FL17`, Formats 12–13)
- `../contract/the-activity.md`: Activity processes endpoint (`AC5`, no OS `pid` or local paths)
- `../contract/the-mcp-server.md`: MCP `2025-11-25`, `atom_search`, `MC8`/`MC9`/`MC10`
- `../contract/the-agents.md`: place-scoped agents, holds, provenance, rates (`AG1`–`AG17`)
- `../contract/the-cloud.md`: PostgreSQL parity, `CL8` TLS, and `CL16` secret file rules
- `../contract/the-flows-atom-runs.md`: process isolation model (`F5`/`F6`) adapted for optional `service` packages
- `../how-is-atom-built.md`: zero runtime dependencies and Bun built-ins policy
