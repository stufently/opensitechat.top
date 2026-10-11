import nodemailer from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import { connect, type Socket } from "node:net";
import type { AppConfig } from "../../../contracts/src/config.js";

export class SMTPDeliveryError extends Error {
  constructor(
    public readonly outcome: "transient" | "permanent" | "unknown",
    public readonly code: string,
  ) {
    super(code);
  }
}

export function createSafeSMTPTransport(
  url: string,
  getSocket?: SMTPTransport.Options["getSocket"],
) {
  const endpoint = new URL(url);
  if (!["smtp:", "smtps:"].includes(endpoint.protocol))
    throw new Error("Invalid SMTP URL");
  return nodemailer.createTransport({
    auth:
      endpoint.username || endpoint.password
        ? {
            user: decodeURIComponent(endpoint.username),
            pass: decodeURIComponent(endpoint.password),
          }
        : undefined,
    host: endpoint.hostname.replace(/^\[(.*)\]$/, "$1"),
    port: Number(endpoint.port || (endpoint.protocol === "smtps:" ? 465 : 587)),
    secure: endpoint.protocol === "smtps:",
    requireTLS: true,
    ignoreTLS: false,
    opportunisticTLS: false,
    tls: { rejectUnauthorized: true },
    service: undefined,
    url: undefined,
    proxy: undefined,
    pool: false,
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 5000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
    getSocket,
  });
}

export async function sendSMTP(
  config: Pick<AppConfig, "smtpUrl" | "fromEmail">,
  message: { to: string; subject: string; text: string; eventId?: string },
  externalSignal?: AbortSignal,
) {
  if (!config.smtpUrl)
    throw new SMTPDeliveryError("permanent", "EMAIL_UNAVAILABLE");
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, AbortSignal.timeout(20000)])
    : AbortSignal.timeout(20000);
  if (signal.aborted) throw new SMTPDeliveryError("unknown", "SMTP_CANCELED");
  let socket: Socket | undefined;
  const transport = createSafeSMTPTransport(
    config.smtpUrl,
    (options, callback) => {
      if (signal.aborted)
        return callback(new SMTPDeliveryError("unknown", "SMTP_CANCELED"));
      socket = connect({
        host: options.host!,
        port: Number(options.port),
        signal,
      });
      let returned = false;
      const timer = setTimeout(
        () => socket?.destroy(new Error("SMTP_CONNECT_TIMEOUT")),
        5000,
      );
      const finish = (error?: Error) => {
        if (returned) return;
        returned = true;
        clearTimeout(timer);
        callback(error ?? null, error ? undefined : { connection: socket! });
      };
      socket.once("connect", () => finish());
      socket.once("error", (error) => finish(error));
      socket.once("close", () => finish(new Error("SMTP_CONNECTION_CLOSED")));
    },
  );
  let rejectAbort!: (reason: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const cancel = () => {
    socket?.destroy();
    rejectAbort(new SMTPDeliveryError("unknown", "SMTP_CANCELED"));
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    await Promise.race([
      interrupted,
      transport.sendMail({
        from: config.fromEmail,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.eventId
          ? { headers: { "X-OSC-Event-Id": message.eventId } }
          : {}),
      }),
    ]);
  } catch (error) {
    if (error instanceof SMTPDeliveryError) throw error;
    const responseCode = Number(
      (error as { responseCode?: number }).responseCode,
    );
    if (responseCode >= 500 && responseCode < 600)
      throw new SMTPDeliveryError("permanent", "SMTP_REJECTED");
    if (responseCode >= 400 && responseCode < 500)
      throw new SMTPDeliveryError("transient", "SMTP_RETRY");
    throw new SMTPDeliveryError("unknown", "SMTP_UNKNOWN");
  } finally {
    signal.removeEventListener("abort", cancel);
    socket?.destroy();
    transport.close();
  }
}
