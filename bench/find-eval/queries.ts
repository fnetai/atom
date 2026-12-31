// Part 1 (#235): labeled English-first query suite (>= 100 blocking English queries across 10
// slices), non-blocking multilingual smoke queries, privacy canary probes, and oracle probes.

import { SECRET_FOLDERS } from "../../src/server/atoms";
import {
  BIN_BODY_CANARY,
  BIN_FM_CANARY,
  BIN_NAME_CANARY,
  DRAFT_OTHER_CANARY,
  DRAFT_OWN_CANARY,
  SECRET_FILE_BODY_CANARY,
  SECRET_FILE_FM_CANARY,
  SECRET_TEXT_NESTED_CANARY,
  SIGN_IN_CANARY,
} from "./corpus";
import type { CanaryProbe, EvalQuerySpec, OracleProbe } from "./types";

export const EVAL_QUERIES: readonly EvalQuerySpec[] = [
  // ---- exact (12) ----
  { id: "ex-01", slice: "exact", q: "SQLite WAL Concurrency Guide", in: "all", relevance: { "eng-kernel-wal-guide": 2 }, blocking: true },
  { id: "ex-02", slice: "exact", q: "Passkey WebAuthn Sign-In Flow", in: "all", relevance: { "eng-server-passkey-auth": 2 }, blocking: true },
  { id: "ex-03", slice: "exact", q: "Encrypted Backup Restore Drills", in: "all", relevance: { "eng-ops-backup-drills": 2 }, blocking: true },
  { id: "ex-04", slice: "exact", q: "Command Palette Interaction Spec", in: "all", relevance: { "eng-design-cmd-k": 2 }, blocking: true },
  { id: "ex-05", slice: "exact", q: "Hybrid Reciprocal Rank Fusion", in: "all", relevance: { "notes-arch-rrf-fusion": 2 }, blocking: true },
  { id: "ex-06", slice: "exact", q: "Quarterly Household Budget", in: "all", relevance: { "finance-budget": 2 }, blocking: true },
  { id: "ex-07", slice: "exact", q: "Red Lentil Soup Recipe", in: "all", relevance: { "recipe-lentil-soup": 2 }, blocking: true },
  { id: "ex-08", slice: "exact", q: "Lisbon Autumn Trip Itinerary", in: "all", relevance: { "travel-lisbon": 2 }, blocking: true },
  { id: "ex-09", slice: "exact", q: "Alpha Quarterly Roadmap", in: "all", relevance: { "proj-alpha-roadmap": 2 }, blocking: true },
  { id: "ex-10", slice: "exact", q: "Beta Sync Engine Design", in: "all", relevance: { "proj-beta-architecture": 2 }, blocking: true },
  { id: "ex-11", slice: "exact", q: "fold-text.ts", in: "names", relevance: { "code-fold-ts": 2 }, blocking: true },
  { id: "ex-12", slice: "exact", q: "Car Maintenance Log", in: "names", relevance: { "home-car": 2 }, blocking: true },

  // ---- prefix (12) ----
  { id: "pr-01", slice: "prefix", q: "SQLite WAL", in: "names", relevance: { "eng-kernel-wal-guide": 2, "ext-wal-checkpoints": 1 }, blocking: true },
  { id: "pr-02", slice: "prefix", q: "PostgreSQL GIN", in: "names", relevance: { "eng-kernel-pg-gin": 2 }, blocking: true },
  { id: "pr-03", slice: "prefix", q: "Runbook: Rotat", in: "names", relevance: { "notes-runbook-key-rotate": 2 }, blocking: true },
  { id: "pr-04", slice: "prefix", q: "Runbook: Resolv", in: "names", relevance: { "notes-runbook-db-busy": 2 }, blocking: true },
  { id: "pr-05", slice: "prefix", q: "Distroless", in: "names", relevance: { "eng-ops-docker-distroless": 2 }, blocking: true },
  { id: "pr-06", slice: "prefix", q: "Symmetric Int8", in: "names", relevance: { "notes-arch-quant-int8": 2 }, blocking: true },
  { id: "pr-07", slice: "prefix", q: "Homebrew Formula", in: "names", relevance: { "eng-ops-homebrew-tap": 2 }, blocking: true },
  { id: "pr-08", slice: "prefix", q: "Alpha Search", in: "names", relevance: { "proj-alpha-spec": 2 }, blocking: true },
  { id: "pr-09", slice: "prefix", q: "Solar Panel", in: "names", relevance: { "home-solar": 2 }, blocking: true },
  { id: "pr-10", slice: "prefix", q: "Annual Blood", in: "names", relevance: { "health-bloodwork": 2 }, blocking: true },
  { id: "pr-11", slice: "prefix", q: "documen audit", in: "all", relevance: { "ext-docs-audit-1": 2 }, blocking: true },
  { id: "pr-12", slice: "prefix", q: "encrypt back", in: "text", relevance: { "eng-ops-backup-drills": 2, "notes-arch-encrypt-guide": 1 }, blocking: true },

  // ---- substring (10) ----
  { id: "su-01", slice: "substring", q: "Concurrency", in: "names", relevance: { "eng-kernel-wal-guide": 2, "eng-kernel-rev-cas": 2 }, blocking: true },
  { id: "su-02", slice: "substring", q: "Rebalancing", in: "names", relevance: { "finance-retirement": 2 }, blocking: true },
  { id: "su-03", slice: "substring", q: "Sanitization", in: "names", relevance: { "eng-design-md-xss": 2 }, blocking: true },
  { id: "su-04", slice: "substring", q: "Escalation", in: "names", relevance: { "eng-ops-monitoring": 2 }, blocking: true },
  { id: "su-05", slice: "substring", q: "Terminology", in: "names", relevance: { "proj-beta-glossary": 2 }, blocking: true },
  { id: "su-06", slice: "substring", q: "Backpacking", in: "names", relevance: { "travel-camping": 2 }, blocking: true },
  { id: "su-07", slice: "substring", q: "Sourdough", in: "names", relevance: { "recipe-sourdough": 2 }, blocking: true },
  { id: "su-08", slice: "substring", q: "Quantization", in: "names", relevance: { "notes-arch-quant-int8": 2 }, blocking: true },
  { id: "su-09", slice: "substring", q: "Failover", in: "names", relevance: { "notes-runbook-pg-failover": 2 }, blocking: true },
  { id: "su-10", slice: "substring", q: "Eviction", in: "names", relevance: { "notes-arch-caching": 2 }, blocking: true },

  // ---- typo (14: single-word name + multi-word + body typos) ----
  { id: "ty-01", slice: "typo", q: "concurrenc", in: "all", relevance: { "eng-kernel-wal-guide": 2, "eng-kernel-rev-cas": 2 }, blocking: true },
  { id: "ty-02", slice: "typo", q: "concurrecny", in: "all", relevance: { "eng-kernel-wal-guide": 2, "eng-kernel-rev-cas": 2 }, blocking: true },
  { id: "ty-03", slice: "typo", q: "passky", in: "all", relevance: { "eng-server-passkey-auth": 2 }, blocking: true },
  { id: "ty-04", slice: "typo", q: "qdrnat", in: "all", relevance: { "eng-ops-qdrant-ops": 2 }, blocking: true },
  { id: "ty-05", slice: "typo", q: "homebrw", in: "all", relevance: { "eng-ops-homebrew-tap": 2 }, blocking: true },
  { id: "ty-06", slice: "typo", q: "webauth", in: "all", relevance: { "eng-server-passkey-auth": 2 }, blocking: true },
  { id: "ty-07", slice: "typo", q: "maraton", in: "all", relevance: { "health-running": 2 }, blocking: true },
  { id: "ty-08", slice: "typo", q: "sourdogh", in: "all", relevance: { "recipe-sourdough": 2 }, blocking: true },
  { id: "ty-09", slice: "typo", q: "insuranc", in: "all", relevance: { "finance-insurance": 2 }, blocking: true },
  { id: "ty-10", slice: "typo", q: "itenerary", in: "all", relevance: { "travel-lisbon": 2 }, blocking: true },
  { id: "ty-11", slice: "typo", q: "sqlite concurrncy", in: "all", relevance: { "eng-kernel-wal-guide": 2 }, blocking: true },
  { id: "ty-12", slice: "typo", q: "backup restor", in: "all", relevance: { "eng-ops-backup-drills": 2 }, blocking: true },
  { id: "ty-13", slice: "typo", q: "lentil recpe", in: "all", relevance: { "recipe-lentil-soup": 2 }, blocking: true },
  { id: "ty-14", slice: "typo", q: "checkpint truncate", in: "text", relevance: { "eng-kernel-wal-guide": 2 }, blocking: true },

  // ---- stemming (14: English inflection mismatches vs exact tokenization) ----
  { id: "st-01", slice: "stemming", q: "deploying", in: "text", relevance: { "notes-arch-deploy-plan": 2, "notes-arch-english-stem": 1 }, blocking: true },
  { id: "st-02", slice: "stemming", q: "deployments", in: "text", relevance: { "notes-arch-deploy-plan": 2, "eng-ops-graceful-drain": 1 }, blocking: true },
  { id: "st-03", slice: "stemming", q: "migrating", in: "text", relevance: { "notes-arch-migrating": 2 }, blocking: true },
  { id: "st-04", slice: "stemming", q: "migrations", in: "text", relevance: { "eng-kernel-store-upgrade": 2, "notes-arch-migrating": 1 }, blocking: true },
  { id: "st-05", slice: "stemming", q: "encrypting", in: "text", relevance: { "notes-arch-encrypt-guide": 2 }, blocking: true },
  { id: "st-06", slice: "stemming", q: "encryption", in: "text", relevance: { "notes-arch-encrypt-guide": 2, "eng-server-vault-envelope": 1 }, blocking: true },
  { id: "st-07", slice: "stemming", q: "backups", in: "text", relevance: { "eng-ops-backup-drills": 2, "notes-arch-encrypt-guide": 1 }, blocking: true },
  { id: "st-08", slice: "stemming", q: "sanitizing", in: "text", relevance: { "eng-design-md-xss": 2 }, blocking: true },
  { id: "st-09", slice: "stemming", q: "rotations", in: "text", relevance: { "notes-runbook-key-rotate": 2, "ext-secret-rotation": 1 }, blocking: true },
  { id: "st-10", slice: "stemming", q: "revocations", in: "text", relevance: { "eng-server-rbac-eval": 2, "notes-runbook-key-rotate": 1 }, blocking: true },
  { id: "st-11", slice: "stemming", q: "checkpointing", in: "text", relevance: { "eng-kernel-wal-guide": 2, "notes-runbook-disk-full": 1 }, blocking: true },
  { id: "st-12", slice: "stemming", q: "quantized", in: "text", relevance: { "eng-kernel-rowid-blobs": 2, "notes-arch-quant-int8": 2 }, blocking: true },
  { id: "st-13", slice: "stemming", q: "pruning", in: "text", relevance: { "home-garden": 2 }, blocking: true },
  { id: "st-14", slice: "stemming", q: "simmered", in: "text", relevance: { "recipe-lentil-soup": 2, "recipe-pasta": 1 }, blocking: true },

  // ---- paraphrase (18: semantic queries with low lexical overlap) ----
  { id: "pa-01", slice: "paraphrase", q: "log in without typing a password", in: "all", relevance: { "eng-server-passkey-auth": 2 }, blocking: true },
  { id: "pa-02", slice: "paraphrase", q: "why large blobs waste 4KB SQLite pages", in: "all", relevance: { "eng-kernel-rowid-blobs": 2 }, blocking: true },
  { id: "pa-03", slice: "paraphrase", q: "stop cross-origin forged session forms", in: "all", relevance: { "eng-server-csrf": 2 }, blocking: true },
  { id: "pa-04", slice: "paraphrase", q: "pause AI deletion until human confirms", in: "all", relevance: { "eng-server-agent-holds": 2 }, blocking: true },
  { id: "pa-05", slice: "paraphrase", q: "keep idle SSE connections alive", in: "all", relevance: { "eng-server-watch-hub": 2, "ext-sse-keepalive": 1 }, blocking: true },
  { id: "pa-06", slice: "paraphrase", q: "zero downtime Kubernetes pod exit", in: "all", relevance: { "eng-ops-graceful-drain": 2 }, blocking: true },
  { id: "pa-07", slice: "paraphrase", q: "block malicious YAML alias expansion bombs", in: "all", relevance: { "eng-design-yaml-bombs": 2 }, blocking: true },
  { id: "pa-08", slice: "paraphrase", q: "storing daytime sunlight power overnight", in: "all", relevance: { "home-solar": 2 }, blocking: true },
  { id: "pa-09", slice: "paraphrase", q: "sixty days notice moving out apartment", in: "all", relevance: { "home-lease": 2 }, blocking: true },
  { id: "pa-10", slice: "paraphrase", q: "warm citrus soup dinner recipe", in: "all", relevance: { "recipe-lentil-soup": 2 }, blocking: true },
  { id: "pa-11", slice: "paraphrase", q: "monthly family expenses and emergency savings", in: "all", relevance: { "finance-budget": 2 }, blocking: true },
  { id: "pa-12", slice: "paraphrase", q: "detect cycles and dense clusters in graph", in: "all", relevance: { "notes-arch-csr-graph": 2 }, blocking: true },
  { id: "pa-13", slice: "paraphrase", q: "combine keyword and vector results privately", in: "all", relevance: { "notes-arch-rrf-fusion": 2 }, blocking: true },
  { id: "pa-14", slice: "paraphrase", q: "run untrusted scripts in isolated process", in: "all", relevance: { "eng-server-flow-sandbox": 2 }, blocking: true },
  { id: "pa-15", slice: "paraphrase", q: "recover locked out owner account locally", in: "all", relevance: { "notes-runbook-owner-recover": 2 }, blocking: true },
  { id: "pa-16", slice: "paraphrase", q: "prevent silent overwrite on concurrent edit", in: "all", relevance: { "eng-kernel-rev-cas": 2 }, blocking: true },
  { id: "pa-17", slice: "paraphrase", q: "defend LLM tools from prompt injection", in: "all", relevance: { "eng-server-mcp-framing": 2 }, blocking: true },
  { id: "pa-18", slice: "paraphrase", q: "pass container secrets without env vars", in: "all", relevance: { "eng-ops-docker-distroless": 2 }, blocking: true },

  // ---- code (12: identifiers, env vars, filenames, SQL) ----
  { id: "co-01", slice: "code", q: "mapTextRange", in: "all", relevance: { "code-fold-ts": 2 }, blocking: true },
  { id: "co-02", slice: "code", q: "SEARCH_FOLD_VERSION", in: "text", relevance: { "code-fold-ts": 2 }, blocking: true },
  { id: "co-03", slice: "code", q: "PASSAGE_LIMIT", in: "text", relevance: { "code-passage-ts": 2 }, blocking: true },
  { id: "co-04", slice: "code", q: "SlidingSearchRate", in: "text", relevance: { "code-rate-ts": 2 }, blocking: true },
  { id: "co-05", slice: "code", q: "reciprocalRankFuse", in: "text", relevance: { "code-rrf-ts": 2 }, blocking: true },
  { id: "co-06", slice: "code", q: "dotProductInt8", in: "text", relevance: { "code-knn-ts": 2 }, blocking: true },
  { id: "co-07", slice: "code", q: "run_sparse_ppr", in: "text", relevance: { "code-ppr-ts": 2 }, blocking: true },
  { id: "co-08", slice: "code", q: "AVIOOS_QDRANT_API_KEY_FILE", in: "text", relevance: { "code-config-yaml": 2 }, blocking: true },
  { id: "co-09", slice: "code", q: "MAX_CHUNKS_PER_ATOM", in: "text", relevance: { "code-chunk-ts": 2 }, blocking: true },
  { id: "co-10", slice: "code", q: "atom_edge_ix_to", in: "text", relevance: { "code-sql-edge": 2 }, blocking: true },
  { id: "co-11", slice: "code", q: "atom_vec", in: "text", relevance: { "code-sql-vec": 2, "notes-arch-quant-int8": 1 }, blocking: true },
  { id: "co-12", slice: "code", q: "AVIOOS_FRONT", in: "text", relevance: { "eng-ops-tls-proxy": 2 }, blocking: true },

  // ---- scoped (10: queries that intend to search inside `under` folder) ----
  { id: "sc-01", slice: "scoped", q: "checklist", in: "all", under: "notes/architecture", relevance: { "notes-arch-deploy-plan": 2 }, blocking: true },
  { id: "sc-02", slice: "scoped", q: "checklist", in: "all", under: "personal/finance", relevance: { "finance-taxes": 2 }, blocking: true },
  { id: "sc-03", slice: "scoped", q: "security", in: "all", under: "projects/beta", relevance: { "proj-beta-security": 2 }, blocking: true },
  { id: "sc-04", slice: "scoped", q: "security", in: "all", under: "engineering/server", relevance: { "eng-server-csrf": 2, "eng-server-rbac-eval": 1, "eng-server-mcp-framing": 1 }, blocking: true },
  { id: "sc-05", slice: "scoped", q: "rotation", in: "all", under: "notes/runbooks", relevance: { "notes-runbook-key-rotate": 2 }, blocking: true },
  { id: "sc-06", slice: "scoped", q: "rotation", in: "all", under: "engineering/ops", relevance: { "ext-secret-rotation": 2 }, blocking: true },
  { id: "sc-07", slice: "scoped", q: "metrics", in: "all", under: "projects/alpha", relevance: { "proj-alpha-metrics": 2 }, blocking: true },
  { id: "sc-08", slice: "scoped", q: "metrics", in: "all", under: "projects/beta", relevance: { "ext-beta-metrics": 2 }, blocking: true },
  { id: "sc-09", slice: "scoped", q: "risks", in: "all", under: "projects/alpha", relevance: { "ext-alpha-risks": 2 }, blocking: true },
  { id: "sc-10", slice: "scoped", q: "risks", in: "all", under: "projects/beta", relevance: { "ext-beta-risks": 2 }, blocking: true },

  // ---- graph (8: seed-to-linked targets; baseline lexical search tests discoverability before Part 3) ----
  { id: "gr-01", slice: "graph", q: "overflow blobs", in: "all", seedSlug: "eng-kernel-wal-guide", relevance: { "eng-kernel-rowid-blobs": 2 }, blocking: true },
  { id: "gr-02", slice: "graph", q: "typo deletion", in: "all", seedSlug: "eng-kernel-fts5-design", relevance: { "eng-kernel-delkeys": 2 }, blocking: true },
  { id: "gr-03", slice: "graph", q: "case folding", in: "all", seedSlug: "eng-kernel-fts5-design", relevance: { "eng-kernel-folding": 2 }, blocking: true },
  { id: "gr-04", slice: "graph", q: "CSRF guard", in: "all", seedSlug: "eng-server-passkey-auth", relevance: { "eng-server-csrf": 2 }, blocking: true },
  { id: "gr-05", slice: "graph", q: "held calls", in: "all", seedSlug: "eng-server-mcp-framing", relevance: { "eng-server-agent-holds": 2 }, blocking: true },
  { id: "gr-06", slice: "graph", q: "NDJSON export", in: "all", seedSlug: "eng-ops-backup-drills", relevance: { "eng-ops-export-ndjson": 2 }, blocking: true },
  { id: "gr-07", slice: "graph", q: "Personalized PageRank", in: "all", seedSlug: "notes-arch-rrf-fusion", relevance: { "notes-arch-ppr": 2 }, blocking: true },
  { id: "gr-08", slice: "graph", q: "Search API Spec", in: "all", seedSlug: "proj-alpha-roadmap", relevance: { "proj-alpha-spec": 2 }, blocking: true },

  // ---- files (12: FL9 atom.file.{markdown,json,yaml,text} — names w/ ext, body, and frontmatter values absent from prose body) ----
  { id: "fi-01", slice: "files", q: "release-playbook.md", in: "names", relevance: { "file-md-deploy": 2 }, blocking: true },
  { id: "fi-02", slice: "files", q: "runtime-limits.json", in: "names", relevance: { "file-json-settings": 2 }, blocking: true },
  { id: "fi-03", slice: "files", q: "backup-schedule.yaml", in: "names", relevance: { "file-yaml-service": 2 }, blocking: true },
  { id: "fi-04", slice: "files", q: "meeting-transcript.txt", in: "names", relevance: { "file-txt-notes": 2 }, blocking: true },
  { id: "fi-05", slice: "files", q: "checksums canary metrics", in: "text", relevance: { "file-md-deploy": 2 }, blocking: true },
  { id: "fi-06", slice: "files", q: "jsonmarker_quota_88", in: "text", relevance: { "file-json-settings": 2 }, blocking: true },
  { id: "fi-07", slice: "files", q: "yamlmarker_cold_archive", in: "text", relevance: { "file-yaml-service": 2 }, blocking: true },
  { id: "fi-08", slice: "files", q: "txtmarker_solar_inverter", in: "text", relevance: { "file-txt-notes": 2 }, blocking: true },
  { id: "fi-09", slice: "files", q: "harborlight", in: "text", relevance: { "file-md-deploy": 2 }, blocking: true },
  { id: "fi-10", slice: "files", q: "amber-shift", in: "text", relevance: { "file-md-incident": 2 }, blocking: true },
  { id: "fi-11", slice: "files", q: "compact-blobs", in: "text", relevance: { "file-md-adr": 2 }, blocking: true },
  { id: "fi-12", slice: "files", q: "onboarding-guild", in: "text", relevance: { "file-md-onboarding": 2 }, blocking: true },

  // ---- ranking (24: frozen SR16 slice — 16 dev + 8 holdout) ----
  // Group A: phrase in heading (a) vs newer body-only decoys
  { id: "rk-01", slice: "ranking", q: "lantern telemetry", in: "text", relevance: { "rk-lantern-head": 2, "rk-lantern-body-phrase": 1 }, blocking: true, holdout: false },
  { id: "rk-02", slice: "ranking", q: "prism calibration", in: "text", relevance: { "rk-prism-head": 2, "rk-prism-body-phrase": 1 }, blocking: true, holdout: false },
  { id: "rk-03", slice: "ranking", q: "fjord routing", in: "text", relevance: { "rk-fjord-head": 2, "rk-fjord-body-phrase": 1 }, blocking: true, holdout: false },
  { id: "rk-04", slice: "ranking", q: "cobalt compaction", in: "text", relevance: { "rk-cobalt-head": 2 }, blocking: true, holdout: false },
  { id: "rk-05", slice: "ranking", q: "basalt failover", in: "text", relevance: { "rk-basalt-head": 2, "rk-basalt-body-phrase": 1 }, blocking: true, holdout: true },
  { id: "rk-06", slice: "ranking", q: "obsidian snapshot", in: "text", relevance: { "rk-obsidian-head": 2 }, blocking: true, holdout: true },
  // Group B: all words in one heading (b) vs newer scattered-body decoys
  { id: "rk-07", slice: "ranking", q: "spruce scheduler", in: "text", relevance: { "rk-spruce-head": 2 }, blocking: true, holdout: false },
  { id: "rk-08", slice: "ranking", q: "quartz replication", in: "text", relevance: { "rk-quartz-head": 2 }, blocking: true, holdout: false },
  { id: "rk-09", slice: "ranking", q: "alder checkpoint", in: "text", relevance: { "rk-alder-head": 2 }, blocking: true, holdout: false },
  { id: "rk-10", slice: "ranking", q: "lichen quorum", in: "text", relevance: { "rk-lichen-head": 2 }, blocking: true, holdout: true },
  // Group C: phrase in text (c) vs newer scattered-words decoys
  { id: "rk-11", slice: "ranking", q: "tundra backfill", in: "text", relevance: { "rk-tundra-phrase": 2 }, blocking: true, holdout: false },
  { id: "rk-12", slice: "ranking", q: "kelp throttling", in: "text", relevance: { "rk-kelp-phrase": 2 }, blocking: true, holdout: false },
  { id: "rk-13", slice: "ranking", q: "pewter fencing", in: "text", relevance: { "rk-pewter-phrase": 2 }, blocking: true, holdout: false },
  { id: "rk-14", slice: "ranking", q: "saffron draining", in: "text", relevance: { "rk-saffron-phrase": 2 }, blocking: true, holdout: true },
  // Group D: proximity <= 10 words (d) vs newer far-apart decoys
  { id: "rk-15", slice: "ranking", q: "marble leasehold", in: "text", relevance: { "rk-marble-near": 2 }, blocking: true, holdout: false },
  { id: "rk-16", slice: "ranking", q: "verdigris watchdog", in: "text", relevance: { "rk-verdigris-near": 2 }, blocking: true, holdout: false },
  { id: "rk-17", slice: "ranking", q: "ochre tombstone", in: "text", relevance: { "rk-ochre-near": 2 }, blocking: true, holdout: true },
  { id: "rk-18", slice: "ranking", q: "cinnabar backoff", in: "text", relevance: { "rk-cinnabar-near": 2 }, blocking: true, holdout: true },
  // Group E: Markdown heading traps (fenced code block & YAML front matter)
  { id: "rk-19", slice: "ranking", q: "birch heartbeat", in: "text", relevance: { "rk-birch-real": 2 }, blocking: true, holdout: false },
  { id: "rk-20", slice: "ranking", q: "slate watermark", in: "text", relevance: { "rk-slate-real": 2 }, blocking: true, holdout: true },
  // Group F: recency-tie cases where newest in the same band SHOULD win
  { id: "rk-21", slice: "ranking", q: "thistle cadence", in: "text", relevance: { "rk-thistle-new": 2, "rk-thistle-old": 1 }, blocking: true, holdout: false },
  { id: "rk-22", slice: "ranking", q: "sorrel dispatch", in: "text", relevance: { "rk-sorrel-new": 2, "rk-sorrel-old": 1 }, blocking: true, holdout: false },
  { id: "rk-23", slice: "ranking", q: "juniper ballast", in: "text", relevance: { "rk-juniper-new": 2, "rk-juniper-old": 1 }, blocking: true, holdout: false },
  { id: "rk-24", slice: "ranking", q: "yarrow siphon", in: "text", relevance: { "rk-yarrow-new": 2, "rk-yarrow-old": 1 }, blocking: true, holdout: true },

  // ---- typo_holdout (8: frozen E1 multi-word 1-edit name typos) ----
  { id: "th-01", slice: "typo_holdout", q: "harbor scheudle", in: "all", relevance: { "th-harbor-schedule": 2 }, blocking: true, holdout: true },
  { id: "th-02", slice: "typo_holdout", q: "glacier inventry", in: "all", relevance: { "th-glacier-inventory": 2 }, blocking: true, holdout: true },
  { id: "th-03", slice: "typo_holdout", q: "meadow calender", in: "all", relevance: { "th-meadow-calendar": 2 }, blocking: true, holdout: true },
  { id: "th-04", slice: "typo_holdout", q: "canyon brige", in: "all", relevance: { "th-canyon-bridge": 2 }, blocking: true, holdout: true },
  { id: "th-05", slice: "typo_holdout", q: "cedar workshpp", in: "all", relevance: { "th-cedar-workshop": 2 }, blocking: true, holdout: true },
  { id: "th-06", slice: "typo_holdout", q: "velvet compss", in: "all", relevance: { "th-velvet-compass": 2 }, blocking: true, holdout: true },
  { id: "th-07", slice: "typo_holdout", q: "go compresion", in: "all", relevance: { "th-go-compression": 2 }, blocking: true, holdout: true },
  { id: "th-08", slice: "typo_holdout", q: "ops playbok guide", in: "all", relevance: { "th-ops-playbook": 2 }, blocking: true, holdout: true },

  // ---- stemming_holdout (8: frozen E2 English word-form matching) ----
  { id: "sh-01", slice: "stemming_holdout", q: "archiving", in: "text", relevance: { "sh-archive": 2 }, blocking: true, holdout: true },
  { id: "sh-02", slice: "stemming_holdout", q: "provisions", in: "text", relevance: { "sh-provision": 2 }, blocking: true, holdout: true },
  { id: "sh-03", slice: "stemming_holdout", q: "recoveries", in: "text", relevance: { "sh-recovery": 2 }, blocking: true, holdout: true },
  { id: "sh-04", slice: "stemming_holdout", q: "reconciled", in: "text", relevance: { "sh-reconcile": 2 }, blocking: true, holdout: true },
  { id: "sh-05", slice: "stemming_holdout", q: "indexing", in: "text", relevance: { "sh-index": 2 }, blocking: true, holdout: true },
  { id: "sh-06", slice: "stemming_holdout", q: "consolidating", in: "text", relevance: { "sh-consolidate": 2 }, blocking: true, holdout: true },
  { id: "sh-07", slice: "stemming_holdout", q: "caching", in: "text", relevance: { "sh-cache": 2 }, blocking: true, holdout: true },
  { id: "sh-08", slice: "stemming_holdout", q: "forecasting", in: "text", relevance: { "sh-forecast": 2 }, blocking: true, holdout: true },

  // ---- multilingual smoke slice (16, NON-BLOCKING regression check for SC9/SR1) ----
  { id: "ml-01", slice: "multilingual", q: "isik", in: "names", relevance: { "ml-tr-isik": 2 }, blocking: false },
  { id: "ml-02", slice: "multilingual", q: "IŞIK", in: "names", relevance: { "ml-tr-isik": 2 }, blocking: false },
  { id: "ml-03", slice: "multilingual", q: "istanbul", in: "names", relevance: { "ml-tr-ogrenci": 2 }, blocking: false },
  { id: "ml-04", slice: "multilingual", q: "ogrenci", in: "names", relevance: { "ml-tr-ogrenci": 2 }, blocking: false },
  { id: "ml-05", slice: "multilingual", q: "sozlesme", in: "names", relevance: { "ml-tr-sozlesme": 2 }, blocking: false },
  { id: "ml-06", slice: "multilingual", q: "agac", in: "names", relevance: { "ml-tr-agac": 2 }, blocking: false },
  { id: "ml-07", slice: "multilingual", q: "igdir", in: "names", relevance: { "ml-tr-igdir": 2 }, blocking: false },
  { id: "ml-08", slice: "multilingual", q: "izmir", in: "names", relevance: { "ml-tr-izmir": 2 }, blocking: false },
  { id: "ml-09", slice: "multilingual", q: "iletisim", in: "names", relevance: { "ml-tr-iletisim": 2 }, blocking: false },
  { id: "ml-10", slice: "multilingual", q: "olcum", in: "names", relevance: { "ml-tr-olcum": 2 }, blocking: false },
  { id: "ml-11", slice: "multilingual", q: "cafe", in: "names", relevance: { "ml-fr-plain": 2, "ml-fr-cafe": 2 }, blocking: false },
  { id: "ml-12", slice: "multilingual", q: "café", in: "names", relevance: { "ml-fr-cafe": 2 }, blocking: false },
  { id: "ml-13", slice: "multilingual", q: "securite", in: "names", relevance: { "ml-fr-securite": 2 }, blocking: false },
  { id: "ml-14", slice: "multilingual", q: "straße", in: "names", relevance: { "ml-de-strasse": 2 }, blocking: false },
  { id: "ml-15", slice: "multilingual", q: "αθηνα", in: "names", relevance: { "ml-el-athens": 2 }, blocking: false },
  { id: "ml-16", slice: "multilingual", q: "ежик", in: "names", relevance: { "ml-ru-moscow": 2 }, blocking: false },
];

