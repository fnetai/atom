#!/usr/bin/env bun
// RT7: checks whether `targetSha` is already the commit of the newest `dev-N` tag.
// Exits 0 and writes `due=true|false` to GITHUB_OUTPUT (if provided).

import { appendFileSync } from "node:fs";

export interface GitMatchingRef {
  ref: string;
  object: {
    sha: string;
    type: string;
  };
}

export interface NewestDevTag {
  tag: string;
  number: number;
  commitSha: string;
}

export interface DevDueDecision {
  due: boolean;
  newestTag: string | null;
  newestSha: string | null;
  reason: string;
}

const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function assertValidRepo(repo: string): void {
  if (!REPO_RE.test(repo)) throw new Error(`Invalid repository name: ${repo}`);
  const [owner, name] = repo.split("/");
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw new Error(`Invalid repository name: ${repo}`);
  }
}

/** Parses `refs/tags/dev-<N>` or `dev-<N>` into its integer `N`, or null for anything else. */
export function parseDevTagNumber(ref: string): number | null {
  const match = /^(?:refs\/tags\/)?dev-(\d+)$/.exec(ref.trim());
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) ? num : null;
}

/** Selects the ref with the highest integer `N` among `refs/tags/dev-<N>`. */
export function selectNewestDevRef(refs: readonly GitMatchingRef[]): { tag: string; number: number; object: { sha: string; type: string } } | null {
  let best: { tag: string; number: number; object: { sha: string; type: string } } | null = null;
  for (const item of refs) {
    const num = parseDevTagNumber(item.ref);
    if (num === null) continue;
    if (best === null || num > best.number) {
      best = { tag: `dev-${num}`, number: num, object: item.object };
    }
  }
  return best;
}

/** RT7: dev release is due iff `targetSha` is not the commit of the newest `dev-N` tag. */
export function evaluateDevDue(targetSha: string, newest: NewestDevTag | null): DevDueDecision {
  const normalized = targetSha.trim().toLowerCase();
  if (!SHA_RE.test(normalized)) {
    throw new Error(`Invalid commit SHA: ${targetSha}`);
  }
  if (newest === null) {
    return {
      due: true,
      newestTag: null,
      newestSha: null,
      reason: `no prior dev-N tag found; releasing ${normalized.slice(0, 12)}`,
    };
  }
  const newestSha = newest.commitSha.trim().toLowerCase();
  if (!SHA_RE.test(newestSha)) {
    throw new Error(`Invalid commit SHA for ${newest.tag}: ${newest.commitSha}`);
  }
  if (newestSha === normalized) {
    return {
      due: false,
      newestTag: newest.tag,
      newestSha,
      reason: `commit ${normalized.slice(0, 12)} is already released as ${newest.tag}`,
    };
  }
  return {
    due: true,
    newestTag: newest.tag,
    newestSha,
    reason: `commit ${normalized.slice(0, 12)} differs from newest dev tag ${newest.tag} (${newestSha.slice(0, 12)})`,
  };
}

export interface DevDueApi {
  listDevRefs(): Promise<GitMatchingRef[]>;
  peelTag(tagObjectSha: string): Promise<{ sha: string; type: string }>;
}

/** Resolves the newest `dev-N` tag's target commit SHA (peeling annotated tag objects) and decides whether a dev build is due. */
export async function checkDevDue(targetSha: string, api: DevDueApi): Promise<DevDueDecision> {
  const refs = await api.listDevRefs();
  const picked = selectNewestDevRef(refs);
  if (picked === null) return evaluateDevDue(targetSha, null);

  let obj = picked.object;
  for (let hops = 0; obj.type === "tag" && hops < 5; hops++) {
    obj = await api.peelTag(obj.sha);
  }
  if (obj.type !== "commit") {
    throw new Error(`Tag ${picked.tag} resolved to unexpected git object type: ${obj.type}`);
  }
  return evaluateDevDue(targetSha, { tag: picked.tag, number: picked.number, commitSha: obj.sha });
}

function ghApiJson<T>(endpoint: string, options: { paginate?: boolean; allow404?: boolean } = {}): T | null {
  const args = ["api"];
  if (options.paginate) args.push("--paginate", "--slurp");
  args.push(endpoint);
  const res = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const stdout = res.stdout.toString("utf8").trim();
  const stderr = res.stderr.toString("utf8").trim();
  if (res.exitCode !== 0) {
    if (options.allow404 && (/HTTP 404\b/i.test(stderr) || stdout.includes('"status":"404"'))) {
      return null;
    }
    throw new Error(`gh api ${endpoint} failed (exit ${res.exitCode}): ${stderr || stdout}`);
  }
  if (stdout === "") return null;
  return JSON.parse(stdout) as T;
}

function makeGhDevDueApi(repo: string): DevDueApi {
  assertValidRepo(repo);
  return {
    async listDevRefs(): Promise<GitMatchingRef[]> {
      const pages = ghApiJson<GitMatchingRef[][]>(`repos/${repo}/git/matching-refs/tags/dev-`, { paginate: true, allow404: true });
      if (pages === null) return [];
      return pages.flat();
    },
    async peelTag(tagObjectSha: string): Promise<{ sha: string; type: string }> {
      if (!SHA_RE.test(tagObjectSha)) throw new Error(`Invalid tag object SHA: ${tagObjectSha}`);
      const tagObj = ghApiJson<{ object: { sha: string; type: string } }>(`repos/${repo}/git/tags/${tagObjectSha}`);
      if (!tagObj?.object) throw new Error(`Could not peel tag object ${tagObjectSha}`);
      return tagObj.object;
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const sha = flag("--sha") ?? process.env.GITHUB_SHA;
  const repo = flag("--repo") ?? process.env.GITHUB_REPOSITORY;
  const outFile = flag("--github-output") ?? process.env.GITHUB_OUTPUT;

  if (!sha || !repo) {
    console.error("Usage: bun scripts/release/dev-due.ts --sha <commit-sha> --repo <owner/repo> [--github-output <file>]");
    process.exit(2);
  }

  const decision = await checkDevDue(sha, makeGhDevDueApi(repo));
  if (outFile) {
    const safeReason = decision.reason.replace(/[\r\n]+/g, " ").trim();
    appendFileSync(outFile, `due=${decision.due}\nreason=${safeReason}\n`, "utf8");
  }
  console.log(JSON.stringify(decision));
}
