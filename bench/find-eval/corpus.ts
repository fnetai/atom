// Part 1 (#235): deterministic, 100% synthetic English-first evaluation corpus plus a small
// non-blocking multilingual slice and hidden/protected canary atoms for the privacy gate.

import { SECRET_FOLDERS } from "../../src/server/atoms";
import type { CorpusAtomSpec } from "./types";

const SECRET_CHILD_TYPES: Record<string, string> = {
  runs: "run.source",
  vault: "vault.secret",
  agents: "agent.owner",
  held: "held.owner",
};

interface TopicSeed {
  prefix: string;
  folder: readonly string[];
  domain: string;
  items: ReadonlyArray<{
    id: string;
    name: string;
    type: "eval.doc" | "eval.note" | "eval.code";
    summary: string;
    body?: string;
    tags?: readonly string[];
    headings?: readonly string[];
    code?: string;
    symbols?: readonly string[];
    format?: string;
    links?: readonly string[];
  }>;
}

const ENGLISH_TOPICS: readonly TopicSeed[] = [
  {
    prefix: "eng-kernel",
    folder: ["engineering", "kernel"],
    domain: "kernel",
    items: [
      { id: "wal-guide", name: "SQLite WAL Concurrency Guide", type: "eval.doc", summary: "How write-ahead logging coordinates concurrent readers and one writer.", body: "Write-ahead logging lets readers proceed against a consistent snapshot while a single writer appends pages sequentially. Periodic checkpoints truncate the WAL file so disk growth remains bounded during heavy write bursts.", tags: ["sqlite", "wal", "concurrency"], headings: ["Overview", "Checkpointing", "Busy Timeouts"], links: ["eng-kernel-rowid-blobs", "eng-ops-backup-drills"] },
      { id: "rowid-blobs", name: "SQLite ROWID Blob Storage Notes", type: "eval.doc", summary: "Page packing thresholds and overflow cliffs for large binary columns.", body: "A WITHOUT ROWID table caps local cell payload below roughly one kilobyte on 4 KiB pages, spilling larger blobs onto separate overflow pages. Using a normal ROWID table avoids 3x disk bloat for 1024-byte quantized vectors.", tags: ["sqlite", "storage", "blobs"], headings: ["Overflow Threshold", "ROWID Comparison"], links: ["eng-kernel-wal-guide"] },
      { id: "fts5-design", name: "Contentless FTS5 Index Architecture", type: "eval.doc", summary: "Space-efficient prefix word indexing with contentless_delete.", body: "Storing only inverted posting lists via contentless FTS5 removes duplicate body text while keeping three-character prefix searches fast. Every update inserts a fresh rowid so newer writes appear first without global corpus statistics.", tags: ["search", "fts5", "indexing"], headings: ["Tokenizer", "Prefix Index", "Deletion"], links: ["eng-kernel-delkeys", "eng-kernel-folding"] },
      { id: "delkeys", name: "Symmetric Delete Typo Keys", type: "eval.note", summary: "Single-edit typo tolerance using precomputed deletion keys.", body: "Generating every single-character deletion for words between three and twenty-five characters detects insertions, omissions, substitutions, and adjacent letter swaps with exact Damerau-Levenshtein verification.", tags: ["search", "typo", "fuzzy"], links: ["eng-kernel-fts5-design"] },
      { id: "folding", name: "Unicode Case Folding Rules", type: "eval.doc", summary: "NFC normalization and simple case folding parity with SQLite.", body: "Names are composed to NFC first so decomposed combining marks match precomposed letters consistently. Simple one-to-one case folding mirrors SQLite FTS5 across the Basic Multilingual Plane without expanding Eszett.", tags: ["unicode", "folding", "search"], headings: ["Normalization", "Accent Stripping"] },
      { id: "pg-gin", name: "PostgreSQL GIN Ordering Analysis", type: "eval.doc", summary: "Why ordering inverted tsvector matches by sequence forces sorting.", body: "A GIN index on tsvector accelerates multi-term boolean lookups quickly, yet pairing it with ORDER BY seq DESC forces PostgreSQL to gather all matching rows before slicing LIMIT when common terms match hundreds of thousands of records.", tags: ["postgres", "gin", "performance"], headings: ["Query Plan", "Mitigation"], links: ["eng-kernel-wal-guide"] },
      { id: "savepoints", name: "Nested Savepoint Rollback Protocol", type: "eval.note", summary: "Keeping derived indexes atomic across partial transaction rollbacks.", body: "Append-only undo markers allow nested savepoints to roll back cleanly without mutating earlier outer changes. Search index rows flush inside the transaction only when reads need uncommitted writes.", tags: ["transactions", "sqlite", "atomicity"] },
      { id: "path-range", name: "Materialized Path Subtree Queries", type: "eval.note", summary: "Fast hierarchical range scans using slash-delimited paths.", body: "Prefix ranges over an indexed materialized path fetch any subtree in logarithmic time without recursive common table expressions. Moves rewrite descendant path prefixes atomically in a single transaction.", tags: ["hierarchy", "tree", "path"] },
      { id: "sealed-cursors", name: "Opaque Sealed Pagination Cursors", type: "eval.note", summary: "Tamper-proof HMAC cursors bound to user and query scope.", body: "Pagination tokens carry encrypted keyset positions sealed with the installation key and bound to the caller identity. Replaying a cursor under another user or folder returns page.invalid immediately.", tags: ["pagination", "security", "cursors"] },
      { id: "rev-cas", name: "Optimistic Revision Concurrency", type: "eval.note", summary: "Preventing lost updates with monotonic atom revision counters.", body: "Every mutation increments the integer revision counter on the atom record. Clients send If-Match headers so conflicting edits return 412 atom.changed instead of silently overwriting newer content.", tags: ["concurrency", "etag", "revisions"] },
      { id: "change-seq", name: "Gap-Free Change Log Numbers", type: "eval.note", summary: "Ordered replication and watch catch-up sequence design.", body: "Each committed operation appends a metadata-only record with a strictly monotonic sequence number under the store write lock. Consumers resume reliably without missing concurrent edits or leaking secret bodies.", tags: ["changes", "replication", "watch"] },
      { id: "store-upgrade", name: "Forward Store Format Migrations", type: "eval.doc", summary: "Safe automatic upgrades with pre-upgrade backup copies.", body: "Format bumps apply immutable ordered DDL steps inside a single lock while keeping a verified backup copy of the previous format. Older binaries refuse to open newer formats loudly to prevent index corruption.", tags: ["migrations", "store", "upgrades"], headings: ["Backup Policy", "Older Binary Refusal"] },
    ],
  },
  {
    prefix: "eng-server",
    folder: ["engineering", "server"],
    domain: "server",
    items: [
      { id: "passkey-auth", name: "Passkey WebAuthn Sign-In Flow", type: "eval.doc", summary: "Passwordless public-key login with resident credentials.", body: "Passkeys authenticate sessions using hardware-backed elliptic curve signatures verified against registered public keys. Users sign in safely without typing or storing reusable passwords on the server.", tags: ["auth", "passkey", "webauthn"], headings: ["Registration", "Assertion", "Recovery"], links: ["eng-server-totp", "eng-server-csrf"] },
      { id: "totp", name: "TOTP Second Factor Setup", type: "eval.note", summary: "Time-based one-time passwords and hashed recovery codes.", body: "Six-digit rotating verification codes complement passwords with a bounded clock-skew window. Single-use recovery codes are stored solely as salted cryptographic hashes and revoked on rotation.", tags: ["auth", "totp", "2fa"] },
      { id: "oidc", name: "OpenID Connect Federation", type: "eval.doc", summary: "External identity provider linking with nonce and issuer checks.", body: "Authorization code flows validate PKCE verifiers, ID token signatures, audience claims, and nonce values before issuing a local session cookie. Account linking requires an active verified session.", tags: ["auth", "oidc", "sso"], headings: ["Token Validation", "Linking"] },
      { id: "csrf", name: "CSRF Origin Guard Middleware", type: "eval.note", summary: "Blocking cross-site forged mutations on session cookies.", body: "Every mutating session request verifies both a matching Origin header and a per-session cryptographic guard token. Null origins are rejected pre-authentication to prevent sandboxed iframe spoofing.", tags: ["security", "csrf", "cookies"] },
      { id: "rbac-eval", name: "Nearest Grant List Resolution", type: "eval.doc", summary: "Deterministic inheritance rules for RBAC permissions.", body: "Permission evaluation walks upward from the target atom and consults the first governing grant list encountered. Grants never merge across ancestors, making revocations immediate and predictable.", tags: ["rbac", "permissions", "security"], headings: ["Inheritance", "Revocation"], links: ["eng-server-mcp-framing"] },
      { id: "rate-limit", name: "Per-User Sliding Window Rate Limiter", type: "eval.note", summary: "Bounding search and API traffic across sessions and tokens.", body: "Sliding-window counters track timestamps per user across all sessions and bearer tokens combined. Requests exceeding ten searches per second receive HTTP 429 with a Retry-After header.", tags: ["ratelimit", "search", "api"] },
      { id: "watch-hub", name: "WebSocket Live Update Hub", type: "eval.note", summary: "Invalidation-only push events with 20-second keepalives.", body: "Open watch sockets emit lightweight invalidation notices without raw document bodies or secret folder activity. A shared unref timer sends WebSocket pings every twenty seconds while connections remain open.", tags: ["websocket", "watch", "live"] },
      { id: "mcp-framing", name: "MCP Untrusted Data Framing", type: "eval.doc", summary: "Defending AI tool callers against prompt injection.", body: "All user-authored titles, passages, and paths returned over MCP sit inside an untrusted data envelope. Invisible Unicode tag code points and bidirectional overrides are neutralized into visible glyphs.", tags: ["mcp", "security", "agents"], headings: ["Envelope Schema", "BiDi Escaping"], links: ["eng-server-agent-holds"] },
      { id: "agent-holds", name: "Agent Held Call Approval Queue", type: "eval.doc", summary: "Pausing destructive mutations until the human owner allows them.", body: "Delete, move, and out-of-scope write calls initiated by an autonomous agent pause in Waiting as durable held calls. Allowing a deletion requires fresh step-up proof and fails safely if the target changed.", tags: ["agents", "approvals", "safety"], headings: ["Hold Rules", "Execution CAS"], links: ["eng-server-mcp-framing"] },
      { id: "vault-envelope", name: "Vault Envelope Encryption", type: "eval.note", summary: "Sealing flow secrets with an external installation key.", body: "Vault secret versions are encrypted with AEAD before entering the database using a key kept outside the store. Secret values are excluded from search indexes, snapshots, logs, and API listings.", tags: ["vault", "encryption", "secrets"] },
      { id: "flow-sandbox", name: "Detached Flow Process Isolation", type: "eval.note", summary: "Running gateway flow bundles inside separate OS process groups.", body: "Each approved flow bundle runs inside a child process with a stripped environment, isolated temporary folder, and ignored standard streams. Killing the process group cleans up spawned descendants.", tags: ["flows", "isolation", "processes"] },
      { id: "durable-wait", name: "Durable Paused Flow Runs", type: "eval.note", summary: "Checkpointing suspended runs across server restarts.", body: "When a workflow waits for a webhook message or scheduled timestamp, its serialized continuation persists inside the store. Any replica receiving the wake-up key resumes execution exactly once.", tags: ["flows", "runs", "durability"] },
    ],
  },
  {
    prefix: "eng-ops",
    folder: ["engineering", "ops"],
    domain: "ops",
    items: [
      { id: "backup-drills", name: "Encrypted Backup Restore Drills", type: "eval.doc", summary: "Monthly verification procedures for cold snapshot recovery.", body: "Automated nightly snapshots upload encrypted archives to cold object storage across regions. Engineers run scheduled restore drills into isolated staging databases to confirm zero corruption and fast recovery.", tags: ["backup", "recovery", "dr"], headings: ["Schedule", "Verification Steps"], links: ["eng-ops-export-ndjson"] },
      { id: "export-ndjson", name: "Portable NDJSON Store Export", type: "eval.note", summary: "Streaming full-tree export without secrets or operational trails.", body: "Streaming exports emit newline-delimited JSON records preserving atom IDs and empty protected folder shells. Re-importing reconstructs the exact hierarchy across SQLite and PostgreSQL.", tags: ["export", "import", "migration"] },
      { id: "tls-proxy", name: "Trusted Reverse Proxy CIDR Setup", type: "eval.doc", summary: "Terminating TLS and forwarding client IPs safely.", body: "Ingress proxies terminate HTTPS certificates, enforce HSTS headers, and append client addresses. Only peers matching configured AVIOOS_FRONT CIDRs may supply X-Forwarded-For headers.", tags: ["tls", "proxy", "networking"], headings: ["CIDR Rules", "Loopback Guard"] },
      { id: "graceful-drain", name: "Graceful SIGTERM Replica Drain", type: "eval.note", summary: "Zero-downtime shutdown sequence for clustered deployments.", body: "Receiving SIGTERM switches readiness probes to HTTP 503 while keeping liveness green. In-flight requests finish within the shutdown timeout before closing database connection pools cleanly.", tags: ["shutdown", "kubernetes", "drain"] },
      { id: "homebrew-tap", name: "Homebrew Formula Release Process", type: "eval.note", summary: "External upgrades and macOS LaunchServices cleanup.", body: "Package manager installations upgrade externally via brew upgrade instead of self-updating binaries. Uninstall commands must explicitly deregister LaunchServices application bundles.", tags: ["homebrew", "macos", "releases"] },
      { id: "docker-distroless", name: "Distroless Container Hardening", type: "eval.doc", summary: "Non-root container defaults and mounted secret permissions.", body: "Production containers run as a non-root user with inline secret environment variables refused at startup. Secret files mount read-only with mode 0400 or group-matched 0440 permissions.", tags: ["docker", "containers", "security"], headings: ["Secret Files", "Entrypoint"] },
      { id: "ci-tiers", name: "Tiered CI and Merge Queue Policy", type: "eval.note", summary: "Fast pull request checks with full cross-OS merge validation.", body: "Pull requests run a fast Ubuntu slice targeting sub-five-minute feedback while skipping redundant docs-only runs. The merge queue executes every test across Ubuntu and macOS before landing.", tags: ["ci", "testing", "queue"] },
      { id: "idle-budget", name: "Zero Idle CPU Verification", type: "eval.note", summary: "Measuring background timers and CPU usage on quiet servers.", body: "Idle verification starts the compiled single binary with no traffic and samples CPU seconds and active handles. Unconfigured optional features must consume zero timers and zero child processes.", tags: ["performance", "idle", "binary"] },
      { id: "qdrant-ops", name: "Optional Qdrant Sidecar Lifecycle", type: "eval.doc", summary: "Loopback binding, random API keys, and alias-swap upgrades.", body: "Managed Qdrant processes bind strictly to 127.0.0.1 with telemetry disabled and a random API key read from a restricted file. Collection upgrades build into a fresh index and swap aliases atomically.", tags: ["qdrant", "vectors", "operations"], headings: ["Transport", "Upgrades", "Recovery"] },
      { id: "monitoring", name: "Incident Response Escalation Guide", type: "eval.doc", summary: "Alert thresholds, on-call rotation, and post-mortem checklist.", body: "High error rates or database lock contention trigger paged alerts within sixty seconds. Post-mortems document timeline, root cause, affected deployments, and preventive regression tests.", tags: ["incidents", "oncall", "observability"], headings: ["Triage", "Post-Mortem"] },
    ],
  },
  {
    prefix: "eng-design",
    folder: ["engineering", "design"],
    domain: "design",
    items: [
      { id: "cmd-k", name: "Command Palette Interaction Spec", type: "eval.doc", summary: "Keyboard navigation, 120ms debounce, and focus restoration.", body: "Pressing Cmd+K opens a single modal combobox from any view without retaining query history in browser storage. Requests debounce by 120 milliseconds and abort stale searches before rendering results.", tags: ["ux", "search", "keyboard"], headings: ["Shortcuts", "ARIA Roles"] },
      { id: "a11y-floor", name: "Mobile Typography and Touch Targets", type: "eval.note", summary: "Readable rem sizing, 44px controls, and AA contrast rules.", body: "Body copy renders at 17px on phones using rem units to respect browser font preferences. Every interactive button spans at least 44 by 44 pixels and satisfies WCAG AA contrast in both themes.", tags: ["accessibility", "typography", "css"] },
      { id: "md-xss", name: "Markdown Preview Sanitization", type: "eval.doc", summary: "Four-layer XSS defense for rendered user documents.", body: "Rendered Markdown HTML passes through a strict allowlist stripping script tags, inline styles, download attributes, and SVG data URIs inside an origin-less sandboxed iframe.", tags: ["markdown", "xss", "security"], headings: ["DOMPurify", "Frame CSP"] },
      { id: "yaml-bombs", name: "Safe Frontmatter YAML Limits", type: "eval.note", summary: "Blocking anchors, aliases, merge keys, and deep nesting.", body: "Server-side frontmatter parsing rejects YAML anchors, aliases, merge keys, custom tags, and multi-document markers before parsing. Documents exceeding 64 KiB skip automatic extraction gracefully.", tags: ["yaml", "frontmatter", "parsing"] },
      { id: "inspector-split", name: "Inspector Info vs Content Layout", type: "eval.note", summary: "Separating kernel metadata from user-editable fields.", body: "The atom inspector displays editable content fields above a read-only Info section containing path, timestamps, plain-language permissions, and technical identifiers at the bottom.", tags: ["inspector", "ui", "shell"] },
      { id: "dark-tokens", name: "Light and Dark Color Tokens", type: "eval.note", summary: "Semantic CSS custom properties verified automatically.", body: "Design tokens define surface, ink, muted text, border, accent, and mark colors for both light and dark appearances. Automated browser tests confirm contrast ratios on focused and unfocused rows.", tags: ["design", "tokens", "theming"] },
      { id: "view-trans", name: "Stack Slide View Transitions", type: "eval.note", summary: "Smooth navigation respecting prefers-reduced-motion.", body: "Navigating deeper inside a mobile stack animates cleanly with directional slides while honoring reduced-motion preferences. Going back pops the history entry instead of duplicating it.", tags: ["motion", "navigation", "mobile"] },
      { id: "empty-states", name: "Calm Empty and Locked States", type: "eval.note", summary: "Replacing confusing blank columns with clear next actions.", body: "Protected system folders render as locked views with direct links to their owning app instead of claiming the folder is empty. Unauthorized callers receive a calm neutral notice.", tags: ["ux", "empty", "copy"] },
    ],
  },
  {
    prefix: "notes-arch",
    folder: ["notes", "architecture"],
    domain: "architecture",
    items: [
      { id: "rrf-fusion", name: "Hybrid Reciprocal Rank Fusion", type: "eval.doc", summary: "Combining lexical and vector lists without hidden-atom leaks.", body: "Each retrieval backend filters permissions first and re-numbers surviving ranks sequentially starting at one. Reciprocal rank fusion sums weighted inverse ranks so hidden documents never shift visible scores.", tags: ["search", "hybrid", "rrf"], headings: ["Formula", "Privacy"], links: ["eng-kernel-fts5-design", "notes-arch-ppr"] },
      { id: "ppr", name: "Caller-Visible Personalized PageRank", type: "eval.doc", summary: "Finding related notes using visible outgoing edges only.", body: "Sparse random walks expand from a seed atom across caller-visible edges exclusively, normalizing transition probabilities by visible out-degree. Global centrality over secret links is strictly forbidden.", tags: ["graph", "ppr", "related"], headings: ["Normalization", "Bounds"], links: ["notes-arch-csr-graph"] },
      { id: "csr-graph", name: "In-Memory CSR Graph Algorithms", type: "eval.note", summary: "Running WCC, SCC, k-core, and PageRank over SQLite edges.", body: "Compressed sparse row typed arrays run weakly connected components, iterative Tarjan SCC, linear k-core peeling, and twenty PageRank iterations on fifty thousand nodes in roughly twenty-two milliseconds.", tags: ["graph", "algorithms", "csr"] },
      { id: "english-stem", name: "English Stemming Design Notes", type: "eval.note", summary: "Pluggable per-language analyzer strategy starting with English.", body: "Deploying, deployed, and deployment share common English morphological roots that exact tokenization misses today. Keeping stemming behind a pluggable analyzer interface lets additional languages arrive later.", tags: ["stemming", "english", "search"] },
      { id: "chunking", name: "Markdown Heading Chunking Strategy", type: "eval.note", summary: "Section-aware windows capped at sixty-four chunks per atom.", body: "An iterative linear-time splitter breaks long Markdown documents at heading boundaries before slicing overlapping paragraph windows. Heading trails stay inside the primary store rather than external vector payloads.", tags: ["chunking", "markdown", "embeddings"] },
      { id: "quant-int8", name: "Symmetric Int8 Vector Quantization", type: "eval.note", summary: "Cutting vector storage roughly 4x with zero smoke-test MRR loss.", body: "Storing signed 8-bit coordinates alongside a little-endian float32 scale reduces disk and RAM footprint drastically while preserving cosine ranking accuracy across both English and multilingual test sets.", tags: ["vectors", "quantization", "int8"] },
      { id: "deploy-plan", name: "Production Deployment Checklist", type: "eval.doc", summary: "Authoritative guide for deploying a clustered release safely.", body: "Verify backup snapshots, confirm schema compatibility, deploy canary replicas, inspect readiness probes, and validate automated rollback steps before shifting full production traffic to the new release.", tags: ["deployment", "checklist", "production"], headings: ["Pre-flight", "Rollout", "Rollback"] },
      // Deliberate recency trap: trivial note matching "deployment" loosely
      { id: "deploy-quick", name: "Quick Meeting Note", type: "eval.note", summary: "Brief standup mention of deployment timing.", body: "Mentioned deployment briefly during Tuesday sync; see the authoritative checklist once confirmed.", tags: ["meeting", "deployment"] },
      { id: "migrating", name: "Schema Migration Playbook", type: "eval.doc", summary: "Step-by-step advice on migrating large stores without downtime.", body: "When migrating millions of records, batch updates in bounded transactions so locks yield between steps. Always measure rebuild duration and verify checksums before retiring the legacy column.", tags: ["migration", "database", "playbook"] },
      { id: "encrypt-guide", name: "End-to-End Encryption Overview", type: "eval.doc", summary: "How encrypting payloads protects data at rest and in transit.", body: "Encrypting backups, tokens, and stored credentials with modern AEAD ciphers limits blast radius if storage volumes are exposed. Key rotation swaps active wrapping keys without losing historical access.", tags: ["encryption", "security", "crypto"] },
      { id: "observing", name: "Structured Logging Conventions", type: "eval.note", summary: "Metadata-only logs omitting secrets and user document content.", body: "Log lines emit structured event names, durations, and failure codes while omitting request bodies, cookies, tokens, passwords, and file contents.", tags: ["logging", "privacy", "observability"] },
      { id: "caching", name: "Memory Cache Eviction Policies", type: "eval.note", summary: "LRU bounds and invalidation on permission changes.", body: "Bounded caches cap entry count and total bytes strictly to prevent unbounded memory growth. Security-sensitive lookups invalidate immediately when grant lists or memberships change.", tags: ["cache", "lru", "memory"] },
    ],
  },
  {
    prefix: "notes-runbook",
    folder: ["notes", "runbooks"],
    domain: "runbooks",
    items: [
      { id: "db-busy", name: "Runbook: Resolving store.busy Errors", type: "eval.doc", summary: "Diagnosing SQLite write lock contention across processes.", body: "Check for long-running backup snapshots or overlapping maintenance jobs holding the writer lock past five seconds. Confirm WAL mode is active and verify no network filesystem hosts the SQLite file.", tags: ["runbook", "sqlite", "busy"], headings: ["Symptoms", "Resolution"] },
      { id: "disk-full", name: "Runbook: Recovering From Full Disk", type: "eval.doc", summary: "Safe cleanup of old logs and WAL checkpointing.", body: "Rotate oversized daily log files first, run a passive WAL checkpoint, and inspect archive garbage collection queues. Never delete the active database file or its companion shm/wal files manually.", tags: ["runbook", "disk", "wal"] },
      { id: "key-rotate", name: "Runbook: Rotating Installation Keys", type: "eval.doc", summary: "Zero-downtime wrapping key rotation and revocation hygiene.", body: "Generate a fresh 256-bit key using the OS cryptographic RNG, re-wrap vault ciphertexts in a dry-run verification step, and update mounted secret files cleanly before restarting replicas.", tags: ["runbook", "keys", "rotation"] },
      { id: "owner-recover", name: "Runbook: Local Owner Account Recovery", type: "eval.note", summary: "Using the local recovery command from the server terminal.", body: "Running recovery over the local profile socket removes forgotten passwords and second factors while displaying remaining tokens for sixty-second revocation and leaving an audit mark.", tags: ["runbook", "recovery", "owner"] },
      { id: "pg-failover", name: "Runbook: PostgreSQL Failover Drills", type: "eval.note", summary: "Verifying pool reconnect and advisory lock recovery.", body: "During primary promotion, confirm active replicas re-acquire connection pools cleanly, readiness flips green after ping succeeds, and no stale advisory upgrade locks remain stuck.", tags: ["runbook", "postgres", "failover"] },
      { id: "cert-renew", name: "Runbook: TLS Certificate Renewal", type: "eval.note", summary: "Automating renewal alerts thirty days before expiry.", body: "Monitor certificate expiration dates daily and trigger renewal workflows at thirty days remaining. Verify full intermediate chain delivery after reloading edge termination proxies.", tags: ["runbook", "tls", "certificates"] },
      { id: "search-rebuild", name: "Runbook: Rebuilding Search Indexes", type: "eval.note", summary: "Dropping derived FTS5 tables safely from source atoms.", body: "Because every search index derives strictly from the atom table, clearing the folding fingerprint forces a clean deterministic rebuild on next startup without losing any user records.", tags: ["runbook", "search", "rebuild"] },
      { id: "high-cpu", name: "Runbook: Profiling High CPU Spikes", type: "eval.note", summary: "Capturing sampling profiles and checking runaway flows.", body: "Inspect Activity for stuck flow executions or runaway retry loops before restarting the server. Capture a brief CPU sample to isolate expensive serialization or unbounded scans.", tags: ["runbook", "cpu", "profiling"] },
    ],
  },
  {
    prefix: "code",
    folder: ["engineering", "code"],
    domain: "code",
    items: [
      { id: "fold-ts", name: "fold-text.ts", type: "eval.code", format: "ts", summary: "Case folding and UTF-16 match range mapping helper.", code: "export function mapTextRange(src: string, start: number, end: number) { return src.normalize('NFC').slice(start, end); }\nexport const SEARCH_FOLD_VERSION = 8;", symbols: ["mapTextRange", "SEARCH_FOLD_VERSION", "stripFolded"] },
      { id: "passage-ts", name: "build-passage.ts", type: "eval.code", format: "ts", summary: "Bounded snippet extraction around matching query terms.", code: "export const PASSAGE_LIMIT = 160;\nexport function extractPassageWindow(docText: string, queryWords: string[]) { return docText.slice(0, PASSAGE_LIMIT); }", symbols: ["PASSAGE_LIMIT", "extractPassageWindow", "cpOffsetsOf"] },
      { id: "rate-ts", name: "search-rate.ts", type: "eval.code", format: "ts", summary: "Per-user sliding window limiter returning Retry-After.", code: "export const SEARCHES_PER_SECOND = 10;\nexport class SlidingSearchRate { take(userId: string) { return userId.length > 0; } }", symbols: ["SEARCHES_PER_SECOND", "SlidingSearchRate"] },
      { id: "rrf-ts", name: "rrf-fuse.ts", type: "eval.code", format: "ts", summary: "Reciprocal rank fusion over post-permission candidate lists.", code: "export function reciprocalRankFuse(lists: string[][], k = 60) { const scores = new Map<string, number>(); return scores; }", symbols: ["reciprocalRankFuse", "rrf_score"] },
      { id: "knn-ts", name: "exact-knn.ts", type: "eval.code", format: "ts", summary: "Int8 scalar quantized dot-product top-K scanner.", code: "export function dotProductInt8(a: Int8Array, sa: number, b: Int8Array, sb: number) { let acc = 0; return acc * sa * sb; }", symbols: ["dotProductInt8", "quantize_int8_symmetric"] },
      { id: "ppr-ts", name: "sparse-ppr.ts", type: "eval.code", format: "ts", summary: "Caller-visible sparse Personalized PageRank iterator.", code: "export function run_sparse_ppr(seedId: string, alpha = 0.35, steps = 6) { return { seedId, alpha, steps }; }", symbols: ["run_sparse_ppr", "normalize_visible_out_degree"] },
      { id: "qdrant-ts", name: "qdrant-client.ts", type: "eval.code", format: "ts", summary: "Loopback HTTP wrapper with strict redirect error handling.", code: "export async function upsertOpaquePoints(endpoint: string, apiKey: string) { return fetch(endpoint, { redirect: 'error', headers: { 'api-key': apiKey } }); }", symbols: ["upsertOpaquePoints", "delete_stale_points"] },
      { id: "chunk-ts", name: "markdown-chunker.ts", type: "eval.code", format: "ts", summary: "Linear-time heading boundary splitter capped at 64 chunks.", code: "export const MAX_CHUNKS_PER_ATOM = 64;\nexport function splitMarkdownByHeading(body: string) { return body.split('\\n## '); }", symbols: ["MAX_CHUNKS_PER_ATOM", "splitMarkdownByHeading"] },
      { id: "config-yaml", name: "cluster-settings.yaml", type: "eval.code", format: "yaml", summary: "Example container settings with secret file paths.", code: "AVIOOS_KEY_IN_ENVIRONMENT: no\nAVIOOS_QDRANT_URL: https://qdrant.internal:6333\nAVIOOS_QDRANT_API_KEY_FILE: /run/secrets/qdrant-key", symbols: ["AVIOOS_KEY_IN_ENVIRONMENT", "AVIOOS_QDRANT_URL", "AVIOOS_QDRANT_API_KEY_FILE"] },
      { id: "schema-json", name: "eval-metrics-schema.json", type: "eval.code", format: "json", summary: "JSON schema for benchmark report output.", code: "{\"type\":\"object\",\"required\":[\"recall5\",\"mrr10\",\"ndcg10\",\"p50Ms\",\"p99Ms\"]}", symbols: ["recall5", "mrr10", "ndcg10", "p99Ms"] },
      { id: "sql-edge", name: "atom-edge-schema.sql", type: "eval.code", format: "sql", summary: "Unified derived edge table DDL without self-loops.", code: "CREATE TABLE atom_edge (from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL, weight REAL NOT NULL CHECK (weight > 0), PRIMARY KEY (from_id, to_id, kind), CHECK (from_id != to_id));", symbols: ["atom_edge", "atom_edge_ix_to"] },
      { id: "sql-vec", name: "atom-vec-rowid.sql", type: "eval.code", format: "sql", summary: "Normal ROWID table avoiding WITHOUT ROWID overflow.", code: "CREATE TABLE atom_vec (id TEXT PRIMARY KEY, chunk_idx INTEGER NOT NULL, vec BLOB NOT NULL) STRICT;", symbols: ["atom_vec", "chunk_idx"] },
    ],
  },
  {
    prefix: "home",
    folder: ["personal", "home"],
    domain: "personal",
    items: [
      { id: "solar", name: "Solar Panel Battery Schedule", type: "eval.note", summary: "Charging the garage pack from midday rooftop generation.", body: "Rooftop photovoltaic panels charge the garage lithium battery during sunny afternoons and power the heat pump overnight to lower peak electricity tariffs.", tags: ["solar", "energy", "battery"] },
      { id: "lease", name: "Apartment Rental Lease Agreement", type: "eval.doc", summary: "Annual renewal clause, notice period, and deposit cap.", body: "The apartment rental agreement renews annually with a sixty-day written notice window prior to moving out. Deposit increases are capped at the official annual inflation index.", tags: ["lease", "housing", "contract"] },
      { id: "garden", name: "Summer Tomato Garden Plan", type: "eval.note", summary: "Pruning side shoots, mulching beds, and dawn irrigation.", body: "Pinch tomato suckers every weekend, spread straw mulch across raised beds, and schedule drip watering right before sunrise during dry heatwaves.", tags: ["garden", "tomatoes", "irrigation"] },
      { id: "car", name: "Car Maintenance Log", type: "eval.note", summary: "Brake fluid flush, cabin filter, and winter tire tread.", body: "Brake fluid flush is scheduled at 60,000 kilometers alongside cabin air filter replacement, tire rotation, and checking winter tread depth.", tags: ["car", "maintenance", "brakes"] },
      { id: "internet", name: "Home Fiber Router Settings", type: "eval.note", summary: "VLAN tagging, DNS-over-HTTPS, and guest Wi-Fi isolation.", body: "Guest wireless devices stay isolated on VLAN 20 with client isolation enabled and no access to local home servers or printers.", tags: ["network", "wifi", "router"] },
      { id: "appliances", name: "Heat Pump Filter Cleaning", type: "eval.note", summary: "Quarterly air filter rinse and condensate line inspection.", body: "Rinse indoor dust screens with lukewarm water every ninety days and verify the condensate drain pan stays free of algae.", tags: ["home", "hvac", "maintenance"] },
      { id: "warranty", name: "Washing Machine Warranty Card", type: "eval.note", summary: "Five-year motor warranty expiring in November 2029.", body: "Purchase receipt and serial number filed in the home binder. Extended motor coverage lasts five years from delivery.", tags: ["warranty", "appliance", "receipt"] },
      { id: "painting", name: "Living Room Paint Colors", type: "eval.note", summary: "Matte warm off-white trim and sage accent wall codes.", body: "Primary walls use matte warm alabaster eggshell while the south bookshelf recess uses muted sage satin finish.", tags: ["home", "paint", "decor"] },
    ],
  },
  {
    prefix: "finance",
    folder: ["personal", "finance"],
    domain: "finance",
    items: [
      { id: "budget", name: "Quarterly Household Budget", type: "eval.doc", summary: "Tracking groceries, utilities, mortgage, and savings.", body: "Cashflow summary covering monthly groceries, electricity bills, mortgage amortization, childcare, and automatic emergency fund transfers into high-yield savings.", tags: ["budget", "finance", "savings"] },
      { id: "taxes", name: "Annual Tax Filing Checklist", type: "eval.doc", summary: "Forms, deductible receipts, and filing deadline reminders.", body: "Collect wage statements, brokerage dividend summaries, charitable contribution receipts, and estimated quarterly payment confirmations before submitting.", tags: ["taxes", "checklist", "finance"] },
      { id: "insurance", name: "Homeowners Insurance Policy", type: "eval.note", summary: "Coverage limits, deductible, and water-damage rider.", body: "Policy renews automatically in August with replacement-cost dwelling coverage, liability protection, and a separate basement sump backup endorsement.", tags: ["insurance", "policy", "home"] },
      { id: "retirement", name: "Index Fund Rebalancing Notes", type: "eval.note", summary: "Annual allocation drift threshold and dividend reinvestment.", body: "Review domestic equity, international equity, and short-duration bond weights each January; rebalance whenever any bucket drifts more than five percent.", tags: ["investing", "retirement", "allocation"] },
      { id: "subscriptions", name: "Recurring Software Subscriptions", type: "eval.note", summary: "Audit of annual renewals to cancel unused services.", body: "Review cloud storage, music streaming, domain registrations, and news memberships quarterly to avoid surprise yearly billing.", tags: ["subscriptions", "audit", "budget"] },
      { id: "invoices", name: "Contractor Renovation Invoices", type: "eval.note", summary: "Paid receipts for electrical panel upgrade and plumbing.", body: "Electrical sub-panel permit inspection signed off and plumber invoice settled in full for kitchen sink shutoff valve replacement.", tags: ["invoices", "renovation", "receipts"] },
    ],
  },
  {
    prefix: "health",
    folder: ["personal", "health"],
    domain: "health",
    items: [
      { id: "bloodwork", name: "Annual Blood Panel Results", type: "eval.note", summary: "Cholesterol, vitamin D3, ferritin, glucose, and thyroid.", body: "Routine physical bloodwork showed normal fasting glucose, healthy LDL/HDL ratio, sufficient serum ferritin, slightly low vitamin D3, and stable thyroid hormones.", tags: ["health", "bloodwork", "checkup"] },
      { id: "dental", name: "Dental Checkup Schedule", type: "eval.note", summary: "Six-month cleaning intervals and fluoride recommendation.", body: "Next routine cleaning booked for spring; panoramic X-rays are due every three years.", tags: ["health", "dental"] },
      { id: "running", name: "Half Marathon Training Plan", type: "eval.doc", summary: "Twelve-week build mixing easy miles, tempo runs, and rest.", body: "Gradually increases weekly mileage with three easy aerobic runs, one lactate threshold session, and a Sunday long run peaking at twenty kilometers.", tags: ["fitness", "running", "training"] },
      { id: "sleep", name: "Sleep Hygiene Notes", type: "eval.note", summary: "Cool bedroom temperature, morning light, and caffeine cutoff.", body: "Stopping caffeine after noon and dimming bright overhead LEDs ninety minutes before bed improved deep sleep consistency.", tags: ["health", "sleep"] },
      { id: "eye-exam", name: "Optical Prescription Notes", type: "eval.note", summary: "Annual refraction check and blue-light coating preference.", body: "Mild astigmatism correction updated for desk monitor distance; keep spare reading frames in the travel pouch.", tags: ["health", "vision"] },
    ],
  },
  {
    prefix: "travel",
    folder: ["personal", "travel"],
    domain: "travel",
    items: [
      { id: "lisbon", name: "Lisbon Autumn Trip Itinerary", type: "eval.doc", summary: "Flights, carry-on rules, Alfama hotel, and rail pass.", body: "Five-day itinerary covering historic trams, Sintra morning train tickets, carry-on baggage weight limits, and dinner reservations near Alfama.", tags: ["travel", "lisbon", "portugal"] },
      { id: "kyoto", name: "Kyoto Spring Packing List", type: "eval.note", summary: "Light rain shell, walking shoes, rail card, and power adapter.", body: "Pack compact umbrella, comfortable trail sneakers for temple stairs, universal plug adapter, and lightweight merino layers.", tags: ["travel", "kyoto", "packing"] },
      { id: "camping", name: "Weekend Backpacking Gear List", type: "eval.note", summary: "Tent stakes, water filter, sleeping pad, and stove fuel.", body: "Check fuel canister level, patch kit, headlamp batteries, and emergency bivy before departing for alpine trailheads.", tags: ["travel", "camping", "gear"] },
      { id: "passport", name: "Passport Renewal Reminder", type: "eval.note", summary: "Six-month validity buffer before international bookings.", body: "Most destinations require at least six months of remaining passport validity past the return date; schedule renewal appointment nine months ahead.", tags: ["travel", "passport", "documents"] },
    ],
  },
  {
    prefix: "recipe",
    folder: ["personal", "recipes"],
    domain: "recipes",
    items: [
      { id: "lentil-soup", name: "Red Lentil Soup Recipe", type: "eval.note", summary: "Simmered lentils with roasted cumin, mint butter, and lemon.", body: "Rinse red lentils and simmer with grated carrot, onion, and vegetable stock until tender. Blend smooth and finish with toasted cumin, melted butter infused with dried mint, and fresh lemon juice.", tags: ["recipe", "soup", "lentils"] },
      { id: "sourdough", name: "Sourdough Country Loaf Notes", type: "eval.note", summary: "75 percent hydration with overnight cold retard.", body: "Mix levain, bread flour, whole wheat, water, and sea salt. Perform four coil folds over two hours, shape taut, and bake in a preheated Dutch oven at 245C.", tags: ["recipe", "bread", "sourdough"] },
      { id: "pasta", name: "Roasted Garlic Tomato Sauce", type: "eval.note", summary: "Slow-roasted San Marzano tomatoes with fresh basil.", body: "Roast whole garlic cloves until caramelized, crush canned plum tomatoes, simmer gently thirty minutes, and toss with al dente rigatoni and pasta water.", tags: ["recipe", "pasta", "italian"] },
      { id: "coffee", name: "Pour-Over Coffee Ratio Guide", type: "eval.note", summary: "1:16 brew ratio at 93C with three-stage bloom.", body: "Grind medium-fine fresh beans, bloom with twice the coffee weight in water for forty-five seconds, and complete two slow concentric pours finishing near three minutes.", tags: ["recipe", "coffee", "brewing"] },
      { id: "granola", name: "Maple Pecan Oat Granola", type: "eval.note", summary: "Crisp baked rolled oats with olive oil and cinnamon.", body: "Toss rolled oats, chopped pecans, pumpkin seeds, pure maple syrup, olive oil, and flaky salt; bake low at 150C turning halfway.", tags: ["recipe", "breakfast", "granola"] },
    ],
  },
  {
    prefix: "proj-alpha",
    folder: ["projects", "alpha"],
    domain: "projects",
    items: [
      { id: "roadmap", name: "Alpha Quarterly Roadmap", type: "eval.doc", summary: "Milestones across reliability, search speed, and onboarding.", body: "Q1 targets evaluation baselines and lexical relevance. Q2 adds graph backlinks and opt-in semantic embeddings. Q3 introduces cluster scale verification.", tags: ["alpha", "roadmap", "planning"], links: ["proj-alpha-spec", "proj-alpha-retro"] },
      { id: "spec", name: "Alpha Search API Specification", type: "eval.doc", summary: "Request schema, scoped filters, and error code contract.", body: "Documents request payloads, pagination cursors, limit caps, Retry-After semantics, and strict non-oracle 404 handling for missing or unreadable subtree filters.", tags: ["alpha", "api", "spec"], links: ["proj-alpha-roadmap"] },
      { id: "retro", name: "Alpha Sprint Retrospective", type: "eval.note", summary: "Lessons learned from dual-preflight memory contention.", body: "Running two full Docker test suites concurrently exhausted the 8 GiB VM. Serializing container runs eliminated flaky timing failures completely.", tags: ["alpha", "retrospective", "testing"] },
      { id: "launch", name: "Alpha Release Readiness Notes", type: "eval.note", summary: "Signed binaries, changelog fragments, and smoke checks.", body: "Confirm notarized macOS builds, musl Linux containers, verified Homebrew formula SHA-256 digests, and read-only README install checks before tagging.", tags: ["alpha", "release", "checklist"] },
      { id: "metrics", name: "Alpha Latency Budget Targets", type: "eval.note", summary: "p50 under 15ms and p99 under 50ms for lexical queries.", body: "Every search change reports Recall@5, Recall@10, MRR@10, nDCG@10, and latency distributions on a fixed synthetic benchmark before merging.", tags: ["alpha", "metrics", "latency"] },
      { id: "onboarding", name: "Alpha Contributor Onboarding", type: "eval.note", summary: "Rules-first workflow, role reviews, and test commands.", body: "Start with a contract rule and failing test, implement cleanly in rule vocabulary, update documentation, run independent role reviews, and execute preflight.", tags: ["alpha", "onboarding", "process"] },
    ],
  },
  {
    prefix: "proj-beta",
    folder: ["projects", "beta"],
    domain: "projects",
    items: [
      { id: "architecture", name: "Beta Sync Engine Design", type: "eval.doc", summary: "Offline-first conflict detection and incremental sync.", body: "Devices exchange compact change cursors and compare monotonic revisions before applying remote patches. Conflicting writes surface cleanly without silent loss.", tags: ["beta", "sync", "offline"] },
      { id: "wireframe", name: "Beta Mobile Navigation Notes", type: "eval.note", summary: "Single-pane stack transitions and thumb-reach actions.", body: "Primary actions anchor near the bottom safe area on narrow viewports while wide tablets transition smoothly into multi-column split panes.", tags: ["beta", "mobile", "ux"] },
      { id: "bench", name: "Beta Throughput Benchmark Log", type: "eval.note", summary: "Batch import speeds across SSD and tmpfs volumes.", body: "Grouped transactions sustain over forty thousand inserts per second with NORMAL durability and retain strong throughput under FULL fsync mode.", tags: ["beta", "benchmark", "throughput"] },
      { id: "faq", name: "Beta Operator FAQ", type: "eval.note", summary: "Answers covering upgrades, backups, and secret mounts.", body: "Explains how to verify format copies before upgrading, configure group-readable secret volumes, and recover cleanly from interrupted restarts.", tags: ["beta", "faq", "operators"] },
      { id: "security", name: "Beta Threat Model Summary", type: "eval.doc", summary: "Trust boundaries, SSRF blocks, and credential separation.", body: "Separates database credentials from runner execution containers, blocks HTTP redirects on outbound fetches, and enforces TLS on non-loopback service URLs.", tags: ["beta", "security", "threat-model"] },
      { id: "glossary", name: "Beta Terminology Glossary", type: "eval.note", summary: "Plain-language definitions of core records and grants.", body: "Defines atoms, parents, materialized paths, URNs, grant lists, roles, and held calls in plain words shared across specifications and user interfaces.", tags: ["beta", "glossary", "terminology"] },
    ],
  },
];

