import { expect, test, vi } from "vitest";
import {
  allowsPushEndpoint,
  isPublicPushAddress,
  createNotificationPort,
  type PushRequest,
} from "../packages/adapters/src/notifications.js";
import { createServer, request } from "node:http";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import webPush from "web-push";
import { testConfig } from "../packages/test-support/src/config.js";

test("push endpoints accept HTTPS browser services and deny SSRF/userinfo/ports/suffix tricks", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/fixture",
    "https://updates.push.services.mozilla.com/wpush/v2/fixture",
    "https://web.push.apple.com/fixture",
  ])
    expect(allowsPushEndpoint(endpoint)).toBe(true);
  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/fixture",
    "https://localhost/push",
    "https://127.0.0.1/push",
    "https://169.254.169.254/latest/meta-data",
    "https://fcm.googleapis.com.evil.test/push",
    "https://fcm.googleapis.com@evil.test/push",
    "https://user@fcm.googleapis.com/push",
    "https://fcm.googleapis.com:8443/push",
    "https://fcm.googleapis.com/push#secret",
    "https://push.apple.com.evil.test/push",
  ])
    expect(allowsPushEndpoint(endpoint)).toBe(false);
});

function fixture() {
  const receiver = createECDH("prime256v1");
  receiver.generateKeys();
  return {
    config: {
      ...testConfig(),
      pushVapid: {
        subject: "mailto:support@example.test",
        ...webPush.generateVAPIDKeys(),
      },
    },
    input: {
      event_id: randomUUID(),
      type: "message.created" as const,
      conversation_id: randomUUID(),
      site_id: randomUUID(),
      dashboard_url: "http://localhost:4000/?conversation=fixture",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/fixture",
        keys: {
          p256dh: receiver.getPublicKey().toString("base64url"),
          auth: randomBytes(16).toString("base64url"),
        },
      },
    },
  };
}

test("push sends encrypted metadata, handles expired subscriptions and returns no endpoint/body", async () => {
  const sockets = new Set<Socket>();
  let responseStatus = 201,
    received = 0;
  const server = createServer((req, res) => {
    req.on("data", (chunk) => {
      received += chunk.length;
    });
    req.on("end", () => {
      res.writeHead(responseStatus);
      res.end("sensitive-provider-body");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local: PushRequest = (_url, options, callback) =>
    request(
      {
        ...options,
        hostname: "127.0.0.1",
        port: (server.address() as { port: number }).port,
        path: "/push",
        lookup: undefined,
      },
      callback,
    );
  const spy = vi.spyOn(webPush, "generateRequestDetails");
  try {
    const f = fixture(),
      port = createNotificationPort(f.config, { request: local });
    expect(
      await port.push(
        { ...f.input, body: "PRIVATE CHAT" } as any,
        new AbortController().signal,
      ),
    ).toEqual({ status: "sent" });
    expect(received).toBeGreaterThan(0);
    const payload = JSON.parse(String(spy.mock.calls[0]![1]));
    expect(Object.keys(payload).sort()).toEqual([
      "conversation_id",
      "dashboard_url",
      "event_id",
      "site_id",
      "type",
    ]);
    expect(JSON.stringify(payload)).not.toContain("PRIVATE CHAT");
    responseStatus = 410;
    expect(await port.push(f.input, new AbortController().signal)).toEqual({
      status: "permanent",
      code: "INVALID_DESTINATION",
    });
  } finally {
    spy.mockRestore();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("push cancellation closes a real pending request before response headers", async () => {
  const sockets = new Set<Socket>();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const server = createServer((req, _res) => {
    req.resume();
    req.on("end", () => {
      ready();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local: PushRequest = (_url, options, callback) =>
    request(
      {
        ...options,
        hostname: "127.0.0.1",
        port: (server.address() as { port: number }).port,
        path: "/push",
        lookup: undefined,
      },
      callback,
    );
  const f = fixture(),
    controller = new AbortController(),
    port = createNotificationPort(f.config, { request: local });
  const pending = port.push(f.input, controller.signal);
  try {
    const began = await Promise.race([
      started.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 200)),
    ]);
    expect(began).toBe(true);
    controller.abort();
    expect(await pending).toEqual({ status: "unknown", code: "TIMEOUT" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sockets.size).toBe(0);
  } finally {
    controller.abort();
    for (const socket of sockets) socket.destroy();
    await pending;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("push acceptance is retained when the provider sends an oversized response body", async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(201);
      res.end("x".repeat(70000));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local: PushRequest = (_url, options, callback) =>
    request(
      {
        ...options,
        hostname: "127.0.0.1",
        port: (server.address() as { port: number }).port,
        path: "/push",
        lookup: undefined,
      },
      callback,
    );
  try {
    const f = fixture();
    expect(
      await createNotificationPort(f.config, { request: local }).push(
        f.input,
        new AbortController().signal,
      ),
    ).toEqual({ status: "sent" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("push DNS connections reject private, reserved and mapped addresses", () => {
  for (const address of ["8.8.8.8", "34.120.0.1", "2606:4700:4700::1111"])
    expect(isPublicPushAddress(address)).toBe(true);
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.0.1",
    "192.0.2.1",
    "198.18.0.1",
    "224.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
    "invalid",
  ])
    expect(isPublicPushAddress(address)).toBe(false);
});
