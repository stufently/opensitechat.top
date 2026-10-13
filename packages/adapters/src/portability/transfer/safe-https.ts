import { isIP } from "node:net";
import { Resolver } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import {
  isPublicKnowledgeAddress,
  type KnowledgeRequest,
} from "../../network/safe-https.js";
import { DomainError } from "../../../../contracts/src/common.js";

export type TransferEndpoint = "proof" | "current" | "records";

export type TransferHttpsOptions = {
  resolve?: (
    hostname: string,
    signal: AbortSignal,
  ) => Promise<{ address: string; family: 4 | 6 }[]>;
  request?: KnowledgeRequest;
  metadataTimeoutMs?: number;
  streamTimeoutMs?: number;
};

type Address = { address: string; family: 4 | 6 };

const METADATA_TIMEOUT_MS = 10_000;
const STREAM_TIMEOUT_MS = 300_000;
const METADATA_BODY_CAP = 64 * 1024;
const RECORDS_BODY_CAP = 10 * 1024 * 1024 * 1024;
const REQUEST_BODY_CAP = 16 * 1024;
const MAX_ANSWERS = 32;
const PATHS: Record<TransferEndpoint, string> = {
  proof: "/api/v1/transfer-authority/proof",
  current: "/api/v1/transfer-authority/current",
  records: "/api/v1/transfer-authority/records",
};
const CREDENTIAL =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;

const UNAVAILABLE = "TRANSFER_SOURCE_UNAVAILABLE";
const BAD_REQUEST = "TRANSFER_REQUEST_INVALID";

function badRequest(): DomainError {
  return new DomainError(400, BAD_REQUEST);
}

function unavailable(): DomainError {
  return new DomainError(503, UNAVAILABLE);
}

function asDomainError(error: unknown): DomainError {
  return error instanceof DomainError ? error : unavailable();
}

function boundedTimeout(value: number | undefined, max: number): number {
  if (value === undefined) return max;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > max
  )
    throw badRequest();
  return value;
}

function hostnameOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function normalizeTransferOrigin(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048)
    throw badRequest();
  if (
    [...raw].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    raw.includes("\\")
  )
    throw badRequest();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest();
  }
  const hostname = hostnameOf(url);
  if (url.protocol !== "https:") throw badRequest();
  if (url.username !== "" || url.password !== "") throw badRequest();
  if (url.pathname !== "/" && url.pathname !== "") throw badRequest();
  if (url.search !== "" || url.hash !== "") throw badRequest();
  if (hostname.length === 0 || hostname.includes("%")) throw badRequest();
  if (isIP(hostname) && !isPublicKnowledgeAddress(hostname)) throw badRequest();
  if (url.origin === "null") throw badRequest();
  return url.origin;
}

function assertMediaType(
  header: string | string[] | undefined,
  expected: string,
): void {
  if (typeof header !== "string" || header.includes(",")) throw unavailable();
  const parts = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0 || parts[0]!.toLowerCase() !== expected)
    throw unavailable();
  for (const part of parts.slice(1)) {
    if (!/^charset\s*=\s*"?utf-8"?$/i.test(part)) throw unavailable();
  }
}

function contentLength(
  header: string | string[] | undefined,
  cap: number,
): number | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== "string" || !/^(0|[1-9]\d{0,15})$/.test(header))
    throw unavailable();
  const value = BigInt(header);
  if (value > BigInt(cap)) throw unavailable();
  return Number(value);
}

function encodingAllowed(header: string | string[] | undefined): void {
  if (header === undefined) return;
  if (typeof header !== "string") throw unavailable();
  if (header.trim().toLowerCase() !== "identity") throw unavailable();
}

