// RT1, RT3, RT4, RT7, RT10, RT12: reads `.github/workflows/*.yml` via `Bun.YAML` and enforces
// every workflow structure, trigger, secret-passing, permission, and changelog invariant.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readSettings } from "../../src/server/settings";
import { listChangelogFragments, parseChangelogFragment } from "../release/train";
import { PINNED_RUSTC_VERSION } from "../native/build-vec";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const WORKFLOWS_DIR = join(REPO_ROOT, ".github/workflows");

interface StepDef {
  id?: string;
  name?: string;
  if?: string;
  "continue-on-error"?: boolean | string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

interface JobDef {
  needs?: string | string[];
  if?: string;
  uses?: string;
  secrets?: string | Record<string, string>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  "runs-on"?: string;
  environment?: string | { name?: string };
  steps?: StepDef[];
}

interface WorkflowDef {
  name?: string;
  on?: string | string[] | Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs?: Record<string, JobDef>;
}

function stripCommentLines(text: string): string {
  return text
    .split("\n")
    .filter(line => !/^\s*#/.test(line))
    .join("\n");
}

function readWorkflow(file: string): { raw: string; stripped: string; parsed: WorkflowDef } {
  const raw = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
  const stripped = stripCommentLines(raw);
  const parsed = Bun.YAML.parse(raw) as WorkflowDef;
  return { raw, stripped, parsed };
}

/** RT12: extracts trigger names by checking key presence (not truthiness, since YAML `pull_request:` parses as null). */
function triggerKeys(on: WorkflowDef["on"]): Set<string> {
  if (typeof on === "string") return new Set([on]);
  if (Array.isArray(on)) return new Set(on.map(String));
  if (on && typeof on === "object") return new Set(Object.keys(on));
  return new Set();
}

function needsList(needs: JobDef["needs"]): string[] {
  if (typeof needs === "string") return [needs];
  if (Array.isArray(needs)) return needs.map(String);
  return [];
}

/** Joins uncommented shell lines of all `run:` steps in `job`. */
function allStepRuns(job: JobDef | undefined): string {
  return (job?.steps ?? [])
    .map(step => stripCommentLines(step.run ?? ""))
    .join("\n");
}

/** Joins backslash-continued shell commands so multi-line `gh release create ... \` commands can be matched whole. */
function joinedCommands(script: string): string {
  return stripCommentLines(script).replace(/\\\n\s*/g, " ");
}

function normalizeExpr(expr: string | undefined): string {
  return (expr ?? "")
    .trim()
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "")
    .replace(/\s+/g, " ");
}

function jobSignsDirectly(job: JobDef): boolean {
  const stepRuns = allStepRuns(job);
  if (/build-release\.ts|sign-fresh\.ts|publish-homebrew\.ts|\bcodesign\b|\bcosign\b|SIGNING_KEY|APPLE_DEVELOPER_ID|HOMEBREW_TAP_TOKEN/.test(stepRuns)) {
    return true;
  }
  for (const step of job.steps ?? []) {
    if (step.uses && /attest-build-provenance|cosign-installer/.test(step.uses)) return true;
    const envText = JSON.stringify(step.env ?? {});
    if (/SIGNING_KEY|APPLE_DEVELOPER_ID|APPLE_NOTARY|HOMEBREW_TAP_TOKEN/.test(envText)) return true;
  }
  return false;
}

/**
 * Returns true if a workflow signs artifacts or calls a signing reusable workflow.
 * Never short-circuits `test.yml`: inspects every job in every workflow, exempting only
 * `test.yml`'s gated `dev-release` caller job (whose strict guards are asserted separately).
 */
function workflowHasUngatedSigning(file: string, wf: WorkflowDef): boolean {
  const signingReusableTargets = new Set(["./.github/workflows/dev-release.yml", "./.github/workflows/release.yml"]);
  for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
    if (file === "test.yml" && jobName === "dev-release" && job.uses === "./.github/workflows/dev-release.yml" && !job.steps) {
      continue;
    }
    if (jobSignsDirectly(job)) return true;
    if (job.uses && signingReusableTargets.has(job.uses)) return true;
    const secretsText = typeof job.secrets === "string" ? job.secrets : JSON.stringify(job.secrets ?? {});
    if (/SIGNING_KEY|APPLE_DEVELOPER_ID|APPLE_NOTARY|HOMEBREW_TAP_TOKEN/.test(secretsText)) return true;
  }
  return false;
}

