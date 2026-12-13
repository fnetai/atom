// F3: what is let run is looked at first: the file has to be one of the version's archive,
// of at most 16 MiB, and import nothing but Bun's own modules, as far as it says what it
// imports by a name written out. A name that is made when the file runs is not seen here.

import { isBuiltin } from "node:module";
import type { Opened } from "../gateway/unpacked";

/** F3: the longest file that is let run, in bytes. */
export const FILE_BYTES = 16 * 1024 * 1024;
/** F3: as much of a name that is not Bun's is answered, in bytes. */
export const IMPORT_BYTES = 256;

/** Why a file is not let run: the field that is wrong, and of `imports` the first name that is not Bun's. */
export class Unfit extends Error {
  readonly said: { field: "file" | "imports"; import?: string };
  constructor(field: "file" | "imports", name?: string) {
    super(`flow.unfit: ${field}`);
    this.said = name === undefined ? { field } : { field, import: cut(name) };
  }
}

/** At most so many bytes of a name, cut where a character ends. */
function cut(name: string): string {
  const bytes = Buffer.from(name);
  if (bytes.length <= IMPORT_BYTES) return name;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, IMPORT_BYTES)).replace(/\uFFFD+$/, "");
}

/** The first name a file imports that is not one of Bun's own modules (`node:fs`, `bun`, `bun:sqlite`); a file that cannot be read as a module is no file to run. */
export function notBuns(code: string): string | null {
  let imports;
  try {
    imports = new Bun.Transpiler({ loader: "js" }).scanImports(code);
  } catch {
    throw new Unfit("file");
  }
  return imports.find(({ path }) => !isBuiltin(path))?.path ?? null;
}

/** F3: the file of an archive that is unpacked, looked at. */
export async function fit(opened: Opened, file: string): Promise<void> {
  const place = opened.files.get(file);
  if (place === undefined || place.size > FILE_BYTES) throw new Unfit("file");
  const bytes = opened.part(place);
  const code = bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : await bytes.text();
  const name = notBuns(code);
  if (name !== null) throw new Unfit("imports", name);
}
