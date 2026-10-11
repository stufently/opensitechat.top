import { vi } from "vitest";
import nodemailer from "nodemailer";

// Protocol/cancellation tests use a local fake server. Production requires TLS;
// this test-only library double changes that option exclusively on loopback.
export function plaintextSMTPFixture() {
  const real = nodemailer.createTransport.bind(nodemailer);
  return vi
    .spyOn(nodemailer, "createTransport")
    .mockImplementation((options: any) => {
      if (options.host !== "127.0.0.1")
        throw new Error("SMTP fixture must use loopback");
      return real({ ...options, requireTLS: false });
    });
}
