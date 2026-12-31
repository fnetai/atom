// CL16, A17, A39, OW3, SM11: strict IPv4/IPv6 parser and canonical formatter shared by server
// networking (`src/server/network.ts`, `AVIOOS_FRONT`, object storage) and kernel embedding
// endpoint validation (`src/kernel/vec/address.ts`).
// Normalizes ALL IPv4-mapped IPv6 forms (both dotted-quad `::ffff:192.0.2.9` and hex
// `::ffff:c000:0209`) into canonical IPv4. Refuses DNS names, leading zeros, and zone IDs (`%...`).

export const IPV4_MAPPED_PREFIX = 0xffffn << 32n;
export const IPV4_MAPPED_START = IPV4_MAPPED_PREFIX;
export const IPV4_MAPPED_END = IPV4_MAPPED_PREFIX | 0xffffffffn;
export const IPV4_MASK_ALL = 0xffffffffn;
export const IPV6_MASK_ALL = (1n << 128n) - 1n;

export interface ParsedIp {
  family: 4 | 6;
  /** Canonical text: dotted-quad IPv4 (`10.0.0.1`) or compressed lowercase IPv6 (`::1`). */
  canonical: string;
  /** Unsigned 32-bit (IPv4) or 128-bit (IPv6) address value. */
  value: bigint;
}

/** Parses strict dotted-quad IPv4 (no leading zeros, no whitespace, octets 0..255). */
export function parseIpv4Raw(raw: string): bigint | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

/** Formats a 32-bit IPv4 integer in dotted-quad notation. */
export function formatIpv4(v: bigint): string {
  return `${Number((v >> 24n) & 0xffn)}.${Number((v >> 16n) & 0xffn)}.${Number((v >> 8n) & 0xffn)}.${Number(v & 0xffn)}`;
}

/** Parses strict RFC 4291 IPv6 (supporting `::` compression and trailing dotted-quad IPv4, forbidding zone IDs). */
export function parseIpv6Raw(raw: string): bigint | null {
  if (raw.length === 0 || raw.length > 45 || raw.includes("%") || !/^[0-9a-fA-F:.]+$/.test(raw)) return null;
  const doubleColon = raw.split("::");
  if (doubleColon.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const v4 = parseIpv4Raw(tok);
        if (v4 === null) return null;
        groups.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  let groups: number[];
  if (doubleColon.length === 2) {
    const left = parseSide(doubleColon[0]!, false);
    const right = parseSide(doubleColon[1]!, true);
    if (left === null || right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseSide(raw, true);
    if (all === null || all.length !== 8) return null;
    groups = all;
  }

  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

/** Formats a 128-bit IPv6 integer in RFC 5952 canonical compressed lowercase form. */
export function formatIpv6(v: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) {
    groups.push(Number((v >> BigInt(i * 16)) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return groups.map(g => g.toString(16)).join(":");
  const left = groups.slice(0, bestStart).map(g => g.toString(16)).join(":");
  const right = groups.slice(bestStart + bestLen).map(g => g.toString(16)).join(":");
  return `${left}::${right}`;
}

/**
 * Parses an IPv4 or IPv6 address, normalizing ALL IPv4-mapped IPv6 forms (both dotted-quad
 * `::ffff:192.0.2.9` and hex `::ffff:c000:0209`) into canonical IPv4. Refuses DNS names and zone IDs.
 */
export function parseIp(raw: string): ParsedIp | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const v4 = parseIpv4Raw(raw);
  if (v4 !== null) {
    return { family: 4, canonical: formatIpv4(v4), value: v4 };
  }
  const v6 = parseIpv6Raw(raw);
  if (v6 === null) return null;
  if (v6 >= IPV4_MAPPED_START && v6 <= IPV4_MAPPED_END) {
    const mapped = v6 & IPV4_MASK_ALL;
    return { family: 4, canonical: formatIpv4(mapped), value: mapped };
  }
  return { family: 6, canonical: formatIpv6(v6), value: v6 };
}
