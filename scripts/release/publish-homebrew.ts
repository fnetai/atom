#!/usr/bin/env bun
// DI11: publishes the rendered Homebrew formula (`Formula/avioos.rb`) to `fnetai/homebrew-tap`
// via the GitHub Contents API using `HOMEBREW_TAP_TOKEN` strictly from the environment (never argv).
// - Runs on `stable` and `beta` releases (never `dev`).
// - Validates every archive URL and SHA-256 inside the formula before publishing.
// - Never downgrades/overwrites a live `stable` formula in the tap with a `beta` release,
//   and never downgrades a newer version in the same channel.
// - Enforces strict `https://api.github.com` host, `redirect: "error"`, and 30s timeout.
// - Atomic SHA-guarded PUT; idempotent when formula content is unchanged.

import { readFileSync } from "node:fs";
import { compareVersions, isStrictHttpsUrl, parseVersion, versionMatchesChannel } from "../../src/cli/release";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FORMULA_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.rb$/;
const FORMULA_VERSION_RE = /^\s*version\s+"([^"\r\n]+)"\s*$/gm;
const FORMULA_URL_RE = /^\s*url\s+"([^"\r\n]+)"\s*$/gm;
const FORMULA_SHA256_RE = /^\s*sha256\s+"([^"\r\n]+)"\s*$/gm;
const SHA256_RE = /^[0-9a-f]{64}$/;
const API_TIMEOUT_MS = 30_000;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PublishHomebrewInput {
  formula: string;
  version: string;
  channel: "stable" | "beta";
  token: string;
  sourceRepo?: string;
  tapRepo?: string;
  formulaPath?: string;
  apiBase?: string;
}

export interface PublishHomebrewResult {
  published: boolean;
  reason: "created" | "updated" | "unchanged" | "stable-already-published" | "older-than-published";
  tapRepo: string;
  formulaPath: string;
  existingVersion?: string;
  commitSha?: string;
}

function assertValidRepo(repo: string, label: string): void {
  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid ${label} repository: ${repo}`);
  }
  const [owner, name] = repo.split("/");
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw new Error(`Invalid ${label} repository: ${repo}`);
  }
}

function assertValidFormulaPath(path: string): void {
  if (!FORMULA_PATH_RE.test(path) || path.split("/").some(seg => seg === "." || seg === "..")) {
    throw new Error(`Invalid Homebrew formula path: ${path}`);
  }
}

function assertValidApiBase(rawBase: string): string {
  const cleaned = rawBase.replace(/\/+$/, "");
  if (!isStrictHttpsUrl(cleaned)) {
    throw new Error(`Invalid GitHub API base URL (must be https:// without credentials): ${rawBase}`);
  }
  const parsed = new URL(cleaned);
  if (parsed.hostname !== "api.github.com" || parsed.port !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`Untrusted GitHub API base URL (expected https://api.github.com): ${rawBase}`);
  }
  return "https://api.github.com";
}

/** Extracts `version "..."` from a rendered Ruby Homebrew formula (or null if absent/ambiguous). */
export function extractFormulaVersion(formulaText: string): string | null {
  const matches = [...formulaText.matchAll(FORMULA_VERSION_RE)];
  if (matches.length !== 1) return null;
  return matches[0]![1]!.trim();
}

function assertSafeFormula(formula: string, version: string, sourceRepo: string): void {
  if (!formula.includes("class Avioos < Formula") || formula.includes("\0")) {
    throw new Error("Rendered formula does not look like a valid Formula/avioos.rb");
  }
  const versionMatches = [...formula.matchAll(FORMULA_VERSION_RE)];
  if (versionMatches.length !== 1 || versionMatches[0]![1]!.trim() !== version) {
    throw new Error(`Formula version does not match release version '${version}' (found ${versionMatches.length} version declaration(s))`);
  }
  const urlMatches = [...formula.matchAll(FORMULA_URL_RE)];
  if (urlMatches.length < 3) {
    throw new Error(`Formula must declare at least 3 release archive URLs (found ${urlMatches.length})`);
  }
  const expectedPrefix = `https://github.com/${sourceRepo}/releases/download/v${version}/avioos-`;
  for (const m of urlMatches) {
    const u = m[1]!;
    if (!isStrictHttpsUrl(u) || !u.startsWith(expectedPrefix) || /\s/.test(u)) {
      throw new Error(`Formula contains untrusted archive URL '${u}' (expected prefix '${expectedPrefix}')`);
    }
  }
  const shaMatches = [...formula.matchAll(FORMULA_SHA256_RE)];
  if (shaMatches.length !== urlMatches.length) {
    throw new Error(`Formula sha256 count (${shaMatches.length}) does not match url count (${urlMatches.length})`);
  }
  for (const m of shaMatches) {
    if (!SHA256_RE.test(m[1]!)) {
      throw new Error(`Formula contains invalid sha256 '${m[1]!}'`);
    }
  }
}

function sanitizeErrorSnippet(raw: string, token: string): string {
  const scrubbed = token !== "" ? raw.replaceAll(token, "[redacted]") : raw;
  return scrubbed.replace(/\s+/g, " ").trim().slice(0, 240);
}

