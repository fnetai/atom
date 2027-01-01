# Public-Docs Offline Query Exam (`SM17`)

Deterministic, model-free CI exam guarding search, ranking, calibration, and graph changes in `fnetai/atom`.

## What is inside

- `docs.json` — frozen snapshot of **16 public `.justai/expert/**/*.md` documents** (taken at commit `1b463eb7`). Keeping a frozen copy prevents unrelated documentation edits from turning CI red.
- `queries.json` — **56 balanced queries**: `49` answerable (`7` per register: `question`, `statement`, `task`, `symptom`, `fragment`, `keyword_trail`, `verbatim_error`) + `7` unanswerable (`1` per register). Zero private notes or credentials.
- `vectors.bin` — compact `AVQE\x01` binary storing precomputed `Int8 + float32 scale` vectors (`772 B/row` at `768d` with `embeddinggemma-2:latest`) for:
  - `631` body passages (with `date`/`from`/`state` metadata lines attached outside returned `text` and `content_hash`; zero `fields` passages),
  - `809` frontmatter `queries:` door rows (up to `256` per document so future query-cap increases can reuse the same fixture without regeneration),
  - `56` exam queries, and `1` probe vector.
  - Also stores public body calibration (`sureHigh=0.7790`, `sureMid=0.7564`) and max-of-K door calibration (`doorMid=0.7564`, `doorSpread=0.0341`).
  - Total raw size: **`1,556,394` bytes** (`~1.48 MiB` / `1.56 MB`, binary manifest + `1,497 × 772 B` vectors).
- `format.ts` — tiny dependency-free reader/writer for `vectors.bin`.
- `run.ts` — loads the frozen corpus and fixture into an in-memory SQLite `Kernel` and runs every query through the real `runQuery` code path (zero model, zero network).
- `public-query-exam.test.ts` — CI suite verifying manifest integrity, register balance, and one-way non-regression floors.
- `generate.ts` — regenerates `docs.json` and `vectors.bin` against a local Ollama model.

## Baseline (`origin/main @ 1b463eb7`, `q@24`)

- **Before (`SM13` off, Commit 1 labels):** `ans=34/46/48`, `ns=9`, `cw_top1=11`, `any_cw=29` | unanswerable `ns=6/7`, `cw_top1=1`, `any_cw=1` | weakest `symptom` (`4/5/7`) | `head_slots=46/280` (`r1=8`), `distinct_mean=3.38`
- **After (`SM13` on, threshold-aligned max-of-K door ranking):** `ans=34/47/48`, `ns=9`, `cw_top1=9`, `any_cw=29` | unanswerable `ns=6/7`, `cw_top1=1`, `any_cw=1` | weakest `fragment` (`3/6/7`) | `head_slots=0/280` (`r1=0`), `distinct_mean=5.00`

`head_slots` counts returned slots (out of `56 × 5 = 280`) whose `heading === ""` passage matches a synthetic `fields` passage and not a body passage (`isFrontmatterHead` in `run.ts`); `r1` counts queries with a frontmatter head at rank 1.

## Regenerating

Only needed when intentionally refreshing the frozen public snapshot or switching the fixture model:

```sh
bun --no-env-file bench/find-eval/public-query-exam/generate.ts \
  --from-repo \
  --ollama http://127.0.0.1:11434 \
  --model embeddinggemma-2:latest
```

Omit `--from-repo` to re-embed the existing frozen `docs.json` with a new model or prefix.
