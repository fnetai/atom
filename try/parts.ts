// `bun try/parts.ts [port]`: standalone local gallery of every UI part in `src/shell/ui/` and its states.
// Binds 127.0.0.1 only, with no store, no key, no sign-in, and zero bytes in any release build.

import { join } from "node:path";
import { SHELL_BUILD, SHELL_POLICY } from "../src/server/shell/files";

export interface BuiltPartsPage {
  html: Uint8Array;
  files: Map<string, { type: string; body: Uint8Array }>;
}

const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export async function buildPartsPage(): Promise<BuiltPartsPage> {
  const entry = join(import.meta.dir, "parts", "index.html");
  const made = await Bun.build({ entrypoints: [entry], ...SHELL_BUILD });
  if (!made.success) {
    throw new Error(`Parts page failed to build:\n${made.logs.map(String).join("\n")}`);
  }
  const files = new Map<string, { type: string; body: Uint8Array }>();
  let html: Uint8Array | null = null;
  for (const out of made.outputs) {
    const body = new Uint8Array(await out.arrayBuffer());
    const name = baseOf(out.path);
    if (out.kind === "entry-point" && name.endsWith(".html")) html = body;
    else files.set(name, { type: out.type, body });
  }
  if (html === null) throw new Error("Parts page HTML missing from build outputs");
  return { html, files };
}

export async function startPartsServer(port = 0): Promise<{ server: ReturnType<typeof Bun.serve>; origin: string }> {
  const built = await buildPartsPage();
  const kept = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { ...kept, Allow: "GET, HEAD" } });
      }
      const file = path.lastIndexOf("/") === 0 ? built.files.get(path.slice(1)) : undefined;
      if (file !== undefined) {
        const pic = file.type.startsWith("image/") ? { "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" } : {};
        return new Response(file.body, { headers: { ...kept, ...pic, "Content-Type": file.type, "Cache-Control": "no-store" } });
      }
      return new Response(built.html, {
        headers: {
          ...kept,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": SHELL_POLICY,
        },
      });
    },
  });
  return { server, origin: `http://127.0.0.1:${server.port}` };
}

if (import.meta.main) {
  const portArg = process.argv[2] ?? "4282";
  if (!/^\d{1,5}$/.test(portArg) || Number(portArg) > 65535) {
    console.error("Invalid port: give a number from 0 to 65535 (usage: bun try/parts.ts [port]).");
    process.exit(2);
  }
  const { server, origin } = await startPartsServer(Number(portArg));
  console.log(`parts: ${origin} (127.0.0.1 only, no store, no sign-in)`);
  const stop = () => {
    void server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