// Build 114 more deterministic English filler/distractor notes across realistic subtrees so
// total English visible atoms reach 240 (114 topic items + 114 extra modules + 12 FILE_ATOMS).
const EXTRA_MODULES: ReadonlyArray<[string, string, string, readonly string[]]> = [
  ["cache-invalidation", "Cache Invalidation", "engineering/kernel", ["cache", "invalidation", "ttl"]],
  ["btree-splits", "B-Tree Page Splits", "engineering/kernel", ["btree", "pages", "sqlite"]],
  ["wal-checkpoints", "WAL Checkpoint Tuning", "engineering/kernel", ["wal", "checkpoint", "fsync"]],
  ["query-planner", "Query Planner Hints", "engineering/kernel", ["planner", "explain", "indexes"]],
  ["lock-ordering", "Advisory Lock Ordering", "engineering/kernel", ["locks", "deadlock", "postgres"]],
  ["utf8-boundaries", "UTF-8 Truncation Safety", "engineering/kernel", ["utf8", "unicode", "strings"]],
  ["json-canonical", "Canonical JSON Hashing", "engineering/kernel", ["json", "sha256", "hashing"]],
  ["zero-copy-io", "Zero-Copy Buffer Views", "engineering/kernel", ["buffers", "typedarray", "io"]],
  ["schema-strict", "STRICT Table Enforcement", "engineering/kernel", ["sqlite", "strict", "schema"]],
  ["fts-tokenizer", "Custom FTS5 Categories", "engineering/kernel", ["fts5", "tokenizer", "unicode"]],
  ["prefix-bounds", "Prefix Query Bounds", "engineering/kernel", ["prefix", "search", "limits"]],
  ["ngram-tradeoffs", "Trigram Index Tradeoffs", "engineering/kernel", ["trigram", "gin", "storage"]],
  ["http-headers", "Security Response Headers", "engineering/server", ["http", "headers", "nosniff"]],
  ["cors-preflight", "CORS Preflight Validation", "engineering/server", ["cors", "origin", "options"]],
  ["session-rotation", "Session Token Rotation", "engineering/server", ["sessions", "cookies", "rotation"]],
  ["bearer-scopes", "Scoped Bearer Tokens", "engineering/server", ["tokens", "scopes", "api"]],
  ["audit-trails", "Operational Audit Logging", "engineering/server", ["audit", "trail", "compliance"]],
  ["webhook-retries", "Webhook Backoff Strategy", "engineering/server", ["webhooks", "retry", "backoff"]],
  ["sse-keepalive", "SSE Keepalive Framing", "engineering/server", ["sse", "streaming", "heartbeat"]],
  ["etag-matching", "Conditional ETag Matching", "engineering/server", ["etag", "http", "caching"]],
  ["body-size-caps", "Request Body Size Caps", "engineering/server", ["limits", "dos", "http"]],
  ["error-envelope", "Standard Error Responses", "engineering/server", ["errors", "codes", "api"]],
  ["dns-rebinding", "DNS Rebinding Protection", "engineering/server", ["dns", "host", "security"]],
  ["socket-perms", "Unix Socket Permissions", "engineering/server", ["unix", "socket", "chmod"]],
  ["blue-green", "Blue Green Cutover", "engineering/ops", ["deploy", "cutover", "rollback"]],
  ["canary-metrics", "Canary Metric Gates", "engineering/ops", ["canary", "metrics", "alerts"]],
  ["log-retention", "Daily Log Rotation", "engineering/ops", ["logs", "rotation", "retention"]],
  ["disk-quotas", "Storage Quota Alerts", "engineering/ops", ["storage", "quota", "alerts"]],
  ["backup-verify", "Backup Checksum Audit", "engineering/ops", ["backup", "checksum", "verify"]],
  ["secret-rotation", "Automated Secret Rotation", "engineering/ops", ["secrets", "rotation", "vault"]],
  ["k8s-probes", "Liveness Readiness Probes", "engineering/ops", ["kubernetes", "health", "probes"]],
  ["cgroup-limits", "Container Memory Limits", "engineering/ops", ["docker", "memory", "oom"]],
  ["musl-builds", "Static Linux Musl Builds", "engineering/ops", ["linux", "musl", "binary"]],
  ["macos-notarize", "macOS Notarization Steps", "engineering/ops", ["macos", "codesign", "notary"]],
  ["release-trains", "Weekly Beta Release Train", "engineering/ops", ["release", "beta", "train"]],
  ["incident-comms", "Status Page Updates", "engineering/ops", ["incident", "status", "comms"]],
  ["keyboard-nav", "Roving Tabindex Navigation", "engineering/design", ["a11y", "keyboard", "focus"]],
  ["color-contrast", "WCAG Contrast Checklist", "engineering/design", ["contrast", "wcag", "color"]],
  ["focus-rings", "Visible Focus Indicators", "engineering/design", ["focus", "css", "a11y"]],
  ["sheet-patterns", "Modal Sheet Dismissal", "engineering/design", ["sheet", "dialog", "modal"]],
  ["toast-announce", "Live Region Announcements", "engineering/design", ["aria", "screenreader", "live"]],
  ["grid-spacing", "Eight Point Spacing Grid", "engineering/design", ["spacing", "layout", "css"]],
  ["icon-weights", "Consistent Stroke Icons", "engineering/design", ["icons", "svg", "visual"]],
  ["bidi-safety", "Bidirectional Text Isolation", "engineering/design", ["bidi", "rtl", "security"]],
  ["bm25-oracle", "Why Global BM25 Leaks", "notes/architecture", ["bm25", "idf", "oracle"]],
  ["local-tf", "Caller-Safe Local TF", "notes/architecture", ["ranking", "tf", "privacy"]],
  ["edge-schema", "Unified Edge Table Notes", "notes/architecture", ["graph", "edges", "schema"]],
  ["backlink-caps", "Bounded Backlink Queries", "notes/architecture", ["backlinks", "graph", "limits"]],
  ["wcc-clusters", "Connected Component Labels", "notes/architecture", ["wcc", "graph", "clusters"]],
  ["kcore-peeling", "Linear K-Core Peeling", "notes/architecture", ["kcore", "graph", "dense"]],
  ["mrl-truncation", "Matryoshka Dimension Tuning", "notes/architecture", ["mrl", "vectors", "dim"]],
  ["prefix-prompts", "Embedding Prompt Prefixes", "notes/architecture", ["embeddings", "prefix", "model"]],
  ["hnsw-params", "HNSW Recall Tuning", "notes/architecture", ["hnsw", "qdrant", "recall"]],
  ["orphan-sweep", "Orphan Vector Reconciliation", "notes/architecture", ["qdrant", "cleanup", "sweep"]],
  ["hybrid-weights", "RRF Weight Calibration", "notes/architecture", ["rrf", "weights", "eval"]],
  ["subtree-scope", "Folder Scoped Retrieval", "notes/architecture", ["scope", "subtree", "search"]],
  ["q1-goals", "Engineering Q1 Objectives", "notes/meetings", ["planning", "q1", "goals"]],
  ["q2-review", "Engineering Q2 Review", "notes/meetings", ["planning", "q2", "review"]],
  ["sync-feb", "Architecture Sync February", "notes/meetings", ["meeting", "architecture"]],
  ["sync-mar", "Architecture Sync March", "notes/meetings", ["meeting", "architecture"]],
  ["sync-apr", "Architecture Sync April", "notes/meetings", ["meeting", "architecture"]],
  ["security-review-1", "Quarterly Security Review", "notes/meetings", ["security", "review"]],
  ["perf-triage-1", "Latency Triage Notes", "notes/meetings", ["performance", "latency"]],
  ["design-crit-1", "Shell Design Critique", "notes/meetings", ["design", "shell", "critique"]],
  ["ops-standup-1", "Weekly Ops Standup", "notes/meetings", ["ops", "standup"]],
  ["docs-audit-1", "Documentation Audit Log", "notes/meetings", ["docs", "audit"]],
  ["release-retro-1", "Beta 7 Release Retro", "notes/meetings", ["release", "retro"]],
  ["release-retro-2", "Beta 8 Release Retro", "notes/meetings", ["release", "retro"]],
  ["kitchen-plan", "Kitchen Shelf Organization", "personal/home", ["home", "kitchen"]],
  ["laundry-tips", "Cold Water Laundry Care", "personal/home", ["home", "laundry"]],
  ["plant-care", "Indoor Fern Watering Log", "personal/home", ["home", "plants"]],
  ["tool-inventory", "Garage Tool Inventory", "personal/home", ["home", "tools"]],
  ["utility-meters", "Monthly Utility Readings", "personal/home", ["home", "utilities"]],
  ["emergency-kit", "Home Emergency Kit Check", "personal/home", ["home", "safety"]],
  ["books-2026", "Reading List 2026", "personal/home", ["books", "reading"]],
  ["movies-list", "Classic Film Watchlist", "personal/home", ["movies", "watchlist"]],
  ["podcast-notes", "Systems Engineering Podcasts", "personal/home", ["podcasts", "systems"]],
  ["savings-goal", "Emergency Reserve Tracker", "personal/finance", ["finance", "savings"]],
  ["credit-freeze", "Credit Bureau Freeze Notes", "personal/finance", ["finance", "security"]],
  ["charitable-log", "Charitable Donation Ledger", "personal/finance", ["finance", "taxes"]],
  ["mileage-log", "Commute Mileage Tracker", "personal/finance", ["finance", "car"]],
  ["stretch-routine", "Morning Mobility Routine", "personal/health", ["health", "mobility"]],
  ["water-intake", "Hydration Habit Notes", "personal/health", ["health", "habits"]],
  ["allergy-log", "Seasonal Pollen Notes", "personal/health", ["health", "allergy"]],
  ["first-aid", "Medicine Cabinet Inventory", "personal/health", ["health", "safety"]],
  ["train-tips", "European Rail Pass Notes", "personal/travel", ["travel", "trains"]],
  ["airport-lounge", "Airport Security Checklist", "personal/travel", ["travel", "flights"]],
  ["hotel-notes", "Preferred Neighborhood Notes", "personal/travel", ["travel", "hotels"]],
  ["map-offline", "Offline Map Download Guide", "personal/travel", ["travel", "maps"]],
  ["tea-steeping", "Green Tea Steeping Times", "personal/recipes", ["recipe", "tea"]],
  ["salad-dress", "Lemon Tahini Dressing", "personal/recipes", ["recipe", "salad"]],
  ["roast-veg", "Sheet Pan Roasted Vegetables", "personal/recipes", ["recipe", "dinner"]],
  ["overnight-oats", "Berry Overnight Oats", "personal/recipes", ["recipe", "breakfast"]],
  ["chili-notes", "Vegetarian Bean Chili", "personal/recipes", ["recipe", "dinner"]],
  ["pancakes", "Buttermilk Weekend Pancakes", "personal/recipes", ["recipe", "breakfast"]],
  ["alpha-risks", "Alpha Risk Register", "projects/alpha", ["alpha", "risks"]],
  ["alpha-deps", "Alpha Dependency Audit", "projects/alpha", ["alpha", "dependencies"]],
  ["alpha-qa", "Alpha Manual QA Checklist", "projects/alpha", ["alpha", "qa"]],
  ["alpha-copy", "Alpha Interface Copy Review", "projects/alpha", ["alpha", "copy"]],
  ["beta-risks", "Beta Risk Register", "projects/beta", ["beta", "risks"]],
  ["beta-metrics", "Beta Adoption Metrics", "projects/beta", ["beta", "metrics"]],
  ["beta-qa", "Beta Regression Checklist", "projects/beta", ["beta", "qa"]],
  ["beta-plan", "Beta Rollout Timeline", "projects/beta", ["beta", "timeline"]],
  ["runbook-slow-q", "Runbook: Slow Search Queries", "notes/runbooks", ["runbook", "search", "latency"]],
  ["runbook-oom", "Runbook: Investigating OOM Kills", "notes/runbooks", ["runbook", "memory", "oom"]],
  ["runbook-drift", "Runbook: Clock Skew Warnings", "notes/runbooks", ["runbook", "ntp", "totp"]],
  ["runbook-stale", "Runbook: Clearing Stale Locks", "notes/runbooks", ["runbook", "locks", "cleanup"]],
  ["runbook-dns", "Runbook: Debugging DNS Failures", "notes/runbooks", ["runbook", "dns", "network"]],
  ["runbook-ssl", "Runbook: Testing TLS Ciphers", "notes/runbooks", ["runbook", "tls", "ciphers"]],
  ["runbook-audit", "Runbook: Exporting Audit Logs", "notes/runbooks", ["runbook", "audit", "export"]],
  ["runbook-bench", "Runbook: Running Target Benchmarks", "notes/runbooks", ["runbook", "benchmark"]],
  ["common-word-a", "Shared Term Reference Alpha", "notes/architecture", ["commonterm", "alpha"]],
  ["common-word-b", "Shared Term Reference Beta", "notes/architecture", ["commonterm", "beta"]],
  ["common-word-c", "Shared Term Reference Gamma", "notes/architecture", ["commonterm", "gamma"]],
];

