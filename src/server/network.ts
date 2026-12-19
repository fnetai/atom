// CL16, A17, A39, OW3: strict IPv4/IPv6 normalization (including both dotted-quad and hex
// IPv4-mapped IPv6 `::ffff:` forms) and CIDR matching for `AVIOOS_FRONT`.
// Refuses DNS names, zone IDs (`%...`), `/0` prefixes, and any IPv6 CIDR covering all of `::ffff:0:0/96`.

const IPV4_MAPPED_PREFIX = 0xffffn << 32n;
const IPV4_MAPPED_START = IPV4_MAPPED_PREFIX;
const IPV4_MAPPED_END = IPV4_MAPPED_PREFIX | 0xffffffffn;
const IPV4_MASK_ALL = 0xffffffffn;
const IPV6_MASK_ALL = (1n << 128n) - 1n;

export interface ParsedIp {
  family: 4 | 6;
  /** Canonical text: dotted-quad IPv4 (`10.0.0.1`) or compressed lowercase IPv6 (`::1`). */
  canonical: string;
  /** Unsigned 32-bit (IPv4) or 128-bit (IPv6) address value. */
  value: bigint;
}

export interface ParsedFrontCidr {
  family: 4 | 6;
  /** Normalized canonical notation (`10.10.0.0/24` or single IP `127.0.0.1`). */
  canonical: string;
  /** Network address with host bits masked off. */
  network: bigint;
  /** Bitmask (`(all << (bits - prefix)) & all`). */
  mask: bigint;
  /** Prefix length (`1..32` for IPv4, `1..128` for IPv6). */
  prefix: number;
}

/** Parses strict dotted-quad IPv4 (no leading zeros, no whitespace, octets 0..255). */
function parseIpv4Raw(raw: string): bigint | null {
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

function formatIpv4(v: bigint): string {
  return `${Number((v >> 24n) & 0xffn)}.${Number((v >> 16n) & 0xffn)}.${Number((v >> 8n) & 0xffn)}.${Number(v & 0xffn)}`;
}

/** Parses strict RFC 4291 IPv6 (supporting `::` compression and trailing dotted-quad IPv4, forbidding zone IDs). */
function parseIpv6Raw(raw: string): bigint | null {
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
function formatIpv6(v: bigint): string {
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

/**
 * Normalizes an address string: any IPv4-mapped IPv6 form (dotted-quad or hex) becomes dotted-quad IPv4,
 * standard IPv6 becomes canonical compressed lowercase IPv6, and non-IP text is returned unchanged.
 */
export function plainIp(address: string): string {
  const parsed = parseIp(address);
  return parsed === null ? address : parsed.canonical;
}

/** True iff `address` is IPv4 `127.0.0.0/8` (including IPv4-mapped IPv6 forms) or IPv6 `::1`. */
export function isLoopbackIp(address: string): boolean {
  const parsed = parseIp(address);
  if (parsed === null) return false;
  if (parsed.family === 4) return (parsed.value >> 24n) === 127n;
  return parsed.value === 1n;
}

/**
 * CL16: parses one `AVIOOS_FRONT` entry (single IP or IPv4/IPv6 CIDR).
 * - Normalizes IPv4-mapped IPv6 single IPs and `/97..128` CIDRs inside `::ffff:0:0/96` to IPv4.
 * - Refuses DNS names, zone IDs (`%...`), `/0` prefixes, and any IPv6 CIDR covering all of `::ffff:0:0/96`.
 */
export function parseFrontCidr(raw: string): ParsedFrontCidr | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("%")) return null;
  const slash = raw.indexOf("/");
  if (slash === -1) {
    const ip = parseIp(raw);
    if (ip === null) return null;
    if (ip.family === 4) {
      return { family: 4, canonical: ip.canonical, network: ip.value, mask: IPV4_MASK_ALL, prefix: 32 };
    }
    return { family: 6, canonical: ip.canonical, network: ip.value, mask: IPV6_MASK_ALL, prefix: 128 };
  }

  const hostPart = raw.slice(0, slash);
  const prefixPart = raw.slice(slash + 1);
  if (prefixPart.includes("/") || !/^(?:0|[1-9]\d{0,2})$/.test(prefixPart)) return null;
  const rawPrefix = Number(prefixPart);
  if (rawPrefix === 0) return null; // CL16: refuse `/0` (0.0.0.0/0, ::/0).

  const v4 = parseIpv4Raw(hostPart);
  if (v4 !== null) {
    if (rawPrefix < 1 || rawPrefix > 32) return null;
    const shift = BigInt(32 - rawPrefix);
    const mask = (IPV4_MASK_ALL << shift) & IPV4_MASK_ALL;
    const network = v4 & mask;
    return { family: 4, canonical: `${formatIpv4(network)}/${rawPrefix}`, network, mask, prefix: rawPrefix };
  }

  const v6 = parseIpv6Raw(hostPart);
  if (v6 === null || rawPrefix < 1 || rawPrefix > 128) return null;

  const shift6 = BigInt(128 - rawPrefix);
  const mask6 = (IPV6_MASK_ALL << shift6) & IPV6_MASK_ALL;
  const start6 = v6 & mask6;
  const end6 = start6 | (IPV6_MASK_ALL ^ mask6);

  // CL16: refuse any IPv6 CIDR covering all of `::ffff:0:0/96` (e.g. `::/1`, `::/96`, `::ffff:0:0/96`).
  if (start6 <= IPV4_MAPPED_START && end6 >= IPV4_MAPPED_END) return null;

  // Normalize IPv4-mapped IPv6 CIDRs strictly inside `::ffff:0:0/96` (`/97..128`) into IPv4 CIDRs (`/1..32`).
  if (start6 >= IPV4_MAPPED_START && end6 <= IPV4_MAPPED_END) {
    const v4Prefix = rawPrefix - 96;
    const v4Net = start6 & IPV4_MASK_ALL;
    const v4Shift = BigInt(32 - v4Prefix);
    const v4Mask = (IPV4_MASK_ALL << v4Shift) & IPV4_MASK_ALL;
    return { family: 4, canonical: `${formatIpv4(v4Net)}/${v4Prefix}`, network: v4Net, mask: v4Mask, prefix: v4Prefix };
  }

  return { family: 6, canonical: `${formatIpv6(start6)}/${rawPrefix}`, network: start6, mask: mask6, prefix: rawPrefix };
}

/** Checks whether `rawIp` matches any validated IP or CIDR in `front`. */
export function frontMatches(front: readonly string[], rawIp: string): boolean {
  if (front.length === 0) return false;
  const ip = parseIp(rawIp);
  if (ip === null) return false;
  for (const entry of front) {
    const cidr = parseFrontCidr(entry);
    if (cidr === null || cidr.family !== ip.family) continue;
    if ((ip.value & cidr.mask) === cidr.network) return true;
  }
  return false;
}
