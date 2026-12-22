#!/usr/bin/env bun
// DI11 (#226): extracts verbatim commands from README.md's `## Installing avioos` section
// and resolves the release + Homebrew tap targets for `.github/workflows/install-check.yml`.
// Keeping README extraction in one tested script prevents documentation and CI from drifting apart.

import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type ReleaseChannel = "beta" | "stable";

export type FetchFn = (
  input: string | URL,
  init?: { method?: string; headers?: Record<string, string>; redirect?: "follow" | "error" | "manual"; signal?: AbortSignal },
) => Promise<Response>;

export interface ReadmeInstallCommands {
  channel: ReleaseChannel;
  installCmd: string;
  versionCmd: string;
  startCmd: string;
  updateCmd: string;
  uninstallCmd: string;
  homebrewInstallCmd: string | null;
  homebrewUpgradeCmd: string | null;
  homebrewUninstallCmd: string | null;
  dockerVersionCmd: string;
  dockerImage: string;
  dockerPullCmd: string;
}

export interface InstallCheckPlan {
  channel: ReleaseChannel;
  channelLatestVersion: string;
  targetChannelLatestVersion: string;
  defaultInstallVersion: string;
  expectedVersion: string;
  pinVersion: string;
  readmeHasHomebrew: boolean;
  homebrewPublished: boolean;
  homebrewExpectedVersion: string;
  homebrewVersionError: string;
  dockerImage: string;
}

export interface ResolvePlanOptions {
  commands: ReadmeInstallCommands;
  eventName: "workflow_run" | "workflow_dispatch";
  workflowRunTag?: string;
  dispatchTag?: string;
  repo?: string;
  tapRepo?: string;
  releaseHost?: string;
  rawHost?: string;
  fetchImpl?: FetchFn;
}

const PINNED_TAG_RE = /^v(\d+\.\d+\.\d+(?:-beta\.\d+)?)$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const CONTROL_OR_NEWLINE_RE = /[\x00-\x1f\x7f]/;
const INSTALL_CMD_RE =
  /^curl --proto '=https' --proto-redir '=https' --tlsv1\.2 -fsSL https:\/\/github\.com\/fnetai\/atom\/releases\/download\/(beta|stable)\/install\.sh \| sh$/;
const DOCKER_VERSION_CMD_RE = /^docker run --rm (ghcr\.io\/fnetai\/avioos:(beta|stable)) --version$/;
const HOMEBREW_INSTALL_RE = /^brew install fnetai\/tap\/avioos$/;
const HOMEBREW_UPGRADE_RE = /^brew upgrade (?:fnetai\/tap\/)?avioos$/;
const HOMEBREW_UNINSTALL_RE = /^brew uninstall (?:fnetai\/tap\/)?avioos$/;

const MAX_REMOTE_BYTES = 64 * 1024;
const MAX_REDIRECT_HOPS = 5;
const REQUEST_TIMEOUT_MS = 30_000;

function isValidRepo(value: string): boolean {
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  return parts.every(seg => seg !== "" && seg !== "." && seg !== ".." && REPO_SEGMENT_RE.test(seg));
}

function isAllowedGithubHost(hostname: string): boolean {
  return hostname === "github.com" || hostname === "raw.githubusercontent.com" || hostname.endsWith(".githubusercontent.com");
}

function extractSection(markdown: string, heading: string, level: 2 | 3): string | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const prefix = "#".repeat(level);
  const lines = normalized.split("\n");
  const targetLine = `${prefix} ${heading}`;
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === targetLine) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx < 0) return null;

  const stopRe = level === 2 ? /^##\s+/ : /^#{2,3}\s+/;
  let inFence = false;
  let endIdx = lines.length;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && stopRe.test(line)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

