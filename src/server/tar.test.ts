// G18: an archive is read as it comes, and what it may hold is little. The reader is asked
// here with what an archive unpacks to; what is sent, and what is answered, is asked with
// the registry's requests (files.test.ts).

import { describe, expect, test } from "bun:test";
import { AtomError } from "../../contract/model";
import { folded, partsOf } from "./registry/files/paths";
import { ENTRIES_AT_MOST, PATHS_BYTES, PAX_BYTES, TarReader } from "./registry/files/tar";
import { pax, tar, type TarEntry } from "./registry/files/testing";

const MOST = 128 * 1024 * 1024;

/** What reading an archive gives, or the name of its refusal; given in pieces of `step` bytes. */
function read(bytes: Uint8Array, step = bytes.length, most = MOST): { count: number; bytes: number } | string {
  const reader = new TarReader(most);
  try {
    for (let at = 0; at < bytes.length; at += step) reader.push(bytes.subarray(at, at + step));
    return reader.end();
  } catch (error) {
    if (error instanceof AtomError) return error.code;
    throw error;
  }
}
const of = (entries: TarEntry[], end?: Uint8Array) => read(tar(entries, end));

describe("the registry: an archive as it is read", () => {
  test("G18 one tar of files and folders, read whole however it comes", () => {
    const entries: TarEntry[] = [
      { path: "package/", kind: "5" },
      { path: "package/package.json", content: '{"name":"x"}' },
      { path: "package/dist/index.js", content: "x".repeat(1300) },
      { path: "package/dist/empty", content: "" },
      { path: "index.d.ts", prefix: "package/dist/types", content: "y".repeat(512) },
      { path: "package/README.md", kind: "\0", content: "old tars mark a file so" },
    ];
    const bytes = tar(entries);
    expect(read(bytes)).toEqual({ count: 5, bytes: bytes.length });
    // In pieces of any size: a header and a file's content may come split anywhere.
    for (const step of [1, 7, 511, 512, 513, 1000, 4096]) expect({ step, read: read(bytes, step) }).toEqual({ step, read: { count: 5, bytes: bytes.length } });
    // An archive of nothing is one.
    expect(of([])).toEqual({ count: 0, bytes: 1024 });
    // After its end, nothing but zeros, as many as there are.
    expect(of(entries, new Uint8Array(1024 + 4096))).toMatchObject({ count: 5 });
    expect(of(entries, new Uint8Array(1024 + 3))).toMatchObject({ count: 5 });
  });

  test("G18 after the tar's end nothing but zeros; a tar that does not end, or is not one, is refused", () => {
    const file: TarEntry = { path: "a.txt", content: "a" };
    const after = (extra: Uint8Array | number[]) => Buffer.concat([new Uint8Array(1024), Uint8Array.from(extra)]);
    expect(of([file], after([1]))).toBe("files.invalid");
    expect(of([file], after(tar([{ path: "b.txt", content: "second tar" }])))).toBe("files.invalid");
    expect(of([file], Buffer.concat([new Uint8Array(4096), Uint8Array.of(7)]))).toBe("files.invalid");
    // A tar ends with two blocks of zeros: none, one, or the stream cut off, is no end.
    expect(of([file], new Uint8Array(0))).toBe("files.invalid");
    expect(of([file], new Uint8Array(512))).toBe("files.invalid");
    expect(of([file], new Uint8Array(1023))).toBe("files.invalid");
    expect(read(tar([{ path: "a.txt", content: "x".repeat(2000) }]).subarray(0, 1500))).toBe("files.invalid");
    // Something between two blocks of zeros: an entry that would be taken anywhere else.
    expect(of([file], Buffer.concat([new Uint8Array(512), tar([{ path: "b.txt", content: "b" }])]))).toBe("files.invalid");
    expect(of([file, { path: "b.txt", content: "b" }])).toMatchObject({ count: 2 });
    // What is no tar: text, a zip's first bytes, a header whose checksum is another, a header that is not ustar.
    expect(read(new TextEncoder().encode("this is not a tar".repeat(100)))).toBe("files.invalid");
    expect(read(Buffer.concat([Uint8Array.of(0x50, 0x4b, 3, 4), new Uint8Array(2000)]))).toBe("files.invalid");
    expect(of([{ ...file, badSum: true }])).toBe("files.invalid");
    expect(of([{ ...file, magic: "     \0" }])).toBe("files.invalid");
    expect(of([{ ...file }])).toEqual({ count: 1, bytes: 2048 });
    // The header of POSIX and no other: `ustar`, a NUL, the version `00`. In GNU tar's own header, and in one of
    // another version, the field before a name is a part of its path for some readers and times for others.
    for (const [magic, version] of [["ustar ", " \0"], ["ustar\0", "99"], ["ustar\0", "\0\0"], ["ustar\0", " \0"], ["ustar\0", "0\0"], ["USTAR\0", "00"], ["ustar0", "00"]]) {
      expect({ magic, version, read: of([{ ...file, magic, version }]) }).toEqual({ magic, version, read: "files.invalid" });
    }
    // Two entries of one name that a GNU header would tell apart by that field alone: refused, not read as two paths.
    expect(of([{ path: "package.json", prefix: "package", magic: "ustar ", version: " \0" }, { path: "package.json", prefix: "zzz", magic: "ustar ", version: " \0" }])).toBe("files.invalid");
    // A size that is no octal number, as the large sizes some tars write in another way.
    const large = tar([file]);
    large[124] = 0x80;
    expect(read(large)).toBe("files.invalid");
    for (const sizeText of ["0000000000z\0", "00000000009\0", "-0000000001\0", "           \0", "0x000000001\0"]) expect({ sizeText, read: of([{ path: "a", content: "", sizeText }]) }).toEqual({ sizeText, read: "files.invalid" });
    expect(of([{ path: "a", content: "abc", sizeText: "3\0" }])).toMatchObject({ count: 1 });
    expect(of([{ path: "a", content: "abc", sizeText: "00000000003 " }])).toMatchObject({ count: 1 });
  });

  test("G18 an entry is a file or a folder: a link, a device, a pipe, a long name of GNU tar, any other kind is refused", () => {
    for (const kind of ["1", "2", "3", "4", "6", "7", "L", "K", "S", "V", "D", "M", "N", "A", "X", " ", "9"]) {
      expect({ kind, read: of([{ path: "a", kind, content: "" }]) }).toEqual({ kind, read: "files.invalid" });
    }
    expect(of([{ path: "a/", kind: "5", content: "a folder has none" }])).toBe("files.invalid");
    expect(of([{ path: "a/", kind: "5" }, { path: "a/b", content: "b" }])).toEqual({ count: 1, bytes: 512 * 3 + 1024 });
    // A path longer than a name is its prefix and its name: two entries of one name under two prefixes are two paths, under one prefix one.
    expect(of([{ path: "index.js", prefix: "package/a" }, { path: "index.js", prefix: "package/b" }])).toMatchObject({ count: 2 });
    expect(of([{ path: "index.js", prefix: "package/a" }, { path: "index.js", prefix: "package/a" }])).toBe("files.invalid");
    expect(of([{ path: "a/index.js" }, { path: "index.js", prefix: "a" }])).toBe("files.invalid");
    expect(of([{ path: "index.js", prefix: "../up" }])).toBe("files.invalid");
  });

  test("G18 a pax header names the path of the entry after it; its size is the entry's own or refused; a link is refused; the rest is passed over", () => {
    const long = `package/${"deep/".repeat(40)}`.slice(0, 250) + "file.txt";
    expect(partsOf(long, false)).toBeNull();
    const path = `package/${"a".repeat(120)}/${"b".repeat(140)}.txt`;
    // As bun writes it (the path), as npm writes it (path, mtime, and the size of the entry), as macOS tar writes it (times and no path).
    expect(of([{ path: "PaxHeader/x", kind: "x", content: pax({ path }) }, { path: "package/short", content: "abc" }])).toMatchObject({ count: 1 });
    expect(of([{ path: "PaxHeader/x", kind: "x", content: pax({ path, mtime: "1700000000.5", size: "3" }) }, { path: "package/short", content: "abc" }])).toMatchObject({ count: 1 });
    expect(of([{ path: "PaxHeader/x", kind: "x", content: pax({ mtime: "1700000000", atime: "1700000000", ctime: "1700000000", uid: "501", gid: "20", uname: "u", gname: "g", comment: "c", charset: "x", hdrcharset: "ISO-IR 10646 2000 UTF-8", "SCHILY.dev": "1", "SCHILY.ino": "2", "SCHILY.nlink": "1" }) }, { path: "a", content: "abc" }])).toMatchObject({ count: 1 });
    // Any other key is refused: some readers take an entry's name, or what it is, from keys of their own.
    for (const key of ["GNU.sparse.name", "GNU.sparse.realsize", "GNU.sparse.map", "SCHILY.xattr.user.x", "SCHILY.acl.access", "SCHILY.fflags", "LIBARCHIVE.xattr.com.apple.provenance", "LIBARCHIVE.creationtime", "RHT.security.selinux", "realtime.any", "security.any", "Path", "PATH", "name", "unknown"]) {
      expect({ key, read: of([{ path: "x", kind: "x", content: pax({ [key]: "../../.bashrc" }) }, { path: "package/readme.txt", content: "abc" }]) }).toEqual({ key, read: "files.invalid" });
      expect({ key, read: of([{ path: "g", kind: "g", content: pax({ [key]: "v" }) }, { path: "a", content: "abc" }]) }).toEqual({ key, read: "files.invalid" });
    }
    // The path it names is the entry's: two entries of one name in their own headers are two paths by their pax headers, and one path twice is refused.
    const twice = (first: string, second: string) => of([{ path: "x", kind: "x", content: pax({ path: first }) }, { path: "same", content: "1" }, { path: "x", kind: "x", content: pax({ path: second }) }, { path: "same", content: "2" }]);
    expect(twice("one.txt", "two.txt")).toMatchObject({ count: 2 });
    expect(twice("one.txt", "one.txt")).toBe("files.invalid");
    expect(of([{ path: "x", kind: "x", content: pax({ path: "../up" }) }, { path: "fine", content: "1" }])).toBe("files.invalid");
    // A size that is another than the entry's own: a reader that took it would be out of step with the stream.
    for (const size of ["4", "2", "0", "03", "3 ", "-3", "x"]) expect({ size, read: of([{ path: "x", kind: "x", content: pax({ size }) }, { path: "a", content: "abc" }]) }).toEqual({ size, read: "files.invalid" });
    expect(of([{ path: "x", kind: "x", content: pax({ linkpath: "elsewhere" }) }, { path: "a", content: "abc" }])).toBe("files.invalid");
    // A global header, as git archive writes, is passed over; one that names a path, a size or a link is refused.
    expect(of([{ path: "pax_global_header", kind: "g", content: pax({ comment: "0123456789abcdef0123456789abcdef01234567" }) }, { path: "a", content: "abc" }])).toMatchObject({ count: 1 });
    for (const key of ["path", "size", "linkpath"]) expect({ key, read: of([{ path: "g", kind: "g", content: pax({ [key]: "3" }) }, { path: "a", content: "abc" }]) }).toEqual({ key, read: "files.invalid" });
    // It is no header of the entry after it: a pax header of that entry may follow it.
    expect(of([{ path: "g", kind: "g", content: pax({ comment: "c" }) }, { path: "x", kind: "x", content: pax({ path: "named" }) }, { path: "a", content: "abc" }])).toMatchObject({ count: 1 });
    // At most 64 KiB; before an entry, and one at a time; well made.
    expect(of([{ path: "x", kind: "x", content: pax({ comment: "c".repeat(PAX_BYTES - 20) }) }, { path: "a", content: "abc" }])).toMatchObject({ count: 1 });
    expect(of([{ path: "x", kind: "x", content: pax({ comment: "c".repeat(PAX_BYTES) }) }, { path: "a", content: "abc" }])).toBe("files.invalid");
    expect(of([{ path: "g", kind: "g", content: pax({ comment: "c".repeat(PAX_BYTES - 20) }) }, { path: "a", content: "abc" }])).toMatchObject({ count: 1 });
    expect(of([{ path: "g", kind: "g", content: pax({ comment: "c".repeat(PAX_BYTES) }) }, { path: "a", content: "abc" }])).toBe("files.invalid");
    expect(of([{ path: "x", kind: "x", content: pax({ path: "a" }) }])).toBe("files.invalid");
    expect(of([{ path: "x", kind: "x", content: pax({ path: "a" }) }, { path: "x", kind: "x", content: pax({ path: "b" }) }, { path: "c", content: "" }])).toBe("files.invalid");
    for (const bad of ["path=a\n", "8 path=a\n", "99 path=a\n", "8 patha\n\n", "0 \n", "12 path=a", "09 path=a\n", "9 path=ab"]) expect({ bad, read: of([{ path: "x", kind: "x", content: bad }, { path: "a", content: "" }]) }).toEqual({ bad, read: "files.invalid" });
    // The path of a pax header is UTF-8.
    expect(of([{ path: "x", kind: "x", content: Buffer.concat([new TextEncoder().encode("10 path="), Uint8Array.of(0xff), new TextEncoder().encode("\n")]) }, { path: "a", content: "" }])).toBe("files.invalid");
  });

  test("G18 a path: UTF-8 in NFC, of parts that every system takes, staying inside the archive", () => {
    const good = ["a", "package/dist/index.js", "a b/c d.txt", "ü/é.txt", "日本語/ファイル", "a..b", ".hidden", "..a", "a.", "x/CON1", "console.log", "nul1", "com10.txt", `${"a".repeat(255)}/b`, Array.from({ length: 33 }, () => "d").join("/")];
    // 1,024 bytes is a path; one more is not.
    good.push(`${Array.from({ length: 4 }, () => "p".repeat(250)).join("/")}/${"q".repeat(20)}`);
    expect(Buffer.byteLength(good.at(-1)!)).toBe(1024);
    for (const path of good.filter(path => path !== "a.")) expect({ path, read: of([{ path: "x", kind: "x", content: pax({ path }) }, { path: "f", content: "" }]) }).toMatchObject({ path, read: { count: 1 } });
    const bad = [
      "/etc/passwd", "../up", "a/../../up", "a/./b", "a//b", "./a", "a/", "", "a\\b", "C:/x", "a:b", "a\u0001b", "a\nb", "a\u007fb", "a\u0085b",
      "a.", "a /b", "dir./b", "trailing ", "con", "CON", "Con.txt", "a/prn", "aux.tar.gz", "nul", "com1", "COM9.log", "lpt1", "a/LPT5.x/b",
      // The device names as they fold, the console's own, and what is written and not seen.
      "com\u00b9", "lpt\u00b2.txt", "conin$", "CONOUT$.log", "a\u200cb.txt", "a\u200db", "soft\u00adhyphen", "\ufeffbom", "a\u2060b",
      "e\u0301.txt", `${"a".repeat(256)}`, `${"a/".repeat(600)}b`, Array.from({ length: 34 }, () => "d").join("/"), Array.from({ length: 5 }, () => "p".repeat(250)).join("/"),
    ];
    bad.push(`${Array.from({ length: 4 }, () => "p".repeat(250)).join("/")}/${"q".repeat(21)}`);
    for (const path of bad) expect({ path, read: of([{ path: "x", kind: "x", content: pax({ path }) }, { path: "f", content: "" }]) }).toEqual({ path, read: "files.invalid" });
    // A folder's path may end with one `/`, and is at most 32 deep.
    expect(of([{ path: "a/b/", kind: "5" }])).toEqual({ count: 0, bytes: 512 + 1024 });
    expect(of([{ path: "a/b", kind: "5" }])).toMatchObject({ count: 0 });
    expect(of([{ path: "a/b//", kind: "5" }])).toBe("files.invalid");
    expect(of([{ path: "x", kind: "x", content: pax({ path: `${Array.from({ length: 32 }, () => "d").join("/")}/` }) }, { path: "f", kind: "5" }])).toMatchObject({ count: 0 });
    expect(of([{ path: "x", kind: "x", content: pax({ path: `${Array.from({ length: 33 }, () => "d").join("/")}/` }) }, { path: "f", kind: "5" }])).toBe("files.invalid");
    // The name and the prefix of a header are UTF-8 too.
    expect(of([{ path: "caf\u00e9", content: "" }])).toMatchObject({ count: 1 });
    const latin = tar([{ path: "cafe", content: "" }]);
    latin[3] = 0xe9;
    expect(read(latin)).toBe("files.invalid");
  });

  test("G18 no two paths are one, as a file system that folds letters would take them; no file is a folder of another path", () => {
    const both = (a: string, b: string, kinds: [string, string] = ["0", "0"]) => of([{ path: "x", kind: "x", content: pax({ path: a }) }, { path: "f", kind: kinds[0] }, { path: "x", kind: "x", content: pax({ path: b }) }, { path: "g", kind: kinds[1] }]);
    for (const [a, b] of [["a.txt", "a.txt"], ["a.txt", "A.TXT"], ["dir/File", "DIR/file"], ["s.txt", "ſ.txt"], ["ss.txt", "ß.txt"], ["ff.txt", "ﬀ.txt"], ["k.txt", "\u212a.txt"], ["ω.txt", "Ω.txt"], ["Ａ.txt", "a.txt"], ["é.txt", "É.txt"]]) {
      expect({ a, b, read: both(a!, b!) }).toEqual({ a, b, read: "files.invalid" });
      expect(folded(a!)).toBe(folded(b!));
    }
    expect(both("a.txt", "b.txt")).toMatchObject({ count: 2 });
    // A file and a folder of one path, in either order, named or only lain in; a folder named twice.
    expect(both("a", "a/b")).toBe("files.invalid");
    expect(both("a/b", "a")).toBe("files.invalid");
    expect(both("A/b", "a")).toBe("files.invalid");
    expect(both("a", "A/", ["0", "5"])).toBe("files.invalid");
    expect(both("a/", "a", ["5", "0"])).toBe("files.invalid");
    expect(both("a/", "A/", ["5", "5"])).toBe("files.invalid");
    expect(both("a/b", "a/", ["0", "5"])).toMatchObject({ count: 1 });
    expect(both("a/", "a/b", ["5", "0"])).toMatchObject({ count: 1 });
  });

  test("G18 entries and bytes are counted as they are read, and the reading stops at once past either", () => {
    const many = (n: number) => tar(Array.from({ length: n }, (_, i) => ({ path: `f${i}`, content: "" })));
    expect(read(many(ENTRIES_AT_MOST))).toMatchObject({ count: ENTRIES_AT_MOST });
    expect(read(many(ENTRIES_AT_MOST + 1))).toBe("files.too_many");
    // Headers are among the entries.
    const paxed = Array.from({ length: ENTRIES_AT_MOST / 2 + 1 }, (_, i) => [{ path: "x", kind: "x", content: pax({ path: `p${i}` }) }, { path: "f", content: "" }]).flat();
    expect(of(paxed)).toBe("files.too_many");
    // It stops at the entry that is one too many: what follows, a link here, is not reached.
    const reader = new TarReader(MOST);
    const tail = tar([{ path: "link", kind: "2" }]);
    expect(() => reader.push(Buffer.concat([many(ENTRIES_AT_MOST + 1).subarray(0, (ENTRIES_AT_MOST + 1) * 512), tail]))).toThrow("files.too_many");
    // What it unpacks to, in bytes: all of it, headers and what fills a block too.
    const one = tar([{ path: "a", content: "x".repeat(3000) }]);
    expect(read(one, 100, one.length)).toEqual({ count: 1, bytes: one.length });
    expect(read(one, 100, one.length - 1)).toBe("files.too_large");
    expect(read(one, 100, 2000)).toBe("files.too_large");
    // The paths are kept while it is read, to hold the next against: of so many, so long and so deep that
    // they are too much to keep, the archive is refused, though it is small as it is sent.
    const deep = (i: number) => Array.from({ length: 32 }, (_, level) => `${i}-${level}-${"p".repeat(22)}`).join("/");
    const wide = (n: number) => tar(Array.from({ length: n }, (_, i) => [{ path: "x", kind: "x", content: pax({ path: `${deep(i)}/f` }) }, { path: "f", content: "" }]).flat());
    expect(Buffer.byteLength(`${deep(0)}/f`)).toBeLessThanOrEqual(1024);
    expect(read(wide(100))).toMatchObject({ count: 100 });
    expect(read(wide(600))).toBe("files.too_many");
    expect(Bun.gzipSync(wide(600) as Uint8Array<ArrayBuffer>).length).toBeLessThan(200_000);
    expect(PATHS_BYTES).toBe(4 * 1024 * 1024);
    // What lies in folders that are known costs its own path alone: ten thousand files in one deep folder are kept.
    const shared = Array.from({ length: 30 }, (_, level) => `folder-${level}`).join("/");
    expect(read(tar(Array.from({ length: 4990 }, (_, i) => [{ path: "x", kind: "x", content: pax({ path: `${shared}/file-${i}.js` }) }, { path: "f", content: "" }]).flat()))).toMatchObject({ count: 4990 });
    // A file in an archive is bytes: an archive inside one is not read.
    const inner = Bun.gzipSync(tar([{ path: "../../escape", kind: "2" }]) as Uint8Array<ArrayBuffer>);
    expect(of([{ path: "inner.tgz", content: inner }])).toMatchObject({ count: 1 });
  }, 60_000);
});