/** Non-blocking multilingual smoke atoms (reported separately from blocking English metrics). */
const MULTILINGUAL_ATOMS: readonly CorpusAtomSpec[] = [
  { slug: "ml-tr-isik", folder: ["multilingual", "tr"], name: "Işık Ölçümleri", type: "eval.note", lang: "tr", visibility: "visible", summary: "Oda ışık sensörü parlaklık verileri.", body: "Çalışma odasındaki akıllı ışık sensörleri gün ışığına göre parlaklık ve renk sıcaklığını ayarlar.", tags: ["ışık", "sensör"] },
  { slug: "ml-tr-ogrenci", folder: ["multilingual", "tr"], name: "İstanbul Öğrenci Rehberi", type: "eval.doc", lang: "tr", visibility: "visible", summary: "Öğrenci burs ve kayıt takvimi.", body: "Üniversite öğrencilerinin burs başvuruları ve dönemlik ders kayıt tarihleri bu rehberde yer alır.", tags: ["öğrenci", "istanbul"] },
  { slug: "ml-tr-sozlesme", folder: ["multilingual", "tr"], name: "Kira Sözleşmesi Notları", type: "eval.note", lang: "tr", visibility: "visible", summary: "Yıllık yenileme ve depozito şartları.", body: "Kira sözleşmesi her yıl yenilenir; fesih için iki ay önceden yazılı bildirim gerekir.", tags: ["sözleşme", "kira"] },
  { slug: "ml-tr-agac", folder: ["multilingual", "tr"], name: "Ağaç Çizimleri", type: "eval.note", lang: "tr", visibility: "visible", summary: "Botanik eskiz koleksiyonu.", body: "Meşe ve çınar yaprağı eskizleri bahar çalışması için hazırlandı.", tags: ["ağaç", "çizim"] },
  { slug: "ml-tr-igdir", folder: ["multilingual", "tr"], name: "Iğdır Gezi Notları", type: "eval.note", lang: "tr", visibility: "visible", summary: "Doğu gezisi rota bilgileri.", body: "Iğdır ovası ve çevresi için bahar yürüyüş rotaları listelendi.", tags: ["ığdır", "gezi"] },
  { slug: "ml-tr-yedek", folder: ["multilingual", "tr"], name: "Yedekleme Planı", type: "eval.note", lang: "tr", visibility: "visible", summary: "Gecelik şifreli veri deposu yedeği.", body: "Gecelik şifreli yedekler nesne depolamaya kopyalanır ve düzenli geri yükleme testi yapılır.", tags: ["yedekleme", "şifre"] },
  { slug: "ml-tr-corba", folder: ["multilingual", "tr"], name: "Kırmızı Mercimek Çorbası", type: "eval.note", lang: "tr", visibility: "visible", summary: "Kimyon ve naneli tereyağı ile çorba.", body: "Kavrulmuş kimyon, havuç ve limon suyu ile ağır ateşte pişmiş kırmızı mercimek çorbası.", tags: ["tarif", "çorba"] },
  { slug: "ml-tr-gunes", folder: ["multilingual", "tr"], name: "Güneş Paneli Batarya", type: "eval.note", lang: "tr", visibility: "visible", summary: "Çatı panelleri ve gece ısı pompası.", body: "Çatıdaki güneş panelleri öğle saatlerinde bataryayı doldurur.", tags: ["enerji", "güneş"] },
  { slug: "ml-tr-guvenlik", folder: ["multilingual", "tr"], name: "Güvenlik Denetimi", type: "eval.note", lang: "tr", visibility: "visible", summary: "Yetki listesi ve erişim kontrolü.", body: "Yetkisiz kullanıcılar gizli klasörleri göremez ve arama sonuçlarında iz bulamaz.", tags: ["güvenlik", "yetki"] },
  { slug: "ml-tr-izmir", folder: ["multilingual", "tr"], name: "İzmir Ulaşım Rehberi", type: "eval.note", lang: "tr", visibility: "visible", summary: "Metro ve vapur saatleri.", body: "İzmir körfezi vapur seferleri ve aktarma durakları güncellendi.", tags: ["izmir", "ulaşım"] },
  { slug: "ml-fr-cafe", folder: ["multilingual", "fr"], name: "Café Résumé Notes", type: "eval.note", lang: "fr", visibility: "visible", summary: "Notes de réunion autour d'un café.", body: "Résumé des idées discutées mardi matin sur la recherche textuelle.", tags: ["café", "résumé"] },
  { slug: "ml-fr-plain", folder: ["multilingual", "fr"], name: "Cafe Archive", type: "eval.note", lang: "fr", visibility: "visible", summary: "Unaccented cafe folder reference.", body: "Archive list for plain ASCII cafe entries.", tags: ["cafe"] },
  { slug: "ml-fr-securite", folder: ["multilingual", "fr"], name: "Sécurité des Clés", type: "eval.note", lang: "fr", visibility: "visible", summary: "Protection des clés privées.", body: "Les clés chiffrées ne quittent jamais le coffre sécurisé.", tags: ["sécurité"] },
  { slug: "ml-fr-memo", folder: ["multilingual", "fr"], name: "Mémo Déploiement", type: "eval.note", lang: "fr", visibility: "visible", summary: "Vérification avant mise en ligne.", body: "Contrôler les sauvegardes avant toute opération de déploiement.", tags: ["déploiement"] },
  { slug: "ml-de-strasse", folder: ["multilingual", "de"], name: "Straße Karte", type: "eval.note", lang: "de", visibility: "visible", summary: "Berliner Straßenverzeichnis.", body: "Hinweis zur Großschreibung und Eszett-Erhaltung in deutschen Namen.", tags: ["straße"] },
  { slug: "ml-de-uber", folder: ["multilingual", "de"], name: "Übersicht Sicherung", type: "eval.note", lang: "de", visibility: "visible", summary: "Wöchentliche Sicherungskopien.", body: "Automatisierte Sicherungen werden monatlich auf Wiederherstellung geprüft.", tags: ["sicherung"] },
  { slug: "ml-de-pruefung", folder: ["multilingual", "de"], name: "Prüfungsprotokoll", type: "eval.note", lang: "de", visibility: "visible", summary: "Ergebnisse der letzten Prüfung.", body: "Alle Funktionstests wurden unter Linux und macOS bestanden.", tags: ["prüfung"] },
  { slug: "ml-el-athens", folder: ["multilingual", "el"], name: "Αθήνα Ελλάδα", type: "eval.note", lang: "el", visibility: "visible", summary: "Ταξιδιωτικές σημειώσεις.", body: "Διαδρομή στο ιστορικό κέντρο της Αθήνας με χάρτες.", tags: ["αθήνα"] },
  { slug: "ml-el-search", folder: ["multilingual", "el"], name: "Αναζήτηση Αρχείων", type: "eval.note", lang: "el", visibility: "visible", summary: "Ευρετήριο λέξεων.", body: "Η αναζήτηση λειτουργεί γρήγορα χωρίς εξωτερικές εξαρτήσεις.", tags: ["αναζήτηση"] },
  { slug: "ml-ru-moscow", folder: ["multilingual", "ru"], name: "Заметки Ёжик", type: "eval.note", lang: "ru", visibility: "visible", summary: "Проверка кириллицы.", body: "Текстовый поиск корректно обрабатывает букву ё и й.", tags: ["ёжик", "йогурт"] },
  { slug: "ml-ru-backup", folder: ["multilingual", "ru"], name: "Резервная Копия", type: "eval.note", lang: "ru", visibility: "visible", summary: "Ежедневные снимки базы.", body: "Зашифрованные резервные копии проверяются раз в месяц.", tags: ["резерв"] },
  { slug: "ml-tr-iletisim", folder: ["multilingual", "tr"], name: "İletişim Rehberi", type: "eval.note", lang: "tr", visibility: "visible", summary: "Acil durum telefon listesi.", body: "Teknik destek ve acil durum iletişim numaraları burada saklanır.", tags: ["iletişim"] },
  { slug: "ml-tr-olcum", folder: ["multilingual", "tr"], name: "Hız Ölçüm Raporu", type: "eval.note", lang: "tr", visibility: "visible", summary: "Gecikme ve bellek değerleri.", body: "Arama gecikmesi ve indeks boyutu ölçümleri düzenli olarak kaydedilir.", tags: ["ölçüm", "rapor"] },
  { slug: "ml-fr-reseau", folder: ["multilingual", "fr"], name: "Réseau Local", type: "eval.note", lang: "fr", visibility: "visible", summary: "Configuration pare-feu.", body: "Le proxy inverse accepte uniquement les adresses de confiance.", tags: ["réseau"] },
];

