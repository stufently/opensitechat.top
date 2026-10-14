import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import type { DomainProofPort } from "../../../domain/src/ports/domain-proof.js";
import type { KnowledgeFetchPort } from "../../../domain/src/ports/knowledge-fetch.js";
import {
  createKnowledgeFetchPort,
  isPublicKnowledgeAddress,
  resolvePublic,
  type KnowledgeRequest,
} from "./safe-https.js";

const TXT_LABEL = "_opensitechat";
const FILE_PATH = "/.well-known/opensitechat-verification.txt";
const DEADLINE_MS = 5_000;
const MAX_FILE_BYTES = 4096;
const HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

type Address = { address: string; family: 4 | 6 };
type TxtChunks = readonly (readonly string[])[];

export type DomainProofOptions = {
  resolve?: (hostname: string, signal: AbortSignal) => Promise<Address[]>;
  /** Chunked TXT records. Installation seam only; not taken from runtime input. */
  readTxt?: (name: string, signal: AbortSignal) => Promise<TxtChunks>;
  /** Replaces the default Resolver. Installation seam only. */
  resolver?: Resolver;
  /** Existing knowledge-fetch object. Wins over `request` when both are set. */
  fetch?: KnowledgeFetchPort;
  request?: KnowledgeRequest;
};

export function createDomainProofPort(
  options: DomainProofOptions = {},
): DomainProofPort {
  const fetch =
    options.fetch ??
    createKnowledgeFetchPort({
      resolve: options.resolve,
      request: options.request,
      deadlineMs: DEADLINE_MS,
    });
  return {
    async readTxt(name, caller) {
      const host = proofHostname(name);
      const bounded = deadline(caller);
      try {
        if (bounded.signal.aborted) throw new Error("TIMEOUT");
        const addresses = await abortable(
          (options.resolve ?? resolvePublic)(host, bounded.signal),
          bounded.signal,
        );
        if (!addresses.length) throw new Error("EMPTY_DNS");
        if (
          addresses.some(
            (answer) =>
              isIP(answer.address) !== answer.family ||
              !isPublicKnowledgeAddress(answer.address),
          )
        ) {
          throw new Error("PRIVATE_ADDRESS");
        }
        const txtName = `${TXT_LABEL}.${host}`;
        const records = options.readTxt
          ? await abortable(
              options.readTxt(txtName, bounded.signal),
              bounded.signal,
            )
          : await resolverTxt(options.resolver, txtName, bounded.signal);
        return records.map((chunks) => chunks.join(""));
      } finally {
        bounded.cleanup();
      }
    },
    async readFile(url, origin, caller) {
      const parsed = publicOrigin(origin);
      const expected = `${parsed.origin}${FILE_PATH}`;
      if (url !== expected) throw new Error("INVALID_URL");
      const bounded = deadline(caller);
      try {
        if (bounded.signal.aborted) throw new Error("TIMEOUT");
        const result = await abortable(
          fetch.fetch(expected, [parsed.origin], bounded.signal),
          bounded.signal,
        );
        if (result.url !== expected) throw new Error("URL_MISMATCH");
        if (Buffer.byteLength(result.text) > MAX_FILE_BYTES)
          throw new Error("BODY_LIMIT");
        return { text: result.text, url: result.url };
      } finally {
        bounded.cleanup();
      }
    },
  };
}

function proofHostname(name: string): string {
  const normalized = name
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  const host = normalized.startsWith(`${TXT_LABEL}.`)
    ? normalized.slice(TXT_LABEL.length + 1)
    : normalized;
  if (
    host.length === 0 ||
    host.length > 253 ||
    host.includes("_") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    isIP(host) !== 0 ||
    !HOST.test(host)
  ) {
    throw new Error("INVALID_DOMAIN");
  }
  return host;
}

function publicOrigin(raw: string): { origin: string; hostname: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("INVALID_DOMAIN");
  }
  const hostname = proofHostname(url.hostname);
  const origin = `https://${hostname}`;
  if (
    raw !== origin ||
    url.origin !== origin ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("INVALID_DOMAIN");
  }
  return { origin, hostname };
}

function deadline(caller: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
  const signal = AbortSignal.any([caller, controller.signal]);
  return {
    signal,
    cleanup() {
      clearTimeout(timer);
    },
  };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new Error("TIMEOUT"));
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

async function resolverTxt(
  installed: Resolver | undefined,
  name: string,
  signal: AbortSignal,
): Promise<string[][]> {
  const resolver =
    installed ?? new Resolver({ timeout: DEADLINE_MS, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) {
      cancel();
      throw new Error("TIMEOUT");
    }
    return await abortable(resolver.resolveTxt(name), signal);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!installed) resolver.cancel();
  }
}
