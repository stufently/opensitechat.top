import { expect, test } from "vitest";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  createServer,
  request as tlsRequest,
  type RequestOptions,
} from "node:https";
import type { IncomingMessage, ClientRequest } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createWebhookPort } from "../packages/adapters/src/integrations/webhooks.js";
import { signWebhook } from "../packages/domain/src/integrations/webhooks.js";
const body = Buffer.from(
  '{"event_id":"127bb185-9824-4624-8311-62aeb9b8ea46","text":"café\\nraw"}',
);
const headers = signWebhook(body, "test-secret", 172800);
const input = {
  url: "https://receiver.example.test/callback",
  body,
  headers,
  signal: new AbortController().signal,
  preSend: async () => true,
};
const resolve = async () => [{ address: "8.8.8.8", family: 4 as const }];
function transport(status = 204, size = 0) {
  return (
    _url: URL,
    _options: RequestOptions,
    callback: (r: IncomingMessage) => void,
  ) => {
    const request = new EventEmitter() as ClientRequest;
    request.destroy = () => request;
    request.end = ((_body?: Buffer) => {
      queueMicrotask(() => {
        const s = new PassThrough(),
          r = s as unknown as IncomingMessage;
        r.statusCode = status;
        r.headers = {};
        callback(r);
        s.end(Buffer.alloc(size));
      });
      return request;
    }) as ClientRequest["end"];
    return request;
  };
}
test.each([
  "http://receiver.example.test",
  "https://user:pass@receiver.example.test",
  "https://127.0.0.1",
  "https://[::1]",
  "https://[::ffff:8.8.8.8]",
  "https://[64:ff9b::808:808]",
  "https://[2002:808:808::1]",
  "https://[ff02::1]",
  "https://receiver.example.test:444",
  "https://receiver.example.test/#x",
])("rejects unsafe HTTPS destination %s", async (url) => {
  let connected = false;
  const port = createWebhookPort({
    resolve,
    request: (...args: any[]) => {
      connected = true;
      return (transport() as any)(...args);
    },
  });
  await expect(port.validate(url)).rejects.toMatchObject({
    code: "INVALID_DESTINATION",
  });
  expect(await port.post({ ...input, url })).toMatchObject({
    status: "permanent",
    code: "INVALID_DESTINATION",
  });
  expect(connected).toBe(false);
});
test("mixed/private/mapped DNS and resolver-family mismatch reject entire resolution", async () => {
  for (const answers of [
    [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
    [{ address: "::ffff:8.8.8.8", family: 6 }],
    [{ address: "64:ff9b::808:808", family: 6 }],
    [{ address: "8.8.8.8", family: 6 }],
    [],
  ]) {
    let connected = false;
    const port = createWebhookPort({
      resolve: async () => answers as any,
      request: (...args: any[]) => {
        connected = true;
        return (transport() as any)(...args);
      },
    });
    expect(await port.post(input)).toEqual({
      status: "permanent",
      code: "INVALID_DESTINATION",
    });
    expect(connected).toBe(false);
  }
});
test("pins DNS address with TLS hostname, clean headers and raw body; rejects every redirect", async () => {
  let pinned = "",
    options: RequestOptions | undefined,
    actual: Buffer | undefined,
    calls = 0;
  const port = createWebhookPort({
    resolve,
    request: (
      url: URL,
      o: RequestOptions,
      cb: (r: IncomingMessage) => void,
    ) => {
      calls++;
      options = o;
      o.lookup!("receiver.example.test", { all: false }, (_e, address) => {
        pinned = address as string;
      });
      const req = transport(302)(url, o, cb);
      const end = req.end;
      req.end = ((b: Buffer) => {
        actual = b;
        return (end as any).call(req, b);
      }) as ClientRequest["end"];
      return req;
    },
  });
  expect(
    await port.post({
      ...input,
      headers: {
        ...headers,
        Authorization: "NEVER FORWARD",
        Cookie: "NEVER FORWARD",
      },
    }),
  ).toMatchObject({ status: "permanent", code: "REJECTED" });
  expect(calls).toBe(1);
  expect(pinned).toBe("8.8.8.8");
  expect(options?.servername).toBe("receiver.example.test");
  expect(options?.agent).toBe(false);
  expect(options?.rejectUnauthorized).toBe(true);
  expect(options?.headers).not.toHaveProperty("Authorization");
  expect(options?.headers).not.toHaveProperty("Cookie");
  expect(actual).toEqual(body);
});
test("10-second bounded deadline includes hanging DNS and preserves unknown physical outcomes", async () => {
  const p = createWebhookPort({
    resolve: async () => new Promise(() => {}),
    deadlineMs: 20,
  });
  expect(await p.post(input)).toEqual({ status: "unknown", code: "TIMEOUT" });
  const abort = new AbortController();
  abort.abort();
  let calls = 0;
  expect(
    await createWebhookPort({
      resolve,
      request: (...args: any[]) => {
        calls++;
        return (transport() as any)(...args);
      },
    }).post({ ...input, signal: abort.signal }),
  ).toEqual({ status: "unknown", code: "TIMEOUT" });
  expect(calls).toBe(0);
});
test("accepts only2xx, bounds response64KiB and retries transient statuses", async () => {
  expect(
    await createWebhookPort({ resolve, request: transport(204) }).post(input),
  ).toEqual({ status: "sent" });
  expect(
    await createWebhookPort({ resolve, request: transport(200, 65537) }).post(
      input,
    ),
  ).toEqual({ status: "permanent", code: "BODY_LIMIT" });
  for (const status of [408, 429, 500, 503])
    expect(
      await createWebhookPort({ resolve, request: transport(status) }).post(
        input,
      ),
    ).toEqual({ status: "retry", code: "REJECTED" });
  for (const status of [301, 302, 303, 307, 308, 400, 401, 404])
    expect(
      await createWebhookPort({ resolve, request: transport(status) }).post(
        input,
      ),
    ).toEqual({ status: "permanent", code: "REJECTED" });
});
test("real local TLS sandbox receives exact signed bytes and abort closes unfinished response", async () => {
  const scratch = await mkdtemp("/var/tmp/osc-webhook-tls-");
  let server: ReturnType<typeof createServer> | undefined;
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        `${scratch}/key.pem`,
        "-out",
        `${scratch}/cert.pem`,
        "-days",
        "1",
        "-subj",
        "/CN=receiver.example.test",
        "-addext",
        "subjectAltName=DNS:receiver.example.test",
      ],
      { stdio: "ignore" },
    );
    const key = await readFile(`${scratch}/key.pem`),
      cert = await readFile(`${scratch}/cert.pem`);
    let received = Buffer.alloc(0),
      signature = "",
      timestamp = "",
      close!: () => void;
    const closed = new Promise<void>((r) => (close = r));
    server = createServer({ key, cert }, (req, res) => {
      req.on("data", (b: Buffer) => {
        received = Buffer.concat([received, b]);
      });
      req.on("end", () => {
        signature = String(req.headers["x-osc-signature"]);
        timestamp = String(req.headers["x-osc-timestamp"]);
        if (req.url === "/hang") {
          res.writeHead(200);
          res.write("unfinished");
          res.on("close", close);
        } else {
          res.writeHead(204);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const send = (
      _url: URL,
      o: RequestOptions,
      cb: (r: IncomingMessage) => void,
    ) =>
      tlsRequest(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: _url.pathname,
          ...o,
          lookup: undefined,
          ca: cert,
        },
        cb,
      );
    const port = createWebhookPort({ resolve, request: send, deadlineMs: 500 });
    expect(await port.post(input)).toEqual({ status: "sent" });
    expect(received).toEqual(body);
    expect(signature).toBe(
      "v1=" +
        createHmac("sha256", "test-secret")
          .update(`${timestamp}.`)
          .update(received)
          .digest("hex"),
    );
    expect(
      await createWebhookPort({ resolve, request: send, deadlineMs: 50 }).post({
        ...input,
        url: "https://receiver.example.test/hang",
      }),
    ).toEqual({ status: "unknown", code: "TIMEOUT" });
    await closed;
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    await rm(scratch, { recursive: true, force: true });
  }
});
test("reviewR3 signer emits exact published header names and stable UUID event identity", () => {
  const event_id = "127bb185-9824-4624-8311-62aeb9b8ea46",
    raw = Buffer.from(
      JSON.stringify({
        event_id,
        type: "message.created",
        schema_version: 1,
        occurred_at: "2026-10-12T00:00:00.000Z",
        data: { body: "café" },
      }),
    );
  expect(signWebhook(raw, "new-secret", 172800, "old-secret")).toEqual({
    "X-OSC-Event-Id": event_id,
    "X-OSC-Timestamp": "172800",
    "X-OSC-Signature": ["new-secret", "old-secret"]
      .map(
        (secret) =>
          `v1=${createHmac("sha256", secret).update("172800.").update(raw).digest("hex")}`,
      )
      .join(","),
  });
});
test("reviewR3 adapter forwards only published authentication headers and stable envelope event ID", async () => {
  const event_id = "127bb185-9824-4624-8311-62aeb9b8ea46";
  let actual: RequestOptions["headers"];
  const p = createWebhookPort({
    resolve,
    request: (url, o, cb) => {
      actual = o.headers;
      return transport()(url, o, cb);
    },
  });
  expect(
    await p.post({
      ...input,
      headers: {
        "X-OSC-Event-Id": event_id,
        "X-OSC-Timestamp": "172800",
        "X-OSC-Signature": `v1=${"a".repeat(64)}`,
        Authorization: "NEVER",
        "X-OpenSiteChat-Timestamp": "forbidden",
      },
    }),
  ).toEqual({ status: "sent" });
  expect(actual).toMatchObject({
    "X-OSC-Event-Id": event_id,
    "X-OSC-Timestamp": "172800",
    "X-OSC-Signature": `v1=${"a".repeat(64)}`,
  });
  expect(actual).not.toHaveProperty("Authorization");
  expect(actual).not.toHaveProperty("X-OpenSiteChat-Timestamp");
});
test("reviewR2 preSend authorization runs after final DNS and false prevents even opening transport", async () => {
  let resolved = false,
    authorized = false,
    calls = 0;
  const p = createWebhookPort({
    resolve: async () => {
      await Promise.resolve();
      resolved = true;
      return resolve();
    },
    request: (...args) => {
      calls++;
      return transport()(...args);
    },
  });
  const result = await p.post({
    ...input,
    preSend: async () => {
      authorized = true;
      expect(resolved).toBe(true);
      return false;
    },
  });
  expect(authorized).toBe(true);
  expect(calls).toBe(0);
  expect(result).toEqual({ status: "suppressed" });
});
test("reviewR2 hanging authorization is deadline bounded and late approval cannot open transport", async () => {
  let approve!: (v: boolean) => void,
    calls = 0;
  const p = createWebhookPort({
    resolve,
    deadlineMs: 20,
    request: (...args) => {
      calls++;
      return transport()(...args);
    },
  });
  expect(
    await p.post({
      ...input,
      preSend: () => new Promise<boolean>((r) => (approve = r)),
    }),
  ).toEqual({ status: "unknown", code: "TIMEOUT" });
  approve(true);
  await Promise.resolve();
  expect(calls).toBe(0);
});