function extractShBlocks(section: string): string[] {
  const lines = section.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let collecting = false;
  let current: string[] = [];
  for (const line of lines) {
    if (!collecting) {
      if (/^\s*```(?:sh|bash)\s*$/.test(line)) {
        collecting = true;
        current = [];
      }
      continue;
    }
    if (/^\s*```\s*$/.test(line)) {
      blocks.push(current.join("\n").trim());
      collecting = false;
      current = [];
      continue;
    }
    current.push(line);
  }
  return blocks;
}

function assertSingleSafeLine(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === "" || CONTROL_OR_NEWLINE_RE.test(trimmed)) {
    throw new Error(`${label} must be a non-empty single line without control characters`);
  }
  return trimmed;
}

/** Extracts and validates all install, check, start, update, uninstall, and container commands from README.md. */
export function extractReadmeInstallCommands(readmeText: string): ReadmeInstallCommands {
  const installSection = extractSection(readmeText, "Installing avioos", 2);
  if (installSection === null) {
    throw new Error("README.md is missing `## Installing avioos` section");
  }
  if (installSection.includes("<version>")) {
    throw new Error("README.md `## Installing avioos` must not contain `<version>` placeholders");
  }

  const unixSection = extractSection(installSection, "macOS & Linux", 3);
  if (unixSection === null) {
    throw new Error("README.md `## Installing avioos` is missing `### macOS & Linux`");
  }
  const unixBlocks = extractShBlocks(unixSection);

  const installBlock = unixBlocks.find(b => b.startsWith("curl "));
  if (!installBlock) {
    throw new Error("README.md `### macOS & Linux` is missing a fenced `curl ... | sh` install command");
  }
  const installCmd = assertSingleSafeLine(installBlock, "installCmd");
  const installMatch = INSTALL_CMD_RE.exec(installCmd);
  if (!installMatch) {
    throw new Error(
      `README.md install command does not match exact hardened HTTPS channel installer shape: ${installCmd}`,
    );
  }
  const channel = installMatch[1] as ReleaseChannel;

  const versionBlock = unixBlocks.find(b => b === "avioos --version");
  if (!versionBlock) {
    throw new Error("README.md `### macOS & Linux` is missing `avioos --version`");
  }

  const startLines = unixBlocks
    .flatMap(b => b.split("\n").map(l => l.trim()))
    .filter(l => l === "avioos start");
  if (startLines.length === 0) {
    throw new Error("README.md `### macOS & Linux` is missing `avioos start`");
  }

  const updateBlock = unixBlocks.find(b => b === "avioos update");
  if (!updateBlock) {
    throw new Error("README.md `### macOS & Linux` is missing `avioos update`");
  }

  const uninstallBlock = unixBlocks.find(b => b === "avioos uninstall");
  if (!uninstallBlock) {
    throw new Error("README.md `### macOS & Linux` is missing `avioos uninstall`");
  }

  const pkgSection = extractSection(installSection, "Package managers", 3);
  if (pkgSection === null) {
    throw new Error("README.md `## Installing avioos` is missing `### Package managers`");
  }
  const pkgLines = extractShBlocks(pkgSection)
    .flatMap(b => b.split("\n").map(l => l.trim()))
    .filter(Boolean);

  let homebrewInstallCmd: string | null = null;
  let homebrewUpgradeCmd: string | null = null;
  let homebrewUninstallCmd: string | null = null;
  for (const line of pkgLines) {
    if (line.startsWith("brew install ")) {
      if (!HOMEBREW_INSTALL_RE.test(line)) {
        throw new Error(`Unexpected Homebrew install command in README.md: ${line}`);
      }
      homebrewInstallCmd = line;
    } else if (line.startsWith("brew upgrade ")) {
      if (!HOMEBREW_UPGRADE_RE.test(line)) {
        throw new Error(`Unexpected Homebrew upgrade command in README.md: ${line}`);
      }
      homebrewUpgradeCmd = line;
    } else if (line.startsWith("brew uninstall ")) {
      if (!HOMEBREW_UNINSTALL_RE.test(line)) {
        throw new Error(`Unexpected Homebrew uninstall command in README.md: ${line}`);
      }
      homebrewUninstallCmd = line;
    }
  }
  const hasAnyBrew = homebrewInstallCmd !== null || homebrewUpgradeCmd !== null || homebrewUninstallCmd !== null;
  if (hasAnyBrew && (homebrewInstallCmd === null || homebrewUpgradeCmd === null || homebrewUninstallCmd === null)) {
    throw new Error(
      "README.md `### Package managers` must list all three Homebrew commands (`brew install`, `brew upgrade`, `brew uninstall`) together",
    );
  }

  const dockerSection = extractSection(installSection, "Docker", 3);
  if (dockerSection === null) {
    throw new Error("README.md `## Installing avioos` is missing `### Docker`");
  }
  const dockerBlocks = extractShBlocks(dockerSection);
  const dockerVersionBlock = dockerBlocks.find(b => DOCKER_VERSION_CMD_RE.test(b));
  if (!dockerVersionBlock) {
    throw new Error("README.md `### Docker` is missing `docker run --rm ghcr.io/fnetai/avioos:<channel> --version`");
  }
  const dockerVersionCmd = assertSingleSafeLine(dockerVersionBlock, "dockerVersionCmd");
  const dockerMatch = DOCKER_VERSION_CMD_RE.exec(dockerVersionCmd)!;
  const dockerImage = dockerMatch[1]!;
  const dockerChannel = dockerMatch[2] as ReleaseChannel;
  if (dockerChannel !== channel) {
    throw new Error(
      `README.md channel mismatch: macOS & Linux uses "${channel}" while Docker uses "${dockerChannel}"`,
    );
  }

  const expectedPull = `docker pull ${dockerImage}`;
  const dockerPullLine = dockerBlocks
    .flatMap(b => b.split("\n").map(l => l.trim()))
    .find(l => l === expectedPull);
  if (!dockerPullLine) {
    throw new Error(`README.md \`### Docker\` is missing \`${expectedPull}\``);
  }

  return {
    channel,
    installCmd,
    versionCmd: versionBlock,
    startCmd: startLines[0]!,
    updateCmd: updateBlock,
    uninstallCmd: uninstallBlock,
    homebrewInstallCmd,
    homebrewUpgradeCmd,
    homebrewUninstallCmd,
    dockerVersionCmd,
    dockerImage,
    dockerPullCmd: dockerPullLine,
  };
}

