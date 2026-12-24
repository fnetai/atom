// SH1, SH3: the shell's page and its files. `src/shell/index.html` is imported, so Bun's
// bundler builds the shell (its TSX modules, its stylesheets, its pictures) when Atom is built
// as one program, and puts what it made inside it (SH21): the import is then a list of those
// files. Run from its code, Atom has Bun build the same page once, when it starts. Either
// way Atom answers the files itself, under the names the bundler gave them, which hold a
// digest of what they hold, and the page with Atom's own headers. Bun.serve's own routes for
// a page are not used: they answer whatever the `Host`, and Atom answers by the name asked (GW3).

import { createHash } from "node:crypto";
import type { HTMLBundle } from "bun";
import page from "../../shell/index.html";

export interface ShellFile {
  name: string;
  type: string;
  body: Uint8Array;
}

/** SH3: the shell keeps to itself. */
export const SHELL_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export interface Shell {
  page: Uint8Array;
  files: Map<string, ShellFile>;
  /** SH22, W15: opaque 16-hex build tag derived from bundled asset names + entry page; changes whenever chunk hashes change. */
  build: string;
}

const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The files of a program Bun built, read from inside it: what the import lists (Bun's `HTMLBundle.files`), each with its type. */
async function filesBuilt(built: Required<HTMLBundle>): Promise<{ page: Uint8Array; files: ShellFile[] }> {
  const files: ShellFile[] = [];
  let index: Uint8Array | null = null;
  for (const file of built.files) {
    const body = await Bun.file(file.path).bytes();
    if (file.path === built.index) index = body;
    else files.push({ name: baseOf(file.path), type: file.headers["content-type"], body });
  }
  if (index === null) throw new Error("The shell's page is not among what Bun built of it");
  return { page: index, files };
}

/**
 * SH1: how Bun builds the page when Atom runs from its code: names of the form a program's
 * have, each with a digest, which changes when what the file holds does, so that a changed
 * file is asked anew. The names are not the same as a program's (it minifies otherwise), nor
 * from one folder Atom is started in to another: the page names the files it has.
 */
export const SHELL_BUILD = {
  target: "browser",
  minify: true,
  splitting: true,
  publicPath: "/",
  naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]", asset: "[name]-[hash].[ext]" },
  // Preact's production JSX (`jsx`, not `jsxDEV`), as the compiled program's shell has it.
  jsx: { development: false },
  throw: false,
} as const;

/** The files Bun builds of the page when Atom runs from its code. */
async function filesNow(entry: string): Promise<{ page: Uint8Array; files: ShellFile[] }> {
  const made = await Bun.build({ entrypoints: [entry], ...SHELL_BUILD });
  if (!made.success) throw new Error(`The shell did not build: ${made.logs.map(String).join("\n")}`);
  const files: ShellFile[] = [];
  let index: Uint8Array | null = null;
  for (const output of made.outputs) {
    const body = new Uint8Array(await output.arrayBuffer());
    const name = baseOf(output.path);
    if (output.kind === "entry-point" && name.endsWith(".html")) index = body;
    else files.push({ name, type: output.type, body });
  }
  if (index === null) throw new Error("The shell's page is not among what Bun built of it");
  return { page: index, files };
}

let made: Promise<Shell> | null = null;

/** The shell, made once in a process: its files by their names, and the page that names them. */
export function shellOf(): Promise<Shell> {
  made ??= (async () => {
    // Built as one program, the import lists the files; run from its code, it names the page alone.
    const { page: index, files } = page.files !== undefined ? await filesBuilt(page as Required<HTMLBundle>) : await filesNow(page.index);
    const map = new Map(files.map(file => [file.name, file]));
    const hash = createHash("sha256");
    hash.update(index);
    for (const name of [...map.keys()].sort()) {
      hash.update("\0");
      hash.update(name);
    }
    const build = hash.digest("hex").slice(0, 16);
    return { page: index, files: map, build };
  })();
  return made;
}

/** SH1, MC2: what a path at Atom's own names answers of the shell; null where it is the API's or MCP's. */
export function answerOfShell(shell: Shell, req: Request, path: string): Response | null {
  if (path === "/api" || path.startsWith("/api/") || path === "/health" || path === "/mcp" || path.startsWith("/mcp/")) return null;
  const kept = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  if (req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: "method.unknown" }, { status: 405, headers: { ...kept, Allow: "GET, HEAD", "Cache-Control": "no-store" } });
  const file = path.lastIndexOf("/") === 0 ? shell.files.get(path.slice(1)) : undefined;
  // Bun drops the body of a `HEAD` itself, and keeps its length.
  // A picture opened by itself is a document of Atom's origin: as an app's icon (SH7), it runs nothing.
  const picture = file?.type.startsWith("image/") ? { "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" } : {};
  if (file !== undefined) return new Response(file.body, { headers: { ...kept, ...picture, "Content-Type": file.type, "Cache-Control": "public, max-age=31536000, immutable" } });
  return new Response(shell.page, { headers: { ...kept, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": SHELL_POLICY } });
}
