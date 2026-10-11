import { sendSMTP } from "./transport.js";
import type { AppConfig } from "../../../contracts/src/config.js";
import type { VisitorMailAdapter } from "../../../domain/src/identity/email-links.js";
export function createSMTPVisitorMail(
  c: AppConfig,
): VisitorMailAdapter | undefined {
  if (!c.smtpUrl) return;
  return {
    async send(message) {
      const subject =
        message.purpose === "verification"
          ? "Verify your email"
          : "Continue your conversation";
      await sendSMTP(c, {
        to: message.to,
        subject,
        text: `${subject}\n\n${message.url}\n\nThis one-time link expires in 15 minutes. No chat history is included in this email.`,
      });
    },
  };
}
