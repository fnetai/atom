// SH8, SH9, SH11: what the frame's address answers: Atom's frame page at the address itself, its
// own script beside the apps, and under it the app's archive, as the gateway answers the files
// of a version. Every answer says the frame's policy, so that it is sandboxed whoever opens it,
// framed by Atom alone, and loads its own files across origins.

import { AtomError } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Unpacked } from "../gateway/unpacked";
import { typeOf } from "../gateway/media";
import { partsOf } from "../registry/files/paths";
import { waitSeconds } from "../serve";
import { manifestFor } from "./builtin";
import { appById, isShippedBuiltin } from "./marks";
import { PACKAGE } from "./said";
import { frameOf } from "./tokens";
import { FRAME_SCRIPT_TEXT as script } from "./frame-script";

/** SH11: where the frame page's own script is, outside every frame's address. */
export const FRAME_SCRIPT = "/api/v1/apps/frame.js";
const FRAMES = /^\/api\/v1\/apps\/([^/]+)\/frames\/([^/]+)\/(.*)$/;

export interface Framing {
  kernel: Kernel;
  unpacked: Unpacked;
  /** Atom's own origin (A42). */
  origin(): string;
  now?: () => number;
}

/** SH8: the frame's policy, and what every answer under its address says. */
function headers(origin: string, address: string, type: string | null): Record<string, string> {
  const here = origin + address;
  return {
    ...(type === null ? {} : { "Content-Type": type }),
    "Content-Security-Policy": `sandbox allow-scripts allow-downloads; default-src 'none'; script-src ${here} ${origin}${FRAME_SCRIPT}; style-src ${here} 'unsafe-inline'; img-src ${here} blob: data:; connect-src ${origin}; form-action 'none'; base-uri 'none'; frame-ancestors ${origin}`,
    "Referrer-Policy": "no-referrer",
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
}

const escaped = (text: string): string => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** The frame page: Atom's script, told the app's entry, and the element the app draws in. */
function page(entry: string, preload: boolean): string {
  // #297 (SH8, SH11): for verified shipped built-ins, `modulepreload` fetches and parses `entry`
  // into the iframe's module map without executing a single line of app code until props arrive.
  const headPreload = preload ? `<link rel="modulepreload" href="${escaped(entry)}" crossorigin="anonymous">` : "";
  // The script after the element it draws in: run where it is, it finds it there.
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">${headPreload}</head><body style="margin:0"><div id="atom-app"></div><script src="${FRAME_SCRIPT}" data-entry="${escaped(entry)}"></script></body></html>`;
}

/** SH11: `GET /api/v1/apps/frame.js`: Atom's own script for the frame, the same for every app. */
export function frameScript(): Response {
  return new Response(script, { headers: { "Content-Type": "text/javascript; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" } });
}

/** SH8, SH9: what a path under a frame's address answers; null where the path is none of a frame's. */
export async function framed(at: Framing, req: Request, path: string): Promise<Response | null> {
  const matched = FRAMES.exec(path);
  if (matched === null) return null;
  const [, id, key, rest] = matched as unknown as [string, string, string, string];
  // A refusal says a policy of its own, fixed: nothing of what the path said goes into it.
  const refused = (error: string, status: number, extra: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ error, ...extra }), { status, headers: { "Content-Type": "application/json", "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });
  if (req.method !== "GET" && req.method !== "HEAD") return refused("method.unknown", 405);
  const manifest = manifestFor(at.kernel);
  const now = (at.now ?? (() => Date.now()))();
  const resolved = await at.kernel.reading(async tx => {
    const frame = await frameOf(tx, key, now, manifest);
    if (frame === null || frame.app !== id) return null;
    const app = await appById(tx, id, manifest);
    if (app === null) return null;
    const builtin = await isShippedBuiltin(tx, app, manifest);
    return { app, builtin };
  });
  if (resolved === null) return refused("address.unknown", 404);
  const { app: found, builtin } = resolved;
  // Made of what was found: the app's id and a key that is one.
  const address = `/api/v1/apps/${found.mark.id}/frames/${key}/`;
  const answer = (body: ConstructorParameters<typeof Response>[0], status: number, type: string | null) => new Response(body, { status, headers: headers(at.origin(), address, type) });
  if (rest === "") return answer(page(found.said.entry, builtin), 200, "text/html; charset=utf-8");
  const parts = partsOf(rest, false);
  if (parts === null) return refused("address.unknown", 404);
  const digest = ((found.version.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  if (typeof digest !== "string") return refused("address.unknown", 404);
  let opened;
  try {
    opened = await at.unpacked.of(digest, found.scope.name);
  } catch (error) {
    if (error instanceof AtomError && error.code === "files.busy") {
      const wait = waitSeconds(error.about);
      const busy = refused("files.busy", 429, { wait });
      busy.headers.set("Retry-After", String(wait));
      return busy;
    }
    if (error instanceof AtomError && error.code === "files.no_space") return refused("files.no_space", 507);
    throw error;
  }
  const place = opened.files.get(PACKAGE + rest);
  if (place === undefined) return refused("address.unknown", 404);
  // GW10: a file is answered as its type; one of no type in the list, as bytes to keep.
  return answer(opened.part(place), 200, typeOf(rest) ?? "application/octet-stream");
}
