// SH1, SH3: the shell's page and its files. `src/shell/index.html` is imported, so Bun's
// bundler builds the shell (its TSX modules, its stylesheets, its pictures) when Atom is built
// as one program, and puts what it made inside it (SH21): the import is then a list of those
// files. Run from its code, Atom has Bun build the same page once, when it starts. Either
// way Atom answers the files itself, under the names the bundler gave them, which hold a
// digest of what they hold, and the page with Atom's own headers. Bun.serve's own routes for
// a page are not used: they answer whatever the `Host`, and Atom answers by the name asked (GW3).

import { join } from "node:path";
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
}

/** What the import is in a program Bun built: the files it made, where they lie inside it. */
interface Built {
  index: string;
  files: { path: string; loader: string; headers: Record<string, string> }[];
}

/** What a file is sent as, by the name the bundler gave it. */
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
  wasm: "application/wasm",
};

const typeOf = (name: string): string => TYPES[name.slice(name.lastIndexOf(".") + 1)] ?? "application/octet-stream";
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The files of a program Bun built, read from inside it. */
async function filesBuilt(built: Built): Promise<{ page: Uint8Array; files: ShellFile[] }> {
  const files: ShellFile[] = [];
  let index: Uint8Array | null = null;
  for (const file of built.files) {
    const body = await Bun.file(file.path).bytes();
    if (file.path === built.index) index = body;
    else files.push({ name: baseOf(file.path), type: typeOf(file.path), body });
  }
  if (index === null) throw new Error("The shell's page is not among what Bun built of it");
  return { page: index, files };
}

/**
 * SH1: how Bun builds the page when Atom runs from its code: names of the form a program's
 * have, each with a digest of what the file holds, so that a file whose content changed is
 * asked anew. A program's names are its bundler's own, and may differ: the page names them.
 */
export const SHELL_BUILD = {
  target: "browser",
  minify: true,
  publicPath: "/",
  naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]", asset: "[name]-[hash].[ext]" },
} as const;

/** The files Bun builds of the page when Atom runs from its code. */
async function filesNow(): Promise<{ page: Uint8Array; files: ShellFile[] }> {
  const made = await Bun.build({ entrypoints: [join(import.meta.dir, "..", "..", "shell", "index.html")], ...SHELL_BUILD });
  if (!made.success) throw new Error(`The shell did not build: ${made.logs.map(String).join("\n")}`);
  const files: ShellFile[] = [];
  let index: Uint8Array | null = null;
  for (const output of made.outputs) {
    const body = new Uint8Array(await output.arrayBuffer());
    const name = baseOf(output.path);
    if (output.kind === "entry-point" && name.endsWith(".html")) index = body;
    else files.push({ name, type: typeOf(name), body });
  }
  if (index === null) throw new Error("The shell's page is not among what Bun built of it");
  return { page: index, files };
}

let made: Promise<Shell> | null = null;

/** The shell, made once in a process: its files by their names, and the page that names them. */
export function shellOf(): Promise<Shell> {
  made ??= (async () => {
    const built = page as unknown as Partial<Built>;
    const { page: index, files } = Array.isArray(built.files) ? await filesBuilt(built as Built) : await filesNow();
    return { page: index, files: new Map(files.map(file => [file.name, file])) };
  })();
  return made;
}

/** SH1: what a path at Atom's own names answers of the shell; null where it is the API's. */
export function answerOfShell(shell: Shell, req: Request, path: string): Response | null {
  if (path === "/api" || path.startsWith("/api/") || path === "/health") return null;
  const kept = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  if (req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: "method.unknown" }, { status: 405, headers: { ...kept, Allow: "GET, HEAD", "Cache-Control": "no-store" } });
  const file = path.lastIndexOf("/") === 0 ? shell.files.get(path.slice(1)) : undefined;
  // Bun drops the body of a `HEAD` itself, and keeps its length.
  // A picture opened by itself is a document of Atom's origin: as an app's icon (SH7), it runs nothing.
  const picture = file?.type.startsWith("image/") ? { "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" } : {};
  if (file !== undefined) return new Response(file.body, { headers: { ...kept, ...picture, "Content-Type": file.type, "Cache-Control": "public, max-age=31536000, immutable" } });
  return new Response(shell.page, { headers: { ...kept, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": SHELL_POLICY } });
}