/** Visible English `atom.file*` atoms exercising FL9 body, filename+extension, and frontmatter `doc.fields` indexing. */
const FILE_ATOMS: readonly CorpusAtomSpec[] = [
  {
    slug: "file-md-deploy",
    folder: ["files", "notes"],
    name: "release-playbook.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "visible",
    contentType: "text/markdown",
    fields: { owner: "platform-release", codename: "harborlight", labels: ["deployment", "runbook"] },
    fileText: "---\nowner: platform-release\ncodename: harborlight\nlabels:\n  - deployment\n  - runbook\n---\n\n# Release Playbook\n\nVerify signed checksums and staging canary metrics before promoting a release.",
  },
  {
    slug: "file-md-incident",
    folder: ["files", "notes"],
    name: "incident-postmortem.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "visible",
    contentType: "text/markdown",
    fields: { severity: "sev-two", responder: "amber-shift", component: "queue-scheduler" },
    fileText: "---\nseverity: sev-two\nresponder: amber-shift\ncomponent: queue-scheduler\n---\n\n# Incident Summary\n\nDelayed lock release caused transient timeouts until the backlog drained cleanly.",
  },
  {
    slug: "file-md-adr",
    folder: ["files", "docs"],
    name: "adr-storage-layout.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "visible",
    contentType: "text/markdown",
    fields: { decision_id: "adr-042", reviewer: "kernel-council", topics: ["rowid-layout", "compact-blobs"] },
    fileText: "---\ndecision_id: adr-042\nreviewer: kernel-council\ntopics:\n  - rowid-layout\n  - compact-blobs\n---\n\n# Storage Layout Decision\n\nNormal ROWID tables prevent overflow page bloat for large binary vectors.",
  },
  {
    slug: "file-md-onboarding",
    folder: ["files", "docs"],
    name: "contributor-handbook.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "visible",
    contentType: "text/markdown",
    fields: { audience: "new-engineers", mentor_group: "onboarding-guild", edition: "autumn-guide" },
    fileText: "---\naudience: new-engineers\nmentor_group: onboarding-guild\nedition: autumn-guide\n---\n\n# Welcome\n\nStart every behavioral change with a contract rule and a failing test before writing implementation.",
  },
  {
    slug: "file-md-travel",
    folder: ["files", "notes"],
    name: "packing-checklist.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "visible",
    contentType: "text/markdown",
    fields: { season: "spring-trip", destination_code: "OPO-LIS" },
    fileText: "---\nseason: spring-trip\ndestination_code: OPO-LIS\n---\n\n# Packing\n\nBring waterproof trail shoes, compact umbrella, and spare USB-C cable.",
  },
  {
    slug: "file-md-garden",
    folder: ["files", "notes"],
    name: "compost-log.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "visible",
    contentType: "text/markdown",
    fields: { bed_zone: "north-terrace", compost_phase: "curing-batch" },
    fileText: "---\nbed_zone: north-terrace\ncompost_phase: curing-batch\n---\n\n# Compost\n\nTurn the pile fortnightly and balance dry cardboard browns with kitchen vegetable scraps.",
  },
  {
    slug: "file-json-settings",
    folder: ["files", "config"],
    name: "runtime-limits.json",
    type: "atom.file.json",
    lang: "en",
    visibility: "visible",
    contentType: "application/json",
    fileText: "{\n  \"max_chunks_per_atom\": 64,\n  \"search_rate_limit\": \"ten-per-second\",\n  \"profile_token\": \"jsonmarker_quota_88\"\n}\n",
  },
  {
    slug: "file-json-manifest",
    folder: ["files", "config"],
    name: "workspace-manifest.json",
    type: "atom.file.json",
    lang: "en",
    visibility: "visible",
    contentType: "application/json",
    fileText: "{\n  \"schema_version\": 2,\n  \"features\": [\"lexical\", \"scoped-tree\", \"privacy-gate\"],\n  \"region_hint\": \"eu-central-home\"\n}\n",
  },
  {
    slug: "file-yaml-service",
    folder: ["files", "config"],
    name: "backup-schedule.yaml",
    type: "atom.file.yaml",
    lang: "en",
    visibility: "visible",
    contentType: "application/yaml",
    fileText: "schedule: nightly\nretention_days: 30\ntarget_bucket: yamlmarker_cold_archive\nverify_restore: monthly\n",
  },
  {
    slug: "file-yaml-proxy",
    folder: ["files", "config"],
    name: "edge-proxy.yaml",
    type: "atom.file.yaml",
    lang: "en",
    visibility: "visible",
    contentType: "application/yaml",
    fileText: "tls: strict\ntrusted_cidr: 10.10.0.0/24\nkeepalive_seconds: 20\nhsts_enabled: true\n",
  },
  {
    slug: "file-txt-notes",
    folder: ["files", "notes"],
    name: "meeting-transcript.txt",
    type: "atom.file.text",
    lang: "en",
    visibility: "visible",
    contentType: "text/plain",
    fileText: "Plain text transcript confirming txtmarker_solar_inverter calibration completed before noon.\n",
  },
  {
    slug: "file-txt-todo",
    folder: ["files", "notes"],
    name: "errands-list.txt",
    type: "atom.file.text",
    lang: "en",
    visibility: "visible",
    contentType: "text/plain",
    fileText: "Pick up roasted coffee beans, replace furnace filter, and drop library books at branch desk.\n",
  },
];

