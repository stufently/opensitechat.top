import { expect, test } from "vitest";
import {
  createSafeSMTPTransport,
  sendSMTP,
} from "../packages/adapters/src/mail/transport.js";
import { createServer, type Socket } from "node:net";

test("SMTP URL flags cannot disable STARTTLS or certificate verification", () => {
  for (const protocol of ["smtp", "smtps"]) {
    const transport = createSafeSMTPTransport(
      `${protocol}://test-user:test-password@smtp.example.test?ignoreTLS=true&tls.rejectUnauthorized=false&opportunisticTLS=true`,
    );
    try {
      const options = (transport.transporter as any).options;
      expect(options.ignoreTLS).toBe(false);
      expect(options.opportunisticTLS).toBe(false);
      expect(options.tls.rejectUnauthorized).toBe(true);
      expect(options.auth).toEqual({
        user: "test-user",
        pass: "test-password",
      });
    } finally {
      transport.close();
    }
  }
});

test("SMTP refuses delivery when the server does not support STARTTLS", async () => {
  const sockets = new Set<Socket>();
  let mailCommands = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write("220 localhost test SMTP\r\n");
    let buffer = "",
      data = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const index = buffer.indexOf("\r\n"),
          line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (data) {
          if (line === ".") {
            data = false;
            socket.write("250 accepted\r\n");
          }
        } else if (line.startsWith("EHLO")) socket.write("250 localhost\r\n");
        else if (line.startsWith("STARTTLS"))
          socket.write("502 TLS unavailable\r\n");
        else if (line.startsWith("MAIL")) {
          mailCommands++;
          socket.write("250 accepted\r\n");
        } else if (line === "DATA") {
          data = true;
          socket.write("354 continue\r\n");
        } else socket.write("250 accepted\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await expect(
      sendSMTP(
        {
          smtpUrl: `smtp://127.0.0.1:${(server.address() as { port: number }).port}`,
          fromEmail: "support@example.test",
        },
        {
          to: "operator@example.test",
          subject: "Metadata",
          text: "New support event",
        },
      ),
    ).rejects.toThrow();
    expect(mailCommands).toBe(0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
