// MC4, AG5: dedicated bearer-key-only authentication helper for `/mcp`: a person's own token or an agent's key.
// Never calls `askerOf()`, ignores cookies completely (never reading or clearing them,
// never throwing `sign_in.way_off`), never falls back to the guest, and refuses app frame
// tokens (`typeof doc.app === "string"`) BEFORE writing `used`.

import type { ErrorCode, Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker, Scope } from "../asker";
import { appTokenStands, forget } from "../apps/tokens";
import { manifestFor } from "../apps/builtin";
import { digestOf } from "../secrets";
import { recordTokenAsker } from "../signin/who";
import { tokenOf } from "../store/tokens";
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
export async function authenticateMcp(kernel: Kernel, req: Request, quiet: boolean): Promise<McpAuth> {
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
    throw new McpHttpError("token.ended", 401, {
      "WWW-Authenticate": WWW_AUTHENTICATE,
      ...(found.agentStopped ? { "X-Atom-Agent": "stopped" } : {}),
    });
  }

  // SH10, SH18, MC4: refuse app frame tokens before writing `used` (401 token.ended if ended, 403 permission.denied if live).
  if (typeof found.token.doc.app === "string") {
    const stands = await kernel.reading(tx => appTokenStands(tx, found.token, manifestFor(kernel)));
    if (!stands) {
      const owner = found.user.id;
      await kernel.transaction(tx => forget(tx, owner, found.token));
      throw new McpHttpError("token.ended", 401, { "WWW-Authenticate": WWW_AUTHENTICATE });
    }
    throw new McpHttpError("permission.denied", 403, {}, { permission: "atom.get" });
  }

  // MC4, AG5, AG17: `/mcp` shares the unified token-asker recorder & AG17 rate counter with every door.
  const asker = await recordTokenAsker(kernel, found, quiet);
  return {
    asker,
    tokenId: found.token.id,
    tokenDigest: digestOf(raw),
  };
}
