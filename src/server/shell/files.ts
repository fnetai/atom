// SH1, SH3: the shell's page and its files, taken into Atom when it is built. Each file is
// answered under a name that holds its digest, so that a browser keeps it for good; the page,
// which names them, is asked again each time.

import favicon from "../../../assets/favicon.ico" with { type: "file" };
import icon192 from "../../../assets/icon-192.png" with { type: "file" };
import markFile from "../../../assets/atom-mark.svg" with { type: "file" };
import pageText from "../../shell/index.html" with { type: "text" };
import css from "../../shell/shell.css" with { type: "text" };
import script from "../../shell/shell.mjs" with { type: "text" };

export interface ShellFile {
  name: string;
  type: string;
  body: Uint8Array;
}

/** SH3: the shell keeps to itself. */
export const SHELL_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const digest = (body: Uint8Array): string => new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
const named = (stem: string, extension: string, type: string, body: Uint8Array): ShellFile => ({ name: `${stem}.${digest(body)}.${extension}`, type, body });

export interface Shell {
  page: string;
  files: Map<string, ShellFile>;
}

/** The shell, made once: its files under their digests, and the page that names them. */
export async function shellOf(): Promise<Shell> {
  const text = (value: string) => new TextEncoder().encode(value);
  const made = [
    named("shell", "mjs", "text/javascript; charset=utf-8", text(script)),
    named("shell", "css", "text/css; charset=utf-8", text(css)),
    named("favicon", "ico", "image/x-icon", await Bun.file(favicon).bytes()),
    named("icon-192", "png", "image/png", await Bun.file(icon192).bytes()),
    named("mark", "svg", "image/svg+xml", await Bun.file(markFile).bytes()),
  ];
  const at = (stem: string, extension: string) => `/shell/${made.find(file => file.name.startsWith(`${stem}.`) && file.name.endsWith(`.${extension}`))!.name}`;
  // Taken as text: Bun's types say an imported page is a bundle, which `type: "text"` makes it not.
  const filled = (pageText as unknown as string)
    .replace("{{js}}", at("shell", "mjs"))
    .replace("{{css}}", at("shell", "css"))
    .replace("{{favicon}}", at("favicon", "ico"))
    .replace("{{icon192}}", at("icon-192", "png"))
    .replaceAll("{{mark}}", at("mark", "svg"));
  return { page: filled, files: new Map(made.map(file => [file.name, file])) };
}

/** SH1: what a path at Atom's own names answers of the shell; null where it is the API's. */
export function answerOfShell(shell: Shell, req: Request, path: string): Response | null {
  if (path === "/api" || path.startsWith("/api/") || path === "/health") return null;
  const kept = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  if (path.startsWith("/shell/")) {
    const file = shell.files.get(path.slice("/shell/".length));
    if (file === undefined) return Response.json({ error: "path.unknown" }, { status: 404, headers: { ...kept, "Cache-Control": "no-store" } });
    if (req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: "method.unknown" }, { status: 405, headers: { ...kept, Allow: "GET, HEAD", "Cache-Control": "no-store" } });
    // Bun drops the body of a `HEAD` itself, and keeps its length.
    return new Response(file.body, { headers: { ...kept, "Content-Type": file.type, "Cache-Control": "public, max-age=31536000, immutable" } });
  }
  if (req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: "method.unknown" }, { status: 405, headers: { ...kept, Allow: "GET, HEAD", "Cache-Control": "no-store" } });
  return new Response(shell.page, { headers: { ...kept, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": SHELL_POLICY } });
}
