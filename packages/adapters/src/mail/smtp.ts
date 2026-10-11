import nodemailer from "nodemailer";
import { parseConnectionUrl } from "nodemailer/lib/shared";
import type { AppConfig } from "../../../contracts/src/config.js";
import type { VisitorMailAdapter } from "../../../domain/src/identity/email-links.js";
export function createSMTPVisitorMail(
  c: AppConfig,
): VisitorMailAdapter | undefined {
  if (!c.smtpUrl) return;
  const protocol = new URL(c.smtpUrl).protocol;
  if (protocol !== "smtp:" && protocol !== "smtps:")
    throw new Error("Invalid SMTP URL");
  const transport = nodemailer.createTransport({
    ...parseConnectionUrl(c.smtpUrl),
    url: undefined,
    pool: false,
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 5000,
    logger: false,
    debug: false,
  });
  return {
    async send(message) {
      const subject =
        message.purpose === "verification"
          ? "Verify your email"
          : "Continue your conversation";
      await transport.sendMail({
        from: c.fromEmail,
        to: message.to,
        subject,
        text: `${subject}\n\n${message.url}\n\nThis one-time link expires in 15 minutes. No chat history is included in this email.`,
      });
    },
  };
}