/** Publishes `Formula/avioos.rb` to `fnetai/homebrew-tap` via GitHub's Contents API. */
export async function publishHomebrewFormula(
  input: PublishHomebrewInput,
  fetchImpl: FetchFn = fetch,
): Promise<PublishHomebrewResult> {
  const sourceRepo = input.sourceRepo ?? "fnetai/atom";
  const tapRepo = input.tapRepo ?? "fnetai/homebrew-tap";
  const formulaPath = input.formulaPath ?? "Formula/avioos.rb";
  const apiBase = assertValidApiBase(input.apiBase ?? "https://api.github.com");

  if (input.channel !== "stable" && input.channel !== "beta") {
    throw new Error(`Homebrew publishing only supports stable or beta channels (got ${String(input.channel)})`);
  }
  if (parseVersion(input.version) === null || !versionMatchesChannel(input.version, input.channel)) {
    throw new Error(`Invalid release version '${input.version}' for channel '${input.channel}'`);
  }
  assertValidRepo(sourceRepo, "source");
  assertValidRepo(tapRepo, "Homebrew tap");
  assertValidFormulaPath(formulaPath);

  const token = input.token.trim();
  if (token === "") {
    throw new Error("Missing HOMEBREW_TAP_TOKEN in environment");
  }
  assertSafeFormula(input.formula, input.version, sourceRepo);

  const encodedPath = formulaPath.split("/").map(encodeURIComponent).join("/");
  const endpoint = `${apiBase}/repos/${tapRepo}/contents/${encodedPath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "avioos-release",
  };

  let existingSha: string | undefined;
  let existingContent: string | undefined;

  const getRes = await fetchImpl(endpoint, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (getRes.status === 200) {
    const body = (await getRes.json()) as { sha?: unknown; content?: unknown; encoding?: unknown };
    if (typeof body.sha !== "string" || !/^[0-9a-f]{40}$/i.test(body.sha)) {
      throw new Error(`Unexpected SHA in GitHub Contents API response for ${tapRepo}/${formulaPath}`);
    }
    if (body.encoding !== "base64" || typeof body.content !== "string") {
      throw new Error(`Unexpected content encoding in GitHub Contents API response for ${tapRepo}/${formulaPath}`);
    }
    existingSha = body.sha;
    existingContent = Buffer.from(body.content.replace(/\s+/g, ""), "base64").toString("utf8");
  } else if (getRes.status !== 404) {
    const text = sanitizeErrorSnippet(await getRes.text(), token);
    throw new Error(`GitHub Contents API GET ${tapRepo}/${formulaPath} failed (HTTP ${getRes.status}): ${text}`);
  }

  if (existingContent !== undefined) {
    const existingVersion = extractFormulaVersion(existingContent);
    const parsedExisting = existingVersion !== null ? parseVersion(existingVersion) : null;
    if (input.channel === "beta") {
      if (parsedExisting === null) {
        throw new Error(`Cannot determine existing formula version in ${tapRepo}/${formulaPath}; refusing beta overwrite`);
      }
      if (parsedExisting.preKind === "stable") {
        return {
          published: false,
          reason: "stable-already-published",
          tapRepo,
          formulaPath,
          existingVersion: existingVersion!,
        };
      }
    }
    if (existingContent === input.formula) {
      return {
        published: false,
        reason: "unchanged",
        tapRepo,
        formulaPath,
      };
    }
    if (parsedExisting !== null && compareVersions(input.version, existingVersion!) < 0) {
      return {
        published: false,
        reason: "older-than-published",
        tapRepo,
        formulaPath,
        existingVersion: existingVersion!,
      };
    }
  }

  const putPayload = {
    message: `avioos ${input.version}`,
    content: Buffer.from(input.formula, "utf8").toString("base64"),
    ...(existingSha !== undefined ? { sha: existingSha } : {}),
  };

  const putRes = await fetchImpl(endpoint, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(putPayload),
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (putRes.status !== 200 && putRes.status !== 201) {
    const text = sanitizeErrorSnippet(await putRes.text(), token);
    throw new Error(`GitHub Contents API PUT ${tapRepo}/${formulaPath} failed (HTTP ${putRes.status}): ${text}`);
  }

  const putBody = (await putRes.json()) as { commit?: { sha?: unknown } };
  const commitSha = typeof putBody.commit?.sha === "string" ? putBody.commit.sha : undefined;
  return {
    published: true,
    reason: existingSha !== undefined ? "updated" : "created",
    tapRepo,
    formulaPath,
    ...(commitSha ? { commitSha } : {}),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const formulaFile = getFlag("--formula");
  const version = getFlag("--version");
  const channel = getFlag("--channel");
  const sourceRepo = getFlag("--source-repo");
  const tapRepo = getFlag("--tap-repo");
  const formulaPath = getFlag("--formula-path");

  if (!formulaFile || !version || (channel !== "stable" && channel !== "beta")) {
    console.error(
      "Usage: bun scripts/release/publish-homebrew.ts --formula <path> --version <ver> --channel <stable|beta> [--source-repo fnetai/atom] [--tap-repo fnetai/homebrew-tap] [--formula-path Formula/avioos.rb]",
    );
    process.exit(2);
  }

  const token = process.env.HOMEBREW_TAP_TOKEN ?? "";
  if (token.trim() === "") {
    console.error("Missing required secret in environment: HOMEBREW_TAP_TOKEN");
    process.exit(1);
  }

  try {
    const formula = readFileSync(formulaFile, "utf8");
    const result = await publishHomebrewFormula({
      formula,
      version,
      channel,
      token,
      ...(sourceRepo ? { sourceRepo } : {}),
      ...(tapRepo ? { tapRepo } : {}),
      ...(formulaPath ? { formulaPath } : {}),
    });
    console.log(JSON.stringify(result));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
