# Local Multi-Replica Cluster Rehearsal Fixture

> **Strictly a local test rehearsal fixture — not a supported deployment.**

This directory holds a self-contained local 3-replica rehearsal used by `bun run test:cluster` to exercise Atom's multi-replica cloud contract (`CL5`, `CL8`–`CL16`) on a developer machine without any external infrastructure or cloud resources:

- **3 Atom server replicas** sharing an ephemeral PostgreSQL 17 database (`postgres:17@sha256:...` started by `scripts/test-cluster.ts`), a shared archive directory with distinct per-replica `AVIOOS_CACHE` folders, and a shared installation key file (`0600`).
- **1 isolated `avioos runner` instance** with a stripped environment (zero database, installation-key, or storage credentials) connected over a mutually-authenticated WebSocket channel with a distinct `AVIOOS_RUNNER_SECRET_FILE`.
- **1 lightweight local reverse-proxy front** (`front.ts`) round-robining HTTP requests across ready replicas while injecting `X-Forwarded-For` / `X-Forwarded-Proto` headers to exercise `AVIOOS_FRONT` CIDR trust and `A39`/`A41`/`A43` fail-closed boundaries.

## Running locally

```bash
bun run test:cluster
```

Or run only the rehearsal against an existing test PostgreSQL instance:

```bash
AVIOOS_TEST_CLUSTER=1 AVIOOS_TEST_POSTGRES="postgres://..." bun test scripts/cluster/rehearsal.test.ts
```

When `AVIOOS_TEST_CLUSTER=1` or `AVIOOS_TEST_POSTGRES` is unset, `rehearsal.test.ts` skips visibly (`describe.skipIf`) and never runs in default `bun test` or GitHub Actions workflows.