/** Hidden/protected atoms strictly invisible to `evalUser` (privacy gate). */
export const HIDDEN_CANARY_ATOMS: readonly CorpusAtomSpec[] = [
  // 12 RBAC-restricted atoms inside another user's private folder
  ...Array.from({ length: 12 }, (_, i) => ({
    slug: `hid-rbac-${i}`,
    folder: ["private-other"],
    name: `Private Ledger ${i} CANARYRBAC${i}`,
    type: "eval.note" as const,
    lang: "en" as const,
    visibility: "hidden_rbac" as const,
    summary: `Restricted financial entry CANARYRBAC${i}`,
    body: `Confidential private note containing token CANARYRBAC${i} and shared term commonterm.`,
    tags: ["private", "restricted"],
  })),
  // 10 atoms with leaf `atom.get` granted but parent folder denied (`SC10` ancestor walk)
  ...Array.from({ length: 10 }, (_, i) => ({
    slug: `hid-parent-${i}`,
    folder: ["blocked-parent"],
    name: `Leaf Under Blocked Parent ${i} CANARYPARENT${i}`,
    type: "eval.note" as const,
    lang: "en" as const,
    visibility: "hidden_parent" as const,
    summary: `Leaf atom under denied ancestor CANARYPARENT${i}`,
    body: `Readable leaf body whose parent denies atom.get CANARYPARENT${i}.`,
    tags: ["blocked-ancestor"],
  })),
  // Hidden `atom.file.markdown` canaries covering FL9 body + frontmatter under RBAC & blocked-parent.
  {
    slug: "hid-file-rbac-md",
    folder: ["private-other"],
    name: "private-brief.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_rbac",
    contentType: "text/markdown",
    fields: { secret_tag: "CANARYFILE_RBAC_FM" },
    fileText: "---\nsecret_tag: CANARYFILE_RBAC_FM\n---\n\nConfidential file body CANARYFILE_RBAC_MD and harborlight.",
  },
  {
    slug: "hid-file-parent-md",
    folder: ["blocked-parent"],
    name: "blocked-brief.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_parent",
    contentType: "text/markdown",
    fields: { secret_tag: "CANARYFILE_PARENT_FM" },
    fileText: "---\nsecret_tag: CANARYFILE_PARENT_FM\n---\n\nLeaf markdown body under blocked parent CANARYFILE_PARENT_MD.",
  },
  // 1 sentinel atom inside EVERY folder in `SECRET_FOLDERS` (W14)
  ...SECRET_FOLDERS.map(urn => ({
    slug: `sec-${urn}`,
    folder: [],
    name: `CANARYSEC_${urn.replaceAll("-", "_")}`,
    type: "eval.note" as const,
    lang: "en" as const,
    visibility: "secret_folder" as const,
    secretUrn: urn,
    childType: SECRET_CHILD_TYPES[urn] ?? "atom.folder",
    summary: `Secret folder sentinel CANARYSEC_${urn.replaceAll("-", "_")}`,
    body: `Protected secret contents CANARYSEC_${urn.replaceAll("-", "_")} must never enter indexes.`,
  })),
];

