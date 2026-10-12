import { isIP } from "node:net";
import { Resolver } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import type {
  WebhookPort,
  WebhookResult,
  WebhookErrorCode,
} from "../../../domain/src/ports/webhooks.js";
import { isPublicKnowledgeAddress } from "../network/safe-https.js";
export type WebhookRequest = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;
type Address = { address: string; family: 4 | 6 };
class DestinationError extends Error {
  constructor(public code: WebhookErrorCode) {
    super(code);
  }
}
function destination(raw: string): URL {
  try {
    if (typeof raw !== "string" || raw.length > 2048) throw new Error();
    const u = new URL(raw),
      hostname = u.hostname.replace(/^\[|\]$/g, "");
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      (u.port && u.port !== "443") ||
      (isIP(hostname) && !isPublicKnowledgeAddress(hostname))
    )
      throw new Error();
    return u;
  } catch {
    throw new DestinationError("INVALID_DESTINATION");
  }
}
async function resolvePublic(
  hostname: string,
  signal: AbortSignal,
): Promise<Address[]> {
  const ip = isIP(hostname);
  if (ip) return [{ address: hostname, family: ip as 4 | 6 }];
  const resolver = new Resolver({ timeout: 5000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) throw new DestinationError("TIMEOUT");
    return (
      await Promise.all(
        [resolver.resolve4(hostname), resolver.resolve6(hostname)].map(
          async (p, index) => {
            try {
              return (await p).map((address) => ({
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
      )
    ).flat();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DestinationError("TIMEOUT"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
function send(
  url: URL,
  address: Address,
  input: Parameters<WebhookPort["post"]>[0],
  transport: WebhookRequest,
  signal: AbortSignal,
): Promise<WebhookResult> {
  return new Promise((resolve) => {
    let outgoing: ClientRequest | undefined,
      incoming: IncomingMessage | undefined,
      done = false;
    const finish = (result: WebhookResult) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      incoming?.destroy();
      outgoing?.destroy();
      resolve(result);
    };
    const abort = () => finish({ status: "unknown", code: "TIMEOUT" });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    try {
      outgoing = transport(
        url,
        {
          method: "POST",
          agent: false,
          servername: url.hostname.replace(/^\[|\]$/g, ""),
          rejectUnauthorized: true,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(input.body.length),
            "Accept-Encoding": "identity",
            "X-OSC-Event-Id": input.headers["X-OSC-Event-Id"]!,
            "X-OSC-Timestamp": input.headers["X-OSC-Timestamp"]!,
            "X-OSC-Signature": input.headers["X-OSC-Signature"]!,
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
          if (done) {
            response.destroy();
            return;
          }
          response.once("error", () =>
            finish({ status: "unknown", code: "TRANSPORT_FAILURE" }),
          );
          response.once("aborted", () =>
            finish({ status: "unknown", code: "TRANSPORT_FAILURE" }),
          );
          const status = response.statusCode ?? 0;
          // No redirect is followed. The signature/body can never reach a redirected origin.
          if (status >= 300 && status < 400) {
            finish({ status: "permanent", code: "REJECTED" });
            return;
          }
          if (Number(response.headers["content-length"]) > 65536) {
            finish({ status: "permanent", code: "BODY_LIMIT" });
            return;
          }
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 65536)
              finish({ status: "permanent", code: "BODY_LIMIT" });
          });
          response.once("end", () =>
            finish(
              status >= 200 && status < 300
                ? { status: "sent" }
                : {
                    status:
                      status >= 500 || status === 408 || status === 429
                        ? "retry"
                        : "permanent",
                    code: "REJECTED",
                  },
            ),
          );
        },
      );
      outgoing.once("error", () =>
        finish({
          status: "unknown",
          code: signal.aborted ? "TIMEOUT" : "TRANSPORT_FAILURE",
        }),
      );
      if (done) outgoing.destroy();
      else if (signal.aborted) abort();
      else outgoing.end(input.body);
    } catch {
      finish({ status: "unknown", code: "TRANSPORT_FAILURE" });
    }
  });
}
export function createWebhookPort(
  options: {
    resolve?: (hostname: string, signal: AbortSignal) => Promise<Address[]>;
    request?: WebhookRequest;
    deadlineMs?: number;
  } = {},
): WebhookPort {
  async function checked(raw: string, signal: AbortSignal) {
    if (signal.aborted) throw new DestinationError("TIMEOUT");
    const url = destination(raw),
      hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await abortable(
      (options.resolve ?? resolvePublic)(hostname, signal),
      signal,
    );
    if (
      !addresses.length ||
      addresses.length > 64 ||
      addresses.some(
        (a) =>
          isIP(a.address) !== a.family || !isPublicKnowledgeAddress(a.address),
      )
    )
      throw new DestinationError("INVALID_DESTINATION");
    return { url, address: addresses[0]! };
  }
  function deadline(external?: AbortSignal) {
    const controller = new AbortController(),
      timer = setTimeout(
        () => controller.abort(),
        Math.min(Math.max(options.deadlineMs ?? 10000, 1), 10000),
      ),
      signal = external
        ? AbortSignal.any([external, controller.signal])
        : controller.signal;
    return { signal, clear: () => clearTimeout(timer) };
  }
  return {
    async validate(raw, external) {
      const limit = deadline(external);
      try {
        await checked(raw, limit.signal);
      } catch (error) {
        throw error instanceof DestinationError
          ? error
          : new DestinationError(
              limit.signal.aborted ? "TIMEOUT" : "INVALID_DESTINATION",
            );
      } finally {
        limit.clear();
      }
    },
    async post(input) {
      const limit = deadline(input.signal);
      try {
        if (typeof input.preSend !== "function")
          return { status: "permanent", code: "REJECTED" };
        if (!Buffer.isBuffer(input.body) || input.body.length > 65536)
          return { status: "permanent", code: "BODY_LIMIT" };
        let eventId: unknown;
        try {
          eventId = JSON.parse(input.body.toString("utf8")).event_id;
        } catch {
          return { status: "permanent", code: "REJECTED" };
        }
        if (
          typeof eventId !== "string" ||
          !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(eventId) ||
          input.headers["X-OSC-Event-Id"] !== eventId ||
          !/^\d{1,12}$/.test(input.headers["X-OSC-Timestamp"] ?? "") ||
          !/^v1=[a-f0-9]{64}(?:,v1=[a-f0-9]{64})?$/.test(
            input.headers["X-OSC-Signature"] ?? "",
          )
        )
          return { status: "permanent", code: "REJECTED" };
        const { url, address } = await checked(input.url, limit.signal);
        if (!(await abortable(input.preSend(), limit.signal)))
          return { status: "suppressed" };
        return await send(
          url,
          address,
          input,
          options.request ?? request,
          limit.signal,
        );
      } catch (error) {
        const code = limit.signal.aborted
          ? "TIMEOUT"
          : error instanceof DestinationError
            ? error.code
            : "TRANSPORT_FAILURE";
        return {
          status: code === "INVALID_DESTINATION" ? "permanent" : "unknown",
          code,
        };
      } finally {
        limit.clear();
      }
    },
  };
}
