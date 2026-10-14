import { BlockList, isIP } from "node:net";
import { DomainError } from "../../../../packages/contracts/src/common.js";

const MAX_FORWARDED_CHARS = 2048;
const MAX_FORWARDED_IPS = 20;

export class StartupError extends Error {
  constructor() {
    super("invalid trusted CIDR");
    this.name = "StartupError";
  }
}

export function validateTrustedProxyCidrs(cidrs: readonly string[]): void {
  compileTrusted(cidrs);
}

export function createAdmissionIpResolver(trustedCidrs: readonly string[]) {
  const trusted = compileTrusted(trustedCidrs);
  return (socketAddress: string, forwardedFor: string | undefined): string =>
    resolveWith(trusted, socketAddress, forwardedFor);
}

export function resolveAdmissionIp(
  socketAddress: string,
  forwardedFor: string | undefined,
  trustedCidrs: readonly string[],
): string {
  return createAdmissionIpResolver(trustedCidrs)(socketAddress, forwardedFor);
}

function resolveWith(
  trusted: BlockList,
  socketAddress: string,
  forwardedFor: string | undefined,
): string {
  const peer = normalizeIp(socketAddress);
  if (peer === null) throw badClientIp();
  if (!isTrusted(trusted, peer) || forwardedFor === undefined) return peer;
  if (forwardedFor.length === 0 || forwardedFor.length > MAX_FORWARDED_CHARS)
    throw badClientIp();
  const parts = forwardedFor.split(",");
  if (parts.length > MAX_FORWARDED_IPS) throw badClientIp();
  const hops = parts.map((part) => {
    const hop = normalizeIp(part);
    if (hop === null) throw badClientIp();
    return hop;
  });
  let chosen = peer;
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i];
    if (hop === undefined) throw badClientIp();
    chosen = hop;
    if (!isTrusted(trusted, chosen)) return chosen;
  }
  return chosen;
}

function badClientIp(): DomainError {
  return new DomainError(400, "INVALID_CLIENT_IP");
}

function isTrusted(list: BlockList, address: string): boolean {
  return list.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

function compileTrusted(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const parsed = parseCidr(cidr);
    if (parsed === null) throw new StartupError();
    try {
      list.addSubnet(parsed.address, parsed.prefix, parsed.family);
    } catch {
      throw new StartupError();
    }
  }
  return list;
}

function parseCidr(
  raw: string,
): { address: string; prefix: number; family: "ipv4" | "ipv6" } | null {
  const slash = raw.lastIndexOf("/");
  if (slash <= 0 || raw.indexOf("/") !== slash) return null;
  const addressText = raw.slice(0, slash).trim();
  const prefixText = raw.slice(slash + 1).trim();
  if (!/^(0|[1-9][0-9]{0,2})$/.test(prefixText)) return null;
  let prefix = Number(prefixText);
  const presented = isIP(addressText);
  const address = normalizeIp(addressText);
  if (presented === 0 || address === null) return null;
  const family: "ipv4" | "ipv6" = isIP(address) === 4 ? "ipv4" : "ipv6";
  if (presented === 6 && family === "ipv4") {
    if (prefix < 96) return null;
    prefix -= 96;
  }
  if (prefix > (family === "ipv4" ? 32 : 128)) return null;
  return { address, prefix, family };
}

function normalizeIp(raw: string): string | null {
  const text = raw.trim();
  const version = isIP(text);
  if (version === 4) {
    const octets = parseV4(text);
    return octets === null ? null : octets.join(".");
  }
  if (version !== 6) return null;
  const embedded = embedV4Tail(text.toLowerCase());
  if (embedded === null || embedded.includes("%")) return null;
  const groups = expandHextets(embedded);
  if (groups === null || groups.length !== 8) return null;
  const mapped = groups[5];
  const high = groups[6];
  const low = groups[7];
  if (
    groups.slice(0, 5).every((part) => part === 0) &&
    mapped === 0xffff &&
    high !== undefined &&
    low !== undefined
  ) {
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return formatRfc5952(groups);
}

function parseV4(text: string): [number, number, number, number] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
    octets.push(Number(part));
  }
  return octets as [number, number, number, number];
}

function embedV4Tail(text: string): string | null {
  if (!text.includes(".")) return text;
  const colon = text.lastIndexOf(":");
  const octets = colon < 0 ? null : parseV4(text.slice(colon + 1));
  if (octets === null) return null;
  const o0 = octets[0];
  const o1 = octets[1];
  const o2 = octets[2];
  const o3 = octets[3];
  if (
    o0 === undefined ||
    o1 === undefined ||
    o2 === undefined ||
    o3 === undefined
  )
    return null;
  const high = ((o0 << 8) | o1).toString(16);
  const low = ((o2 << 8) | o3).toString(16);
  return `${text.slice(0, colon + 1)}${high}:${low}`;
}

function hextet(part: string): number | null {
  return /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : null;
}

function expandHextets(text: string): number[] | null {
  if (text.includes(":::")) return null;
  const marker = text.indexOf("::");
  if (marker !== text.lastIndexOf("::")) return null;
  const head = marker === -1 ? text : text.slice(0, marker);
  const tail = marker === -1 ? "" : text.slice(marker + 2);
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const parsed = [...left, ...right].map(hextet);
  if (parsed.includes(null)) return null;
  if (marker === -1) return parsed.length === 8 ? (parsed as number[]) : null;
  if (parsed.length >= 8) return null;
  const zeros = new Array<number>(8 - parsed.length).fill(0);
  return [
    ...(left.map(hextet) as number[]),
    ...zeros,
    ...(right.map(hextet) as number[]),
  ];
}

function formatRfc5952(groups: number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < groups.length; ) {
    let end = index;
    for (; end < groups.length; end += 1) {
      if (groups[end] !== 0) break;
    }
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end === index ? index + 1 : end;
  }
  const words = groups.map((part) => part.toString(16));
  if (bestLength < 2) return words.join(":");
  const head = words.slice(0, bestStart).join(":");
  const tail = words.slice(bestStart + bestLength).join(":");
  if (head === "" && tail === "") return "::";
  return head === ""
    ? `::${tail}`
    : tail === ""
      ? `${head}::`
      : `${head}::${tail}`;
}
