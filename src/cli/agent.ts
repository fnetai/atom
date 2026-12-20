// AG6, AG16: agent key storage in the profile's folder (mode 0600, named by the agent's id)
// and `avioos agent connect <name> --host <host>` host-settings rendering.
// Never writes another program's settings and never prints an agent's key.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hasControlOrBidi } from "../server/signin/welcome";
import { clientFor, throwApiError } from "./client";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import { DEFAULT_PROFILE } from "./paths";
import { ensurePrivateDir, readOwnerOnlyFile, writePrivateFile, type Profile } from "./profiles";
import { validateProgramKey } from "./service";
import { CLI_WORDS } from "./words";

/** Safe filename characters for an agent's id (never allowing path traversal). */
export const AGENT_ID_RE = /^[0-9A-Za-z_-]{1,128}$/;
const MAX_KEY_FILE_BYTES = 64 * 1024;

/** Hosts supported by `avioos agent connect <name> --host <host>` (verified against each host's docs). */
export const AGENT_CONNECT_HOSTS = ["generic", "claude-desktop", "claude-code"] as const;
export type AgentConnectHost = (typeof AGENT_CONNECT_HOSTS)[number];

interface AgentIndexEntry {
  id: string;
  name: string;
}

interface AgentIndexFile {
  agents: Record<string, AgentIndexEntry>;
}

export interface StoredAgent {
  id: string;
  name: string;
  key: string;
  keyPath: string;
}

/** Folder holding an installation profile's agent keys (`<profile>/agents`, mode 0700). */
export function agentsDir(profile: Profile): string {
  return join(profile.dir, "agents");
}

/** Path to an agent's 0600 key file inside `<profile>/agents/<agentId>`. */
export function agentKeyPath(profile: Profile, agentId: string): string {
  if (!AGENT_ID_RE.test(agentId)) {
    throw new CliError("response.invalid", "invalid agent id", { exitCode: EXIT_FAIL });
  }
  return join(agentsDir(profile), agentId);
}

function agentIndexPath(profile: Profile): string {
  return join(agentsDir(profile), "index.json");
}

