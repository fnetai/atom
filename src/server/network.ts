// CL16, A17, A39, OW3: strict IPv4/IPv6 normalization (including both dotted-quad and hex
// IPv4-mapped IPv6 `::ffff:` forms) and CIDR matching for `AVIOOS_FRONT`.
// Refuses DNS names, zone IDs (`%...`), `/0` prefixes, and any IPv6 CIDR covering all of `::ffff:0:0/96`.

import {
  formatIpv4,
  formatIpv6,
  IPV4_MAPPED_END,
  IPV4_MAPPED_START,
  IPV4_MASK_ALL,
  IPV6_MASK_ALL,
  parseIp,
  parseIpv4Raw,
  parseIpv6Raw,
  type ParsedIp,
} from "../shared/ip";

export { parseIp, type ParsedIp };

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