describe("RT12: GitHub Actions workflow invariants", () => {
  test("RT1, RT2, RT3: test.yml triggers, plan, legs, full tier bench + idle bound, and ci gate", () => {
    const { parsed } = readWorkflow("test.yml");
    const triggers = triggerKeys(parsed.on);

    expect(triggers.has("pull_request")).toBe(true);
    expect(triggers.has("merge_group")).toBe(true);
    expect(triggers.has("schedule")).toBe(true);
    expect(triggers.has("workflow_dispatch")).toBe(true);
    expect(triggers.has("push")).toBe(false);
    expect(triggers.has("workflow_run")).toBe(false);
    expect(triggers.has("pull_request_target")).toBe(false);

    expect(parsed.permissions).toEqual({ contents: "read" });

    const jobs = parsed.jobs ?? {};
    const plan = jobs.plan;
    const docs = jobs.docs;
    const fast = jobs.fast;
    const formats = jobs.formats;
    const full = jobs.full;
    const ci = jobs.ci;

    expect(plan).toBeDefined();
    expect(allStepRuns(plan)).toContain("scripts/ci/tier.ts");
    const changelogStep = (plan?.steps ?? []).find(
      s => typeof s.run === "string" && stripCommentLines(s.run).includes('scripts/ci/changelog.ts --event-path "$GITHUB_EVENT_PATH"'),
    );
    expect(changelogStep).toBeDefined();
    expect(normalizeExpr(changelogStep?.if)).toBe("github.event_name == 'pull_request'");
    expect(changelogStep?.["continue-on-error"]).not.toBe(true);
    expect(changelogStep?.["continue-on-error"]).not.toBe("true");
    // RT12: plan shell steps must never interpolate any `${{ ... }}` GitHub expression (prevents PR body/branch shell injection).
    expect(allStepRuns(plan)).not.toContain("${{");
    expect(plan?.steps?.some(s => s.uses?.startsWith("actions/checkout@") && s.with?.["fetch-depth"] === 2)).toBe(true);
    const prCfg = (parsed.on as Record<string, { types?: string[] }>).pull_request;
    for (const evType of ["opened", "synchronize", "reopened", "edited", "labeled", "unlabeled"]) {
      expect(prCfg?.types).toContain(evType);
    }

    expect(docs).toBeDefined();
    expect(needsList(docs?.needs)).toEqual(["plan"]);
    expect(normalizeExpr(docs?.if)).toBe("needs.plan.outputs.run_docs == 'true'");
    expect(docs?.["runs-on"]).toBe("ubuntu-latest");
    expect(allStepRuns(docs)).toContain("scripts/ci/tier.ts --run-docs");
    expect(allStepRuns(docs)).not.toContain("${{");

    expect(fast).toBeDefined();
    expect(formats).toBeDefined();
    expect(allStepRuns(formats)).toContain("src/kernel/kernel.test.ts");

    expect(full).toBeDefined();
    const fullRuns = allStepRuns(full);
    expect(fullRuns).toContain("bun bench/targets.ts 3");
    expect(fullRuns).toContain("bun run build");
    expect(fullRuns).toContain("scripts/check-idle.ts --bin ./avioos");
    expect(fullRuns).not.toContain("${{");
    const suiteStep = (full?.steps ?? []).find(s => s.id === "suite");
    expect(normalizeExpr(String(suiteStep?.env?.IS_MERGE_GROUP ?? ""))).toBe("github.event_name == 'merge_group'");
    const suiteRun = stripCommentLines(suiteStep?.run ?? "");
    const branchMatch = /if \[ "\$\{IS_MERGE_GROUP\}" = "true" \]; then([\s\S]*?)else([\s\S]*?)fi/.exec(suiteRun);
    expect(branchMatch).not.toBeNull();
    expect(branchMatch![1]).toContain("--retry-unsteady");
    expect(branchMatch![2]).not.toContain("--retry-unsteady");
    expect(suiteRun).toContain('[ ! -L "${UNSTEADY_FILE}" ]');
    const uploadStep = (full?.steps ?? []).find(s => s.uses?.startsWith("actions/upload-artifact@"));
    expect(uploadStep).toBeDefined();
    expect(normalizeExpr(uploadStep?.if)).toContain("github.event_name == 'merge_group'");
    expect((full as unknown as { outputs?: unknown }).outputs).toBeUndefined();
    const fullStrategy = (full as unknown as { strategy?: { matrix?: { os?: string[] } } })?.strategy;
    expect(fullStrategy?.matrix?.os).toEqual(["ubuntu-latest", "macos-26"]);
    expect(full?.["runs-on"]).toContain("merge_group");
    expect(full?.["runs-on"]).toContain("[bot]");
    expect(full?.["runs-on"]).toContain("macos-26");
    expect(full?.["runs-on"]).not.toContain("macos-latest");
    expect(readWorkflow("test.yml").stripped).not.toContain("macos-latest");

    // `ci` must run `if: always()` and need `plan` and EVERY test leg (no unmonitored test job).
    expect(ci).toBeDefined();
    expect(normalizeExpr(ci?.if)).toBe("always()");
    const ciNeeds = needsList(ci?.needs);
    for (const reqJob of ["plan", "docs", "fast", "formats", "full"]) {
      expect(ciNeeds).toContain(reqJob);
    }
    const nonLegJobs = new Set(["ci", "main-red", "unsteady-test", "dev-release"]);
    for (const jobName of Object.keys(jobs)) {
      if (!nonLegJobs.has(jobName)) {
        expect(ciNeeds).toContain(jobName);
      }
    }
    expect(ci?.permissions).toBeUndefined();
  });

  test("RT6: every run of the suite gives each test file its own modules and default timeout", () => {
    const repo = resolve(import.meta.dir, "..", "..");
    const text = (path: string) => readFileSync(join(repo, path), "utf8");
    const testScript = JSON.parse(text("package.json")).scripts.test as string;
    expect(testScript).toBe("bun test --isolate=modules --timeout=15000");
    const timeoutFlag = /--timeout=\d+/.exec(testScript)?.[0];
    expect(timeoutFlag).toBe("--timeout=15000");
    // A run of one named file needs none of --isolate=modules; a run of the suite says `bun run test`.
    const testWfLines = text(".github/workflows/test.yml").split("\n");
    const kernelLegLines = testWfLines.filter(line => line.includes("bun test") && line.includes("src/kernel/kernel.test.ts"));
    expect(kernelLegLines.length).toBeGreaterThan(0);
    for (const line of kernelLegLines) {
      expect(line).toContain(timeoutFlag!);
    }
    for (const path of ["scripts/ci/tier.ts", "scripts/preflight/inner.ts"]) {
      const kernelRuns = text(path).split("\n").filter(line => line.includes('"bun", "test"') && line.includes("src/kernel/kernel.test.ts"));
      expect(kernelRuns.length, path).toBeGreaterThan(0);
      for (const line of kernelRuns) expect(line, path).toContain("`--timeout=${suiteTimeoutMs}`");
    }
    const bare = [".github/workflows/test.yml", "scripts/ci/tier.ts", "scripts/preflight/inner.ts", "scripts/test-cluster.ts", "src/server/testing/chrome.test.ts"].flatMap(path =>
      text(path)
        .split("\n")
        .filter(line => /\bbun test\b|"bun", "test"/.test(line) && !/^\s*(\/\/|\*)/.test(line) && !line.includes("src/kernel/kernel.test.ts"))
        .map(line => `${path}: ${line.trim()}`),
    );
    expect(bare).toEqual([]);
  });

  test("RT4: main-red job exists, has issues: write + GH_REPO, and runs only on schedule/workflow_dispatch on main", () => {
    const { parsed } = readWorkflow("test.yml");
    const mainRed = parsed.jobs?.["main-red"];
    expect(mainRed).toBeDefined();
    expect(mainRed?.permissions).toEqual({ contents: "read", issues: "write" });
    expect(normalizeExpr(mainRed?.if)).toBe(
      "always() && !cancelled() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main' && needs.ci.result != 'success'",
    );
    const hasRepoContext =
      (mainRed?.steps ?? []).some(s => s.uses?.startsWith("actions/checkout@")) ||
      (mainRed?.steps ?? []).some(s => s.env?.GH_REPO === "${{ github.repository }}");
    expect(hasRepoContext).toBe(true);
  });

  test("RT3, RT12: unsteady-test job checks out nothing, runs only on merge_group, uses jq (no node), and safely sanitizes hostile reports", () => {
    const { parsed } = readWorkflow("test.yml");
    const unsteady = parsed.jobs?.["unsteady-test"];
    expect(unsteady).toBeDefined();
    expect(unsteady?.permissions).toEqual({ contents: "read", issues: "write" });
    expect(normalizeExpr(unsteady?.if)).toBe(
      "always() && !cancelled() && github.event_name == 'merge_group' && needs.full.result != 'skipped'",
    );
    expect((unsteady?.steps ?? []).some(s => s.uses?.startsWith("actions/checkout@"))).toBe(false);
    const runs = allStepRuns(unsteady);
    expect(runs).not.toContain("${{");
    expect(runs).not.toContain("node -e");
    expect(runs).not.toContain("node -p");
    expect(runs).toContain("jq -r");
    expect(runs).toContain("--body-file");
    expect(runs).toContain("unsteady-test");
    expect(runs).toContain("RUN_URL");
    expect(runs).toContain("```text");
    const dlStep = (unsteady?.steps ?? []).find(s => s.uses?.startsWith("actions/download-artifact@"));
    expect(dlStep?.["continue-on-error"]).toBeUndefined();
    expect(allStepRuns(readWorkflow("dev-release.yml").parsed.jobs?.build)).not.toContain("node -p");

    // Extract the exact JQ_FILTER from test.yml and exercise it against valid + hostile JSON.
    const filterMatch = /JQ_FILTER='([\s\S]*?)'/.exec(runs);
    expect(filterMatch).not.toBeNull();
    const jqFilter = filterMatch![1]!;

    const jqBin = Bun.which("jq");
    if (jqBin === null) {
      console.log("SKIP: jq not installed; skipping unsteady-test JQ_FILTER runtime test");
      return;
    }

    const runJq = (payload: unknown): string => {
      const res = Bun.spawnSync([jqBin, "-r", jqFilter], {
        stdin: new TextEncoder().encode(JSON.stringify(payload)),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(0);
      return new TextDecoder().decode(res.stdout).trim();
    };

    // Valid report with format number and first error line.
    const good = runJq({
      os: "macos-26",
      entries: [{ file: "src/kernel/kernel.test.ts", format: 12, tests: ["handles upgrade"], error: "Expected: true" }],
    });
    expect(good).toBe("- macos-26 — src/kernel/kernel.test.ts (format 12): handles upgrade — Expected: true");

    // Hostile/oversized error is cleaned through clean(200) and capped at 200 code points (incl. C1/bidi/zero-width and emoji boundary).
    const emojiEdge = `${"a".repeat(198)}😀…`;
    const hostileErr = runJq({
      os: "linux",
      entries: [
        {
          file: "src/a.test.ts",
          tests: ["t1"],
          error: `err\`\n@org <tag>\x07\u009b\u202e\u2066\u200b\ufeff ${"x".repeat(260)}`,
        },
        { file: "src/b.test.ts", tests: ["t2"], error: emojiEdge },
        { file: "src/c.test.ts", tests: ["t3"], error: 123 },
        { file: "src/d.test.ts", tests: ["t4"], error: "  \n\t  " },
      ],
    });
    const errLines = hostileErr.split("\n");
    expect(errLines).toHaveLength(3);
    expect(errLines[0]).toBe(`- linux — src/a.test.ts: t1 — ${`err org tag ${"x".repeat(260)}`.slice(0, 200)}`);
    expect(errLines[0]).not.toContain("`");
    expect(errLines[0]).not.toContain("@");
    expect(errLines[0]).not.toContain("<");
    expect(errLines[0]).not.toContain(">");
    expect(errLines[0]).not.toContain("\u009b");
    expect(errLines[0]).not.toContain("\u202e");
    expect(errLines[0]).not.toContain("\u2066");
    expect(errLines[0]).not.toContain("\u200b");
    expect(errLines[0]).not.toContain("\ufeff");
    expect(errLines[1]).toBe(`- linux — src/b.test.ts: t2 — ${emojiEdge}`);
    expect(errLines[2]).toBe("- linux — src/c.test.ts: t3");

    // Wrong os -> rejected completely.
    expect(runJq({ os: "evil-os", entries: [{ file: "src/a.test.ts", tests: ["t"] }] })).toBe("");
    expect(runJq({ os: ["linux"], entries: [{ file: "src/a.test.ts", tests: ["t"] }] })).toBe("");

    // Hostile entries: backticks, @mentions, newlines, control chars, HTML, bad paths, non-string file/tests, bad format, >3 entries.
    const hostile = runJq({
      os: "linux",
      entries: [
        { file: 123, tests: ["nope"] },
        { file: "../escape.test.ts", tests: ["nope"] },
        { file: "src/a.test.ts", format: -1, tests: ["bad`tick\n@org/team <script>\x07ok", 42, null] },
        { file: "src/b.test.ts", tests: ["dropped-4th-entry"] },
      ],
    });
    expect(hostile).toBe("- linux — src/a.test.ts: bad tick org/team script ok");
    expect(hostile).not.toContain("`");
    expect(hostile).not.toContain("@");
    expect(hostile).not.toContain("<");
    expect(hostile).not.toContain(">");
    expect(hostile).not.toContain("dropped-4th-entry");
    expect(hostile.split("\n")).toHaveLength(1);

    // Absolute, Windows-drive, and dash-prefixed paths are rejected without crashing jq.
    expect(
      runJq({
        os: "macos",
        entries: [
          { file: "/etc/passwd", tests: ["nope"] },
          { file: "C:\\win\\a.test.ts", tests: ["nope"] },
          { file: "-dash.test.ts", tests: ["nope"] },
        ],
      }),
    ).toBe("");

    // Empty/non-string tests list -> safe placeholder.
    expect(runJq({ os: "linux", entries: [{ file: "src/c.test.ts", format: 1.5, tests: [123] }] })).toBe(
      "- linux — src/c.test.ts: (unknown test)",
    );
  });

  test("RT7: test.yml dev-release caller job and dev-release.yml reusable workflow boundaries", () => {
    const testWf = readWorkflow("test.yml");
    const caller = testWf.parsed.jobs?.["dev-release"];
    expect(caller).toBeDefined();
    expect(needsList(caller?.needs)).toEqual(["ci"]);
    expect(caller?.uses).toBe("./.github/workflows/dev-release.yml");

    const devRelIf = normalizeExpr(caller?.if);
    expect(devRelIf).toBe(
      "always() && !cancelled() && needs.ci.result == 'success' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main'",
    );
    expect(devRelIf).not.toMatch(/\bsuccess\(\)/);

    // Secrets passed explicitly by name AND exact value (only the two dev signing secrets), NEVER `inherit`.
    expect(caller?.secrets).not.toBe("inherit");
    expect(caller?.secrets).toEqual({
      AVIOOS_DEV_SIGNING_KEY: "${{ secrets.AVIOOS_DEV_SIGNING_KEY }}",
      AVIOOS_DEV_FRESHNESS_SIGNING_KEY: "${{ secrets.AVIOOS_DEV_FRESHNESS_SIGNING_KEY }}",
    });

    // Permissions strictly scoped to contents/id-token/attestations write (nothing more).
    expect(caller?.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });

    // Concurrency held on dev-release without cancellation.
    expect(caller?.concurrency).toEqual({
      group: "dev-release",
      "cancel-in-progress": false,
    });

    // No other job in test.yml grants write permissions other than main-red's and unsteady-test's issues: write.
    for (const [name, job] of Object.entries(testWf.parsed.jobs ?? {})) {
      if (name === "dev-release" || name === "main-red" || name === "unsteady-test") continue;
      expect(job.permissions).toBeUndefined();
    }

    // dev-release.yml: ONLY trigger is `workflow_call`, declares both dev secrets required, calls dev-due.ts,
    // refuses pre-existing tags, pushes refs/tags/${TAG} at TARGET_SHA with `--porcelain` (`[new tag]`),
    // publishes with `--verify-tag` (no `--target`), and cleans up with `--force-with-lease` on failure.
    const devWf = readWorkflow("dev-release.yml");
    const devTriggers = triggerKeys(devWf.parsed.on);
    expect([...devTriggers]).toEqual(["workflow_call"]);

    const wfCall = (devWf.parsed.on as Record<string, { secrets?: Record<string, { required?: boolean }> }>).workflow_call;
    expect(Object.keys(wfCall?.secrets ?? {}).sort()).toEqual([
      "AVIOOS_DEV_FRESHNESS_SIGNING_KEY",
      "AVIOOS_DEV_SIGNING_KEY",
    ]);
    expect(wfCall?.secrets?.AVIOOS_DEV_SIGNING_KEY?.required).toBe(true);
    expect(wfCall?.secrets?.AVIOOS_DEV_FRESHNESS_SIGNING_KEY?.required).toBe(true);

    expect(allStepRuns(devWf.parsed.jobs?.meta)).toContain("scripts/release/dev-due.ts");
    const devPublishRuns = allStepRuns(devWf.parsed.jobs?.publish);
    expect(devPublishRuns).toContain('git ls-remote --tags origin "refs/tags/${TAG}"');
    expect(devPublishRuns).toContain('git tag "${TAG}" "${TARGET_SHA}"');
    expect(devPublishRuns).toContain('git push --porcelain origin "refs/tags/${TAG}"');
    expect(devPublishRuns).toContain("[new tag]");
    expect(devPublishRuns).toContain('--force-with-lease="refs/tags/${TAG}:${TARGET_SHA}"');
    expect(devPublishRuns).not.toMatch(/git tag\s+[^\n]*(-f|--force)/);
    const publishCmds = joinedCommands(devPublishRuns);
    expect(publishCmds).toMatch(/gh release create "\$\{TAG\}"[^\n]*--verify-tag/);
    expect(publishCmds).not.toMatch(/gh release create "\$\{TAG\}"[^\n]*--target/);
    // DI11 (#222): dev channel pointer must NOT copy or publish install.sh (install.sh is for stable and beta only).
    expect(devPublishRuns).not.toContain("install.sh");
    expect(devWf.stripped).not.toContain("darwin-x64");
    expect(devWf.stripped).not.toContain("macos-15-intel");
    expect(devWf.stripped).toContain("macos-26");

    // AG15, DI15, DI6: dev-release.yml signs libavioos_vec.dylib FIRST, avioos-notify.app SECOND, outer avioos.app THIRD.
    const devBuildRuns = allStepRuns(devWf.parsed.jobs?.build);
    const devVecSignIdx = devBuildRuns.indexOf('/usr/bin/codesign --force --sign - --identifier "com.avioos.avioos.vec" "${VEC_DYLIB}"');
    const devHelperSignIdx = devBuildRuns.indexOf('/usr/bin/codesign --force --sign - "${HELPER_APP}"');
    const devOuterSignIdx = devBuildRuns.indexOf('/usr/bin/codesign --force --sign - "dist/avioos.app"');
    expect(devVecSignIdx).toBeGreaterThanOrEqual(0);
    expect(devHelperSignIdx).toBeGreaterThan(devVecSignIdx);
    expect(devOuterSignIdx).toBeGreaterThan(devHelperSignIdx);
    expect(devBuildRuns).toContain('=identifier "com.avioos.avioos.vec"');
    expect(devBuildRuns).toContain('=identifier "com.avioos.avioos.notify"');
    expect(devBuildRuns).toContain("avioos-notify");
  });

  test("RT8, RT9, RT10, RT12: release.yml triggers only on v* tags, calls train.ts first, refuses bad tags, and publishes with --notes-file", () => {
    const { parsed } = readWorkflow("release.yml");
    const triggers = triggerKeys(parsed.on);
    expect([...triggers]).toEqual(["push"]);
    const pushCfg = (parsed.on as Record<string, { tags?: string[]; branches?: string[] }>).push;
    expect(pushCfg?.tags).toEqual(["v*"]);
    expect(pushCfg?.branches).toBeUndefined();

    const jobs = parsed.jobs ?? {};
    const meta = jobs.meta;
    expect(meta).toBeDefined();
    expect(meta?.needs).toBeUndefined();
    expect(meta?.permissions).toEqual({ contents: "read", issues: "read" });

    // `meta`'s first run step must invoke train.ts without `--extract-only`.
    const firstRunStep = (meta?.steps ?? []).find(s => typeof s.run === "string" && stripCommentLines(s.run).trim() !== "");
    const firstRun = stripCommentLines(firstRunStep?.run ?? "");
    expect(firstRun).toContain("bun scripts/release/train.ts");
    expect(firstRun).not.toContain("--extract-only");

    // EVERY other job in release.yml must wait on `meta`.
    for (const [jobName, job] of Object.entries(jobs)) {
      if (jobName === "meta") continue;
      expect(needsList(job.needs)).toContain("meta");
    }

    // One release asks for one approval: exactly one job uses the `release` environment, and it is
    // the job that both signs (Apple, release and freshness keys) and publishes.
    const envName = (e: JobDef["environment"]) => (typeof e === "string" ? e : e?.name);
    const gated = Object.entries(jobs).filter(([, job]) => envName(job.environment) === "release").map(([name]) => name);
    expect(gated).toEqual(["sign-and-publish"]);
    expect(jobs.container?.environment).toBeUndefined();
    // The container job reads no secret but GITHUB_TOKEN.
    const containerText = JSON.stringify(jobs.container ?? {});
    expect((containerText.match(/secrets\.[A-Za-z_]+/g) ?? []).filter(s => s !== "secrets.GITHUB_TOKEN")).toEqual([]);
    expect(needsList(jobs.container?.needs)).toContain("sign-and-publish");
    expect(jobs.publish).toBeUndefined();
    expect(jobs["sign-macos"]).toBeUndefined();

    // `sign-and-publish` restores umask 022 for bundle/signature/staple permissions and counts `<key>` occurrences on single-line XML.
    const signMacRuns = allStepRuns(jobs["sign-and-publish"]);
    expect(signMacRuns).toContain("umask 022");
    expect(signMacRuns).toContain("grep -o '<key>'");
    expect(signMacRuns).toContain("xcrun stapler staple");
    expect(signMacRuns).toContain('codesign --verify --deep --strict -R "${PINNED_REQ}"');
    expect(signMacRuns).toMatch(/spctl --status \| grep -q 'assessments enabled'\n\s*\/usr\/sbin\/spctl --assess/);

    // AG15, DI15, DI6: release.yml signs Contents/Frameworks/libavioos_vec.dylib FIRST, nested avioos-notify.app SECOND,
    // and outer avioos.app THIRD (inside-out), with Hardened Runtime, secure timestamp, and ZERO entitlements on dylib/helper.
    // sign-and-publish does NO rustc or bun build.
    const signMacJoined = joinedCommands(signMacRuns);
    expect(signMacRuns).not.toMatch(/\brustc\b/);
    expect(signMacRuns).not.toMatch(/\bbun build\b/);
    const vecSignRe = /\/usr\/bin\/codesign --force --sign "\$\{APPLE_DEVELOPER_ID_IDENTITY\}"[^\n]*--options runtime[^\n]*--timestamp[^\n]*--identifier "com\.avioos\.avioos\.vec"[^\n]*"\$\{VEC_DYLIB\}"/;
    const helperSignRe = /\/usr\/bin\/codesign --force --sign "\$\{APPLE_DEVELOPER_ID_IDENTITY\}"[^\n]*--options runtime[^\n]*--timestamp[^\n]*"\$\{HELPER_APP\}"/;
    const outerSignRe = /\/usr\/bin\/codesign --force --sign "\$\{APPLE_DEVELOPER_ID_IDENTITY\}"[^\n]*--options runtime[^\n]*--timestamp[^\n]*--entitlements scripts\/release\/entitlements\.plist[^\n]*"\$\{APP\}"/;
    const vecSignIdx = signMacJoined.search(vecSignRe);
    const helperSignIdx = signMacJoined.search(helperSignRe);
    const outerSignIdx = signMacJoined.search(outerSignRe);
    expect(vecSignIdx).toBeGreaterThanOrEqual(0);
    expect(helperSignIdx).toBeGreaterThan(vecSignIdx);
    expect(outerSignIdx).toBeGreaterThan(helperSignIdx);
    expect(signMacJoined).not.toMatch(/\/usr\/bin\/codesign --force --sign [^\n]*--entitlements[^\n]*"\$\{VEC_DYLIB\}"/);
    expect(signMacRuns).toContain("MACOS_VEC_BUNDLE_ID");
    expect(signMacRuns).toContain('if [ "${VEC_KEY_COUNT}" -ne 0 ]');
    // Helper signing command must NOT carry --entitlements, and codesign -d must NOT mask errors with || true!
    expect(signMacJoined).not.toMatch(/\/usr\/bin\/codesign --force --sign [^\n]*--entitlements[^\n]*"\$\{HELPER_APP\}"/);
    expect(signMacRuns).not.toContain('codesign -d --entitlements :- "${HELPER_APP}" 2>/dev/null || true');
    expect(signMacRuns).toContain("MACOS_NOTIFY_BUNDLE_ID");
    expect(signMacRuns).toContain('codesign --verify --strict -R "${HELPER_PINNED_REQ}" "${HELPER_APP}"');
    expect(signMacRuns).toContain("^Identifier=com\\.avioos\\.avioos\\.notify$");
    expect(signMacRuns).toContain('{ grep -o \'<key>\' || [ "$?" -eq 1 ]; }');
    expect(signMacRuns).toContain('if [ "${HELPER_KEY_COUNT}" -ne 0 ]');
    expect(signMacRuns).not.toContain('xcrun stapler staple "${HELPER_APP}"');

    // Execute the exact HELPER_KEY_COUNT pipeline under `bash -euo pipefail` on empty, <dict/>, and <key> inputs.
    for (const [sample, want] of [
      ["", "0"],
      ["<plist><dict/></plist>", "0"],
      ["<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>", "1"],
    ] as const) {
      const pipeCheck = Bun.spawnSync(
        [
          "bash",
          "-euo",
          "pipefail",
          "-c",
          'HELPER_ENT_XML="$1"; printf "%s\n" "${HELPER_ENT_XML}" | { grep -o \'<key>\' || [ "$?" -eq 1 ]; } | wc -l | tr -d "[:space:]"',
          "--",
          sample,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(pipeCheck.exitCode).toBe(0);
      expect(pipeCheck.stdout.toString("utf8").trim()).toBe(want);
    }

    // `sign-and-publish` extracts notes via train.ts, re-fetches & guards tag commit against GITHUB_SHA, and passes --verify-tag + --notes-file (no --target).
    const publishRuns = allStepRuns(jobs["sign-and-publish"]);
    expect(publishRuns).toContain("bun scripts/release/train.ts");
    expect(publishRuns).toContain('git fetch --depth=1 --force --no-tags origin "refs/tags/${TAG}:refs/tags/${TAG}"');
    expect(publishRuns).toContain("git rev-parse --verify");
    const publishCmds = joinedCommands(publishRuns);
    expect(publishCmds).toMatch(/gh release create "\$\{TAG\}"[^\n]*--verify-tag[^\n]*--notes-file/);
    expect(publishCmds).not.toMatch(/gh release create "\$\{TAG\}"[^\n]*--target/);
    // DI11 (#222): release.yml copies install.sh into release-out/ BEFORE uploading it to the channel pointer release.
    const cpInstallIdx = publishRuns.indexOf("cp install.sh release-out/install.sh");
    const ptrUploadMatch = /gh release upload "\$\{CHANNEL\}" --clobber[^\n]*release-out\/release\.json[^\n]*release-out\/install\.sh/.exec(publishCmds);
    expect(cpInstallIdx).toBeGreaterThanOrEqual(0);
    expect(ptrUploadMatch).not.toBeNull();
    expect(publishCmds.indexOf("cp install.sh release-out/install.sh")).toBeLessThan(ptrUploadMatch!.index);
    expect(publishRuns).not.toContain("--generate-notes");
    // DI11 (#223): render-homebrew.ts runs unconditionally after build-release.ts (both stable and beta),
    // and publish-homebrew.ts runs inside sign-and-publish AFTER gh release create + gh release upload,
    // receiving HOMEBREW_TAP_TOKEN strictly via env (never argv) and isolated from all other jobs/workflows.
    expect(publishRuns).not.toMatch(/CHANNEL[^\n]*stable[^\n]*\n[^\n]*render-homebrew\.ts/);
    const buildRelIdx = publishCmds.indexOf("bun scripts/release/build-release.ts");
    const renderHbIdx = publishCmds.indexOf("bun scripts/release/render-homebrew.ts");
    const createRelIdx = publishCmds.indexOf('gh release create "${TAG}"');
    const uploadPtrIdx = publishCmds.indexOf('gh release upload "${CHANNEL}"');
    const publishHbIdx = publishCmds.indexOf("bun scripts/release/publish-homebrew.ts");
    expect(buildRelIdx).toBeGreaterThanOrEqual(0);
    expect(renderHbIdx).toBeGreaterThan(buildRelIdx);
    expect(createRelIdx).toBeGreaterThan(renderHbIdx);
    expect(uploadPtrIdx).toBeGreaterThan(createRelIdx);
    expect(publishHbIdx).toBeGreaterThan(uploadPtrIdx);

    const publishHbStep = (jobs["sign-and-publish"]?.steps ?? []).find(
      s => typeof s.run === "string" && stripCommentLines(s.run).includes("scripts/release/publish-homebrew.ts"),
    );
    expect(publishHbStep).toBeDefined();
    expect(publishHbStep?.if).toBeUndefined();
    expect(publishHbStep?.env?.HOMEBREW_TAP_TOKEN).toBe("${{ secrets.HOMEBREW_TAP_TOKEN }}");
    expect(publishHbStep?.env?.VERSION).toBe("${{ needs.meta.outputs.version }}");
    expect(publishHbStep?.env?.CHANNEL).toBe("${{ needs.meta.outputs.channel }}");
    const hbStepJoined = joinedCommands(publishHbStep?.run ?? "");
    expect(hbStepJoined).toContain("--formula release-out/avioos.rb");
    expect(hbStepJoined).not.toContain("--token");
    expect(hbStepJoined).not.toMatch(/publish-homebrew\.ts[^\n]*HOMEBREW_TAP_TOKEN/);

    for (const [jobName, job] of Object.entries(jobs)) {
      if (jobName === "sign-and-publish") continue;
      expect(JSON.stringify(job)).not.toContain("HOMEBREW_TAP_TOKEN");
    }
    for (const wfFile of readdirSync(WORKFLOWS_DIR).filter(f => (f.endsWith(".yml") || f.endsWith(".yaml")) && f !== "release.yml")) {
      expect(readWorkflow(wfFile).raw).not.toContain("HOMEBREW_TAP_TOKEN");
    }
    const relStripped = readWorkflow("release.yml").stripped;
    expect(relStripped).not.toContain("darwin-x64");
    expect(relStripped).not.toContain("macos-15-intel");
    expect(relStripped).toContain("macos-26");
    // DI6, RT3 (#234): both Mac jobs run on fnetai's own macOS lane, or on GitHub's without the variable. The build reads no
    // secret and has no environment; the one job that signs waits for the approval of `release`.
    for (const wf of [readWorkflow("release.yml").parsed, readWorkflow("dev-release.yml").parsed]) {
      expect(JSON.stringify(wf.jobs?.build)).toContain("vars.RUNNER_MACOS || 'macos-26'");
      expect(JSON.stringify(wf.jobs?.build)).not.toMatch(/\bsecrets\b|"environment"/);
      expect(JSON.stringify((wf as { env?: unknown }).env ?? null)).not.toMatch(/\bsecrets\b/);
    }
    const signs = readWorkflow("release.yml").parsed.jobs?.["sign-and-publish"];
    // A job that holds a signing key takes Bun itself, never the copy that another job may have written to the cache.
    for (const file of ["release.yml", "dev-release.yml", "refresh-freshness.yml"]) {
      for (const job of Object.values(readWorkflow(file).parsed.jobs ?? {})) {
        if (!/SIGNING_KEY/.test(JSON.stringify(job))) continue;
        const buns = (job.steps ?? []).filter(step => step.uses?.startsWith("oven-sh/setup-bun@"));
        expect([file, buns.length, buns.every(step => (step.with as Record<string, unknown> | undefined)?.["no-cache"] === true)]).toEqual([file, 1, true]);
      }
    }
    expect([signs?.["runs-on"], signs?.environment]).toEqual(["${{ vars.RUNNER_MACOS || 'macos-26' }}", "release"]);

    // End-to-end RT10/RT12 verification: train.ts refuses a real lightweight git tag and an annotated tag with wrong heading.
    const scratch = mkdtempSync(join(tmpdir(), "atom-rt12-git-"));
    try {
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: scratch,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.invalid",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.invalid",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
      };
      git("init", "-q");
      writeFileSync(join(scratch, "README.md"), "hello\n");
      git("add", "README.md");
      git("commit", "-q", "-m", "init");

      // Lightweight tag -> refused
      git("tag", "v0.1.0-beta.1");
      const lightRes = Bun.spawnSync(["bun", join(REPO_ROOT, "scripts/release/train.ts"), "--extract-only", "--tag", "v0.1.0-beta.1"], {
        cwd: scratch,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(lightRes.exitCode).not.toBe(0);
      expect(lightRes.stderr.toString("utf8")).toContain("annotated tag");

      // Annotated tag missing leading `## 0.1.0-beta.2` -> refused
      git("tag", "-a", "--cleanup=verbatim", "-m", "Missing heading\n\n- change", "v0.1.0-beta.2");
      const badHeadingRes = Bun.spawnSync(["bun", join(REPO_ROOT, "scripts/release/train.ts"), "--extract-only", "--tag", "v0.1.0-beta.2"], {
        cwd: scratch,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(badHeadingRes.exitCode).not.toBe(0);
      expect(badHeadingRes.stderr.toString("utf8")).toContain("## 0.1.0-beta.2");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("RT12: no signing workflow can be triggered by pull_request, workflow_run, or pull_request_target", () => {
    const files = readdirSync(WORKFLOWS_DIR).filter(f => f.endsWith(".yml") || f.endsWith(".yaml"));
    expect(files.length).toBeGreaterThanOrEqual(4);

    for (const file of files) {
      const { parsed } = readWorkflow(file);
      const triggers = triggerKeys(parsed.on);
      if (workflowHasUngatedSigning(file, parsed)) {
        expect(triggers.has("pull_request")).toBe(false);
        expect(triggers.has("pull_request_target")).toBe(false);
        expect(triggers.has("workflow_run")).toBe(false);
      }
    }
  });

  test("RT10: CHANGELOG.md uses changes/ fragments (no '## Unreleased') and every existing fragment is valid", () => {
    const changelog = readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8");
    expect(/^## Unreleased\s*$/m.test(changelog)).toBe(false);
    expect(/^## \d+\.\d+\.\d+(?:-beta\.\d+)?\s*$/m.test(changelog)).toBe(true);
    expect(existsSync(join(REPO_ROOT, "changes"))).toBe(true);
    expect(readdirSync(join(REPO_ROOT, "changes"))).toContain("README.md");

    const fragments = listChangelogFragments(REPO_ROOT);
    for (const name of fragments) {
      const raw = readFileSync(join(REPO_ROOT, "changes", name), "utf8");
      expect(() => parseChangelogFragment(name, raw)).not.toThrow();
    }
  });

  test("DI11 (#222): README.md Installing avioos section has paste-able version-less commands, valid Docker env settings, and no <version> placeholder", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const start = readme.indexOf("## Installing avioos");
    const end = readme.indexOf("## Working on it", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const installSection = readme.slice(start, end);
    expect(installSection).not.toContain("<version>");
    // DI11 (#223): Homebrew is listed only once the tap publishes it (fnetai/homebrew-tap Formula/avioos.rb, first with 0.1.0-beta.8).
    expect(installSection).toContain("brew install fnetai/tap/avioos");
    expect(installSection).toContain("brew upgrade avioos");
    expect(installSection).toContain(
      "curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://github.com/fnetai/atom/releases/download/beta/install.sh | sh",
    );
    expect(installSection).toContain("### macOS & Linux");
    expect(installSection).toContain("### Windows");
    expect(installSection).toContain("### Package managers");
    expect(installSection).toContain("### Docker");
    expect(installSection).toContain("docker run --rm ghcr.io/fnetai/avioos:beta --version");
    expect(installSection).toContain("avioos --version");
    expect(installSection).toContain("avioos start");
    expect(installSection).toContain("avioos open");
    expect(installSection).toContain("avioos update");
    expect(installSection).toContain("avioos uninstall");
    expect(installSection).not.toMatch(/AVIOOS_LISTEN=\S+:\d+/);
    expect(installSection).not.toContain("AVIOOS_ORIGINS=");
    expect(installSection).not.toMatch(/-p\s+4280:4280/);

    // Validate the README Docker `run` env vars directly against Atom's real `readSettings()` (with Dockerfile defaults).
    const dockerHeading = installSection.indexOf("### Docker");
    const dockerSection = installSection.slice(dockerHeading);
    const fencedBlocks = [...dockerSection.matchAll(/```sh\n([\s\S]*?)```/g)].map(m => m[1]!);
    const serverBlock = fencedBlocks.find(b => b.includes("AVIOOS_KEY_FILE="));
    expect(serverBlock).toBeDefined();
    const dockerEnv: Record<string, string> = {
      AVIOOS_UPDATES: "no",
      AVIOOS_KEY_IN_ENVIRONMENT: "no",
    };
    for (const m of serverBlock!.matchAll(/-e\s+(AVIOOS_[A-Z0-9_]+)=(\S+)/g)) {
      dockerEnv[m[1]!] = m[2]!;
    }
    const scratch = mkdtempSync(join(tmpdir(), "atom-readme-docker-"));
    try {
      const keyFile = join(scratch, "avioos_key");
      writeFileSync(keyFile, `${"ab".repeat(32)}\n`, { mode: 0o400 });
      chmodSync(keyFile, 0o400);
      dockerEnv.AVIOOS_KEY_FILE = keyFile;
      dockerEnv.AVIOOS_STORE = join(scratch, "atom.db");
      const parsed = readSettings(dockerEnv);
      expect(parsed.listen).toEqual(["0.0.0.0"]);
      expect(parsed.origin).toBe("https://atom.example.com");
      expect(parsed.hosts).toEqual(["atom.example.com"]);
      expect(parsed.front).toEqual(["10.0.0.0/8"]);

      // Also validate the local loopback smoke-test env combination documented right beneath the server block.
      const loopback = readSettings({
        AVIOOS_UPDATES: "no",
        AVIOOS_KEY_IN_ENVIRONMENT: "no",
        AVIOOS_KEY_FILE: keyFile,
        AVIOOS_STORE: join(scratch, "atom-loopback.db"),
        AVIOOS_LISTEN: "0.0.0.0",
        AVIOOS_ORIGIN: "http://localhost:4280",
        AVIOOS_PLAIN_HTTP: "yes",
      });
      expect(loopback.listen).toEqual(["0.0.0.0"]);
      expect(loopback.origin).toBe("http://localhost:4280");
      expect(loopback.plainHttp).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("DI11, RT12 (#226): install-check.yml is read-only, secret-free, runs only after release or dispatch, and executes README commands verbatim", () => {
    const { stripped, parsed } = readWorkflow("install-check.yml");
    const triggers = triggerKeys(parsed.on);
    expect([...triggers].sort()).toEqual(["workflow_call", "workflow_dispatch"]);
    expect(triggers.has("pull_request")).toBe(false);
    expect(triggers.has("pull_request_target")).toBe(false);
    expect(triggers.has("push")).toBe(false);
    expect(triggers.has("schedule")).toBe(false);

    // The release calls it once everything is published, gives it the tag and no secret; it alone calls it.
    const callCfg = (parsed.on as Record<string, { inputs?: Record<string, { required?: boolean }>; secrets?: unknown }>).workflow_call;
    expect([callCfg?.inputs?.tag?.required, callCfg?.secrets]).toEqual([true, undefined]);
    const caller = readWorkflow("release.yml").parsed.jobs?.["install-check"] as unknown as Record<string, unknown>;
    expect(caller).toEqual({
      needs: ["meta", "sign-and-publish", "container"],
      permissions: { contents: "read" },
      uses: "./.github/workflows/install-check.yml",
      with: { tag: "${{ needs.meta.outputs.tag }}" },
    });
    expect(readdirSync(WORKFLOWS_DIR).filter(file => /\.ya?ml$/.test(file) && Object.values(readWorkflow(file).parsed.jobs ?? {}).some(job => String((job as { uses?: unknown }).uses ?? "").includes("/install-check.yml")))).toEqual(["release.yml"]);
    const dispatchCfg = (parsed.on as Record<string, { inputs?: Record<string, { required?: boolean }> }>).workflow_dispatch;
    expect(dispatchCfg?.inputs?.tag?.required).toBe(false);

    // Strictly read-only permissions, zero secrets, zero environments, never signs.
    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(stripped).not.toMatch(/\bsecrets\.[A-Za-z0-9_]+/);
    expect(workflowHasUngatedSigning("install-check.yml", parsed)).toBe(false);

    const jobs = parsed.jobs ?? {};
    expect(Object.keys(jobs).sort()).toEqual(["alpine", "container", "homebrew", "native", "resolve"]);

    for (const [name, job] of Object.entries(jobs)) {
      expect(job.permissions).toBeUndefined();
      expect(job.environment).toBeUndefined();
      // Never interpolate `${{ ... }}` directly into shell `run:` scripts (prevents tag/README injection).
      expect(allStepRuns(job)).not.toContain("${{");
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("actions/checkout@")) {
          // Never persist credentials and never check out an untrusted ref for a release.
          expect(step.with?.["persist-credentials"]).toBe(false);
          expect(step.with?.ref).toBeUndefined();
        }
      }
      if (name !== "resolve") {
        expect(needsList(job.needs)).toEqual(["resolve"]);
      }
    }

    // `resolve` calls extract-readme-install.ts --resolve, which takes a release's pinned tag alone when a release calls.
    expect(jobs.resolve?.if).toBeUndefined();
    expect(allStepRuns(jobs.resolve)).toContain("scripts/ci/extract-readme-install.ts --resolve");

    // `native` covers the macOS lane, or macos-26 (Apple silicon), ubuntu-latest (x64), ubuntu-24.04-arm (arm64) and verifies LaunchServices cleanup.
    const nativeMatrix = (jobs.native as unknown as { strategy?: { matrix?: { os?: string[] } } })?.strategy?.matrix?.os;
    expect(nativeMatrix).toEqual(["${{ vars.RUNNER_MACOS || 'macos-26' }}", "ubuntu-latest", "ubuntu-24.04-arm"]);
    const nativeRuns = allStepRuns(jobs.native);
    expect(nativeRuns).toContain("scripts/ci/extract-readme-install.ts --field install_cmd");
    expect(nativeRuns).toContain("scripts/ci/extract-readme-install.ts --field version_cmd");
    expect(nativeRuns).toContain("scripts/ci/extract-readme-install.ts --field start_cmd");
    expect(nativeRuns).toContain("scripts/ci/extract-readme-install.ts --field update_cmd");
    expect(nativeRuns).toContain("scripts/ci/extract-readme-install.ts --field uninstall_cmd");
    expect(nativeRuns).toContain('grep -Fq "avioos ${EXPECTED_VERSION} ("');
    expect(nativeRuns).toContain("TARGET_CHANNEL_LATEST_VERSION");
    expect(nativeRuns).toContain("scripts/macos/clean-launchservices.ts --expect-none");
    expect(nativeRuns).toContain("http://127.0.0.1:4280/health");
    expect(stripped).not.toContain("macos-latest");

    // `alpine`, `container`, and `homebrew` legs extract commands verbatim from README and check /health + clean removal.
    const alpineRuns = allStepRuns(jobs.alpine);
    expect(alpineRuns).toContain("alpine:3.21");
    expect(alpineRuns).toContain("scripts/ci/extract-readme-install.ts --field install_cmd");
    expect(alpineRuns).toContain('grep -Fq "avioos ${EXPECTED_VERSION} ("');
    expect(alpineRuns).toContain("update.managed");

    const containerRuns = allStepRuns(jobs.container);
    expect(containerRuns).toContain("scripts/ci/extract-readme-install.ts --field docker_pull_cmd");
    expect(containerRuns).toContain("scripts/ci/extract-readme-install.ts --field docker_version_cmd");
    expect(containerRuns).toContain('grep -Fq "avioos ${CHANNEL_LATEST_VERSION} ("');
    expect(containerRuns).toContain('if [ "${EXPECTED_VERSION}" != "${CHANNEL_LATEST_VERSION}" ]');
    expect(containerRuns).toContain("http://127.0.0.1:4280/health");
    expect(containerRuns).toContain("update.managed");

    const hbMatrix = (jobs.homebrew as unknown as { strategy?: { matrix?: { os?: string[] } } })?.strategy?.matrix?.os;
    expect(hbMatrix).toEqual(["${{ vars.RUNNER_MACOS || 'macos-26' }}", "ubuntu-latest"]);
    const hbIf = normalizeExpr(jobs.homebrew?.if);
    expect(hbIf).toContain("needs.resolve.outputs.homebrew_published == 'true'");
    expect(hbIf).toContain("needs.resolve.outputs.readme_has_homebrew == 'true'");
    const hbRuns = allStepRuns(jobs.homebrew);
    expect(hbRuns).toContain("HOMEBREW_VERSION_ERROR");
    expect(hbRuns).toContain('grep -Fq "avioos ${HOMEBREW_EXPECTED_VERSION} ("');
    expect(hbRuns).toContain("update.homebrew");
    expect(hbRuns).toContain("brew upgrade");
    expect(hbRuns).toContain("scripts/macos/clean-launchservices.ts --expect-none");
  });

  test("DI6, DI12: single pinned rustc version (no rust-toolchain.toml), Dockerfile vec-builder digest, and native-arm64 CI leg", () => {
    // No rust-toolchain.toml (prevents rustup auto-downloading a second copy on dev Macs / Mac runner).
    expect(existsSync(join(REPO_ROOT, "rust-toolchain.toml"))).toBe(false);

    // Dockerfile pins Rust builder by digest and matches PINNED_RUSTC_VERSION in build-vec.ts.
    const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    const rustPin = dockerfile.match(/^ARG RUST_VERSION=(\S+)$/m)?.[1];
    expect(rustPin).toBe(PINNED_RUSTC_VERSION);
    expect(dockerfile).toMatch(new RegExp(`^FROM --platform=\\$TARGETPLATFORM rust:${PINNED_RUSTC_VERSION.replaceAll(".", "\\.")}-slim-bookworm@sha256:[0-9a-f]{64} AS vec-builder$`, "m"));
    expect(dockerfile).toContain("/rootfs/usr/local/lib/avioos/libavioos_vec.so");

    // test.yml native-arm64 leg is secretless, read-only, and monitored by ci.
    const { parsed } = readWorkflow("test.yml");
    const armJob = parsed.jobs?.["native-arm64"];
    expect(armJob).toBeDefined();
    expect(armJob?.["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(armJob?.permissions).toBeUndefined();
    expect(armJob?.secrets).toBeUndefined();
    expect(needsList(parsed.jobs?.ci?.needs)).toContain("native-arm64");
    const armRuns = allStepRuns(armJob);
    expect(armRuns).toContain("docker build");
    expect(armRuns).toContain('"vector_scan":"native"');
    expect(armRuns).not.toContain("${{");
  });

  test("RT12: no Dockerfile RUN, workflow run:, or .sh script uses a `! ` negated statement under set -e", () => {
    const findNegatedStatements = (script: string): string[] => {
      const hits: string[] = [];
      const joined = script.replace(/\\\r?\n/g, " ");
      const lines = joined.split(/\r?\n/);
      const stmtBangRe = /(?:^|[;\n]|&&|\|\||\bthen\b|\bdo\b|\belse\b)[ \t]*![ \t]+[^\s=]/;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#")) continue;
        if (stmtBangRe.test(line)) hits.push(trimmed);
      }
      return hits;
    };

    // Self-checks: catches POSIX `set -e`-bypassing `! cmd | grep`, allows `if ! ...` and `test ! -e`.
    expect(findNegatedStatements("set -eu;\n  ! nm foo | grep bar;")).toEqual(["! nm foo | grep bar;"]);
    expect(findNegatedStatements("set -eu; ! readelf -d a | grep NEEDED;")).toEqual(["set -eu; ! readelf -d a | grep NEEDED;"]);
    expect(findNegatedStatements("if ! grep -q a b; then exit 1; fi")).toEqual([]);
    expect(findNegatedStatements("test ! -e /tmp/foo")).toEqual([]);
    expect(findNegatedStatements("find . \\( ! -type f ! -type d \\)")).toEqual([]);

    const offenders: string[] = [];

    // 1. Dockerfile RUN instructions
    const dfRaw = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    const dfJoined = dfRaw.replace(/\\\r?\n/g, " ");
    for (const line of dfJoined.split(/\r?\n/)) {
      const m = /^RUN\s+(.*)$/.exec(line.trim());
      if (m) {
        for (const hit of findNegatedStatements(m[1]!)) {
          offenders.push(`Dockerfile: ${hit}`);
        }
      }
    }

    // 2. All .github/workflows/*.yml run: steps
    for (const wfFile of readdirSync(WORKFLOWS_DIR).filter(f => f.endsWith(".yml") || f.endsWith(".yaml"))) {
      const { parsed } = readWorkflow(wfFile);
      for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (typeof step.run !== "string") continue;
          for (const hit of findNegatedStatements(step.run)) {
            offenders.push(`.github/workflows/${wfFile} (${jobName}): ${hit}`);
          }
        }
      }
    }

    // 3. All tracked/repo *.sh scripts (skip node_modules, .git, dist)
    const walkSh = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkSh(full);
        else if (entry.name.endsWith(".sh")) {
          const text = readFileSync(full, "utf8");
          for (const hit of findNegatedStatements(text)) {
            offenders.push(`${full.slice(REPO_ROOT.length + 1)}: ${hit}`);
          }
        }
      }
    };
    walkSh(REPO_ROOT);

    expect(offenders).toEqual([]);
  });
});
