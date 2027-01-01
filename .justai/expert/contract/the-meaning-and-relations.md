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
  `link_wake`, backlinks, related atoms), and the `ask` tool (rules SM1 to SM12 and GR1 to GR7 —
  **partially built**: Format 18 write-time edges, `ST8` link lines, background key-based waking,
  resumable sweep, and daily round, and Format 19 vector storage/`VectorIndex`/`vec-scan`/
  `embedder`/`passages` built; meaning search, background filler, backlinks, related, Info sections,
  Settings screen, and `ask` designed, not built). Written in a person's words first, with storage, privacy, fairness,
  and operational mechanics after. Covers what stays unchanged without a model, exact disk, memory,
  and time costs, everyone's exact Settings wording, what leaves the machine, turning it off in
  bounded steps, live passage-only `content_hash` freshness, `probe_vec` cosine weight checks,
  `vec_state` replica catch-up, deterministic word rescue alongside meaning, the two-request ⌘K
  box ("Close in meaning"), and rename-safe links (`anchor_key` + `atom_link_pending` + Bin
  incoming anchors, keeping `doc` free of `target_id`).

queries:
  - "What does turning on meaning search cost in disk, memory, and time?"
  - "Does my text leave this avioos if I turn on meaning search?"
  - "How do I turn off meaning search, and what gets deleted?"
  - "What works when no embedding model is configured?"
  - "How does the ask tool answer questions in plain sentences?"
  - "What does sure mean in ask answers?"
  - "What happens when a model has no calibrated certainty thresholds?"
  - "Which passage comes back when a frontmatter query matches?"
  - "How do wiki-links and backlinks survive renames and Bin restores without leaking hidden atoms?"
  - "What counts as a link in a note?"
  - "How do I link to a name with # or |?"
  - "Are meaning search and relations built yet?"

  - "search by meaning"
  - "semantic search"
  - "wiki-links"
  - "Close in meaning"
  - "POST /api/v1/ask"
  - "How do wiki-links and backlinks work across renames?"
  - "SM1 to SM12"
  - "GR1 to GR7"
  - "ask"
  - "backlinks"
  - "related"
  - "sure"
  - "catching_up"
  - "atom_vec"
  - "vec_state"
  - "vec_queue"
  - "VectorIndex"
  - "src/kernel/vec-store.ts"
  - "src/kernel/vec/"
  - "atom_edge"
  - "atom_link_pending"
  - "link_wake"
---

# Meaning, relations, and `ask` (partially built)