function assertHttpsOrigin(origin: string, allowedHosts: readonly string[], label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`${label} is not a valid URL: ${origin}`);
  }
  if (
    parsed.protocol !== "https:" ||
    !allowedHosts.includes(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(`${label} must be one of ${allowedHosts.map(h => `https://${h}`).join(", ")} (got ${origin})`);
  }
  return `https://${parsed.hostname}`;
}

function assertAllowedGithubUrl(url: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL: ${url}`);
  }
  if (
    parsed.protocol !== "https:" ||
    !isAllowedGithubHost(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    throw new Error(`${label} must be an HTTPS GitHub URL without credentials or custom port (got ${url})`);
  }
  return parsed;
}

async function readBoundedResponseText(res: Response, url: string): Promise<string> {
  const clHeader = res.headers.get("content-length");
  if (clHeader !== null && clHeader.trim() !== "") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > MAX_REMOTE_BYTES) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancel errors.
      }
      throw new Error(`Response from ${url} declared ${declared} bytes (max ${MAX_REMOTE_BYTES})`);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_REMOTE_BYTES) {
      throw new Error(`Response from ${url} exceeded ${MAX_REMOTE_BYTES} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_REMOTE_BYTES) {
        await reader.cancel();
        throw new Error(`Response from ${url} exceeded ${MAX_REMOTE_BYTES} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Fetches an HTTPS GitHub URL with manual redirect validation (<= 5 hops, HTTPS + GitHub hosts only) and streaming 64 KiB cap. */
export async function fetchTextBounded(url: string, fetchImpl: FetchFn): Promise<{ status: number; text: string }> {
  let current = assertAllowedGithubUrl(url, "fetch URL").href;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetchImpl(current, {
      method: "GET",
      headers: { "User-Agent": "avioos-install-check" },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.url) {
      assertAllowedGithubUrl(res.url, "response URL");
    }
    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancel errors.
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`Too many redirects fetching ${url} (max ${MAX_REDIRECT_HOPS})`);
      }
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`Redirect response (${res.status}) from ${current} missing Location header`);
      }
      const resolved = new URL(location, current).href;
      current = assertAllowedGithubUrl(resolved, "redirect Location").href;
      continue;
    }
    const text = await readBoundedResponseText(res, current);
    return { status: res.status, text };
  }
  throw new Error(`Too many redirects fetching ${url}`);
}

async function fetchChannelVersion(
  releaseHost: string,
  repo: string,
  channel: ReleaseChannel,
  fetchImpl: FetchFn,
): Promise<string | null> {
  const url = `${releaseHost}/${repo}/releases/download/${channel}/release.json`;
  const { status, text } = await fetchTextBounded(url, fetchImpl);
  if (status === 404) return null;
  if (status !== 200) {
    throw new Error(`Failed to fetch ${url}: HTTP ${status}`);
  }
  let data: { version?: unknown; channel?: unknown };
  try {
    data = JSON.parse(text) as { version?: unknown; channel?: unknown };
  } catch {
    throw new Error(`Invalid JSON in ${url}`);
  }
  if (data.channel !== channel) {
    throw new Error(`Channel mismatch in ${url}: expected "${channel}", got ${JSON.stringify(data.channel)}`);
  }
  if (typeof data.version !== "string" || !VERSION_RE.test(data.version)) {
    throw new Error(`Invalid version in ${url}: ${JSON.stringify(data.version)}`);
  }
  if (channel === "stable" && data.version.includes("-")) {
    throw new Error(`Stable channel ${url} contains prerelease version ${data.version}`);
  }
  return data.version;
}

export function extractFormulaVersion(formula: string): string {
  const matches = [...formula.matchAll(/^\s*version\s+"([^"\r\n]+)"\s*$/gm)];
  if (matches.length !== 1) {
    throw new Error(`Formula/avioos.rb must contain exactly one version line (found ${matches.length})`);
  }
  const version = matches[0]![1]!;
  if (!VERSION_RE.test(version)) {
    throw new Error(`Invalid version in Formula/avioos.rb: ${version}`);
  }
  return version;
}

/** Resolves the exact target version, pin override, and Homebrew tap state for install-check.yml. */
export async function resolveInstallCheckPlan(options: ResolvePlanOptions): Promise<InstallCheckPlan> {
  const repo = options.repo ?? "fnetai/atom";
  const tapRepo = options.tapRepo ?? "fnetai/homebrew-tap";
  if (!isValidRepo(repo)) throw new Error(`Invalid repo: ${repo}`);
  if (!isValidRepo(tapRepo)) throw new Error(`Invalid tapRepo: ${tapRepo}`);

  const releaseHost = assertHttpsOrigin(options.releaseHost ?? "https://github.com", ["github.com"], "releaseHost");
  const rawHost = assertHttpsOrigin(
    options.rawHost ?? "https://raw.githubusercontent.com",
    ["raw.githubusercontent.com", "github.com"],
    "rawHost",
  );
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchFn);

  const stableVersion = await fetchChannelVersion(releaseHost, repo, "stable", fetchImpl);
  const betaVersion = await fetchChannelVersion(releaseHost, repo, "beta", fetchImpl);

  const defaultInstallVersion = stableVersion ?? betaVersion;
  if (!defaultInstallVersion) {
    throw new Error(`Neither stable nor beta release.json is published on ${repo}`);
  }

  const channelLatestVersion = options.commands.channel === "stable" ? stableVersion : betaVersion;
  if (!channelLatestVersion) {
    throw new Error(`README.md points to "${options.commands.channel}" channel, but ${options.commands.channel}/release.json was not found`);
  }

  let expectedVersion: string;
  if (options.eventName === "workflow_run") {
    const rawTag = (options.workflowRunTag ?? "").trim();
    const match = PINNED_TAG_RE.exec(rawTag);
    if (!match) {
      throw new Error(`workflow_run head_branch must be a pinned v* release tag (got ${JSON.stringify(rawTag)})`);
    }
    expectedVersion = match[1]!;
    const tagChannel: ReleaseChannel = expectedVersion.includes("-") ? "beta" : "stable";
    const publishedForTagChannel = tagChannel === "stable" ? stableVersion : betaVersion;
    if (publishedForTagChannel !== expectedVersion) {
      throw new Error(
        `Release tag ${rawTag} does not match ${tagChannel}/release.json (published: ${publishedForTagChannel ?? "none"})`,
      );
    }
  } else {
    const rawTag = (options.dispatchTag ?? "").trim();
    if (rawTag !== "") {
      const match = PINNED_TAG_RE.exec(rawTag);
      if (!match) {
        throw new Error(`Invalid tag input ${JSON.stringify(rawTag)} (expected e.g. v0.1.0-beta.8 or v0.1.0)`);
      }
      expectedVersion = match[1]!;
    } else {
      expectedVersion = defaultInstallVersion;
    }
  }

  const targetChannel: ReleaseChannel = expectedVersion.includes("-") ? "beta" : "stable";
  const targetChannelLatestVersion = (targetChannel === "stable" ? stableVersion : betaVersion) ?? expectedVersion;
  const pinVersion = expectedVersion === defaultInstallVersion ? "" : `v${expectedVersion}`;

  const formulaUrl = `${rawHost}/${tapRepo}/main/Formula/avioos.rb`;
  const formulaRes = await fetchTextBounded(formulaUrl, fetchImpl);
  let homebrewPublished = false;
  let homebrewExpectedVersion = "";
  let homebrewVersionError = "";
  if (formulaRes.status === 200) {
    homebrewPublished = true;
    homebrewExpectedVersion = extractFormulaVersion(formulaRes.text);
    const expectedIsStable = !expectedVersion.includes("-");
    const tapIsBeta = homebrewExpectedVersion.includes("-");
    if (pinVersion === "" && (expectedIsStable || tapIsBeta) && homebrewExpectedVersion !== expectedVersion) {
      // Report the mismatch for the `homebrew` job to fail without aborting `native`, `alpine`, or `container`.
      homebrewVersionError = `${tapRepo} Formula/avioos.rb is at ${homebrewExpectedVersion}, expected ${expectedVersion}`;
    }
  } else if (formulaRes.status === 404) {
    homebrewPublished = false;
    homebrewExpectedVersion = options.commands.homebrewInstallCmd !== null ? expectedVersion : "";
  } else {
    throw new Error(`Failed to inspect ${formulaUrl}: HTTP ${formulaRes.status}`);
  }

  return {
    channel: options.commands.channel,
    channelLatestVersion,
    targetChannelLatestVersion,
    defaultInstallVersion,
    expectedVersion,
    pinVersion,
    readmeHasHomebrew: options.commands.homebrewInstallCmd !== null,
    homebrewPublished,
    homebrewExpectedVersion,
    homebrewVersionError,
    dockerImage: options.commands.dockerImage,
  };
}

function writeGithubOutputs(outputPath: string, outputs: Record<string, string>): void {
  const lines: string[] = [];
  for (const [key, val] of Object.entries(outputs)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid GitHub output key: ${key}`);
    }
    if (CONTROL_OR_NEWLINE_RE.test(val)) {
      throw new Error(`Refusing to write control character or newline in GitHub output "${key}"`);
    }
    lines.push(`${key}=${val}`);
  }
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

