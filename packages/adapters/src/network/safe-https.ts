import { BlockList, isIP } from "node:net";
import { Resolver } from "node:dns/promises";
import type { IncomingMessage, ClientRequest } from "node:http";
import { request, type RequestOptions } from "node:https";
import {
  KnowledgeFetchError,
  normalizeKnowledgeUrl,
  type KnowledgeFetchPort,
} from "../../../domain/src/ports/knowledge-fetch.js";
export type KnowledgeRequest = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;
type Address = { address: string; family: 4 | 6 };
const special4 = new BlockList(),
  special6 = new BlockList(),
  global6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  special4.addSubnet(address, prefix, "ipv4");
// Accept only global unicast, then exclude IANA special/protocol ranges.
// This intentionally rejects mapped IPv4, NAT64, Teredo, 6to4 and zone IDs.
global6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
] as const)
  special6.addSubnet(address, prefix, "ipv6");
export function isPublicKnowledgeAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  return family === 4
    ? !special4.check(address, "ipv4")
    : family === 6 &&
        global6.check(address, "ipv6") &&
        !special6.check(address, "ipv6");
}
export function sanitizeKnowledgeUrl(
  raw: string,
  allowedOrigins: readonly string[],
): URL {
  try {
    const url = new URL(normalizeKnowledgeUrl(raw, allowedOrigins));
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(hostname) && !isPublicKnowledgeAddress(hostname))
      throw new Error();
    return url;
  } catch {
    throw new KnowledgeFetchError("INVALID_URL");
  }
}
export async function resolvePublic(
  hostname: string,
  signal: AbortSignal,
): Promise<Address[]> {
  const ip = isIP(hostname);
  if (ip) return [{ address: hostname, family: ip as 4 | 6 }];
  const resolver = new Resolver({ timeout: 5000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) throw new KnowledgeFetchError("TIMEOUT");
    const addresses = await Promise.all(
      [resolver.resolve4(hostname), resolver.resolve6(hostname)].map(
        async (promise, index) => {
          try {
            return (await promise).map((address) => ({
              address,
              family: (index === 0 ? 4 : 6) as 4 | 6,
            }));
          } catch (error) {
            if (
              ["ENODATA", "ENOTFOUND"].includes(
                (error as NodeJS.ErrnoException).code ?? "",
              )
            )
              return [];
            throw error;
          }
        },
      ),
    );
    return addresses.flat();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new KnowledgeFetchError("TIMEOUT"));
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    promise.then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      },
    );
  });
}
function decodeEntities(text: string): string {
  const common: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ndash: "–",
    mdash: "—",
    hellip: "…",
    copy: "©",
  };
  return text.replace(
    /&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi,
    (match, entity: string) => {
      if (entity[0] !== "#") return common[entity.toLowerCase()] ?? match;
      const number = Number.parseInt(
        entity.slice(entity[1]?.toLowerCase() === "x" ? 2 : 1),
        entity[1]?.toLowerCase() === "x" ? 16 : 10,
      );
      return number > 0 &&
        number <= 0x10ffff &&
        !(number >= 0xd800 && number <= 0xdfff)
        ? String.fromCodePoint(number)
        : " ";
    },
  );
}
function readable(body: Buffer, html: boolean): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new KnowledgeFetchError("INVALID_CONTENT");
  }
  if (html) {
    // Bounded token scanner; suppressed regions never become knowledge. This is
    // static text extraction, not browser layout/readability or JS execution.
    const hidden = new Set([
      "script",
      "style",
      "nav",
      "header",
      "footer",
      "noscript",
      "svg",
      "template",
    ]);
    const stack: string[] = [];
    let output = "",
      cursor = 0;
    while (cursor < text.length) {
      const opening = text.indexOf("<", cursor);
      if (opening < 0) {
        if (!stack.length) output += text.slice(cursor);
        break;
      }
      if (!stack.length) output += text.slice(cursor, opening);
      if (text.startsWith("<!--", opening)) {
        const ending = text.indexOf("-->", opening + 4);
        if (ending < 0) break;
        cursor = ending + 3;
        continue;
      }
      const ending = text.indexOf(">", opening + 1);
      if (ending < 0) {
        const unfinished = /^<([a-zA-Z0-9]+)(?=[\s/>]|$)/.exec(
          text.slice(opening),
        );
        if (!stack.length && !hidden.has(unfinished?.[1]?.toLowerCase() ?? ""))
          output += text.slice(opening);
        break;
      }
      const markup = text.slice(opening, ending + 1);
      cursor = ending + 1;
      const tag = /^<(\/)?([a-zA-Z0-9]+)/.exec(markup);
      if (!tag) continue;
      const name = tag[2]!.toLowerCase();
      if (hidden.has(name)) {
        if (tag[1]) {
          if (stack.at(-1) === name) stack.pop();
        } else if (name !== "svg" || !/\/\s*>$/.test(markup)) stack.push(name);
      }
      if (
        !stack.length &&
        /^(p|br|div|h[1-6]|li|tr|main|section|article)$/.test(name)
      )
        output += "\n";
    }
    text = decodeEntities(output);
  }
  text = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\t \f\v]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .normalize("NFC")
    .trim();
  if (!text || text.includes("\0"))
    throw new KnowledgeFetchError("INVALID_CONTENT");
  if (Buffer.byteLength(text) > 102400)
    throw new KnowledgeFetchError("BODY_LIMIT");
  return text;
}
function page(
  url: URL,
  address: Address,
  send: KnowledgeRequest,
  signal: AbortSignal,
): Promise<{ text: string } | { location: string }> {
  return new Promise((resolve, reject) => {
    let outgoing: ClientRequest | undefined,
      incoming: IncomingMessage | undefined,
      done = false;
    const finish = (
      error?: KnowledgeFetchError,
      result?: { text: string } | { location: string },
    ) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", cancel);
      incoming?.destroy();
      outgoing?.destroy();
      if (error) reject(error);
      else resolve(result!);
    };
    const cancel = () => finish(new KnowledgeFetchError("TIMEOUT"));
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
      return;
    }
    try {
      outgoing = send(
        url,
        {
          method: "GET",
          agent: false,
          servername: url.hostname.replace(/^\[|\]$/g, ""),
          rejectUnauthorized: true,
          headers: {
            Accept: "text/html,text/plain",
            "Accept-Encoding": "identity",
          },
          lookup(_hostname, options, callback) {
            callback(
              null,
              options.all ? [address] : address.address,
              address.family,
            );
          },
        },
        (response) => {
          incoming = response;
          response.once("error", () =>
            finish(new KnowledgeFetchError("FETCH_FAILED")),
          );
          if (done) {
            response.destroy();
            return;
          }
          const status = response.statusCode ?? 0;
          if ([301, 302, 303, 307, 308].includes(status)) {
            const location = response.headers.location;
            finish(
              location ? undefined : new KnowledgeFetchError("INVALID_URL"),
              location ? { location } : undefined,
            );
            return;
          }
          const contentType = response.headers["content-type"] ?? "";
          const mime = contentType.split(";")[0]!.trim().toLowerCase();
          if (status < 200 || status >= 300) {
            finish(new KnowledgeFetchError("FETCH_FAILED"));
            return;
          }
          if (
            !["text/plain", "text/html"].includes(mime) ||
            (response.headers["content-encoding"] &&
              response.headers["content-encoding"] !== "identity") ||
            (/charset\s*=/i.test(contentType) &&
              !/charset\s*=\s*["']?utf-8/i.test(contentType))
          ) {
            finish(new KnowledgeFetchError("CONTENT_TYPE"));
            return;
          }
          if (Number(response.headers["content-length"]) > 1048576) {
            finish(new KnowledgeFetchError("BODY_LIMIT"));
            return;
          }
          const buffers: Buffer[] = [];
          let bytes = 0;
          response.on("data", (buffer: Buffer) => {
            bytes += buffer.length;
            if (bytes > 1048576) finish(new KnowledgeFetchError("BODY_LIMIT"));
            else buffers.push(buffer);
          });
          response.once("end", () => {
            if (done) return;
            try {
              finish(undefined, {
                text: readable(Buffer.concat(buffers), mime === "text/html"),
              });
            } catch (error) {
              finish(error as KnowledgeFetchError);
            }
          });
          response.once("aborted", () =>
            finish(new KnowledgeFetchError("FETCH_FAILED")),
          );
        },
      );
      outgoing.once("error", () =>
        finish(
          new KnowledgeFetchError(signal.aborted ? "TIMEOUT" : "FETCH_FAILED"),
        ),
      );
      if (done) outgoing.destroy();
      else if (signal.aborted) cancel();
      else outgoing.end();
    } catch {
      finish(new KnowledgeFetchError("FETCH_FAILED"));
    }
  });
}
// Installation/test seams are not part of the tenant-facing fetch port.
export function createKnowledgeFetchPort(
  options: {
    resolve?: (hostname: string, signal: AbortSignal) => Promise<Address[]>;
    request?: KnowledgeRequest;
    deadlineMs?: number;
  } = {},
): KnowledgeFetchPort {
  return {
    async fetch(raw, allowedOrigins, externalSignal) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        options.deadlineMs ?? 15000,
      );
      const signal = externalSignal
        ? AbortSignal.any([externalSignal, controller.signal])
        : controller.signal;
      try {
        let url = sanitizeKnowledgeUrl(raw, allowedOrigins);
        for (let redirects = 0; redirects <= 3; redirects++) {
          if (signal.aborted) throw new KnowledgeFetchError("TIMEOUT");
          const hostname = url.hostname.replace(/^\[|\]$/g, "");
          const addresses = await abortable(
            (options.resolve ?? resolvePublic)(hostname, signal),
            signal,
          );
          if (
            !addresses.length ||
            addresses.some(
              (a) =>
                !isPublicKnowledgeAddress(a.address) ||
                isIP(a.address) !== a.family,
            )
          )
            throw new KnowledgeFetchError("INVALID_URL");
          const result = await page(
            url,
            addresses[0]!,
            options.request ?? request,
            signal,
          );
          if ("text" in result) return { text: result.text, url: url.href };
          if (redirects === 3) throw new KnowledgeFetchError("INVALID_URL");
          url = sanitizeKnowledgeUrl(
            new URL(result.location, url).href,
            allowedOrigins,
          );
        }
        throw new KnowledgeFetchError("INVALID_URL");
      } catch (error) {
        if (error instanceof KnowledgeFetchError) throw error;
        throw new KnowledgeFetchError(
          signal.aborted ? "TIMEOUT" : "FETCH_FAILED",
        );
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