/** Verifies the `agents/` directory is a real directory owned by the current user with no group/other access. */
function verifyAgentsDir(dir: string): boolean {
  const target = resolve(dir);
  let st;
  try {
    st = lstatSync(target);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return false;
    throw new CliError("settings.invalid", `${target} cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError("settings.invalid", `${target} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
  if (euid !== null && st.uid !== euid) {
    throw new CliError("settings.invalid", `${target} belongs to another user`, { exitCode: EXIT_FAIL });
  }
  if ((st.mode & 0o077) !== 0) {
    throw new CliError("settings.invalid", `${target} can be read or written by others than its owner`, { exitCode: EXIT_FAIL });
  }
  return true;
}

/**
 * AG16: reads an agent's key file with the same strict ownership and permission checks as `src/server/key.ts`
 * (refusing symlinks, non-regular files, wrong user, any group/other permission bits, and oversized files).
 */
export function readAgentKeyFileStrict(path: string, label = "agent key file"): string {
  const target = resolve(path);
  const parent = dirname(target);
  verifyAgentsDir(parent);

  let leafStat;
  try {
    leafStat = lstatSync(target);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      throw new CliError("token.missing", `${label} does not exist`, { exitCode: EXIT_FAIL, cause: error });
    }
    throw new CliError("settings.invalid", `${label} cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new CliError("settings.invalid", `${label} is not a regular file`, { exitCode: EXIT_FAIL });
  }

  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    throw new CliError("settings.invalid", `${label} cannot be read`, { exitCode: EXIT_FAIL, cause: error });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== leafStat.dev || st.ino !== leafStat.ino) {
      throw new CliError("settings.invalid", `${label} is not a regular file`, { exitCode: EXIT_FAIL });
    }
    if (st.size > MAX_KEY_FILE_BYTES) {
      throw new CliError("settings.invalid", `${label} exceeds ${MAX_KEY_FILE_BYTES} bytes`, { exitCode: EXIT_FAIL });
    }
    const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
    if (euid !== null) {
      if (st.uid !== euid) {
        throw new CliError("settings.invalid", `${label} belongs to another user`, { exitCode: EXIT_FAIL });
      }
      if ((st.mode & 0o077) !== 0) {
        throw new CliError("settings.invalid", `${label} can be read or written by others than its owner`, { exitCode: EXIT_FAIL });
      }
    }
    const buf = Buffer.allocUnsafe(MAX_KEY_FILE_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_KEY_FILE_BYTES) {
        throw new CliError("settings.invalid", `${label} exceeds ${MAX_KEY_FILE_BYTES} bytes`, { exitCode: EXIT_FAIL });
      }
    }
    const raw = buf.subarray(0, total).toString("utf8").trim();
    return validateProgramKey(raw);
  } finally {
    closeSync(fd);
  }
}

function emptyAgentMap(): Record<string, AgentIndexEntry> {
  return Object.create(null) as Record<string, AgentIndexEntry>;
}

function entryExistsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return false;
    return true;
  }
}

function readAgentIndex(profile: Profile): AgentIndexFile {
  const dir = agentsDir(profile);
  if (!verifyAgentsDir(dir)) return { agents: emptyAgentMap() };
  const raw = readOwnerOnlyFile(agentIndexPath(profile), "agent index");
  if (raw === null || raw.trim() === "") return { agents: emptyAgentMap() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError("settings.invalid", "agent index is not valid JSON", { exitCode: EXIT_FAIL, cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("settings.invalid", "agent index is invalid", { exitCode: EXIT_FAIL });
  }
  const rawAgents = (parsed as { agents?: unknown }).agents;
  if (typeof rawAgents !== "object" || rawAgents === null || Array.isArray(rawAgents)) {
    throw new CliError("settings.invalid", "agent index is invalid", { exitCode: EXIT_FAIL });
  }
  const agents = emptyAgentMap();
  for (const [key, val] of Object.entries(rawAgents)) {
    if (typeof val !== "object" || val === null || Array.isArray(val)) continue;
    const id = (val as { id?: unknown }).id;
    const name = (val as { name?: unknown }).name;
    if (typeof id === "string" && AGENT_ID_RE.test(id) && typeof name === "string" && name.trim() !== "" && !hasControlOrBidi(name)) {
      agents[key] = { id, name };
    }
  }
  return { agents };
}

/**
 * AG16: stores an agent's key in `<profile>/agents/<agentId>` (mode 0600) and records its
 * name-to-id mapping in `<profile>/agents/index.json` (mode 0600).
 */
export function saveStoredAgentKey(profile: Profile, agentId: string, agentName: string, key: string): string {
  if (!AGENT_ID_RE.test(agentId)) {
    throw new CliError("response.invalid", "server returned an invalid agent id", { exitCode: EXIT_FAIL });
  }
  if (agentName.trim() === "" || [...agentName].length > 64 || hasControlOrBidi(agentName)) {
    throw new CliError("response.invalid", "server returned an invalid agent name", { exitCode: EXIT_FAIL });
  }
  const validKey = validateProgramKey(key);
  const dir = agentsDir(profile);
  ensurePrivateDir(dir);
  const index = readAgentIndex(profile);
  const keyPath = agentKeyPath(profile, agentId);
  writePrivateFile(keyPath, `${validKey}\n`);
  index.agents[agentName] = { id: agentId, name: agentName };
  writePrivateFile(agentIndexPath(profile), `${JSON.stringify(index, null, 2)}\n`);
  return keyPath;
}

/**
 * AG16: resolves an agent by name (or id) from `<profile>/agents/`, strictly validating key-file permissions.
 * Throws a clear plain-English sentence and exit 1 when unknown, or refuses bad permissions as `key.ts` does.
 */
export function resolveStoredAgent(profile: Profile, nameOrId: string): StoredAgent {
  const trimmed = nameOrId.trim();
  if (trimmed === "" || hasControlOrBidi(trimmed)) {
    throw new CliError("input.invalid", "agent name is required", { exitCode: EXIT_USAGE });
  }
  const index = readAgentIndex(profile);
  const byName = Object.hasOwn(index.agents, trimmed) ? index.agents[trimmed] : undefined;
  let id: string | null = byName?.id ?? null;
  let name: string = byName?.name ?? trimmed;

  if (id === null) {
    const byId = Object.values(index.agents).find(entry => entry.id === trimmed);
    if (byId !== undefined) {
      id = byId.id;
      name = byId.name;
    } else if (AGENT_ID_RE.test(trimmed) && entryExistsNoFollow(join(agentsDir(profile), trimmed))) {
      id = trimmed;
      name = trimmed;
    }
  }

  if (id === null) {
    throw new CliError("atom.not_found", CLI_WORDS.agentNotFound(trimmed), { exitCode: EXIT_FAIL });
  }

  const keyPath = agentKeyPath(profile, id);
  try {
    lstatSync(keyPath);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      throw new CliError("atom.not_found", CLI_WORDS.agentNotFound(trimmed), { exitCode: EXIT_FAIL });
    }
    throw new CliError("settings.invalid", `agent key for "${name}" cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
  }
  const key = readAgentKeyFileStrict(keyPath, `agent key for "${name}"`);
  return { id, name, key, keyPath };
}

/** Parses and validates `--host <host>` (defaults to `"generic"`). */
export function parseConnectHost(raw: string | undefined): AgentConnectHost {
  if (raw === undefined) return "generic";
  const normalized = raw.trim().toLowerCase();
  if ((AGENT_CONNECT_HOSTS as readonly string[]).includes(normalized)) {
    return normalized as AgentConnectHost;
  }
  throw new CliError("input.invalid", `unknown host ${JSON.stringify(raw)}; supported hosts: ${AGENT_CONNECT_HOSTS.join(", ")}`, {
    exitCode: EXIT_USAGE,
  });
}

function hostDisplayLabel(host: AgentConnectHost): string {
  if (host === "claude-desktop") return "Claude Desktop (claude_desktop_config.json)";
  if (host === "claude-code") return "Claude Code (.mcp.json)";
  return "your MCP host";
}

/**
 * AG16: builds the MCP settings JSON block for a host — command and args only, NEVER the key.
 * - `generic`: standard `{ mcpServers: { avioos: { command, args } } }`
 * - `claude-desktop`: Claude Desktop `claude_desktop_config.json` stdio `mcpServers` block
 * - `claude-code`: Claude Code `.mcp.json` stdio `mcpServers` block (`type: "stdio"`)
 */
export function buildHostConfig(host: AgentConnectHost, profile: Profile, agentName: string): Record<string, unknown> {
  const args =
    profile.name === DEFAULT_PROFILE
      ? ["mcp", "--agent", agentName]
      : ["--profile", profile.name, "mcp", "--agent", agentName];
  if (host === "claude-code") {
    return {
      mcpServers: {
        avioos: {
          type: "stdio",
          command: "avioos",
          args,
        },
      },
    };
  }
  return {
    mcpServers: {
      avioos: {
        command: "avioos",
        args,
      },
    },
  };
}

/**
 * AG6, AG16: `avioos agent connect <name> [--host <host>] [--json]`.
 * Validates the stored agent and its 0600 key file, checks whether the agent is stopped when Atom
 * is reachable (`agent.stopped`), prints the pasteable host settings (never the key, never editing
 * any host's files), and prints AG6's warning when the host runs under the profile's account.
 */
export async function runAgentConnect(
  profile: Profile,
  nameOrId: string,
  options: { host?: string; json: boolean; platform: NodeJS.Platform },
): Promise<{ stdout: string }> {
  const host = parseConnectHost(options.host);
  const stored = resolveStoredAgent(profile, nameOrId);

  // Check whether the agent is stopped whenever Atom is reachable (proceed offline if Atom is stopped).
  const client = clientFor(profile, options.platform, { token: stored.key });
  try {
    const res = await client.request<{ error?: string }>({ path: "/api/v1/me" });
    if (res.status === 401 && res.headers.get("x-atom-agent") === "stopped") {
      throw new CliError("agent.stopped", CLI_WORDS.agentStopped(stored.name), { exitCode: EXIT_FAIL });
    }
    if (!res.ok) {
      throwApiError(res);
    }
  } catch (error) {
    if (error instanceof CliError && error.code === "store.closed") {
      // Profile server is not running right now; still emit settings after local key validation.
    } else {
      throw error;
    }
  }

  const config = buildHostConfig(host, profile, stored.name);
  const sameAccount = profile.kind === "local" || profile.origin.startsWith("unix:");

  if (options.json) {
    return {
      stdout: `${JSON.stringify({
        host,
        agent: stored.name,
        profile: profile.name,
        config,
        ...(sameAccount ? { warning: CLI_WORDS.agentHostWarning } : {}),
      })}\n`,
    };
  }

  const lines = [CLI_WORDS.agentConnectIntro(hostDisplayLabel(host)), JSON.stringify(config, null, 2)];
  if (sameAccount) {
    lines.push("", CLI_WORDS.agentHostWarning);
  }
  return { stdout: `${lines.join("\n")}\n` };
}
