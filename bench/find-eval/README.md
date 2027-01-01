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
- `blind-corpus.json` — manifest of `150` permissively licensed npm package READMEs (`name`, `version`, `license`, `bytes`, `sha256`; total `1,734,095` bytes). The README texts stay out of the repository and can be fetched again from the npm registry by `name`, `version`, and `sha256`.
- `blind-questions.json` — `60` labeled questions (`10` each of `words`, `forms`, `typo`, `partial`, `name`, `meaning`) mapped to `<name>.md` files in `blind-corpus.json`.
- `ask-short-queries.ts` — single exported source for `BLIND_CORPUS`, `BLIND_QUESTIONS`, and `ASK_SHORT_QUERIES` (the `20` short `words` + `forms` questions in `{ id, kind, q, want }` shape matching `docs-queries.ts`).
- `blind-numbers.json` — recorded baseline numbers for lexical `findAs`, embedding models (`qwen3-embedding:0.6b` and `nomic-embed-text:latest`), and 24-pair self-calibration thresholds (with and without model prefixes).
- `blind3-corpus.json` — third disjoint manifest of `150` permissively licensed npm package READMEs (`name`, `version`, `license`, `bytes`, `sha256`; zero README texts; zero overlap with `blind-corpus.json`).
- `blind3-questions.json` — `70` labeled questions (`25` `ask`, `15` `how`, `10` `short`, `10` `named`, and `10` `none` with empty `expect`) mapped to `<name>.md` files in `blind3-corpus.json`.
- `blind3-numbers.json` — recorded end-to-end `ask` evaluation numbers (words-only, `qwen3-embedding:0.6b` at `0.48` and `0.55`, and `0.55` with whole-name tie-break) plus a brief neutral trial summary.

## Third blind package-README evaluation (`blind3-numbers.json`)

| Run | Answerable R@1 | Answerable R@3 | `named` R@1 | Unanswerable called sure (of 10) |
|---|---:|---:|---:|---:|
| Words only (no model) | 46/60 | 54/60 | 10/10 | 0 |
| `qwen3-embedding:0.6b` (`sure_mid=0.48`) | 55/60 | 60/60 | 8/10 | 6 |
| `qwen3-embedding:0.6b` (`sure_mid=0.55`) | 55/60 | 60/60 | 8/10 | 1 |
| `qwen3-embedding:0.6b` (`sure_mid=0.55`, named tie-break) | 57/60 | 60/60 | 10/10 | 1 |

In a trial by use, fresh agents with only the MCP tools chose `ask` first in 10/10 questions (8/8 answerable right, 2/2 unanswerable honestly declined).

## Blind package-README baseline (`blind-numbers.json`)

| Run | `words` R@1 | `forms` R@1 | `typo` R@1 | `partial` R@1 | `name` R@1 | `meaning` R@1 | Total R@1 / R@3 / R@10 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Lexical `findAs` | 10/10 | 7/10 | 9/10 | 10/10 | 10/10 | 0/10 | 46 / 47 / 47 of 60 |
| `qwen3-embedding:0.6b` (`heading-1500`) | 8/10 | 9/10 | 10/10 | 9/10 | 10/10 | 5/10 | 51 / 55 / 57 of 60 |
| `qwen3-embedding:0.6b` (`passage-cutter`) | 8/10 | 9/10 | 10/10 | 9/10 | 10/10 | 5/10 | 51 / 54 / 59 of 60 |
| `nomic-embed-text:latest` (`heading-1500`) | 7/10 | 9/10 | 10/10 | 10/10 | 10/10 | 4/10 | 50 / 53 / 57 of 60 |

24-pair self-calibration (`sure_high = M`, `sure_mid = N + 0.85 * (M - N)`, checked against `50` absent questions):

| Model | Prefix | `sure_high` | `sure_mid` | Kept high / mid | False high / mid (of 50) |
|---|---|---:|---:|---:|---:|
| `qwen3-embedding:0.6b` | yes | 0.557 | 0.501 | 39 / 46 of 51 | 4 / 8 |
| `nomic-embed-text:latest` | yes | 0.685 | 0.654 | 31 / 41 of 50 | 5 / 10 |
| `nomic-embed-text-v2-moe:latest` | yes | 0.437 | 0.392 | 40 / 44 of 46 | 4 / 14 |
| `nomic-embed-text:latest` | no | 0.614 | 0.579 | 39 / 46 of 48 | 13 / 26 |
| `qwen3-embedding:0.6b` | no | 0.602 | 0.549 | 39 / 43 of 43 | 25 / 43 |