const FIELD_GETTERS: Record<string, (c: ReadmeInstallCommands) => string | null> = {
  channel: c => c.channel,
  install_cmd: c => c.installCmd,
  version_cmd: c => c.versionCmd,
  start_cmd: c => c.startCmd,
  update_cmd: c => c.updateCmd,
  uninstall_cmd: c => c.uninstallCmd,
  has_homebrew: c => (c.homebrewInstallCmd !== null ? "true" : "false"),
  homebrew_install_cmd: c => c.homebrewInstallCmd,
  homebrew_upgrade_cmd: c => c.homebrewUpgradeCmd,
  homebrew_uninstall_cmd: c => c.homebrewUninstallCmd,
  docker_version_cmd: c => c.dockerVersionCmd,
  docker_image: c => c.dockerImage,
  docker_pull_cmd: c => c.dockerPullCmd,
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let readmePath = resolve(import.meta.dir, "../../README.md");
  let field: string | null = null;
  let jsonOut = false;
  let resolveMode = false;
  let githubOutput: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--readme") {
      const val = args[++i];
      if (!val) throw new Error("Missing path after --readme");
      readmePath = resolve(val);
    } else if (arg === "--field") {
      const val = args[++i];
      if (!val) throw new Error("Missing name after --field");
      field = val;
    } else if (arg === "--json") {
      jsonOut = true;
    } else if (arg === "--resolve") {
      resolveMode = true;
    } else if (arg === "--github-output") {
      const val = args[++i];
      if (!val) throw new Error("Missing path after --github-output");
      githubOutput = val;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: bun scripts/ci/extract-readme-install.ts [--readme README.md] [--field <name> | --json | --resolve [--github-output <path>]]",
      );
      return;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const readmeText = readFileSync(readmePath, "utf8");
  const commands = extractReadmeInstallCommands(readmeText);

  if (resolveMode) {
    const rawEvent = process.env.EVENT_NAME ?? "workflow_dispatch";
    if (rawEvent !== "workflow_run" && rawEvent !== "workflow_dispatch") {
      throw new Error(`Unsupported EVENT_NAME: ${rawEvent}`);
    }
    const plan = await resolveInstallCheckPlan({
      commands,
      eventName: rawEvent,
      workflowRunTag: process.env.WORKFLOW_RUN_TAG ?? "",
      dispatchTag: process.env.DISPATCH_TAG ?? "",
      repo: process.env.INSTALL_CHECK_REPO || "fnetai/atom",
      tapRepo: process.env.INSTALL_CHECK_TAP_REPO || "fnetai/homebrew-tap",
    });
    if (githubOutput) {
      writeGithubOutputs(githubOutput, {
        channel: plan.channel,
        channel_latest_version: plan.channelLatestVersion,
        target_channel_latest_version: plan.targetChannelLatestVersion,
        default_install_version: plan.defaultInstallVersion,
        expected_version: plan.expectedVersion,
        pin_version: plan.pinVersion,
        readme_has_homebrew: plan.readmeHasHomebrew ? "true" : "false",
        homebrew_published: plan.homebrewPublished ? "true" : "false",
        homebrew_expected_version: plan.homebrewExpectedVersion,
        homebrew_version_error: plan.homebrewVersionError,
        docker_image: plan.dockerImage,
      });
    }
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (field !== null) {
    const getter = FIELD_GETTERS[field];
    if (!getter) {
      throw new Error(`Unknown field "${field}" (available: ${Object.keys(FIELD_GETTERS).join(", ")})`);
    }
    const value = getter(commands);
    if (value === null) {
      throw new Error(`Field "${field}" is not present in README.md`);
    }
    process.stdout.write(`${value}\n`);
    return;
  }

  if (jsonOut || !githubOutput) {
    console.log(JSON.stringify(commands, null, 2));
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
