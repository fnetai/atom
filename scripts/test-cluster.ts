#!/usr/bin/env bun
// Local PostgreSQL & multi-replica cluster test runner (`bun run test:cluster`).
// Starts an ephemeral official PostgreSQL 17 container (pinned by major + digest) on a free
// loopback port, runs `src/kernel/postgres.test.ts`, `src/server/bin-copy.test.ts`,
// `src/server/cluster.test.ts`, and `scripts/cluster/rehearsal.test.ts` with `AVIOOS_TEST_POSTGRES`
// and `AVIOOS_TEST_CLUSTER=1`,
// and removes the container on exit.

import { randomBytes } from "node:crypto";
import { createServer } from "node:net";

/** Official PostgreSQL 17 image pinned by major version (>= 16) and immutable digest. */
export const POSTGRES_IMAGE =
  "postgres:17@sha256:1b1eb5b6a5814539681da4115da7c68dba070af277f94e0a771b05d3b2ff4b3a";

export const DOCKER_TEST_LABEL = "com.avioos.test=1";

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => reject(new Error("could not allocate loopback port")));
        return;
      }
      const port = addr.port;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

async function runChecked(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/**
 * Runs each test file in a process of its own, one after the other, and answers the first exit
 * code that is not 0. In Bun 1.5.0 a query of `Bun.SQL` in the second file of one process is
 * never answered when the files have modules of their own (`--isolate=modules`).
 */
async function runEach(targets: string[], env: NodeJS.ProcessEnv, started: (proc: ReturnType<typeof Bun.spawn>) => void): Promise<number> {
  const failed: string[] = [];
  let code = 0;
  for (const target of targets) {
    const proc = Bun.spawn(["bun", "run", "test", target], { stdout: "inherit", stderr: "inherit", env });
    started(proc);
    const exited = await proc.exited;
    if (exited === 0) continue;
    failed.push(target);
    code ||= exited;
  }
  if (failed.length > 0) console.error(`Failed: ${failed.join(", ")}`);
  return code;
}

async function main(): Promise<void> {
  const extraArgs = process.argv.slice(2);
  const testTargets =
    extraArgs.length > 0
      ? extraArgs
      : ["src/kernel/postgres.test.ts", "src/server/bin-copy.test.ts", "src/server/opened.test.ts", "src/server/part6a-server.test.ts", "src/server/part6b-home.test.ts", "src/server/cluster.test.ts", "scripts/cluster/rehearsal.test.ts"];

  // Allow reusing an explicitly provided PostgreSQL URL if the caller already has one running.
  if (process.env.AVIOOS_TEST_POSTGRES && process.env.AVIOOS_TEST_POSTGRES.trim() !== "") {
    process.exit(await runEach(testTargets, { ...process.env, AVIOOS_TEST_CLUSTER: "1" }, () => {}));
  }

  const dockerCheck = await runChecked(["docker", "info", "--format", "{{.ServerVersion}}"]);
  if (dockerCheck.code !== 0) {
    console.error("Docker daemon is not reachable. Start Docker/Colima before running `bun run test:cluster`.");
    if (dockerCheck.stderr.trim()) console.error(dockerCheck.stderr.trim());
    process.exit(1);
  }

  const port = await findFreePort();
  const suffix = randomBytes(6).toString("hex");
  const containerName = `avioos-test-pg-${suffix}`;
  const password = randomBytes(16).toString("hex");
  const pgUrl = `postgres://atom:${password}@127.0.0.1:${port}/atom`;

  let needsCleanup = false;
  let cleanupPromise: Promise<void> | null = null;
  let activeTestProc: ReturnType<typeof Bun.spawn> | null = null;

  const cleanup = (): Promise<void> => {
    if (!needsCleanup) return Promise.resolve();
    if (cleanupPromise === null) {
      cleanupPromise = (async () => {
        if (activeTestProc !== null) {
          try {
            activeTestProc.kill();
          } catch {
            // Process may already have exited.
          }
          activeTestProc = null;
        }
        await runChecked(["docker", "rm", "-fv", containerName]).catch(() => {});
        needsCleanup = false;
      })();
    }
    return cleanupPromise;
  };

  let signalHandled = false;
  const onSignal = (code: number) => {
    if (signalHandled) return;
    signalHandled = true;
    void cleanup().finally(() => process.exit(code));
  };
  process.on("SIGINT", () => onSignal(130));
  process.on("SIGTERM", () => onSignal(143));

  let exitCode = 1;
  try {
    console.log(`Starting ${POSTGRES_IMAGE} (${containerName}) on 127.0.0.1:${port}...`);
    // Mark cleanup eligible before `docker run` so signals during container creation never leak.
    needsCleanup = true;
    const launch = await runChecked([
      "docker",
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "--label",
      DOCKER_TEST_LABEL,
      "--tmpfs",
      "/var/lib/postgresql/data",
      "-p",
      `127.0.0.1:${port}:5432`,
      "-e",
      "POSTGRES_USER=atom",
      "-e",
      `POSTGRES_PASSWORD=${password}`,
      "-e",
      "POSTGRES_DB=atom",
      POSTGRES_IMAGE,
      "-c",
      "max_connections=200",
      "-c",
      "shared_buffers=256MB",
      "-c",
      "wal_buffers=16MB",
      "-c",
      "checkpoint_timeout=15min",
      "-c",
      "max_wal_size=2GB",
    ]);
    if (launch.code !== 0) {
      console.error(`Failed to start PostgreSQL container: ${launch.stderr.trim()}`);
      exitCode = 1;
    } else {
      const deadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < deadline) {
        const probe = await runChecked(["docker", "exec", containerName, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "atom", "-d", "atom"]);
        if (probe.code === 0) {
          ready = true;
          break;
        }
        await Bun.sleep(250);
      }
      if (!ready) {
        const logs = await runChecked(["docker", "logs", containerName]);
        console.error("PostgreSQL did not become ready within 30 seconds.");
        if (logs.stderr.trim()) console.error(logs.stderr.trim());
        exitCode = 1;
      } else {
        const env = { ...process.env, AVIOOS_TEST_POSTGRES: pgUrl, AVIOOS_TEST_CLUSTER: "1" };
        exitCode = await runEach(testTargets, env, proc => (activeTestProc = proc));
        activeTestProc = null;
      }
    }
  } finally {
    await cleanup();
  }
  const leftoverContainers = await runChecked([
    "docker",
    "ps",
    "-a",
    "--filter",
    `name=^/${containerName}$`,
    "--format",
    "{{.ID}} {{.Names}}",
  ]);
  const leftoverVolumes = await runChecked([
    "docker",
    "volume",
    "ls",
    "--filter",
    `label=${DOCKER_TEST_LABEL}`,
    "--format",
    "{{.Name}}",
  ]);
  if (leftoverContainers.code !== 0 || leftoverVolumes.code !== 0) {
    console.error(
      `Docker hygiene query failed (ps=${leftoverContainers.code}, volume=${leftoverVolumes.code}): ${leftoverContainers.stderr.trim()} ${leftoverVolumes.stderr.trim()}`.trim(),
    );
    process.exit(1);
  }
  const lingering = leftoverContainers.stdout
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);
  const lingeringVols = leftoverVolumes.stdout
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);
  if (lingering.length > 0 || lingeringVols.length > 0) {
    console.error(
      `Docker hygiene failure: lingering test artifacts (${[...lingering, ...lingeringVols].join(", ")})`,
    );
    process.exit(1);
  }
  process.exit(exitCode);
}

await main();
