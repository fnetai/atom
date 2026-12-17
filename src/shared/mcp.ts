// MC1, MC3, MC10: lightweight zero-dependency MCP wire constants shared between server and CLI.

export const MCP_PROTOCOL_VERSION = "2025-11-25";

/** W9, MC3, MC10: maximum JSON-RPC frame/body size in bytes (2.5 MiB). */
export const MCP_BODY_LIMIT = 2.5 * 1024 * 1024;