async function defaultResolve(
  hostname: string,
  signal: AbortSignal,
): Promise<Address[]> {
  const literal = isIP(hostname);
  if (literal) return [{ address: hostname, family: literal as 4 | 6 }];
  const resolver = new Resolver({ timeout: 5000, tries: 1 });
  const cancel = () => {
    resolver.cancel();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) throw unavailable();
    const settled = await Promise.all(
      [resolver.resolve4(hostname), resolver.resolve6(hostname)].map(
        async (pending, index) => {
          try {
            return (await pending).map((address) => ({
              address,
              family: (index === 0 ? 4 : 6) as 4 | 6,
            }));
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? "";
            if (code === "ENODATA" || code === "ENOTFOUND") return [];
            throw error;
          }
        },
      ),
    );
    return settled.flat();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(unavailable());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(unavailable());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function validateAnswers(answers: Address[]): Address {
  if (
    !Array.isArray(answers) ||
    answers.length === 0 ||
    answers.length > MAX_ANSWERS
  )
    throw unavailable();
  for (const answer of answers) {
    if (!answer || (answer.family !== 4 && answer.family !== 6))
      throw unavailable();
    if (typeof answer.address !== "string" || answer.address.includes("%"))
      throw unavailable();
    if (isIP(answer.address) !== answer.family) throw unavailable();
    if (!isPublicKnowledgeAddress(answer.address)) throw unavailable();
  }
  return answers[0]!;
}

function pinnedLookup(pinned: Address): NonNullable<RequestOptions["lookup"]> {
  return ((
    _hostname: string,
    options: unknown,
    callback?: (
      error: NodeJS.ErrnoException | null,
      address: string | Address[],
      family?: number,
    ) => void,
  ) => {
    const cb = typeof options === "function" ? options : callback;
    const opts =
      typeof options === "function" || options == null
        ? {}
        : (options as { all?: boolean });
    if (typeof cb !== "function") return;
    if (opts.all)
      cb(null, [{ address: pinned.address, family: pinned.family }]);
    else cb(null, pinned.address, pinned.family);
  }) as NonNullable<RequestOptions["lookup"]>;
}

function attachErrorSink(stream: {
  on: (event: string, listener: () => void) => void;
}): void {
  stream.on("error", () => undefined);
}

export class SafeTransferHttps {
  constructor(private readonly options: TransferHttpsOptions = {}) {}

  async request(
    origin: string,
    endpoint: TransferEndpoint,
    credential: string,
    proof?: unknown,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    try {
      return await this.open(origin, endpoint, credential, proof, signal);
    } catch (error) {
      throw asDomainError(error);
    }
  }

  private async open(
    origin: string,
    endpoint: TransferEndpoint,
    credential: string,
    proof: unknown,
    signal: AbortSignal | undefined,
  ): Promise<AsyncIterable<Uint8Array>> {
    const normalized = normalizeTransferOrigin(origin);
    if (
      endpoint !== "proof" &&
      endpoint !== "current" &&
      endpoint !== "records"
    )
      throw badRequest();
    if (typeof credential !== "string" || !CREDENTIAL.test(credential))
      throw badRequest();
    const timeoutMs = boundedTimeout(
      endpoint === "records"
        ? this.options.streamTimeoutMs
        : this.options.metadataTimeoutMs,
      endpoint === "records" ? STREAM_TIMEOUT_MS : METADATA_TIMEOUT_MS,
    );
    const target = new URL(PATHS[endpoint], normalized);
    if (
      target.origin !== normalized ||
      target.pathname !== PATHS[endpoint] ||
      target.search !== ""
    )
      throw badRequest();
    const hostname = hostnameOf(target);
    let body: Buffer | undefined;
    if (endpoint !== "proof") {
      let json: string;
      try {
        json = JSON.stringify(proof ?? {});
      } catch {
        throw badRequest();
      }
      if (typeof json !== "string") throw badRequest();
      body = Buffer.from(json, "utf8");
      if (body.byteLength > REQUEST_BODY_CAP) throw badRequest();
    }

    const killer = new AbortController();
    const timer = setTimeout(() => killer.abort(), timeoutMs);
    const onCallerAbort = () => killer.abort();
    if (signal) {
      if (signal.aborted) killer.abort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
      if (req) {
        attachErrorSink(req);
        req.destroy();
      }
      if (res) {
        attachErrorSink(res);
        res.destroy();
      }
    };
    killer.signal.addEventListener("abort", cleanup, { once: true });

    try {
      if (killer.signal.aborted) throw unavailable();
      if (isIP(hostname) && !isPublicKnowledgeAddress(hostname))
        throw badRequest();
      const resolve = this.options.resolve ?? defaultResolve;
      const answers = validateAnswers(
        await withAbort(
          Promise.resolve(resolve(hostname, killer.signal)),
          killer.signal,
        ),
      );
      const cap = endpoint === "records" ? RECORDS_BODY_CAP : METADATA_BODY_CAP;
      const requestFn =
        this.options.request ?? (httpsRequest as unknown as KnowledgeRequest);
      const headers: Record<string, string | number> = {
        Authorization: `Bearer ${credential}`,
        Accept:
          endpoint === "records" ? "application/x-ndjson" : "application/json",
        "Accept-Encoding": "identity",
      };
      if (body) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = body.byteLength;
      }
      const options: RequestOptions = {
        method: endpoint === "proof" ? "GET" : "POST",
        servername: hostname,
        agent: false,
        rejectUnauthorized: true,
        lookup: pinnedLookup(answers),
        headers,
        signal: killer.signal,
      };

      res = await new Promise<IncomingMessage>(
        (resolveResponse, rejectResponse) => {
          let settled = false;
          const fail = (error: unknown) => {
            if (settled) return;
            settled = true;
            rejectResponse(error);
          };
          const succeed = (response: IncomingMessage) => {
            if (settled) {
              attachErrorSink(response);
              response.destroy();
              return;
            }
            settled = true;
            resolveResponse(response);
          };
          const onAbort = () => fail(unavailable());
          if (killer.signal.aborted) {
            onAbort();
            return;
          }
          killer.signal.addEventListener("abort", onAbort, { once: true });
          try {
            req = requestFn(target, options, (response) => {
              attachErrorSink(response);
              killer.signal.removeEventListener("abort", onAbort);
              if (killer.signal.aborted) {
                response.destroy();
                fail(unavailable());
                return;
              }
              succeed(response);
            });
          } catch (error) {
            killer.signal.removeEventListener("abort", onAbort);
            fail(error);
            return;
          }
          attachErrorSink(req);
          req.on("error", (error) => {
            killer.signal.removeEventListener("abort", onAbort);
            fail(error);
          });
          if (body) req.end(body);
          else req.end();
        },
      );

      if (killer.signal.aborted) throw unavailable();
      const status = endpoint === "current" ? 204 : 200;
      if (res.statusCode !== status) throw unavailable();
      if (res.statusCode >= 300 && res.statusCode < 400) throw unavailable();
      encodingAllowed(res.headers["content-encoding"]);
      if (endpoint === "proof")
        assertMediaType(res.headers["content-type"], "application/json");
      else if (endpoint === "records")
        assertMediaType(res.headers["content-type"], "application/x-ndjson");
      else if (res.headers["content-type"] !== undefined)
        assertMediaType(res.headers["content-type"], "application/json");
      let declared = contentLength(res.headers["content-length"], cap);
      if (endpoint === "current") {
        if (declared === undefined) declared = 0;
        else if (declared !== 0) throw unavailable();
      }

      const response = res;
      const declaredLength = declared;
      async function* chunks(): AsyncGenerator<Uint8Array> {
        let received = 0;
        try {
          for await (const piece of response) {
            if (killer.signal.aborted || response.aborted) throw unavailable();
            const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
            const next = received + chunk.byteLength;
            if (
              next > cap ||
              (declaredLength !== undefined && next > declaredLength)
            )
              throw unavailable();
            received = next;
            if (chunk.byteLength === 0) continue;
            const copy = new Uint8Array(chunk.byteLength);
            copy.set(chunk);
            yield copy;
          }
          if (killer.signal.aborted || response.aborted || !response.complete)
            throw unavailable();
          if (declaredLength !== undefined && received !== declaredLength)
            throw unavailable();
        } catch (error) {
          throw asDomainError(error);
        } finally {
          cleanup();
        }
      }
      return chunks();
    } catch (error) {
      cleanup();
      throw asDomainError(error);
    }
  }
}