> **Status: Partially built.** Format **18** stores `'link'`, `'ref'`, and `'trigger'` edges (with
> write-time sync, Bin link anchors including waiting links as `to_id = ''`, delete and kept-out
> demotion, Copy carry-over, `ST8` link export/import lines, background key-based waking in `d3b`,
> and the resumable sweep, one-time `(text_by, text_via)` backfill, and daily round in `d4`)
> alongside internal `text_by`/`text_via` columns on `atom` and `bin_atom`. Format **19** adds
> derived vector storage (`atom_vec`, `vec_state`, `vec_queue` and their four indexes, write-tx
> queue hooks, subtree delete/kept-out cleanup, and `ST8` exclusion) alongside the `VectorIndex`,
> `vec-scan`, `embedder`, and `passages` kernel modules. Meaning search itself (no way to turn a
> model on yet, no "Close in meaning" in ⌘K), the background filler (`e5`), `ask`, the Settings
> screen, backlinks and related endpoints (`d5`), and Info sections (`d6`) remain designed, not
> built. Rules `SM1`–`SM12`
> and `GR1`–`GR7` fix the promised behaviour before code begins. They build on
> `the-search.md` (`SR1`–`SR17`), `the-files.md` (`FL9`, `FL17`), `the-mcp-server.md` (`MC5`,
> `MC8`–`MC10`), `the-cloud.md` (`CL1`–`CL16`), `the-store-and-its-upgrades.md` (`ST3`, `ST8`),
> `the-distribution.md` (`DI14`), and `who-is-asking.md` (`A27`, `A47`).
> Companion rule updates when built: `ST3`, `ST8`, `MC5`, `MC9`, `MC10`, `SR11`, `SR12`, `A27`,
> `A47`, `VT` (vault key origin binding), and `DI14` (idle list gains *"nothing waiting to be
> embedded"*). *(No separate `CL` filler lease rule: `vec_queue` uses claim-time `retry_at`.)*

## What stays the same without a model

Nothing in Atom requires an embedding model:
- Name, text, English word-form, near-name, and partial word search (`the-search.md`) stay available
  without a model.
- `ask` (`POST /api/v1/ask` and MCP `ask`) answers using words, word forms, and partial word
  matching, reporting `meaning: "off"`, returning `score: null`, giving `high` only when the
  atom's name equals the question, `middling` when all `SR7` query words appear in one passage,
  and `low` otherwise.
- Wiki-links (`[[Name]]`, `[[Name|Display]]`), Markdown links, backlinks, and `related` atoms work
  purely from the store's edges and tree structure.
- With no model configured (or with a model enabled and nothing waiting to be embedded), no
  background fill timers run (`DI14`).

## What people see (accepted words; designed, not built)

- **Settings line (every signed-in person):**
  - Off: *"Search by meaning is off."*
  - Local model (Ollama on this computer with empty `remote_host` and no `remote_model`): *"Search by meaning is on. Your text stays in this avioos."*
  - Local non-Ollama service (cannot report `remote_host`/`remote_model`): *"avioos sends your text only to this computer. What that service does with it is up to its own settings."*
  - Outside service (or private-network plain HTTP, or local Ollama with `remote_host` or `remote_model` set): *"Search by meaning is on. Your atoms and what you search for are sent to a service outside this avioos."*
  - When an administrator switches to the outside state, each signed-in person is told once. No
    endpoint URL, model, or key is shown to non-administrators.
- **Administrator screen:**
  - *Off:* *"It needs a small model on this computer, or a service you choose."* Pressing **Turn on** (not before) probes `127.0.0.1:11434`: ready Ollama model = one-press sheet (*"Use Ollama on this computer"*, no password); Ollama running without a model = `ollama pull qwen3-embedding:0.6b` (~640 MB) with Copy and **Check again**; Ollama not found = plain sentence and **Check again**. Every state offers a quiet **"Use another service…"** link opening the typed-address form.
  - *Preparing / On:* atoms ready/total (estimated time left **once measured**), decimal **MB** disk and memory sizes, `"Nearly full"` from ~80% of the set-aside memory cap, quiet single-line config (`"Ollama on this computer · <model>"` + **Change…**; raw address only for a typed service), and plain **Turn off** (not red).
  - *Unavailable:* `"Ollama is not running on this computer."` (or `"The chosen service answered with an error (503)."` — status and kind only, never server response bodies).
  - *Needs more memory:* plain needed vs set-aside MB sentence explaining how to raise the limit in start settings; search by words still works.
  - *Turn off:* plain **Turn off** (no password, safe direction). For an outside service, a plain confirmation sheet states: *"Search by words keeps working. What avioos prepared is deleted; turning it on again reads everything again. Anything already sent to an outside service stays with that service."*
- **`⌘K` search box:** heading **"Close in meaning"**, shown below word hits (in Focus, one group
  after `"Everywhere else"`). Only `high` and `middling` hits appear (at most five; all `low` = no
  group). No scores, no badges, no yellow marks. Atoms already shown by words are never repeated.
  Typing `>` sends nothing. Where words found no row, the first meaning hit is chosen (`SC7`);
  otherwise a chosen row stays chosen and nothing scrolls when meaning arrives. A screen reader
  hears once: *"N more, close in meaning."* (e.g. *"5 more, close in meaning."*).
  - Words find nothing while meaning is coming: *"No atom found with these words. Looking for what is close in meaning…"*
  - Meaning brings nothing, fails, or times out after that message: `Nothing matches “<q>”.`
  - Word results already on screen: no waiting sign.
  - `unavailable` or `catching_up`: silent in the box.
- **Links in Info (no new screen):** sections **"Links to"**, **"Linked from"**, and **"Related"**;
  five rows shown, then **"Show all"**; empty sections omitted; no totals. `"Related"` leaves out
  atoms that are only in the same folder.

## What turning it on costs (estimated; designed, not built)

- *Disk (measured SQLite `dbstat`, full schema incl. indexes, `vec_state`, and `vec_queue`):* about
  **2.66 MiB** (`768-d`, `1,114 B/row`) to **3.48 MiB** (`1024-d`, `1,460 B/row`) per 1,000 atoms
  (~2.5 rows/atom), or **266 MiB** (`768-d`) to **348 MiB** (`1024-d`) per 100,000 atoms. Zero when
  off. *(Raw vector payload alone is ~`2.0`/`3.3 MiB` per 1,000 atoms, `210`/`327 MiB` per 100,000.)*
- *Memory (estimated):* about **1.9–2.5 MiB** per 1,000 atoms, or **185–250 MiB** per 100,000
  atoms, loaded asynchronously in keyset slices (`<= 2,000` rows on SQLite, `<= 5,000` rows on
  PostgreSQL).
- *Time:* filling existing notes runs newest-first in the background and can stop and resume across
  restarts while word search keeps answering immediately. On SQLite, freed pages after turning off
  or rebuilding are reused internally; the file on disk shrinks only on manual `VACUUM`.

---

## Meaning and `ask` rules (`SM1`–`SM12`, storage and kernel building blocks built; meaning search, filler, `ask`, and Settings designed)

| Rule | In a person's words (and mechanics after) |
| --- | --- |
| **SM1** | **Always optional, one door.** Search and `ask` always answer without a model, using words, forms, and partial word matching (`SR6`, `SR7`). Turning a model on enriches the same `ask` tool and `⌘K` box rather than adding a second search. |
| **SM2a** | **`ask` request.** `ask` (`POST /api/v1/ask` and MCP `ask`) accepts `{ question, limit? (1..10, default 5), under?, type?, updated_since? }` (`question <= 1,000` code points; `SR15` filter rules and non-oracle `404`). |
| **SM2b** | **`ask` callers and rights.** Same as `atom_search` (`SR14`, `AG2`, `MC5`, `MC8`, `MC9`, `SH10`/`SH18`): requires `atom.get`, allows unbound and place-scoped personal/agent tokens (`scope.atoms`), refuses guests and sandboxed app frame tokens, unconditionally excludes `settings/sign-in` on `/mcp`, shares `SearchRate` / `MC10` / `AG17`, and records `agentReads`. |
| **SM2c** | **`ask` answer shape and errors.** Returns `{ passages, meaning: "on" \| "off" \| "catching_up" \| "unavailable", calibrated: boolean, more: boolean, nothing_sure: boolean }`; each passage holds `{ id, path, name, heading, text (whole paragraphs, <= 1,500 cp), updated_at, score: number \| null, sure: "high" \| "middling" \| "low", found_by: "words" \| "meaning" \| "both" \| "question", related }`, at most **two passages per atom**. Errors reuse `permission.denied`, `atom.not_found`, `search.too_many`, `mcp.too_many`, and validation `400`. |
| **SM3** | **Honest certainty (`sure`).** `sure` means **how closely a passage matches the question, never truth** (stated in the MCP tool description). Known, measured models ship with calibrated `(sure_high, sure_mid)` beside their identity. When `passages` is empty or the best hit is `low`, `nothing_sure` is `true` and the answer leads with *"Nothing sure was found."* Without a model (or for a passage found by **words only** while a model is on): `score: null`, `high` **only** where the atom's name **equals** the question (folded/stripped), `middling` where a name holds all `SR7` words or all `SR7` words appear in one passage, otherwise `low`. For an **uncalibrated** model endpoint: meaning hits return raw `score` verbatim, `calibrated: false`, and `sure` is **capped at `middling`** (`low` below `0.25`); a name that equals the question remains `high` (lexical certainty, independent of model calibration). |
| **SM4** | **Questions at the head of a document.** A Markdown file may list `queries:` in its frontmatter (up to 24 rows per atom). Each question is embedded as its own `kind = 'question'` row that raises the atom's rank and is never returned as a passage; `queries:` is also cut out of what a words answer may return as a passage. When a `kind = 'question'` row matches atom `A`, Atom scores `A`'s live `kind = 'passage'` rows and returns **`A`'s highest-scoring live passage** (opening passage if none). **`sure` comes from the passage** and is **at most `middling`** when only the question matched (`found_by: "question"`). Bullet lists of links are skipped as passages. |
| **SM5a** | **`ask` combining order.** Words always run alongside meaning so unembedded atoms (just written, past the row cap, or waiting during a fill) are never hidden. Deterministic order (no blind rank fusion): **(1)** name hits where the name equals the question come first (`sure: "high"`, `found_by: "words"` or `"both"`), followed by names holding all `SR7` query words (`sure: "middling"` unless meaning is higher); **(2)** when no meaning hit is `high` and a word-matched passage holds **all** `SR7` query words (IDs, error text, file names), that passage precedes `middling`/`low` meaning hits; **(3)** meaning passages follow by score; **(4)** any remaining visible word-matched atom with **no valid live vector row** is answered from words (all words in one passage ahead of partial hits). |
| **SM5b** | **`⌘K` two-request flow.** Words answer immediately by themselves. Meaning is a separate second request sent only after a typing pause (`~500 ms`, aborting stale requests so keystrokes never leave on an external model) with a `5 s` timeout, rendering **"Close in meaning"** below word hits under the display rules above. |
| **SM6** | **Live `content_hash` freshness, no text copy, no lock across network waits.** Vector rows (PK `(atom_id, chunk_no)`) store **no text or heading copy** — only stable per-atom **`chunk_no`** (assigned once as the lowest free integer and never renumbered on edits/inserts), `gen`, `kind`, `path_key` (`SR4` field path key, not folder path), UTF-16 offset **hints** (`start_u16`, `end_u16`, `heading_u16`, written only with the row and never rewritten when earlier passages shift), `vec`, `content_hash` (hash of **passage body text only**, excluding the atom title so renames keep rows serving), and `input_hash` (hash of the exact embedded input including title/heading; unique per `(atom_id, kind, input_hash)` for the atom across all rows — no `gen` column — so a 1-line edit in a 90-passage note writes **exactly 1 row**, moving a note to another folder writes **0 rows**, and renaming re-embeds all passages — ~`1.4 s` on `nomic-embed-text` to ~`4.7 s` on `qwen3-embedding:0.6b` for 90 passages). Duplicate passages inside one note share one row. When a model change bumps `gen`, a note shrinks, or a changed cutter assigns a different `chunk_no`/`kind` for the same input, the writer **deletes any stale row not matching the new set (old `gen`, removed, or changed `chunk_no`/`kind`/`input_hash`) and inserts the new set in the same write transaction** (one atom at a time), leaving zero doubled rows and preventing both `(atom_id, kind, input_hash)` and `(atom_id, chunk_no)` collisions. Writes keep existing rows and enqueue the atom. **No lock, reading, or transaction is held while waiting for a model:** embed first, then open one `kernel.reading` snapshot to run words, catch-up, scan, live `content_hash` check (fast path at stored offset hint, fallback cuts live text once and matches hash — measured `71.4 ms` worst-case across 100 × 64 KiB notes), permissions, and `related`. Mismatched rows are dropped. Vectors are **treated as the text itself**: same database file, dumps, and upgrade copies; no door returns raw vectors; excluded from `ST8` exports. |
| **SM7** | **Exact permissions, two-road scan, and `SR4` text ceiling.** Only atoms with **text** (`SR4`/`FL9` `search: true` paths yielding at least one passage — names or folders without text get no vector — **keeping `SR4`'s `64 KiB` per-atom text ceiling** so words and meaning index one consistent set) outside `SECRET_FOLDERS` and `governedSecret` enter `atom_vec` or leave toward a model (`settings/sign-in` banned on `/mcp` per `MC8`). **Narrow road:** used whenever the caller's places hold `<= 20,000` atoms (counted as `SR11` does, including closed folders via cheap range count) — passes those places' slots into the scan and checks rights **on hits only** within `LIST_LOOK_AT_MOST` (`2,000`). **Wide road:** scans all living slots, checks up to **`1,000` candidates** and `SR16`'s **`100` docs / `2 MiB`** for live checks (plus `LIST_LOOK_AT_MOST = 2,000` closed answers), then sets `more: true`. `sure`, best hit, and `nothing_sure` are computed **strictly from hits left after all checks**. **Residual (`SR12`):** a planted passage that vanishes can tell that text near in meaning lies elsewhere, alongside `SR12`'s bounded timing and early-stop behaviour. Drafts are never indexed. Delete, Bin, or coming to lie below a folder kept out (`SC12`) deletes rows in the same transaction (subtree deletes bump `vec_seq` once via `row_number()`). Vectors are not copied to Bin. |
| **SM8a** | **Status (`catching_up`).** `meaning: "catching_up"` is reported from the caller's own visible scope (bounded lookup without letting 64 hidden rows mask a caller's own dirty row) or a global rebuild; otherwise `"on"`, `"off"`, or `"unavailable"` (timeout/error). |
| **SM8b** | **Claiming, `vec_queue`, and `vec_fill_after`.** `vec_queue(atom_id PK, updated_at, token, attempts, retry_at)` with index `(updated_at desc, atom_id)`. Write transactions check `store['vec_model']` inside the transaction (never a stale in-memory flag; single condition in the PG statement; `vec_gen > 0` alone stays true after turning off). Writes delete by `(atom_id, token)`; missing row, changed `gen`, or ineligible atom discards the result (re-checked right before sending). Wait until an atom is quiet for **`5 s`** before embedding (tunable by measurement); take turns across writers. A replica claiming a row pushes `retry_at` ahead by **`60 s`** so a dead replica releases work automatically with no extra lock column; each filler batch has a deadline. Turning on for an existing store walks eligible text-bearing atoms with the bounded `store['vec_fill_after']` cursor (no giant queue transaction; `vec_queue` is always served first so fresh saves beat backfill; the same cursor repairs rows written past the normal path such as seed/import). Empty `vec_queue` and finished `vec_fill_after` stop the worker with zero polling timers (`DI14`). |
| **SM8c** | **Fair turns and limits.** Turns alternate across people, a person's own question precedes their agents', up to `4` in flight, waiting inside the `5 s` budget (measured from asking/enqueue time) with at most **`8` waiting per person** (tunable by measurement) so one caller cannot starve others; the filler gets at least one batch every few seconds. `ask` and the second `⌘K` meaning request wait up to **5 s** (including cold model loading: if loading exceeds 5 s, `ask` answers by words with `meaning: "unavailable"` while the next call is fast); on timeout or error, callers keep the words answer with `meaning: "unavailable"`. |
| **SM9** | **Monotonic `gen`, `probe_vec` similarity, and hostile model servers.** `store['vec_gen']` lives on its own, **only increases**, and is never cleared when turning off. `atom_vec` carries index `(gen, atom_id, chunk_no)` for draining old generations in bounded background batches (`<= 2,000` rows/tx). `store['vec_model']` records `(model_id, dim, quant, prefix_id)`, server model digest (when reported), and **`probe_vec`** (the vector of one fixed ASCII probe sentence, compared by **cosine similarity**: `< 0.99` triggers rebuild, tolerating 1-bit GPU/Ollama rounding differences). **Hostile or broken model server:** no redirects, TLS verified, `Accept-Encoding: identity` with decoded response bytes capped at `min(64 MiB, batch × expected_dim × 32 + 64 KiB)` (`4,096` only while `dim` is unknown), OpenAI-compatible `data` ordered strictly by unique integer `index` (for a single text, `usage.prompt_tokens >= maxTokens` signals `truncated`; for a batch, the client's `maxInputChars` limit protects instead), exact vector count and dim (`<= 4,096`), finite non-zero length else reject the whole batch; when a batch fails with `400`/`413`/`500` or `truncated`, ask one known-good probe sentence — probe fails = server/config fault with no strikes and stop; probe passes = bisect to completion (even when every text fails), counting every single-item failure as a refusal (and if bisect ends with refusals after the last success, confirm with one final probe sentence, dropping those trailing refusals as a server fault if it fails; bounded to `<= 2 × batch + 2` requests); growing backoff; a text refused 3 times is set aside. An unreachable server changes no generation. |
| **SM10** | **Replica catch-up, RAM budget, and native parity.** The native (`bun:ffi`) and TypeScript scans produce the **exact same rows and scores** (lower row index wins ties). Vectors are not entries in `change` (`C1`). Replicas track `vec_state(atom_id PK, seq, gen, rows)` with `store['vec_seq']` incremented under `STORE_WRITE_LOCK` and a **unique index on `seq`**; queries catch up bounded before scanning (no timer). **Only `vec_state` entries with `rows = 0`** are pruned up to `store['vec_floor']` (so living atoms never lose their hits); a replica behind `vec_floor` reloads. Each RAM slot keeps its `seq`, and any hit whose stored `seq` differs is dropped (also catching a moved `chunk_no`). First load runs asynchronously in keyset slices of **`<= 2,000` rows on SQLite** (`< 10 ms` target; measured `0.77 ms` on M4 Max) and **`<= 5,000` rows on PostgreSQL** (outside `STORE_WRITE_LOCK`). **RAM cap:** `clamp(floor(machineBytes * 0.25), 64 MiB, 2 GiB)` using container cgroup limits where present (overrideable via `A47` start setting only, never guessed silently); Settings shows `"Nearly full"` from ~80%; exceeding the cap drops all RAM segments immediately, stops the filler, serves words (`meaning: "unavailable"`), and shows `"Needs more memory"` in Settings. *(Layout details live in `plan/find-anything.md`.)* |
| **SM11** | **What leaves the machine and who sets a model.** Only **start settings (`A47`)** or an **administrator session** may configure or change a model — never a token, agent, or `/mcp` (including for local models). **Balanced confirmations:** turning on the local default Ollama (`127.0.0.1:11434`, `remote_host` empty, no `remote_model`, nothing typed) and **turning off** (safe direction) require an **administrator session only (no `A27` password)**; any **typed address**, private-network address, outside HTTPS service, or local Ollama model whose `/api/show` reports `remote_host` or `remote_model` requires an **administrator session with fresh `A27` proof** (button *"Send and turn on"* for outside services, no checkbox). All model-change and `127.0.0.1:11434` probe requests are `POST` only, enforce `W11`/`W13` (`W11`: `Origin`/`Sec-Fetch-Site` and constant-time `X-Atom-Guard`; `W13`: refusing `Origin: null` before auth with `403 request.forged` and no `ACAO`), require `Content-Type: application/json` with strict body keys (`W9`), re-verify active administrator standing and absence of an `A47` start-setting lock inside the write transaction (`W2`), and apply to turning off as well as turning on. The no-`A27` local-Ollama path accepts **no** caller-supplied URL, host, port, protocol, key, or opt-in flag (`400 input.invalid`), connects strictly to literal `http://127.0.0.1:11434` (no DNS, no proxy, no redirects), and accepts only a model validated in a live `/api/tags` check (never an arbitrary untyped model name). Right before committing (never trusting a cached or client-reported probe), the server queries `http://127.0.0.1:11434/api/show` for that model and fails closed — refusing or requiring fresh `A27` proof — if the call errors, times out, returns non-JSON, has any non-empty or non-string `remote_host`, or reports `remote_model`. *(Startup/probe re-checks `/api/show` and switches disclosure to the outside state if `remote_host`/`remote_model` appears later. Turning off without `A27` stays an accepted low risk — possible re-index cost under a hijacked admin session — so admins can always halt outbound sends immediately.)* **What a start setting names, no request changes (turn-on or turn-off).** Every model configuration change writes an **audit entry** (no keys or text). Unspecified (`0.0.0.0/8`, `::`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast (`224.0.0.0/4`, `ff00::/8`), metadata (`100.100.100.200`, `fd00:ec2::254`), IPv6 transition prefixes, and reserved/broadcast addresses are always refused; `100.64.0.0/10` (Tailscale/CGNAT, excluding `100.100.100.200`) is classified as private (plain HTTP from `A47` start settings only, counts as leaving the machine). Loopback/private classification runs on the validated resolved IP actually connected to (never hostname alone, pinned directly in order so `::1` falls back to `127.0.0.1` on connect failure before any response without DNS rebinding between check and connect), and text for a loopback, Unix socket, or private address never goes through `HTTP_PROXY`/`HTTPS_PROXY`. Private-network plain HTTP (e.g. a cluster service) is allowed **from start settings (`A47`) only** and counts as leaving the machine. Remote HTTPS requires explicit opt-in and disclosure, and **each signed-in person is told once** when switching to an outside service. API keys live in **Vault** or a `CL16` `*_FILE` start setting **bound to the endpoint's origin** — never in `store['vec_model']`, never in logs, never in `ST8` exports. Neither question text nor passage text is logged; **last error keeps status and kind only**, never server response bodies. Every signed-in person sees the Settings line above. |
| **SM12** | **Turning off.** Once off, no answer uses a vector, nothing is sent to the model, RAM clears at once, `store['vec_gen']` advances, and old `atom_vec`/`vec_queue` rows drain in bounded background batches (`<= 2,000` rows/tx). Turning off warns administrators that anything already sent stays with the outside service. |

---

## Relations and link rules (`GR1`–`GR7`, partially built)

| Rule | In a person's words (and mechanics after) |
| --- | --- |
| **GR1** | **One relations table, keeping `doc` free of hidden IDs.** `doc` stays pure Markdown text (**no `target_id` inside `doc.links`**). `atom_edge` uses PK **`(from_id, kind, anchor_key, to_id)`** and index **`(to_id, kind, from_id, anchor_key)`**, with `check (from_id != to_id)` and `weight > 0`. Edge kinds: **`'link'`** = links accepted under *"What counts as a link"* below; **`'ref'`** = paths a type marks `ref: true` (`T1`/`T5`), skipping `doc.name` because a `ref: true` on `name` is a bookkeeping key (such as a user directory, group member, role permission, or grant list entry) rather than a relation; **`'trigger'`** = the target or type a `trigger` atom names (`urn: type/trigger`: `runs.of` entry, `on.under` place, and `on.types` `atom.type` atoms). A package deleted and installed again gets its trigger edges back at the trigger's next save or at the next sweep (no pending row is kept for `runs.of`). For `'link'`, at most one `to_id` per `(from_id, anchor_key)`; `anchor_key` holds the folded written target (`<= 255` UTF-8 bytes; empty for `'ref'` and `'trigger'`). `target` and `key` are never logged, never used as an address, and shown only through `plainShown`. `atom_link_pending(from_id, key)` with index **`(key, from_id)`** holds unresolved folded names; **`link_wake(key, atom_id, by, by_via, by_token, after_from_id)`** holds durable key-based background wake rows using two fixed sentinel strings in `atom_id` (`"/running"` for the active pass and `"/again"` for at most one queued follow-up pass; both contain `/` so `#cleanGoingLinks*` and atom IDs never collide with them). The nullable columns `by`, `by_via`, and `by_token` are unused and will be dropped in the next format that touches these tables. Waiting links of atoms moved to the Bin are kept in `bin_link` with `to_id = ''` and restored to `atom_link_pending` when the atom comes back. Format **17** adds nullable internal **`text_by`** and **`text_via`** columns on `atom` and `bin_atom` recording who (and which agent, if any) last wrote the note's text (moves and non-text edits leave both untouched; removing text sets both to `null`). In `text_by`, `null` means written before format 17 (or no text); a system writer writes the empty string `""` (which has no rights) and `text_via = null`. During the one-time `d4` backfill, a note with string text and `text_by = null` receives `(coalesce(updated_by, ''), CASE WHEN updated_by IS NULL THEN NULL ELSE updated_via END)` (or `('', null)` when `updated_by` is empty or missing) with no revision bump, no `C1` change row, and `updated_at` untouched. `parent` is read directly from `atom.parent_id` without duplication. **Snapshot export/import (`ST8`):** export streams all `atom` lines first and then `kind: "link"` lines (`{ "kind": "link", "from", "key", "to" }`) paged by `(from_id, kind, anchor_key, to_id)` in batches of `500` inside the same `reading()` snapshot, emitting a row only when both ends are in the stream and neither end is at or under `rbac`, `SECRET_FOLDERS`, `recoveries`, or `unindexed` (all link lines are hashed into `trailer.sha256`, and `trailer.link_count` is included when `> 0`). Import loads all atoms first and then streams `kind: "link"` lines in batches of `500`: `atom` lines after a `link` line, `U+0000` in any field, invalid `from`/`to` IDs (`1..12` UTF-8 bytes, no `/`), and ends at or under `rbac`, `SECRET_FOLDERS`, or `recoveries` (checked by code, ignoring `header.unindexed`) fail closed with `store.failed`; valid rows are deduplicated deterministically (first valid row wins per `(from, key)` identically across SQLite and PostgreSQL), checking `key == fold(key)`, `<= 255` UTF-8 bytes, `from != to`, `<= 500`/note, both ends present and outside `unindexed` folders, and that the source note's text holds the key — other failing link lines are dropped without failing import. Cap: `<= 500` edges per atom per kind; link 501 and beyond stay plain text with no edge row. |
| **GR2** | **Rename-safe links, unchanged targets, non-leaking ambiguity, and bounded waking.** Skip parsing when text did not change; write only the diff. A save tries all waiting links of that note again. **Unchanged links:** if `fold(Text)` matches an existing `anchor_key -> to_id` for `from_id` whose `to_id` still exists, **keep it whoever saves** (no rights check; prevents another person's typo fix from dropping a link). If the saver may not `atom.get(to_id)`, they are answered identically to an unresolved link (absent and closed targets get the same answer). **New links:** look up the note's folder (matching `parent_id`) and writer's directory directly first via exact `(parent_id, name)` lookup, then bounded folded lookup (at most `65` `name_key` rows per normalized key); for keys that hit `65`, Atom reads the folder's own children through `atom_ix_sibling` (at most `2,000` children per parent and `4,000` total) and folds them in memory, so local resolution is exact, then folded, and complete for folders up to `2,000` children regardless of how many same-name atoms lie elsewhere. A folder past `2,000` children with a cut key and no exact match waits; a key absent from both local folders continues to the global rounds. These exact and local folder lookups sit outside the `2,000` global candidate budget. A target beginning with `/` stays unresolved (not read as relative to the note's folder); any other target containing `/`, or equal to `.` or `..`, is resolved as a path from the note's own folder (never guessed by its last segment). Each step (including `..`) looks only among the atoms the writer may `atom.get`: exact name first, then folded. A hidden atom neither stops the walk nor makes a name ambiguous; it is as if it were not there. Each step costs one look, whether the atom is there, hidden or missing. What the 2,000 leave over is finished in the background, so they change when a link is found, not whether. The last step ignores the Markdown extension; `.` is the same folder; `..` goes up; an empty step (`a//b`, `plans/`) is no link. A path link is tried again when its note is saved and whenever the sweep runs. An atom whose name holds `/` cannot be linked by name, and creating one wakes no path link. A target without `/` resolves `fold(Text)` **only among atoms the writer can `atom.get`** (`SC10`/`W3`/`W14`), matching `Plan.md` for `[[Plan]]` (Markdown extension ignored, exact name first). Global lookup runs in two rounds: Round 1 fetches up to `8` rows per normalized key in one statement so common names never starve rare ones (two visible exact written-name matches in Round 1 settle as ambiguous immediately without Round 2); Round 2 checks only the remaining keys that hit Round 1's limit against the remaining `2,000` budget (stopping a name at `65` visible or `2,001` closed). **Only atoms the writer may `atom.get` count toward the `64` candidate limit**, after at most `2,000` closed answers (`SR11`/`SR12`); more is ambiguous. A save with 500 names examines at most `2,000` candidates in the write, leaving the rest for background. Unmatched or ambiguous names enter `atom_link_pending`. **Residual:** a writer's own `"Plan"` beside a kept link to a hidden atom stays unresolved. **Deleting / Bin / kept-out:** first delete outgoing edges of all going atoms, then demote incoming `'link'` rows to `atom_link_pending(from_id, anchor_key)` in-tx; `link_wake`, `atom_edge`, and `atom_link_pending` rows of the going atoms are deleted in the same transaction; the Bin keeps **both outgoing and incoming anchors** `(bin_id, from_id, key, to_id)` plus waiting links with `to_id = ''`, so restore after a rename restores outgoing anchors, waiting links, and incoming anchors whose pending row still waits; an outgoing anchor whose target is gone or in a kept-out folder at restore becomes `atom_link_pending`; the Bin also keeps `text_by` and `text_via`, and restore puts both back (so a restored note's waiting links keep their rights). **Copy:** a copied note keeps its links' targets; a target copied with it becomes the copied one. The copy's `text_by` is the copier, and Copy checks up to `2,000` distinct external targets in one batch; a target the copier may not `atom.get`, or past that bound, becomes `atom_link_pending` and is answered as unresolved. **Waking:** writes perform no inline wake resolution. Creating, renaming (both the old and new keys), moving, leaving a kept-out area, or restoring atoms from Bin checks `atom_link_pending_ix_key` and, for each eligible atom's folded name (and stripped `.md` base when the name ends in `.md`, skipping names containing `/`) that has waiting rows, inserts a `"/running"` row in `link_wake` (or `"/again"` when `"/running"` already exists) with `ON CONFLICT DO NOTHING` in the same transaction; restoring a subtree uses one set statement over all restored eligible names. Deleting does not enqueue a wake (so Bin restore can reclaim incoming anchors). The daily round (`d4`) runs at most once a day per database (checked inside `STORE_WRITE_LOCK` via `store['link_daily_at']`, arming its single unref'd timer only while `atom_link_pending` is non-empty per `DI14`), clears `failedKeys` and nudges `link_wake` if non-empty, pre-filters waiting name keys (and `.md` forms) against `name_key` before reading note texts, skips `(from_id, key)` held in `bin_link` with `to_id <> ''` (using derived partial index `atom_ix_bin_link_from_key`), and tries path links under their own small budget. After commit, the writer nudges the background worker, which drains every key in `link_wake` (not only the key that nudged it) round-robin in short bounded write transactions under `STORE_WRITE_LOCK` (`CL3`, without `FOR UPDATE SKIP LOCKED` across the store write lock), advancing `after_from_id` in the same transaction so refused rows never spin, deleting `"/running"` when a pass finishes, and promoting `"/again"` to `"/running"` at `after_from_id = ''`. On startup, the worker inspects `link_wake` once and arms no timer while it is empty (`DI14`). On a shared database, if a process stops mid-pass, its row stays until the next nudge or start of any process. **A wake does what the author's own next save would do, and nothing else:** save and wake share the same eligibility and access helper; a pending row resolves only when `atom.text_by` is a live, non-disabled user (never `null`, `""`, missing, or disabled), `atom.text_via` (when set) is a live, non-stopped agent of `text_by` (scoped by `namedBy(agent)` with `settings/sign-in` excluded, never administrator), and that author holds live `atom.get` and `atom.edit` (and passes agent `refuseUpdate`) on the note itself. Resolution runs in full under the author's rights (ambiguous names remain pending and are never assigned blindly to the newest atom), asynchronously after commit and independent of who wrote the target. Moved subtrees, folder grants, group membership changes, and path links are picked up by the daily round. |
| **GR3** | **Secret areas stay out; format 17 creates tables and format 18 writes edges on save.** Access grants (`atom.rbac*`), `runs`, `firings`, all `SECRET_FOLDERS`, `governedSecret` grant lists, and drafts never enter `atom_edge`, `atom_link_pending`, or `link_wake`. `settings/sign-in` is filtered on read for agents and unconditionally for `/mcp` (`MC8`). An atom that **comes to lie below a folder kept out (`SC12`)**, is deleted, or moves to Bin deletes its outgoing edges and pending rows and demotes incoming `'link'` rows to pending in the same transaction. Leaving a kept-out folder reads that atom's text like a first save; moved or unhidden subtrees and atoms written outside `changes.ts` (seed, packages, `seed/upgrade.ts`) receive edges from the background sweep (`d4`). **Existing notes:** Format **17** creates empty tables and `atom.text_by`/`atom.text_via`; format **18** writes edges on save, Bin, delete, kept-out, and Copy; a resumable `SR5`-style background sweep (step `d4`, bounded by **link count as well as `1,000` atoms/tx**, parser fingerprint in `store` hashing fixed parser samples together with `FOLDING` — not the runtime version — carrying over old anchors by `fold(stored key)`, taking `(updated_by, updated_via)` as the nearest known for existing notes whose `text_by` is null, writing `("", null)` when `updated_by` is null, empty, or missing, keeping an agent as an agent, with no revision bump, no `C1` change row, and `updated_at` untouched) fills existing notes; also runs after snapshot load. Reads expose boolean `catching_up: true` (no counts) only while the sweep is unfinished, never during daily rounds. |
| **GR4** | **Backlinks never leak counts, names, or paths.** `GET /api/v1/atoms/:id/backlinks` and MCP `atom_backlinks` follow `atom_search` callers/rates (`SearchRate`/`MC10`/`AG17`, `SR14`/`AG2` — an agent limited to one folder never gets the name or path of a note outside it). Scans `atom_edge_ix_to` under `SR11`'s bounds (`1,000` visible, `2,000` closed) with `more: true`, checks `SC10`/`W3`/`W14`/`MC8` live on every `from_id`, returns each `from_id` **at most once** as `{ id, name, path, kind }`, and never exposes a raw `COUNT(*)`. |
| **GR5** | **Related atoms: bounded BFS over visible edges only.** `GET /api/v1/atoms/:id/related` and MCP `atom_related` use **bounded 1–2 hop BFS** (visited set capped, same callers/rates/bounds/`SR14`/`AG2` as `GR4`; PageRank deferred until it shows a measured gain). The walk may show an `atom.type` or a registry entry as a neighbour, and never walks on through an `atom.type` or a registry entry. Permissions are checked *before* pushing each neighbour into the queue. Works with no model. |
| **GR6** | **How `ask` uses relations.** Under each passage, `ask` shows at most **3 `related` atoms** (`{ id, name, why }`), where `why` is `"links to"`, `"linked from"`, `"references"`, `"referenced by"`, or `"in the same folder"` (explicit links first, siblings last, inspecting at most `20` siblings; Info `"Related"` omits sibling-only entries). Every entry is checked live inside the same `kernel.reading` snapshot (respecting `SR14`/`AG2`); `related` never displaces direct passage hits or carries a fabricated score. |
| **GR7** | **Untrusted content framing on `/mcp`.** Names, paths, passages, headings, and any link labels returned by `ask`, `atom_backlinks`, or `atom_related` are wrapped in `MC9` untrusted framing with `plainShown` / Unicode-Tag escaping and `64 KiB` caps. |

### What counts as a link

What counts as a link is what Markdown says (including reference-style links `[a][r]`, `&amp;`
entities, and wrapped destinations or titles), and `[[Name]]`, `[[Name|Display]]` (including
table-escaped `\|`), and `![[Name]]`.

- **Ours on top of Markdown:** YAML front matter is skipped (an unclosed `---` on the first line is
  ordinary text unless the text was cut at `TEXT_LIMIT`, as for headings). Text inside HTML comments
  and raw tags counts as ordinary text, so links written inside them count while raw `<a href=...>`
  tags do not. A Markdown link inside another's label counts alone, as Markdown says; `[see [[Plan]]
  here](x.md)` keeps both. `[[[Plan]]]` names `[Plan]`. Empty `[[ ]]`, Markdown images
  (`![alt](target)`), fenced or indented code, inline code spans, addresses with a scheme or
  starting `//` (in `[[ ]]`, only `scheme://` and `mailto:` are external), empty path steps
  (`a//b`, `plans/`, `/`), and targets that are not well-formed UTF-16 or exceed 255 UTF-8 bytes
  after folding do not count.
- **Markdown destination decoding:** cut at the first `#` or `?` (after Markdown has undone
  backslash escapes and HTML entities), split at `/`, then percent-decode valid hex runs per segment.
  Percent-decoding applies to Markdown links (with or without `/`); wiki-links are taken as
  written. A name containing `#` or `|` is linked by a Markdown link with `%23` or `%7C`; `?` needs
  `%3F` only inside a Markdown link. A malformed hex sequence (such as `%ZZ`) stays as written;
  undecodable UTF-8 bytes or a segment holding `/` or a control character after decoding drops the
  whole link. `.` and `..` alone are paths, not names.
- **Safety bounds:** consecutive blank or quote-blank lines with the same number of `>` are
  collapsed before parsing (does not change which links are found). Wiki targets longer than 100
  UTF-8 bytes (up to 1,024 characters) are swapped for short tokens before parsing so names up to
  the 255-byte key limit work. A name over 100 bytes that holds `[`, `]` or a backslash is linked
  with a Markdown link. If a note holds more than 1,000 occurrences of `` \` `` directly
  followed by another backtick, each pair is replaced by two control bytes so any touched target is
  refused. Reference definitions longer than 4 KiB, footnotes (`[^...]`), and `[`-prefixed
  destinations are treated as ordinary text followed by a blank line. Tables whose estimated cell
  count passes 200,000 are parsed with table formatting off so links inside cells are still found.

---

## Threat summary (checked against every rule above)

- **Hidden atom or secret-folder leak:** checked by write-time `SECRET_FOLDERS`/`governedSecret`
  exclusion (`SM7`, `GR3`), writer-scoped resolution counting only visible candidates toward `64`
  and author-scoped background waking (a wake does what the author's own next save would do, and
  nothing else, `GR2`), read-time
  `SC10`/`W3`/`W14`/`MC8`/`SR14`/`AG2` checks inside the `kernel.reading` snapshot (`SM7`, `GR4`,
  `GR5`, `GR6`), and caller-scoped `catching_up` (`SM8a`).
- **Stale passage after edit/delete/move:** `atom_vec` stores no text, and every hit is checked
  live against `atom.doc` via `content_hash`, RAM `seq` matching `vec_state.seq` above
  `store['vec_floor']`, and `SC10`/`W3`/`W14`/`MC8` inside the same `kernel.reading` snapshot
  (`SM6`, `SM7`, `SM10`).
- **Remote or private-network embedder disclosure:** disabled by default; private-network plain
  HTTP is start-settings-only (`A47`); start settings cannot be changed by requests; remote HTTPS
  requires `A47` or admin `A27` proof, audit entry, one-time notice to each signed-in person,
  refusal to agents/`/mcp`, Vault or origin-bound `CL16` key storage, no question/passage/key
  logging, status/kind-only errors, and the Settings line for everyone (`SM11`, `SM12`).
- **Hostile or drifting model server:** no redirects, TLS verified, bounded body, exact count/dim,
  finite non-zero checks, 3-strike quarantine, monotonic `gen`, and cosine `probe_vec` check (`SM9`).
- **Existence oracle via scores, degrees, `target_id`, or counts:** no `target_id` inside `doc`,
  no global IDF, no global PageRank, no raw `COUNT(*)`, identical answer for absent and closed
  link targets, and bounded BFS over visible edges only (`SM3`, `SM8a`, `GR1`, `GR2`, `GR4`, `GR5`).
  Residual documented in `SR12`: bounded timing/early-stop, a planted passage that vanishes telling
  that text near in meaning lies elsewhere, and a writer's own `"Plan"` beside a kept link to a
  hidden atom staying unresolved.
