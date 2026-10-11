import { test, expect, vi } from "vitest";
import nodemailer from "nodemailer";
import { createServer, type Socket } from "node:net";
import { createSMTPVisitorMail } from "../packages/adapters/src/mail/smtp.js";
import { createSafeSMTPTransport } from "../packages/adapters/src/mail/transport.js";
import { testConfig } from "../packages/test-support/src/config.js";
import { plaintextSMTPFixture } from "./fixtures/plaintext-smtp.js";
test.each([
  "smtp://localhost:25?logger=true&debug=true&connectionTimeout=0&greetingTimeout=0&socketTimeout=0",
  `smtp://localhost:25?url=${encodeURIComponent("smtp://localhost:25?logger=true&debug=true&connectionTimeout=0&greetingTimeout=0&socketTimeout=0")}`,
])(
  "SMTP URL flags cannot enable capability logging or remove connection deadlines: %s",
  (smtpUrl) => {
    const create = vi.spyOn(nodemailer, "createTransport");
    try {
      const transport = createSafeSMTPTransport(smtpUrl);
      const options = create.mock.results[0]!.value.transporter.options;
      expect(options.logger).toBe(false);
      expect(options.debug).toBe(false);
      expect(options.connectionTimeout).toBe(5000);
      expect(options.greetingTimeout).toBe(5000);
      expect(options.socketTimeout).toBe(5000);
      transport.close();
    } finally {
      create.mockRestore();
    }
  },
);
test("SMTP visitor mail carries a one-time link without chat history and is disabled without configuration", async () => {
  const smtpDouble = plaintextSMTPFixture();
  expect(createSMTPVisitorMail(testConfig())).toBeUndefined();
  let delivered = "";
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write("220 localhost test SMTP\r\n");
    let buffer = "",
      data = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const end = buffer.indexOf("\r\n"),
          line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === ".") {
            data = false;
            socket.write("250 queued\r\n");
          } else delivered += line + "\r\n";
        } else if (line === "DATA") {
          data = true;
          socket.write("354 send data\r\n");
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
        } else socket.write("250 localhost\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const mail = createSMTPVisitorMail({
      ...testConfig(),
      smtpUrl: `smtp://127.0.0.1:${port}`,
      fromEmail: "support@example.test",
    })!;
    await mail.send({
      to: "visitor@example.test",
      purpose: "continuation",
      url: "http://localhost:4000/widget/email#one-time-fixture",
    });
    expect(delivered).toContain("To: visitor@example.test");
    expect(delivered).toContain("Subject: Continue your conversation");
    expect(delivered.replace(/=\r\n/g, "")).toContain(
      "/widget/email#one-time-fixture",
    );
    expect(delivered).not.toContain("text/html");
    expect(delivered).not.toContain("Authorization");
  } finally {
    smtpDouble.mockRestore();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
