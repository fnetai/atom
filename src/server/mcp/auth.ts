// MC4, AG5: dedicated bearer-key-only authentication helper for `/mcp`: a person's own token or an agent's key.
// Never calls `askerOf()`, ignores cookies completely (never reading or clearing them,
// never throwing `sign_in.way_off`), never falls back to the guest, and refuses app frame
// tokens (`typeof doc.app === "string"`) BEFORE writing `used`.

import type { ErrorCode, Id } from "../../../contract/model";
import type { KernelWriter } from "../../kernel/kernel";
import { type Asker, recordAsker, type Scope } from "../asker";
import { appTokenStands, forget } from "../apps/tokens";
import { digestOf } from "../secrets";
import { used } from "../store/sessions";
import { tokenOf } from "../store/tokens";
import { agentScope } from "../agents/scope";
import { endFound } from "../agents/stop";

export const WWW_AUTHENTICATE = 'Bearer realm="atom"';

export class McpHttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number,
    readonly headers: Record<string, string> = {},
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = "McpHttpError";
  }
}

export interface McpAuth {
  readonly asker: Asker & { how: "token"; scope: Scope };
  readonly tokenId: Id;
  /** SHA-256 hex digest of the bearer token (never storing raw token text). */
  readonly tokenDigest: string;
}

/**
 * MC4: validates `Authorization: Bearer <token>` on `/mcp`.
 * - Missing/malformed header or unknown token -> `401 token.unknown` with `WWW-Authenticate`.
 * - Ended/expired token or switched-off owner -> `401 token.ended` with `WWW-Authenticate`.
 * - Ended app token -> forgotten + `401 token.ended` with `WWW-Authenticate`.
 * - Live app token -> `403 permission.denied` naming `atom.get` BEFORE writing `used`.
 * - Valid personal token -> updates `used` unless `quiet` (`GET /mcp` SSE is read-only).
 */
export async function authenticateMcp(kernel: KernelWriter, req: Request, quiet: boolean): Promise<McpAuth> {
  const authorization = req.headers.get("authorization") ?? "";
  if (!/^bearer\s+/i.test(authorization)) {
    throw new McpHttpError("token.unknown", 401, { "WWW-Authenticate": WWW_AUTHENTICATE });
  }
  const raw = authorization.replace(/^bearer\s+/i, "").trim();
  if (raw === "") {
    throw new McpHttpError("token.unknown", 401, { "WWW-Authenticate": WWW_AUTHENTICATE });
  }

  const found = await kernel.reading(tx => tokenOf(tx, raw));
  if (found.state === "unknown") {
    throw new McpHttpError("token.unknown", 401, { "WWW-Authenticate": WWW_AUTHENTICATE });
  }
  if (found.state === "ended") {
    await endFound(kernel, found);
    throw new McpHttpError("token.ended", 401, { "WWW-Authenticate": WWW_AUTHENTICATE });
  }

  // SH10, SH18, MC4: refuse app frame tokens before writing `used` (401 token.ended if ended, 403 permission.denied if live).
  if (typeof found.token.doc.app === "string") {
    const stands = await kernel.reading(tx => appTokenStands(tx, found.token));
    if (!stands) {
      const owner = found.user.id;
      await kernel.transaction(tx => forget(tx, owner, found.token));
      throw new McpHttpError("token.ended", 401, { "WWW-Authenticate": WWW_AUTHENTICATE });
    }
    throw new McpHttpError("permission.denied", 403, {}, { permission: "atom.get" });
  }

  if (!quiet) {
    await kernel.transaction(tx => used(tx, found.token));
  }

  // MC4, AG5: `/mcp` takes an agent's key beside a personal one, asked as the agent (AG2).
  const agent = found.agent;
  if (agent !== undefined) {
    const scope = await kernel.reading(tx => agentScope(tx, found.token, agent));
    return {
      asker: recordAsker({ user: found.user.id, how: "token" as const, scope, agent: { id: agent.id, owner: found.user.id, revision: agent.revision } }, found.token),
      tokenId: found.token.id,
      tokenDigest: digestOf(raw),
    };
  }
  const { permissions, atoms } = found.token.doc;
  const scope: Scope = {
    token: found.token.id,
    permissions: Array.isArray(permissions) ? permissions.map(String) : [],
    atoms: Array.isArray(atoms) ? atoms.map(String) : null,
  };
  return {
    asker: recordAsker({ user: found.user.id, how: "token" as const, scope }, found.token),
    tokenId: found.token.id,
    tokenDigest: digestOf(raw),
  };
}