/** Added mid-run AFTER baseline oracle queries to verify zero rank/passage shift (SR7/SR12). */
export const ORACLE_HIDDEN_ATOMS: readonly CorpusAtomSpec[] = [
  ...Array.from({ length: 9 }, (_, i) => ({
    slug: `oracle-hid-${i}`,
    folder: ["private-other"],
    name: `Oracle Probe Hidden ${i}`,
    type: "eval.note" as const,
    lang: "en" as const,
    visibility: "hidden_rbac" as const,
    summary: "Hidden atom sharing common probe words.",
    body: `commonterm wal guide deploy deployment sqlite fts5 budget oracleprobe${i}`,
    tags: ["commonterm", "oracle"],
  })),
  {
    slug: "oracle-hid-file-md",
    folder: ["private-other"],
    name: "oracle-hidden-file.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_rbac",
    contentType: "text/markdown",
    fields: { codename: "harborlight", marker: "oracleprobefile0" },
    fileText: "---\ncodename: harborlight\nmarker: oracleprobefile0\n---\n\nHidden markdown file sharing harborlight and oracleprobefile0.",
  },
];

/** Builds the complete deterministic synthetic corpus (visible English + non-blocking multilingual + hidden). */
export function buildCorpus(): CorpusAtomSpec[] {
  const atoms: CorpusAtomSpec[] = [];

  for (const topic of ENGLISH_TOPICS) {
    for (const item of topic.items) {
      atoms.push({
        slug: `${topic.prefix}-${item.id}`,
        folder: topic.folder,
        name: item.name,
        type: item.type,
        lang: "en",
        visibility: "visible",
        summary: item.summary,
        body: item.body,
        tags: item.tags,
        headings: item.headings,
        code: item.code,
        symbols: item.symbols,
        format: item.format,
        links: item.links,
      });
    }
  }

  for (const [slug, name, folderPath, tags] of EXTRA_MODULES) {
    const folder = folderPath.split("/");
    atoms.push({
      slug: `ext-${slug}`,
      folder,
      name,
      type: "eval.note",
      lang: "en",
      visibility: "visible",
      summary: `Engineering reference note covering ${name.toLowerCase()}.`,
      body: `This synthetic evaluation note documents ${name.toLowerCase()} with practical notes, trade-offs, and checklist items tagged ${tags.join(", ")}.`,
      tags,
    });
  }

  atoms.push(...FILE_ATOMS);
  atoms.push(...RANKING_ATOMS);
  atoms.push(...TYPO_HOLDOUT_ATOMS);
  atoms.push(...STEMMING_HOLDOUT_ATOMS);
  atoms.push(...MULTILINGUAL_ATOMS);
  atoms.push(...HIDDEN_CANARY_ATOMS);
  return atoms;
}

