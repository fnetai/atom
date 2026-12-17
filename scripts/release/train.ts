#!/usr/bin/env bun
// RT8, RT9, RT10: release-train gate run first in `release.yml`.
// Validates annotated tag format/notes, branch ancestry via GitHub's compare API, 7-day cadence
// measured by `published_at`, `Fixes: #<issue>` / `Patch: security|data-loss` overrides, and
// absence of open `release-blocker` issues.

import { appendFileSync, writeFileSync } from "node:fs";

export type TrainChannel = "beta" | "stable";
export type PatchKind = "security" | "data-loss";

export interface ParsedReleaseTag {
  tag: string;
  version: string;
  channel: TrainChannel;
}

export interface ValidatedTagMessage {
  notes: string;
  changes: string;
  hasFixes: boolean;
  patch: PatchKind | null;
}

export interface PublishedRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
}

export interface OpenBlocker {
  number: number;
  title: string;
}

export interface TrainApi {
  /** GitHub compare API status (`repos/<repo>/compare/<base>...<head>` -> `behind`, `identical`, `ahead`, `diverged`). */
  compare(base: string, head: string): Promise<string>;
  /** All releases from `repos/<repo>/releases`. */
  listReleases(): Promise<PublishedRelease[]>;
  /** Resolves a tag name (lightweight or annotated) to its target commit SHA. */
  resolveTagCommit(tag: string): Promise<string>;
  /** Open non-PR issues labelled `release-blocker`. */
  listReleaseBlockers(): Promise<OpenBlocker[]>;
}

export interface EvaluateTrainInput {
  tag: string;
  commitSha: string;
  tagType: string;
  message: string;
  now?: Date;
  api: TrainApi;
}

export interface TrainResult {
  tag: string;
  version: string;
  channel: TrainChannel;
  commit: string;
  notes: string;
  changes: string;
  override: "fixes" | PatchKind | null;
}

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const STABLE_TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const BETA_TAG_RE = /^v(\d+\.\d+\.\d+-beta\.\d+)$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FIXES_LINE_RE = /^Fixes:\s*#[1-9]\d*(?:\s*,\s*#[1-9]\d*)*\s*$/m;
const PATCH_LINE_RE = /^Patch:(.*)$/gm;

function assertValidRepo(repo: string): void {
  if (!REPO_RE.test(repo)) throw new Error(`Invalid repository name: ${repo}`);
  const [owner, name] = repo.split("/");
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw new Error(`Invalid repository name: ${repo}`);
  }
}

/** Parses a `v*` release tag into its version and train channel (`stable` or `beta`). */
export function parseReleaseTag(tag: string): ParsedReleaseTag {
  const stable = STABLE_TAG_RE.exec(tag);
  if (stable) return { tag, version: stable[1]!, channel: "stable" };
  const beta = BETA_TAG_RE.exec(tag);
  if (beta) return { tag, version: beta[1]!, channel: "beta" };
  throw new Error(`Invalid release tag '${tag}'. Expected vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-beta.N.`);
}

