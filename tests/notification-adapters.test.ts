import { afterEach, expect, test, vi } from "vitest";
import nodemailer from "nodemailer";
import { Pool } from "pg";
import { createAuth } from "../apps/api/src/plugins/auth.js";
import { testConfig } from "../packages/test-support/src/config.js";
import { createServer, type Socket } from "node:net";
import { sendSMTP } from "../packages/adapters/src/mail/transport.js";
import { createNotificationPort } from "../packages/adapters/src/notifications.js";
import { randomUUID } from "node:crypto";
import { plaintextSMTPFixture } from "./fixtures/plaintext-smtp.js";

afterEach(() => vi.restoreAllMocks());

test("auth mail cannot reenable SMTP logging or remove deadlines through URL flags", async () => {
  const real = nodemailer.createTransport.bind(nodemailer);
  const transports: any[] = [];
  vi.spyOn(nodemailer, "createTransport").mockImplementation((options: any) => {
    const transport = real(options);
    transports.push(transport);
    vi.spyOn(transport, "sendMail").mockResolvedValue({
      accepted: ["owner@example.test"],
    } as any);
    return transport;
  });
  const pool = new Pool({ connectionString: testConfig().authUrl });
  try {
    const auth = createAuth(pool, {
      ...testConfig(),
      smtpUrl:
        "smtp://localhost:25?logger=true&debug=true&connectionTimeout=0&greetingTimeout=0&socketTimeout=0",
    });
    const send = auth.options.emailVerification!.sendVerificationEmail!;
    await send({
      user: {
        id: "fixture",
        name: "Owner",
        email: "owner@example.test",
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      url: "https://chat.example.test/verify?token=private-fixture",
      token: "private-fixture",
    });
    expect(transports).toHaveLength(1);
    const options = transports[0].transporter.options;
    expect(options.logger).toBe(false);
    expect(options.debug).toBe(false);
    expect(options.connectionTimeout).toBe(5000);
    expect(options.greetingTimeout).toBe(5000);
    expect(options.socketTimeout).toBe(5000);
  } finally {
    await pool.end();
  }
});

test("notification email sends event metadata with stable event id and classifies permanent SMTP rejection", async () => {
  plaintextSMTPFixture();
  const sockets = new Set<Socket>();
  let delivered = "",
    rejectRecipient = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write("220 localhost test SMTP\r\n");
    let buffer = "",
      data = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const i = buffer.indexOf("\r\n"),
          line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (data) {
          if (line === ".") {
            data = false;
            socket.write("250 accepted\r\n");
          } else delivered += line + "\r\n";
        } else if (line === "DATA") {
          data = true;
          socket.write("354 continue\r\n");
        } else if (line.startsWith("RCPT TO") && rejectRecipient)
          socket.write("550 recipient rejected secret-provider-detail\r\n");
        else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 localhost\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = createNotificationPort({
      ...testConfig(),
      smtpUrl: `smtp://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    const input = {
      event_id: randomUUID(),
      type: "message.created" as const,
      site_id: randomUUID(),
      conversation_id: randomUUID(),
      dashboard_url: "http://localhost:4000/inbox?conversation_id=fixture",
      destination: "fixture@example.test",
    };
    expect(
      await port.email(
        { ...input, body: "PRIVATE CHAT" } as any,
        new AbortController().signal,
      ),
    ).toEqual({ status: "sent" });
    expect(delivered).toMatch(
      new RegExp(`^X-OSC-Event-Id: ${input.event_id}$`, "im"),
    );
    expect(delivered.replace(/=\r\n/g, "")).toContain(
      "http://localhost:4000/inbox",
    );
    expect(delivered).not.toContain("PRIVATE CHAT");
    rejectRecipient = true;
    expect(await port.email(input, new AbortController().signal)).toEqual({
      status: "permanent",
      code: "REJECTED",
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("canceling SMTP closes its real socket after DATA without claiming delivery", async () => {
  plaintextSMTPFixture();
  const sockets = new Set<Socket>();
  let dataStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    dataStarted = resolve;
  });
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write("220 localhost test SMTP\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const index = buffer.indexOf("\r\n"),
          line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (line === "DATA") {
          dataStarted();
          return;
        }
        socket.write("250 localhost\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const controller = new AbortController();
  const pending = sendSMTP(
    {
      smtpUrl: `smtp://127.0.0.1:${(server.address() as { port: number }).port}`,
      fromEmail: "support@example.test",
    },
    { to: "fixture@example.test", subject: "New event", text: "Metadata only" },
    controller.signal,
  ).then(
    () => ({ outcome: "sent" }),
    (error) => ({ outcome: error.outcome, code: error.code }),
  );
  try {
    await started;
    controller.abort();
    const result = await Promise.race([
      pending,
      new Promise<{ outcome: string }>((resolve) =>
        setTimeout(() => resolve({ outcome: "still-running" }), 300),
      ),
    ]);
    expect(result.outcome).toBe("unknown");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets.size).toBe(0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await pending;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
