# Public-Docs Offline Query Exam (`SM17`)

Deterministic, model-free CI exam guarding search, ranking, calibration, and graph changes in `fnetai/atom`.

## What is inside

- `docs.json` — frozen snapshot of **16 public `.justai/expert/**/*.md` documents** (taken at commit `1b463eb7`). Keeping a frozen copy prevents unrelated documentation edits from turning CI red.
- `queries.json` — **56 balanced queries**: `49` answerable (`7` per register: `question`, `statement`, `task`, `symptom`, `fragment`, `keyword_trail`, `verbatim_error`) + `7` unanswerable (`1` per register). Zero private notes or credentials.
- `vectors.bin` — compact `AVQE\x01` binary storing precomputed `Int8 + float32 scale` vectors (`772 B/row` at `768d` with `embeddinggemma-2:latest`) for:
  - `615` body passages,
  - `57` synthetic `fields` passages (so that the baseline of the commit above is reproduced),
  - `809` frontmatter `queries:` door rows (up to `256` per document so future query-cap increases can reuse the same fixture without regeneration),
  - `56` exam queries, and `1` probe vector.
  - Total raw size: **`1,599,127` bytes** (`~1.53 MiB` / `1.60 MB`, binary manifest + `1,538 × 772 B` vectors).
- `format.ts` — tiny dependency-free reader/writer for `vectors.bin`.
- `run.ts` — loads the frozen corpus and fixture into an in-memory SQLite `Kernel` and runs every query through the real `runAsk` code path (zero model, zero network).
- `public-query-exam.test.ts` — CI suite verifying manifest integrity, register balance, and baseline non-regression floors.
- `generate.ts` — regenerates `docs.json` and `vectors.bin` against a local Ollama model.

## Baseline (`origin/main @ 1b463eb7`, `q@24`)

- Answerable (`49`): `first=34`, `top3=46`, `top5=48`, `nothing_sure=9`, `cw_top1=11`, `any_cw=29`
- Unanswerable (`7`): `nothing_sure=6`, `cw_top1=1`, `any_cw=1`
- Weakest register: `symptom` (`4/5/7`)
- `head_slots=46/280` (`r1=8`), `distinct_mean=3.38`

## Regenerating

Only needed when intentionally refreshing the frozen public snapshot or switching the fixture model:

```sh
bun --no-env-file bench/find-eval/public-query-exam/generate.ts \
  --from-repo \
  --ollama http://127.0.0.1:11434 \
  --model embeddinggemma-2:latest
```

Omit `--from-repo` to re-embed the existing frozen `docs.json` with a new model or prefix.