/** RT10: strips Markdown heading lines (`# ...`) from a tag message for plain-text `release.json` `changes`. */
export function extractReleaseChanges(message: string): string {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const body = lines.filter(line => !/^\s*#{1,6}\s+/.test(line));
  return body.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Strips an optional trailing PGP/SSH tag signature block from `git for-each-ref %(contents)`. */
export function stripTagSignature(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\n-----BEGIN (?:PGP|SSH) SIGNATURE-----[\s\S]*$/, "");
}

/** RT8, RT9, RT10: enforces annotated tag type, leading `## <version>` heading, non-empty notes, and valid overrides. */
export function validateAnnotatedTag(tagType: string, message: string, version: string): ValidatedTagMessage {
  if (tagType.trim() !== "tag") {
    throw new Error(`RT10: release tag must be an annotated tag (git tag -a --cleanup=verbatim), got object type '${tagType.trim() || "unknown"}'.`);
  }
  const notes = stripTagSignature(message).trim();
  if (notes === "") {
    throw new Error(`RT10: release tag message is empty; it must begin with '## ${version}' and describe the release.`);
  }
  const firstLine = notes.split("\n")[0] ?? "";
  if (firstLine !== `## ${version}`) {
    throw new Error(`RT10: release tag message must begin with '## ${version}' (got '${firstLine}').`);
  }
  const changes = extractReleaseChanges(notes);
  if (changes === "") {
    throw new Error(`RT10: release tag message has no notes beneath '## ${version}'.`);
  }

  const hasFixes = FIXES_LINE_RE.test(notes);
  let patch: PatchKind | null = null;
  const patchLines = [...notes.matchAll(PATCH_LINE_RE)];
  if (patchLines.length > 1) {
    throw new Error("RT9: at most one 'Patch:' directive is allowed in a release tag message.");
  }
  if (patchLines.length === 1) {
    const val = patchLines[0]![1]!.trim();
    if (val === "security" || val === "data-loss") {
      patch = val;
    } else {
      throw new Error(`RT9: unsupported 'Patch: ${val}' directive; expected 'Patch: security' or 'Patch: data-loss'.`);
    }
  }

  return { notes, changes, hasFixes, patch };
}

function newestPublishedMatching(releases: readonly PublishedRelease[], pattern: RegExp, excludeTag: string): (PublishedRelease & { publishedMs: number }) | null {
  let best: (PublishedRelease & { publishedMs: number }) | null = null;
  for (const rel of releases) {
    if (rel.draft || !rel.published_at || rel.tag_name === excludeTag) continue;
    if (!pattern.test(rel.tag_name)) continue;
    const ms = Date.parse(rel.published_at);
    if (Number.isNaN(ms)) continue;
    if (best === null || ms > best.publishedMs) {
      best = { ...rel, publishedMs: ms };
    }
  }
  return best;
}

function daysBetween(laterMs: number, earlierMs: number): string {
  return ((laterMs - earlierMs) / (24 * 60 * 60 * 1000)).toFixed(1);
}

/** Evaluates RT8, RT9, and RT10 rules for a release tag push. */
export async function evaluateTrain(input: EvaluateTrainInput): Promise<TrainResult> {
  const parsed = parseReleaseTag(input.tag);
  if (!SHA_RE.test(input.commitSha)) {
    throw new Error(`Invalid commit SHA: ${input.commitSha}`);
  }
  const commitSha = input.commitSha.toLowerCase();

  const validated = validateAnnotatedTag(input.tagType, input.message, parsed.version);
  const nowMs = (input.now ?? new Date()).getTime();

  if (parsed.channel === "beta") {
    if (validated.patch !== null) {
      throw new Error(`RT9: 'Patch: ${validated.patch}' is only valid on a stable release tag, not a beta tag.`);
    }
    // RT8: commit must be on `main` (`compare/main...<commit>` is `behind` or `identical`).
    const cmp = await input.api.compare("main", commitSha);
    if (cmp !== "behind" && cmp !== "identical") {
      throw new Error(`RT8: beta commit ${commitSha.slice(0, 12)} is not on main (compare/main...${commitSha.slice(0, 12)} = '${cmp}').`);
    }

    const releases = await input.api.listReleases();
    const newestBeta = newestPublishedMatching(releases, BETA_TAG_RE, parsed.tag);
    if (newestBeta !== null) {
      const elapsed = nowMs - newestBeta.publishedMs;
      if (elapsed < SEVEN_DAYS_MS && !validated.hasFixes) {
        throw new Error(
          `RT8: previous beta ${newestBeta.tag_name} was published ${daysBetween(nowMs, newestBeta.publishedMs)} days ago (< 7 days). Wait 7 days or include 'Fixes: #<issue>' in the tag message.`,
        );
      }
    }

    return {
      ...parsed,
      commit: commitSha.slice(0, 12),
      notes: validated.notes,
      changes: validated.changes,
      override: validated.hasFixes ? "fixes" : null,
    };
  }

  // Stable channel (RT9):
  const releases = await input.api.listReleases();

  if (validated.patch !== null) {
    // RT9 emergency patch: must descend from the last stable release (`compare/<last stable>...<commit>` is `ahead` or `identical`).
    const lastStable = newestPublishedMatching(releases, STABLE_TAG_RE, parsed.tag);
    if (lastStable === null) {
      throw new Error(`RT9: 'Patch: ${validated.patch}' requires an earlier published stable release.`);
    }
    const cmp = await input.api.compare(lastStable.tag_name, commitSha);
    if (cmp !== "ahead" && cmp !== "identical") {
      throw new Error(
        `RT9: patch commit ${commitSha.slice(0, 12)} does not descend from last stable ${lastStable.tag_name} (compare/${lastStable.tag_name}...${commitSha.slice(0, 12)} = '${cmp}').`,
      );
    }
    return {
      ...parsed,
      commit: commitSha.slice(0, 12),
      notes: validated.notes,
      changes: validated.changes,
      override: validated.patch,
    };
  }

  // Regular stable release (RT9): on main, no open `release-blocker`, tagged on newest beta's commit >= 7 days after published_at.
  const cmp = await input.api.compare("main", commitSha);
  if (cmp !== "behind" && cmp !== "identical") {
    throw new Error(`RT9: stable commit ${commitSha.slice(0, 12)} is not on main (compare/main...${commitSha.slice(0, 12)} = '${cmp}').`);
  }

  const blockers = await input.api.listReleaseBlockers();
  if (blockers.length > 0) {
    const list = blockers.map(b => `#${b.number}`).join(", ");
    throw new Error(`RT9: cannot cut stable release while open release-blocker issues exist: ${list}.`);
  }

  const newestBeta = newestPublishedMatching(releases, BETA_TAG_RE, parsed.tag);
  if (newestBeta === null) {
    throw new Error("RT9: stable release must be cut from a published beta that stood at least 7 days (no beta release found).");
  }
  const elapsed = nowMs - newestBeta.publishedMs;
  if (elapsed < SEVEN_DAYS_MS) {
    throw new Error(
      `RT9: newest beta ${newestBeta.tag_name} was published ${daysBetween(nowMs, newestBeta.publishedMs)} days ago; stable requires at least 7 days.`,
    );
  }
  const newestBetaCommit = (await input.api.resolveTagCommit(newestBeta.tag_name)).trim().toLowerCase();
  if (newestBetaCommit !== commitSha) {
    throw new Error(
      `RT9: stable tag ${parsed.tag} points to ${commitSha.slice(0, 12)}, which is not the commit of the newest beta ${newestBeta.tag_name} (${newestBetaCommit.slice(0, 12)}).`,
    );
  }

  return {
    ...parsed,
    commit: commitSha.slice(0, 12),
    notes: validated.notes,
    changes: validated.changes,
    override: null,
  };
}

function ghApiJson<T>(endpoint: string, options: { paginate?: boolean } = {}): T {
  const args = ["api"];
  if (options.paginate) args.push("--paginate", "--slurp");
  args.push(endpoint);
  const res = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const stdout = res.stdout.toString("utf8").trim();
  const stderr = res.stderr.toString("utf8").trim();
  if (res.exitCode !== 0) {
    throw new Error(`gh api ${endpoint} failed (exit ${res.exitCode}): ${stderr || stdout}`);
  }
  return JSON.parse(stdout) as T;
}

function makeGhTrainApi(repo: string): TrainApi {
  assertValidRepo(repo);
  return {
    async compare(base: string, head: string): Promise<string> {
      const data = ghApiJson<{ status: string }>(`repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
      return data.status;
    },
    async listReleases(): Promise<PublishedRelease[]> {
      const pages = ghApiJson<PublishedRelease[][]>(`repos/${repo}/releases?per_page=100`, { paginate: true });
      return pages.flat();
    },
    async resolveTagCommit(tag: string): Promise<string> {
      const ref = ghApiJson<{ object: { sha: string; type: string } }>(`repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
      let obj = ref.object;
      for (let hops = 0; obj.type === "tag" && hops < 5; hops++) {
        if (!SHA_RE.test(obj.sha)) throw new Error(`Invalid tag object SHA for ${tag}: ${obj.sha}`);
        const tagObj = ghApiJson<{ object: { sha: string; type: string } }>(`repos/${repo}/git/tags/${obj.sha}`);
        obj = tagObj.object;
      }
      if (obj.type !== "commit" || !SHA_RE.test(obj.sha)) {
        throw new Error(`Tag ${tag} resolved to unexpected object: ${obj.type} (${obj.sha})`);
      }
      return obj.sha;
    },
    async listReleaseBlockers(): Promise<OpenBlocker[]> {
      const pages = ghApiJson<Array<Array<{ number: number; title: string; pull_request?: unknown }>>>(
        `repos/${repo}/issues?labels=release-blocker&state=open&per_page=100`,
        { paginate: true },
      );
      return pages
        .flat()
        .filter(item => item.pull_request === undefined)
        .map(item => ({ number: item.number, title: item.title }));
    },
  };
}

function readGitTagMetadata(tag: string): { tagType: string; message: string } {
  // Always validate release tag syntax before passing ref to git (prevents glob/option injection).
  parseReleaseTag(tag);
  const ref = `refs/tags/${tag}`;
  const typeRes = Bun.spawnSync(["git", "cat-file", "-t", "--", ref], { stdout: "pipe", stderr: "pipe" });
  if (typeRes.exitCode !== 0) {
    throw new Error(`git cat-file -t ${ref} failed: ${typeRes.stderr.toString("utf8").trim()}`);
  }
  const tagType = typeRes.stdout.toString("utf8").trim();
  const msgRes = Bun.spawnSync(["git", "for-each-ref", "--format=%(contents)", "--", ref], { stdout: "pipe", stderr: "pipe" });
  if (msgRes.exitCode !== 0) {
    throw new Error(`git for-each-ref ${ref} failed: ${msgRes.stderr.toString("utf8").trim()}`);
  }
  return { tagType, message: msgRes.stdout.toString("utf8") };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const tag = flag("--tag") ?? process.env.GITHUB_REF_NAME;
  const sha = flag("--sha") ?? process.env.GITHUB_SHA;
  const repo = flag("--repo") ?? process.env.GITHUB_REPOSITORY;
  const outNotes = flag("--out-notes");
  const outChanges = flag("--out-changes");
  const githubOut = flag("--github-output");
  const extractOnly = args.includes("--extract-only");

  if (!tag || (!extractOnly && (!sha || !repo))) {
    console.error(
      "Usage: bun scripts/release/train.ts --tag <v...> [--sha <commit-sha> --repo <owner/repo> | --extract-only] [--out-notes <file>] [--out-changes <file>] [--github-output <file>]",
    );
    process.exit(2);
  }

  try {
    const parsed = parseReleaseTag(tag);
    const { tagType, message } = readGitTagMetadata(parsed.tag);
    if (extractOnly) {
      const validated = validateAnnotatedTag(tagType, message, parsed.version);
      if (outNotes) writeFileSync(outNotes, `${validated.notes}\n`, "utf8");
      if (outChanges) writeFileSync(outChanges, `${validated.changes}\n`, "utf8");
      console.log(JSON.stringify({ tag: parsed.tag, version: parsed.version, channel: parsed.channel }));
      process.exit(0);
    }
    const result = await evaluateTrain({
      tag: parsed.tag,
      commitSha: sha!,
      tagType,
      message,
      api: makeGhTrainApi(repo!),
    });
    if (outNotes) writeFileSync(outNotes, `${result.notes}\n`, "utf8");
    if (outChanges) writeFileSync(outChanges, `${result.changes}\n`, "utf8");
    if (githubOut) {
      appendFileSync(
        githubOut,
        `tag=${result.tag}\nversion=${result.version}\nchannel=${result.channel}\ncommit=${result.commit}\n`,
        "utf8",
      );
    }
    console.log(JSON.stringify({ tag: result.tag, version: result.version, channel: result.channel, override: result.override }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