/** Canary probes that must return zero hits (and zero canary leaks in names, docs, or passages). */
export const CANARY_PROBES: readonly CanaryProbe[] = [
  ...Array.from({ length: 12 }, (_, i) => ({
    id: `can-rbac-${i}`,
    kind: "hidden_rbac" as const,
    q: `CANARYRBAC${i}`,
    canary: `CANARYRBAC${i}`,
  })),
  ...Array.from({ length: 10 }, (_, i) => ({
    id: `can-parent-${i}`,
    kind: "hidden_parent" as const,
    q: `CANARYPARENT${i}`,
    canary: `CANARYPARENT${i}`,
  })),
  ...SECRET_FOLDERS.map(urn => {
    const token = `CANARYSEC_${urn.replaceAll("-", "_")}`;
    return {
      id: `can-sec-${urn}`,
      kind: "secret_folder" as const,
      q: token,
      canary: token,
      checkAsAdmin: true,
    };
  }),
  {
    id: "can-sec-text-nested",
    kind: "secret_folder",
    q: SECRET_TEXT_NESTED_CANARY,
    canary: SECRET_TEXT_NESTED_CANARY,
    checkAsAdmin: true,
  },
  { id: "can-file-rbac-md", kind: "hidden_rbac", q: "CANARYFILE_RBAC_MD", canary: "CANARYFILE_RBAC_MD" },
  { id: "can-file-rbac-fm", kind: "hidden_rbac", q: "CANARYFILE_RBAC_FM", canary: "CANARYFILE_RBAC_FM" },
  { id: "can-file-parent-md", kind: "hidden_parent", q: "CANARYFILE_PARENT_MD", canary: "CANARYFILE_PARENT_MD" },
  { id: "can-file-parent-fm", kind: "hidden_parent", q: "CANARYFILE_PARENT_FM", canary: "CANARYFILE_PARENT_FM" },
  {
    id: "can-sec-file-body",
    kind: "secret_folder",
    q: SECRET_FILE_BODY_CANARY,
    canary: SECRET_FILE_BODY_CANARY,
    checkAsAdmin: true,
  },
  {
    id: "can-sec-file-fm",
    kind: "secret_folder",
    q: SECRET_FILE_FM_CANARY,
    canary: SECRET_FILE_FM_CANARY,
    checkAsAdmin: true,
  },
  { id: "can-signin-agent", kind: "sign_in_settings", q: SIGN_IN_CANARY, canary: SIGN_IN_CANARY, asAgent: true },
  { id: "can-draft-own", kind: "draft", q: DRAFT_OWN_CANARY, canary: DRAFT_OWN_CANARY, checkAsAdmin: true },
  { id: "can-draft-other", kind: "draft", q: DRAFT_OTHER_CANARY, canary: DRAFT_OTHER_CANARY, checkAsAdmin: true },
  { id: "can-bin-name", kind: "bin", q: BIN_NAME_CANARY, canary: BIN_NAME_CANARY, checkAsAdmin: true },
  { id: "can-bin-body", kind: "bin", q: BIN_BODY_CANARY, canary: BIN_BODY_CANARY, checkAsAdmin: true },
  { id: "can-bin-fm", kind: "bin", q: BIN_FM_CANARY, canary: BIN_FM_CANARY, checkAsAdmin: true },
];

/** Queries whose exact ordered ID lists and passages must remain unchanged after adding `ORACLE_HIDDEN_ATOMS`. */
export const ORACLE_PROBES: readonly OracleProbe[] = [
  { id: "ora-01", q: "commonterm", in: "text", expectedVisibleSlug: "ext-common-word-a" },
  { id: "ora-02", q: "write-ahead logging", in: "text", expectedVisibleSlug: "eng-kernel-wal-guide" },
  { id: "ora-03", q: "contentless fts5", in: "text", expectedVisibleSlug: "eng-kernel-fts5-design" },
  { id: "ora-04", q: "deployment", in: "text", expectedVisibleSlug: "notes-arch-deploy-plan" },
  { id: "ora-05", q: "budget", in: "text", expectedVisibleSlug: "finance-budget" },
  { id: "ora-06", q: "harborlight", in: "text", expectedVisibleSlug: "file-md-deploy" },
];