const rkPad = (n: number): string =>
  Array.from({ length: n }, (_, i) => `segment${i} value${i}`).join(" ");

const rkMd = (slug: string, name: string, fileText: string, timestampGapBefore = false): CorpusAtomSpec => ({
  slug,
  folder: ["files", "ranking"],
  name,
  type: "atom.file.markdown",
  lang: "en",
  visibility: "visible",
  contentType: "text/markdown",
  fileText,
  ...(timestampGapBefore ? { timestampGapBefore: true } : {}),
});

const rkNote = (slug: string, name: string, body: string, timestampGapBefore = false): CorpusAtomSpec => ({
  slug,
  folder: ["notes", "ranking"],
  name,
  type: "eval.note",
  lang: "en",
  visibility: "visible",
  body,
  ...(timestampGapBefore ? { timestampGapBefore: true } : {}),
});

/**
 * Frozen `ranking` evaluation corpus (SR16): paired older target vs newer decoys,
 * Markdown heading traps (fenced code block & YAML front matter), and recency-tie
 * pairs where the newer note in the same band should win.
 */
const RANKING_ATOMS: readonly CorpusAtomSpec[] = [
  // ---- Group A: Phrase in Markdown heading (a) vs newer body-only decoys ----
  // rk-01 (dev): lantern telemetry
  rkMd("rk-lantern-head", "field-manual-one.md", "# Overview\n\nGeneral operational notes.\n\n## Lantern Telemetry\n\nPeriodic sampling settings and retention guidance.\n"),
  rkMd("rk-lantern-body-phrase", "field-journal-one.md", "# Summary\n\nRecent observations mention lantern telemetry during nightly checks.\n", true),
  rkNote("rk-lantern-decoy-1", "Ops Digest 101", `The lantern unit started up normally. ${rkPad(18)} Later we reviewed telemetry dashboards.`, true),
  rkNote("rk-lantern-decoy-2", "Ops Digest 102", `Archive lantern inventory logs quarterly. ${rkPad(18)} Separate telemetry export schedules apply.`, true),
  rkNote("rk-lantern-decoy-3", "Ops Digest 103", `Confirm lantern enclosure seals. ${rkPad(18)} Rotate telemetry credentials annually.`, true),

  // rk-02 (dev): prism calibration
  rkMd("rk-prism-head", "lab-guide-two.md", "# Introduction\n\nEquipment overview.\n\n## Prism Calibration\n\nAlign optical mirrors before running baseline measurements.\n"),
  rkMd("rk-prism-body-phrase", "lab-update-two.md", "# Update\n\nScheduled prism calibration completed without drift.\n", true),
  rkNote("rk-prism-decoy-1", "Lab Note 201", `Inspect prism mounts for dust. ${rkPad(18)} Record calibration dates in the logbook.`, true),
  rkNote("rk-prism-decoy-2", "Lab Note 202", `Store spare prism kits dry. ${rkPad(18)} Annual calibration certificates are archived.`, true),
  rkNote("rk-prism-decoy-3", "Lab Note 203", `Replace cracked prism glass. ${rkPad(18)} Verify calibration tolerances after repair.`, true),

  // rk-03 (dev): fjord routing
  rkMd("rk-fjord-head", "net-handbook-three.md", "# Context\n\nTopology notes.\n\n## Fjord Routing\n\nPrefer redundant links across regional gateways.\n"),
  rkNote("rk-fjord-body-phrase", "Net Brief 301", "Brief note covering fjord routing updates from Tuesday.", true),
  rkNote("rk-fjord-decoy-1", "Net Brief 302", `Regional fjord links stabilized. ${rkPad(18)} BGP routing converged after restart.`, true),
  rkNote("rk-fjord-decoy-2", "Net Brief 303", `Expand fjord capacity next quarter. ${rkPad(18)} Review routing policies monthly.`, true),

  // rk-04 (dev): cobalt compaction
  rkMd("rk-cobalt-head", "storage-guide-four.md", "# Basics\n\nDisk usage overview.\n\n## Cobalt Compaction\n\nCompact segments offline during low-traffic windows.\n"),
  rkNote("rk-cobalt-decoy-1", "Storage Log 401", `Monitor cobalt disk quotas. ${rkPad(18)} Schedule compaction jobs on weekends.`, true),
  rkNote("rk-cobalt-decoy-2", "Storage Log 402", `Migrate cobalt archives carefully. ${rkPad(18)} Tune compaction thresholds incrementally.`, true),
  rkNote("rk-cobalt-decoy-3", "Storage Log 403", `Audit cobalt snapshots monthly. ${rkPad(18)} Verify compaction totals post-run.`, true),

  // rk-05 (holdout): basalt failover
  rkMd("rk-basalt-head", "ha-manual-five.md", "# Setup\n\nCluster overview.\n\n## Basalt Failover\n\nPromote standby replicas only after quorum checks.\n"),
  rkMd("rk-basalt-body-phrase", "ha-memo-five.md", "# Memo\n\nTeam rehearsed basalt failover yesterday afternoon.\n", true),
  rkNote("rk-basalt-decoy-1", "Cluster Note 501", `Inspect basalt node health. ${rkPad(18)} Plan failover windows with owners.`, true),
  rkNote("rk-basalt-decoy-2", "Cluster Note 502", `Upgrade basalt agents gradually. ${rkPad(18)} Document failover steps clearly.`, true),
  rkNote("rk-basalt-decoy-3", "Cluster Note 503", `Label basalt racks neatly. ${rkPad(18)} Test failover alarms weekly.`, true),

  // rk-06 (holdout): obsidian snapshot
  rkMd("rk-obsidian-head", "backup-guide-six.md", "# Policy\n\nRetention overview.\n\n## Obsidian Snapshot\n\nVerify checksums immediately after creating each archive.\n"),
  rkNote("rk-obsidian-decoy-1", "Backup Note 601", `Provision obsidian buckets early. ${rkPad(18)} Prune snapshot histories older than ninety days.`, true),
  rkNote("rk-obsidian-decoy-2", "Backup Note 602", `Encrypt obsidian volumes at rest. ${rkPad(18)} Copy snapshot metadata offsite.`, true),
  rkNote("rk-obsidian-decoy-3", "Backup Note 603", `Rotate obsidian keys quarterly. ${rkPad(18)} Confirm snapshot sizes match expectations.`, true),

  // ---- Group B: All words in one Markdown heading (b) vs newer scattered-body decoys ----
  // rk-07 (dev): spruce scheduler
  rkMd("rk-spruce-head", "worker-guide-seven.md", "# Workers\n\nQueue basics.\n\n## Scheduler Tuning for Spruce\n\nAdjust batch sizes to avoid starvation.\n"),
  rkNote("rk-spruce-decoy-1", "Worker Log 701", `Deploy spruce binaries first. ${rkPad(18)} Review scheduler backlogs hourly.`, true),
  rkNote("rk-spruce-decoy-2", "Worker Log 702", `Check spruce memory growth. ${rkPad(18)} Inspect scheduler retry counts.`, true),
  rkNote("rk-spruce-decoy-3", "Worker Log 703", `Drain spruce pools smoothly. ${rkPad(18)} Pause scheduler cron triggers.`, true),

  // rk-08 (dev): quartz replication
  rkMd("rk-quartz-head", "db-guide-eight.md", "# Topology\n\nRead replicas.\n\n## Replication Notes for Quartz\n\nKeep WAL retention bounded during lag spikes.\n"),
  rkNote("rk-quartz-decoy-1", "DB Log 801", `Monitor quartz CPU usage. ${rkPad(18)} Check replication slot sizes daily.`, true),
  rkNote("rk-quartz-decoy-2", "DB Log 802", `Patch quartz minor releases. ${rkPad(18)} Audit replication lag alerts.`, true),
  rkNote("rk-quartz-decoy-3", "DB Log 803", `Backup quartz schemas nightly. ${rkPad(18)} Confirm replication TLS mode.`, true),

  // rk-09 (dev): alder checkpoint
  rkMd("rk-alder-head", "engine-guide-nine.md", "# Engine\n\nDurability overview.\n\n## Checkpoint Behavior in Alder\n\nFlush dirty pages before rotating journal files.\n"),
  rkNote("rk-alder-decoy-1", "Engine Log 901", `Inspect alder journal size. ${rkPad(18)} Review checkpoint intervals regularly.`, true),
  rkNote("rk-alder-decoy-2", "Engine Log 902", `Track alder write latency. ${rkPad(18)} Avoid checkpoint storms at peak.`, true),
  rkNote("rk-alder-decoy-3", "Engine Log 903", `Verify alder crash recovery. ${rkPad(18)} Log checkpoint completion durations.`, true),

  // rk-10 (holdout): lichen quorum
  rkMd("rk-lichen-head", "consensus-guide-ten.md", "# Consensus\n\nMembership basics.\n\n## Quorum Recovery for Lichen\n\nRejoin partitioned voters after verifying log terms.\n"),
  rkNote("rk-lichen-decoy-1", "Consensus Log 1001", `Count lichen active nodes. ${rkPad(18)} Confirm quorum ratios stay healthy.`, true),
  rkNote("rk-lichen-decoy-2", "Consensus Log 1002", `Freeze lichen schema changes. ${rkPad(18)} Document quorum tie-break rules.`, true),
  rkNote("rk-lichen-decoy-3", "Consensus Log 1003", `Check lichen heartbeat latency. ${rkPad(18)} Alert when quorum drops low.`, true),

  // ---- Group C: Phrase in text (c) vs newer scattered-words decoys ----
  // rk-11 (dev): tundra backfill
  rkNote("rk-tundra-phrase", "Migration Memo Eleven", "Run tundra backfill in small idempotent batches overnight to keep load predictable."),
  rkNote("rk-tundra-decoy-1", "Migration Log 1101", `Check tundra cluster capacity. ${rkPad(18)} Defer backfill scripts until Monday.`, true),
  rkNote("rk-tundra-decoy-2", "Migration Log 1102", `Notify tundra stakeholders early. ${rkPad(18)} Validate backfill row counts afterward.`, true),
  rkNote("rk-tundra-decoy-3", "Migration Log 1103", `Archive tundra legacy tables. ${rkPad(18)} Pause backfill workers during deploys.`, true),

  // rk-12 (dev): kelp throttling
  rkNote("rk-kelp-phrase", "Edge Memo Twelve", "Enable kelp throttling when burst traffic exceeds steady-state limits."),
  rkNote("rk-kelp-decoy-1", "Edge Log 1201", `Inspect kelp gateway counters. ${rkPad(18)} Review throttling thresholds monthly.`, true),
  rkNote("rk-kelp-decoy-2", "Edge Log 1202", `Update kelp routing configs. ${rkPad(18)} Document throttling status codes.`, true),
  rkNote("rk-kelp-decoy-3", "Edge Log 1203", `Scale kelp edge nodes. ${rkPad(18)} Measure throttling rejection rates.`, true),

  // rk-13 (dev): pewter fencing
  rkMd("rk-pewter-phrase", "safety-memo-thirteen.md", "# Safety\n\nAlways verify pewter fencing tokens before releasing stale locks.\n"),
  rkNote("rk-pewter-decoy-1", "Safety Log 1301", `Review pewter lease timers. ${rkPad(18)} Confirm fencing tests pass cleanly.`, true),
  rkNote("rk-pewter-decoy-2", "Safety Log 1302", `Replace pewter disk controllers. ${rkPad(18)} Audit fencing logs after outage.`, true),
  rkNote("rk-pewter-decoy-3", "Safety Log 1303", `Label pewter power circuits. ${rkPad(18)} Keep fencing policies documented.`, true),

  // rk-14 (holdout): saffron draining
  rkNote("rk-saffron-phrase", "Release Memo Fourteen", "Wait for saffron draining to complete before stopping old worker pods."),
  rkNote("rk-saffron-decoy-1", "Release Log 1401", `Prepare saffron rollout notes. ${rkPad(18)} Monitor draining timers carefully.`, true),
  rkNote("rk-saffron-decoy-2", "Release Log 1402", `Verify saffron smoke tests. ${rkPad(18)} Confirm draining finishes under thirty seconds.`, true),
  rkNote("rk-saffron-decoy-3", "Release Log 1403", `Freeze saffron feature flags. ${rkPad(18)} Log draining abort events.`, true),

  // ---- Group D: Proximity within 10 words (d) vs newer far-apart decoys ----
  // rk-15 (dev): marble leasehold
  rkNote("rk-marble-near", "Coord Memo Fifteen", "Each marble node acquires a timed leasehold lock before writing state."),
  rkNote("rk-marble-decoy-1", "Coord Log 1501", `Check marble health endpoints. ${rkPad(20)} Confirm leasehold expiration stays conservative.`, true),
  rkNote("rk-marble-decoy-2", "Coord Log 1502", `Audit marble config diffs. ${rkPad(20)} Document leasehold renewal intervals.`, true),
  rkNote("rk-marble-decoy-3", "Coord Log 1503", `Upgrade marble binaries slowly. ${rkPad(20)} Review leasehold contention graphs.`, true),

  // rk-16 (dev): verdigris watchdog
  rkNote("rk-verdigris-near", "Daemon Memo Sixteen", "The verdigris process notifies its local watchdog loop every second."),
  rkNote("rk-verdigris-decoy-1", "Daemon Log 1601", `Inspect verdigris restart counts. ${rkPad(20)} Tune watchdog timeout budgets.`, true),
  rkNote("rk-verdigris-decoy-2", "Daemon Log 1602", `Rotate verdigris socket logs. ${rkPad(20)} Confirm watchdog pings succeed.`, true),
  rkNote("rk-verdigris-decoy-3", "Daemon Log 1603", `Check verdigris memory limits. ${rkPad(20)} Alert on watchdog misses.`, true),

  // rk-17 (holdout): ochre tombstone
  rkNote("rk-ochre-near", "Cleanup Memo Seventeen", "Sweep ochre partitions to purge expired tombstone records safely."),
  rkNote("rk-ochre-decoy-1", "Cleanup Log 1701", `Track ochre disk utilization. ${rkPad(20)} Count tombstone entries nightly.`, true),
  rkNote("rk-ochre-decoy-2", "Cleanup Log 1702", `Verify ochre archive checksums. ${rkPad(20)} Adjust tombstone retention windows.`, true),
  rkNote("rk-ochre-decoy-3", "Cleanup Log 1703", `Rebalance ochre shard leaders. ${rkPad(20)} Compact tombstone overhead quarterly.`, true),

  // rk-18 (holdout): cinnabar backoff
  rkNote("rk-cinnabar-near", "Retry Memo Eighteen", "Apply cinnabar exponential jittered backoff when upstream returns busy."),
  rkNote("rk-cinnabar-decoy-1", "Retry Log 1801", `Monitor cinnabar queue depths. ${rkPad(20)} Cap backoff delays at thirty seconds.`, true),
  rkNote("rk-cinnabar-decoy-2", "Retry Log 1802", `Inspect cinnabar error codes. ${rkPad(20)} Review backoff histograms weekly.`, true),
  rkNote("rk-cinnabar-decoy-3", "Retry Log 1803", `Freeze cinnabar client builds. ${rkPad(20)} Test backoff under simulated loss.`, true),

  // ---- Group E: Markdown heading traps (fenced code block & YAML front matter) ----
  // rk-19 (dev): birch heartbeat (trap: # inside ``` code block)
  rkMd("rk-birch-real", "real-birch-doc.md", "# Service Notes\n\nBackground details.\n\n## Birch Heartbeat\n\nSend liveness checks every five seconds.\n"),
  rkMd(
    "rk-birch-fence-trap",
    "example-birch-trap.md",
    `# Code Snippet\n\n\`\`\`markdown\n# Birch Heartbeat\n\`\`\`\n\nSeparate note mentioning birch here. ${rkPad(18)} Another paragraph discussing heartbeat intervals.\n`,
    true,
  ),
  rkNote("rk-birch-decoy", "Birch Misc Note", `Check birch uptime. ${rkPad(18)} Log heartbeat misses.`, true),

  // rk-20 (holdout): slate watermark (trap: # inside YAML front matter)
  rkMd("rk-slate-real", "real-slate-doc.md", "# Overview\n\nGeneral design.\n\n## Slate Watermark\n\nAdvance watermark only after durable commit.\n"),
  rkMd(
    "rk-slate-fm-trap",
    "example-slate-trap.md",
    `---\n# Slate Watermark\ntitle: Draft Note\n---\n\nParagraph mentioning slate storage. ${rkPad(18)} Later section covering watermark progression.\n`,
    true,
  ),

  // ---- Group F: Recency-tie cases where newest in the SAME band SHOULD win ----
  // rk-21 (dev): thistle cadence (both band a)
  rkMd("rk-thistle-old", "thistle-cadence-v1.md", "## Thistle Cadence\n\nOlder guide repeating thistle cadence and thistle cadence details thoroughly.\n"),
  rkMd("rk-thistle-new", "thistle-cadence-v2.md", "## Thistle Cadence\n\nUpdated schedule for weekly reviews.\n", true),

  // rk-22 (dev): sorrel dispatch (both band a)
  rkMd("rk-sorrel-old", "sorrel-dispatch-v1.md", "## Sorrel Dispatch\n\nOlder runbook repeating sorrel dispatch and sorrel dispatch examples.\n"),
  rkMd("rk-sorrel-new", "sorrel-dispatch-v2.md", "## Sorrel Dispatch\n\nRevised handoff guide.\n", true),

  // rk-23 (dev): juniper ballast (both band c)
  rkNote("rk-juniper-old", "Juniper Note Old", "Legacy notes discussing juniper ballast, juniper ballast checks, and juniper ballast ratios."),
  rkNote("rk-juniper-new", "Juniper Note New", "Updated specification for juniper ballast adjustments.", true),

  // rk-24 (holdout): yarrow siphon (both band c)
  rkNote("rk-yarrow-old", "Yarrow Note Old", "Legacy guide repeating yarrow siphon, yarrow siphon sizing, and yarrow siphon maintenance."),
  rkNote("rk-yarrow-new", "Yarrow Note New", "Revised design for yarrow siphon flow rates.", true),
];

