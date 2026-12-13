// GW11: how a file is answered: as what its name says it is, with what lets it be kept and
// asked again, and in parts when a part is asked for. The ranges are Atom's own to answer:
// the status, the type and the `Content-Range` of every answer are said here.

import type { Atom } from "../../../contract/model";
import type { Asker } from "../asker";
import { failure } from "../serve";
import type { Given } from "./files";
import { typeOf } from "./media";
import type { Opened, Place } from "./unpacked";

/** Another when the address was changed, when another version or another archive is served, and for another file. */
export function etagOf(atom: Atom, given: Given, path: string): string {
  const of = new Bun.CryptoHasher("sha256").update(`${atom.id}\n${atom.revision}\n${given.version}\n${given.digest}\n${path}`).digest("base64url");
  return `"${of.slice(0, 27)}"`;
}

/** Whether `If-None-Match` names this `ETag`: one of those it lists, or any (`*`). */
export function matches(said: string | null, etag: string): boolean {
  if (said === null) return false;
  return said.split(",").some(one => {
    const tag = one.trim();
    return tag === "*" || tag === etag || tag === `W/${etag}`;
  });
}

/**
 * One range of bytes: `bytes=a-b`, `bytes=a-`, `bytes=-n`. `whole` for none, for several and
 * for what is no range; `past` for one that begins past the end.
 */
export function rangeOf(said: string | null, size: number): { from: number; to: number } | "whole" | "past" {
  const read = said === null ? null : /^bytes=(\d{0,15})-(\d{0,15})$/.exec(said.trim());
  if (read === null || (read[1] === "" && read[2] === "")) return "whole";
  if (read[1] === "") {
    // The last so many bytes.
    const last = Number(read[2]);
    return last === 0 || size === 0 ? "past" : { from: Math.max(0, size - last), to: size };
  }
  const from = Number(read[1]);
  if (from >= size) return "past";
  const upTo = read[2] === "" ? size - 1 : Math.min(Number(read[2]), size - 1);
  return upTo < from ? "whole" : { from, to: upTo + 1 };
}

/** GW11: the answer to a `GET` or a `HEAD` of a file of an unpacked archive. */
export function sent(req: Request, asker: Asker, atom: Atom, given: Given, opened: Opened, path: string): Response {
  const place: Place = opened.files.get(path)!;
  const type = typeOf(path);
  const etag = etagOf(atom, given, path);
  const kept: Record<string, string> = {
    ETag: etag,
    // It may be kept, and is asked again each time; what a token opened is its asker's alone to keep.
    "Cache-Control": asker.how === "guest" ? "no-cache" : "private, no-cache",
    "X-Content-Type-Options": "nosniff",
  };
  // Asked who may, first; then whether what they have is what there is: a 304 has no body and no type.
  if (matches(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers: kept });
  const headers: Record<string, string> = {
    ...kept,
    "Content-Type": type ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    // A name that ends in nothing of the list is bytes to keep, not to show.
    ...(type === null ? { "Content-Disposition": "attachment" } : {}),
  };
  const range = rangeOf(req.headers.get("range"), place.size);
  if (range === "past") return failure("range.unsatisfiable", { "Content-Range": `bytes */${place.size}` });
  if (range === "whole") return new Response(opened.part(place), { status: 200, headers: { ...headers, "Content-Length": String(place.size) } });
  return new Response(opened.part(place, range.from, range.to), {
    status: 206,
    headers: { ...headers, "Content-Range": `bytes ${range.from}-${range.to - 1}/${place.size}`, "Content-Length": String(range.to - range.from) },
  });
}
