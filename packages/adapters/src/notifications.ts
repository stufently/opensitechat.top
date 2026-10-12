import { BlockList, isIP } from "node:net";
import type { AppConfig } from "../../contracts/src/config.js";
import type { NotificationPort } from "../../domain/src/ports/notifications.js";
import type {
  NotificationMetadata,
  NotificationResult,
} from "../../domain/src/ports/notifications.js";
import type { IncomingMessage, ClientRequest } from "node:http";
import { request, type RequestOptions } from "node:https";
import { lookup } from "node:dns";
import webPush from "web-push";
import { sendSMTP, SMTPDeliveryError } from "./mail/transport.js";
export type PushRequest = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

const privateAddresses = new BlockList();
const privateIPv6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  privateAddresses.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const)
  privateIPv6.addSubnet(address, prefix, "ipv6");
export function isPublicPushAddress(address: string): boolean {
  const version = isIP(address);
  return version === 4
    ? !privateAddresses.check(address, "ipv4")
    : version === 6 && !privateIPv6.check(address, "ipv6");
}
export function allowsPushEndpoint(endpoint: string): boolean {
  try {
    if (endpoint.length > 2048) return false;
    const url = new URL(endpoint);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      !url.hash &&
      url.pathname !== "/" &&
      (url.hostname === "fcm.googleapis.com" ||
        url.hostname === "updates.push.services.mozilla.com" ||
        url.hostname.endsWith(".push.apple.com"))
    );
  } catch {
    return false;
  }
}
function metadata(input: NotificationMetadata): NotificationMetadata {
  return {
    event_id: input.event_id,
    type: input.type,
    conversation_id: input.conversation_id,
    site_id: input.site_id,
    dashboard_url: input.dashboard_url,
  };
}
export function createNotificationPort(
  config: AppConfig,
  options: { request?: PushRequest; telegramRequest?: PushRequest } = {},
): NotificationPort {
  return {
    capabilities: {
      email: Boolean(config.smtpUrl),
      push: Boolean(config.pushVapid),
      telegram: Boolean(config.telegram?.botToken),
    },
    allowsPushEndpoint,
    async email(input, signal) {
      if (!config.smtpUrl) return { status: "permanent", code: "UNAVAILABLE" };
      try {
        await sendSMTP(
          config,
          {
            to: input.destination,
            subject: "OpenSiteChat: new support event",
            text: `New support event: ${input.type}\n\nOpen the inbox: ${input.dashboard_url}\n\nNo chat history is included in this email.`,
            eventId: input.event_id,
          },
          signal,
        );
        return { status: "sent" };
      } catch (error) {
        return error instanceof SMTPDeliveryError
          ? {
              status: error.outcome,
              code:
                error.code === "SMTP_CANCELED"
                  ? "TIMEOUT"
                  : error.code === "SMTP_REJECTED" ||
                      error.code === "SMTP_RETRY"
                    ? "REJECTED"
                    : "TRANSPORT_FAILURE",
            }
          : { status: "unknown", code: "TRANSPORT_FAILURE" };
      }
    },
    async telegram(input, externalSignal) {
      if (!config.telegram?.botToken)
        return { status: "permanent", code: "UNAVAILABLE" };
      if (!/^-?[1-9][0-9]{0,19}$/.test(input.destination))
        return { status: "permanent", code: "INVALID_DESTINATION" };
      const signal = AbortSignal.any([
        externalSignal,
        AbortSignal.timeout(10000),
      ]);
      if (signal.aborted) return { status: "unknown", code: "TIMEOUT" };
      if (!(await input.preSend()))
        return { status: "permanent", code: "INVALID_DESTINATION" };
      if (signal.aborted) return { status: "unknown", code: "TIMEOUT" };
      const body = Buffer.from(
        JSON.stringify({
          chat_id: input.destination,
          text: `OpenSiteChat: ${input.type}\nEvent: ${input.event_id}\n${input.dashboard_url}`,
          disable_web_page_preview: true,
          protect_content: true,
        }),
      );
      return new Promise<NotificationResult>((resolve) => {
        let done = false,
          outgoing: ClientRequest | undefined;
        const finish = (result: NotificationResult) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", cancel);
          outgoing?.destroy();
          resolve(result);
        };
        const cancel = () => finish({ status: "unknown", code: "TIMEOUT" });
        signal.addEventListener("abort", cancel, { once: true });
        try {
          outgoing = (options.telegramRequest ?? request)(
            new URL(
              `https://api.telegram.org/bot${config.telegram!.botToken}/sendMessage`,
            ),
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": body.length,
              },
              signal,
              agent: false,
            },
            (response) => {
              const status = response.statusCode ?? 0;
              if (status !== 200) {
                response.resume();
                finish({
                  status:
                    status === 429 || status >= 500 ? "transient" : "permanent",
                  code:
                    status === 403 || status === 400
                      ? "INVALID_DESTINATION"
                      : "REJECTED",
                });
                return;
              }
              const chunks: Buffer[] = [];
              let length = 0;
              response.on("data", (chunk: Buffer) => {
                length += chunk.length;
                if (length > 4096) {
                  response.destroy();
                  finish({ status: "unknown", code: "TRANSPORT_FAILURE" });
                } else chunks.push(chunk);
              });
              response.on("error", () =>
                finish({ status: "unknown", code: "TRANSPORT_FAILURE" }),
              );
              response.on("end", () => {
                try {
                  const result = JSON.parse(Buffer.concat(chunks).toString());
                  finish(
                    result.ok === true
                      ? { status: "sent" }
                      : {
                          status:
                            result.error_code === 429 ||
                            result.error_code >= 500
                              ? "transient"
                              : "permanent",
                          code:
                            result.error_code === 400 ||
                            result.error_code === 403
                              ? "INVALID_DESTINATION"
                              : "REJECTED",
                        },
                  );
                } catch {
                  finish({ status: "unknown", code: "TRANSPORT_FAILURE" });
                }
              });
            },
          );
          outgoing.on("error", () =>
            finish({
              status: "unknown",
              code: signal.aborted ? "TIMEOUT" : "TRANSPORT_FAILURE",
            }),
          );
          if (signal.aborted) cancel();
          else outgoing.end(body);
        } catch {
          finish({ status: "unknown", code: "TRANSPORT_FAILURE" });
        }
      });
    },
    async push(input, externalSignal) {
      if (!config.pushVapid)
        return { status: "permanent", code: "UNAVAILABLE" };
      if (!allowsPushEndpoint(input.subscription.endpoint))
        return { status: "permanent", code: "INVALID_DESTINATION" };
      let details: webPush.RequestDetails;
      try {
        details = webPush.generateRequestDetails(
          input.subscription,
          JSON.stringify(metadata(input)),
          {
            vapidDetails: config.pushVapid,
            contentEncoding: "aes128gcm",
            TTL: 300,
            urgency: "normal",
            topic: input.event_id.replaceAll("-", ""),
          },
        );
      } catch {
        return { status: "permanent", code: "INVALID_DESTINATION" };
      }
      const signal = AbortSignal.any([
        externalSignal,
        AbortSignal.timeout(10000),
      ]);
      if (signal.aborted) return { status: "unknown", code: "TIMEOUT" };
      return new Promise<NotificationResult>((resolve) => {
        let done = false,
          outgoing: ClientRequest | undefined;
        const finish = (result: NotificationResult) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", cancel);
          outgoing?.destroy();
          resolve(result);
        };
        const cancel = () => finish({ status: "unknown", code: "TIMEOUT" });
        signal.addEventListener("abort", cancel, { once: true });
        try {
          outgoing = (options.request ?? request)(
            new URL(details.endpoint),
            {
              method: details.method,
              headers: { ...details.headers, "X-OSC-Event-Id": input.event_id },
              signal,
              agent: false,
              lookup(hostname, dnsOptions, callback) {
                lookup(hostname, { all: true }, (error, addresses) => {
                  if (error) return callback(error, "");
                  const selected = addresses.filter(
                    (row) =>
                      !dnsOptions.family ||
                      row.family === Number(dnsOptions.family),
                  );
                  if (
                    !selected.length ||
                    addresses.some((row) => !isPublicPushAddress(row.address))
                  )
                    return callback(
                      Object.assign(new Error("Invalid push destination"), {
                        code: "OSC_PUSH_ADDRESS",
                      }),
                      "",
                    );
                  callback(
                    null,
                    dnsOptions.all ? selected : selected[0]!.address,
                    selected[0]!.family,
                  );
                });
              },
            },
            (response) => {
              // The final HTTP status acknowledges acceptance. Provider bodies
              // are unnecessary and must not turn a known 2xx into a retry.
              response.once("error", () => {});
              const status = response.statusCode ?? 0;
              finish(
                status >= 200 && status < 300
                  ? { status: "sent" }
                  : status === 404 || status === 410
                    ? { status: "permanent", code: "INVALID_DESTINATION" }
                    : status === 408 || status === 429 || status >= 500
                      ? { status: "transient", code: "REJECTED" }
                      : { status: "permanent", code: "REJECTED" },
              );
            },
          );
          outgoing.once("error", (error) =>
            finish(
              (error as NodeJS.ErrnoException).code === "OSC_PUSH_ADDRESS"
                ? { status: "permanent", code: "INVALID_DESTINATION" }
                : signal.aborted
                  ? { status: "unknown", code: "TIMEOUT" }
                  : { status: "unknown", code: "TRANSPORT_FAILURE" },
            ),
          );
          if (signal.aborted) cancel();
          else outgoing.end(details.body);
        } catch {
          finish({ status: "unknown", code: "TRANSPORT_FAILURE" });
        }
      });
    },
  };
}