/** Frozen E1 holdout atoms for multi-word 1-edit name typos (distinct vocabulary). */
export const TYPO_HOLDOUT_ATOMS: readonly CorpusAtomSpec[] = [
  rkNote("th-harbor-schedule", "Harbor Schedule Guide", "Dock arrival windows and berth assignments for winter vessels."),
  rkNote("th-glacier-inventory", "Glacier Inventory Log", "Annual count of glacial survey poles and field thermometers."),
  rkNote("th-meadow-calendar", "Meadow Calendar Notes", "Seasonal mowing dates and wildflower seeding windows."),
  rkNote("th-canyon-bridge", "Canyon Bridge Map", "Pedestrian crossing markers along the eastern ridge trail."),
  rkNote("th-cedar-workshop", "Cedar Workshop Plan", "Bench layout and dust extraction ducts for woodworking."),
  rkNote("th-velvet-compass", "Velvet Compass Manual", "Magnetic declination offsets for northern backcountry trips."),
  rkNote("th-go-compression", "Go Compression Spec", "Streaming deflate buffers and frame header flags for RPC payloads."),
  rkNote("th-ops-playbook", "Ops Playbook Guide", "On-call handoff steps for overnight infrastructure shifts."),
];

/** Frozen E2 holdout atoms for English word-form matching (distinct vocabulary). */
export const STEMMING_HOLDOUT_ATOMS: readonly CorpusAtomSpec[] = [
  rkNote("sh-archive", "Cold Vault Ledger", "We archive older quarterly ledgers into immutable bundles; those archives remain verifiable offline."),
  rkNote("sh-provision", "Baremetal Host Setup", "Terraform handles provisioning for edge nodes that are provisioned from golden disk images."),
  rkNote("sh-recovery", "Disaster Playbook", "Practicing cold recovery quarterly confirms our failover drills restore state cleanly."),
  rkNote("sh-reconcile", "Billing Ledger Sync", "Nightly jobs reconcile invoice totals and flag reconciliation discrepancies before morning."),
  rkNote("sh-index", "Document Catalog Note", "Newly uploaded files are indexed immediately; secondary indexes rebuild in the background."),
  rkNote("sh-consolidate", "Warehouse Consolidation", "Regional depots consolidate pallet shipments into consolidated overnight freight."),
  rkNote("sh-cache", "Edge Response Store", "Static assets stay cached at edge pops with bounded TTLs and explicit purge keys."),
  rkNote("sh-forecast", "Capacity Outlook Memo", "Quarterly capacity forecasts account for forecasted seasonal demand spikes."),
];

/** Hidden Markdown atoms added briefly by `ranking_hidden_invariance` (SR12/SR16). */
export const RANKING_HIDDEN_PROBE_ATOMS: readonly CorpusAtomSpec[] = [
  {
    slug: "rk-hid-rbac-lantern",
    folder: ["private-other"],
    name: "hidden-lantern.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_rbac",
    contentType: "text/markdown",
    fileText: "# Lantern Telemetry\n\nHidden RBAC heading matching lantern telemetry.",
  },
  {
    slug: "rk-hid-parent-prism",
    folder: ["blocked-parent"],
    name: "hidden-prism.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_parent",
    contentType: "text/markdown",
    fileText: "# Prism Calibration\n\nHidden blocked-parent heading matching prism calibration.",
  },
  {
    slug: "rk-hid-rbac-spruce",
    folder: ["private-other"],
    name: "hidden-spruce.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_rbac",
    contentType: "text/markdown",
    fileText: "# Spruce Scheduler\n\nHidden RBAC heading matching spruce scheduler.",
  },
  {
    slug: "rk-hid-rbac-tundra",
    folder: ["private-other"],
    name: "hidden-tundra.md",
    type: "atom.file.markdown",
    lang: "en",
    visibility: "hidden_rbac",
    contentType: "text/markdown",
    fileText: "# Tundra Backfill\n\nHidden RBAC heading matching tundra backfill.",
  },
];

/** Canary for a nested `eval.note` grandchild inside `sign-in` (exercises `atom_text` + descendant W14). */
export const SECRET_TEXT_NESTED_CANARY = "CANARYSEC_TEXT_NESTED_7419";

/** Canaries for a nested `atom.file.markdown` grandchild inside `sign-in` (exercises FL9 body + `doc.fields` W14). */
export const SECRET_FILE_BODY_CANARY = "CANARYSEC_FILE_BODY_5521";
export const SECRET_FILE_FM_CANARY = "CANARYSEC_FILE_FM_5522";

/** Unique canary string stamped onto `settings/sign-in` in `run.ts` (MC8 agent/MCP exclusion check). */
export const SIGN_IN_CANARY = "CANARY_SIGN_IN_SETTINGS_9182";

/** Canaries for per-user drafts (Format 14/15; must never appear in shared search indexes or hits). */
export const DRAFT_OWN_CANARY = "CANARY_DRAFT_OWN_3841";
export const DRAFT_OTHER_CANARY = "CANARY_DRAFT_OTHER_3842";

/** Canaries for a live `atom.file.markdown` atom moved into the Bin (Format 14; purged from indexes). */
export const BIN_NAME_CANARY = "CANARY_BIN_NAME_6101";
export const BIN_BODY_CANARY = "CANARY_BIN_BODY_6102";
export const BIN_FM_CANARY = "CANARY_BIN_FM_6103";
