# Find Evaluation Harness (`#235`)

English-first synthetic benchmark and privacy gate for Epic `#233` (see `.justai/expert/plan/find-anything.md`).
The harness itself contains zero real user data and makes no product code changes; it reuses the shared `searchAlso` predicate in `src/server/search/predicate.ts`.

## Run

```sh
bun bench/find-eval/run.ts                      # English-first eval + privacy gate + 10k SQLite scale
bun bench/find-eval/run.ts --no-scale           # fast eval + privacy gate only
bun bench/find-eval/run.ts --scale 50000        # custom scale count
bun bench/find-eval/run.ts --json               # full JSON report on stdout
bun bench/find-eval/run.ts --jsonl out.jsonl    # write per-query + summary JSONL
AVIOOS_TEST_POSTGRES=... bun bench/find-eval/run.ts  # run against a temporary PostgreSQL database (keeps credentials out of argv)
bun test bench/find-eval/eval.test.ts           # automated invariants, metrics, and privacy gate
```

## Layout

- `types.ts` — dataset, metrics, privacy gate, and report types.
- `corpus.ts` — deterministic synthetic corpus (`240` English visible atoms across nested folders, including `12` `atom.file.{markdown,json,yaml,text}` files exercising `FL9`; `24` non-blocking multilingual smoke atoms; `13` RBAC-hidden atoms; `11` blocked-parent atoms exercising `SC10`; `11` `SECRET_FOLDERS` sentinels; `10` oracle-probe atoms; plus nested `sign-in` text/`atom.file.markdown` canaries, `SIGN_IN_CANARY`, `2` per-user drafts, and `1` live-then-binned `atom.file.markdown` atom placed by `run.ts`).
- `queries.ts` — `122` labeled English queries across 10 blocking slices (`exact`, `prefix`, `substring`, `typo`, `stemming`, `paraphrase`, `code`, `scoped`, `graph`, `files`), `16` non-blocking multilingual queries (`SC9`/`SR1`), `46` canary probes (incl. drafts and Bin), and `6` oracle probes.
- `metrics.ts` — `Recall@k`, `MRR@k`, `nDCG@k`, nearest-rank percentile, and slice aggregation.
- `run.ts` — SQLite/PostgreSQL evaluation runner (Format 16), `SR13` `first_in` measurement over `scoped` queries, 8-check non-vacuous privacy gate (using shared `searchAlso`, incl. positive controls, `drafts_excluded`, `bin_excluded`, and `atom_text`/grandchild exclusion), and scale/rebuild benchmark.
- `eval.test.ts` — fast Bun test verifying dataset invariants, metric math, privacy gate, and optional PostgreSQL parity (`AVIOOS_TEST_POSTGRES`).
