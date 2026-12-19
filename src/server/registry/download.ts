// G20: the files of a version are read as the archive that was sent, and as nothing a
// browser shows: a download, of no type a page has, that no cache may keep for another.

import { AtomError } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable } from "../atoms";
import type { Handler, Params } from "../serve";
import { namedBy, versionBy, type Archives, type Registry } from "./asked";
import { marked, placeOf } from "./places";

/** G4: the files a version may name. */
const FILES = ["build"];

/** G11, G20: the digest of the archive a request names, of a version whose entry the one who asks may get. */
async function digestOf(kernel: KernelReader, asker: Asker, params: Params): Promise<string> {
  const { scope, name } = namedBy(params);
  const place = await placeOf(kernel, scope, name, versionBy(params));
  const entry = await readable(kernel, asker, place.entry);
  if (entry === null || place.version === null) throw new AtomError("atom.not_found");
  const held = ((place.version.doc.files ?? {}) as Record<string, { digest: string }>)[params.file!];
  // A version without files, and a file it has none of.
  if (held === undefined) throw new AtomError("atom.not_found");
  if (await marked(kernel, entry.id, "withdrawn", place.version.name)) throw new AtomError("files.withdrawn");
  return held.digest;
}

/** G20: what every answer about an archive says: whose it is to keep, and what it is named by. */
function headersOf(digest: string): Record<string, string> {
  return { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, no-cache", ETag: `"${digest}"` };
}

/** `GET /api/v1/registry/@scope/name/<version>/files/build`: the bytes that were sent. */
export function download(at: Registry): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    namedBy(params);
    versionBy(params);
    if (!FILES.includes(params.file!)) throw new AtomError("input.invalid", "a file of a version: build");
    const archives: Archives = at.archives;
    const digest = await at.kernel.reading(tx => digestOf(tx, asker, params));
    // Asked who may, first; then whether what they have is what there is: a 304 has no body and no type.
    if (req.headers.get("if-none-match") === `"${digest}"`) return new Response(null, { status: 304, headers: headersOf(digest) });
    // G20: a version that names an archive that is not there is a fault of Atom's own, never a 404.
    if (!(await archives.files.has(digest))) throw new Error(`the archive ${digest} of ${params.scope}/${params.name} ${params.version} is not in the folder of archives`);
    const filename = `${params.name}-${params.version}-${params.file}.tgz`;
    const body = await archives.files.body(digest);
    return new Response(body, { headers: { ...headersOf(digest), "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${filename}"` } });
  };
}
