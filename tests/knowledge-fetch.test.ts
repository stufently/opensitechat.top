import { expect, test } from "vitest";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ClientRequest,
} from "node:http";
import {
  createKnowledgeFetchPort,
  isPublicKnowledgeAddress,
  type KnowledgeRequest,
} from "../packages/adapters/src/network/safe-https.js";
const allowed = ["https://docs.example"];
const resolve = async () => [{ address: "8.8.8.8", family: 4 as const }];
function transport(
  body: string | Buffer,
  status = 200,
  headers: Record<string, string> = { "content-type": "text/html" },
): KnowledgeRequest {
  return (_url, _options, callback) => {
    const request = new EventEmitter() as ClientRequest;
    request.destroy = () => {
      request.emit("close");
      return request;
    };
    request.end = (() => {
      queueMicrotask(() => {
        const stream = new PassThrough();
        const response = stream as unknown as IncomingMessage;
        response.statusCode = status;
        response.headers = headers;
        callback(response);
        stream.end(body);
      });
      return request;
    }) as ClientRequest["end"];
    return request;
  };
}
test.each([
  "0.0.0.0",
  "10.1.2.3",
  "100.64.0.1",
  "127.0.0.1",
  "169.254.1.1",
  "172.16.1.1",
  "192.168.1.1",
  "192.0.0.9",
  "192.0.2.1",
  "192.88.99.1",
  "198.18.0.1",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.1",
  "240.0.0.1",
  "255.255.255.255",
  "::",
  "::1",
  "::ffff:8.8.8.8",
  "::ffff:127.0.0.1",
  "64:ff9b::808:808",
  "64:ff9b:1::1",
  "100::1",
  "2001::1",
  "2001:2::1",
  "2001:db8::1",
  "2002:808:808::1",
  "fc00::1",
  "fe80::1",
  "fec0::1",
  "ff02::1",
  "3fff::1",
  "fe80::1%eth0",
])("rejects special-use address %s", (address) => {
  expect(isPublicKnowledgeAddress(address)).toBe(false);
});
test.each([
  "8.8.8.8",
  "1.1.1.1",
  "2606:4700:4700::1111",
  "2001:4860:4860::8888",
])("accepts globally routed address %s", (address) =>
  expect(isPublicKnowledgeAddress(address)).toBe(true),
);
test("sanitizes tracking and fragments, strips active/navigation markup and decodes bounded entities", async () => {
  const port = createKnowledgeFetchPort({
    resolve,
    request: transport(
      "<nav>hidden navigation</nav><script>secret</script><style>secret</style><main><h1>Support &amp; returns</h1><p>30 &#100;ays</p></main>",
    ),
  });
  expect(
    await port.fetch(
      "https://docs.example/page?utm_source=secret&x=1#private",
      allowed,
    ),
  ).toEqual({
    url: "https://docs.example/page?x=1",
    text: "Support & returns\n30 days",
  });
});
test.each([
  "http://docs.example/page",
  "https://user:password@docs.example/page",
  "https://foreign.example/page",
  "https://docs.example:444/page",
])("rejects unauthorized destination %s", async (url) => {
  await expect(
    createKnowledgeFetchPort({ resolve, request: transport("no") }).fetch(
      url,
      allowed,
    ),
  ).rejects.toMatchObject({ code: "INVALID_URL" });
});
test("rejects mixed public/private DNS answers before any transport can receive a secret", async () => {
  let connected = false;
  const port = createKnowledgeFetchPort({
    resolve: async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
    request: (...args) => {
      connected = true;
      return transport("no")(...args);
    },
  });
  await expect(
    port.fetch("https://docs.example/page", allowed),
  ).rejects.toMatchObject({ code: "INVALID_URL" });
  expect(connected).toBe(false);
});
test("pins the validated DNS address, disables agents, preserves certificate hostname and does not forward credentials", async () => {
  let pinned = "",
    agent: unknown,
    serverName: unknown,
    headers: unknown;
  const port = createKnowledgeFetchPort({
    resolve,
    request: (url, options, callback) => {
      agent = options.agent;
      serverName = options.servername;
      headers = options.headers;
      options.lookup!("docs.example", { all: false }, (error, address) => {
        if (error) throw error;
        pinned = address as string;
      });
      return transport("hello", 200, { "content-type": "text/plain" })(
        url,
        options,
        callback,
      );
    },
  });
  await port.fetch("https://docs.example/page", allowed);
  expect(pinned).toBe("8.8.8.8");
  expect(agent).toBe(false);
  expect(serverName).toBe("docs.example");
  expect(headers).toEqual({
    Accept: "text/html,text/plain",
    "Accept-Encoding": "identity",
  });
});
test("every redirect revalidates both the origin and new DNS answers", async () => {
  let lookups = 0;
  const port = createKnowledgeFetchPort({
    resolve: async () => [
      { address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 },
    ],
    request: transport("", 302, { location: "/rebound" }),
  });
  await expect(
    port.fetch("https://docs.example/page", allowed),
  ).rejects.toMatchObject({ code: "INVALID_URL" });
  expect(lookups).toBe(2);
  await expect(
    createKnowledgeFetchPort({
      resolve,
      request: transport("", 302, { location: "https://evil.example/" }),
    }).fetch("https://docs.example/page", allowed),
  ).rejects.toMatchObject({ code: "INVALID_URL" });
  await expect(
    createKnowledgeFetchPort({
      resolve,
      request: transport("", 302, { location: "/loop" }),
    }).fetch("https://docs.example/page", allowed),
  ).rejects.toMatchObject({ code: "INVALID_URL" });
});
test("rejects raw and normalized oversized bodies, compressed content, invalid UTF8 and unsupported types", async () => {
  for (const [body, headers, code] of [
    [Buffer.alloc(1048577, 65), { "content-type": "text/plain" }, "BODY_LIMIT"],
    ["я".repeat(51201), { "content-type": "text/plain" }, "BODY_LIMIT"],
    [
      "hello",
      { "content-type": "text/plain", "content-encoding": "gzip" },
      "CONTENT_TYPE",
    ],
    [
      Buffer.from([255, 254]),
      { "content-type": "text/plain" },
      "INVALID_CONTENT",
    ],
    ["hello", { "content-type": "application/json" }, "CONTENT_TYPE"],
  ] as const)
    await expect(
      createKnowledgeFetchPort({
        resolve,
        request: transport(body, 200, headers),
      }).fetch("https://docs.example/page", allowed),
    ).rejects.toMatchObject({ code });
});
test("total deadline includes hanging DNS", async () => {
  await expect(
    createKnowledgeFetchPort({
      resolve: async () => new Promise(() => {}),
      deadlineMs: 20,
    }).fetch("https://docs.example/page", allowed),
  ).rejects.toMatchObject({ code: "TIMEOUT" });
});
test("abort physically closes a real ClientRequest while a body remains unfinished", async () => {
  let entered!: () => void, closed!: () => void;
  const ready = new Promise<void>((r) => (entered = r)),
    close = new Promise<void>((r) => (closed = r));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("partial");
    response.on("close", closed);
    entered();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address() as { port: number };
  const abort = new AbortController();
  const port = createKnowledgeFetchPort({
    resolve,
    request: (_url, _options, callback) =>
      httpRequest(
        `http://127.0.0.1:${address.port}`,
        { agent: false },
        callback,
      ),
  });
  try {
    const outcome = port
      .fetch("https://docs.example/page", allowed, abort.signal)
      .then(
        () => ({ code: "RESOLVED" }),
        (error) => error,
      );
    await Promise.race([
      ready,
      outcome.then((value) => {
        expect(value).toMatchObject({ code: "TIMEOUT" });
      }),
    ]);
    abort.abort();
    expect(await outcome).toMatchObject({ code: "TIMEOUT" });
    await close;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("mismatched outer closing tags cannot expose suppressed script text", async () => {
  const port = createKnowledgeFetchPort({
    resolve,
    request: transport(
      "<nav><script>hidden</nav>secret script payload</script></nav><main>Visible</main>",
    ),
  });
  expect((await port.fetch("https://docs.example/page", allowed)).text).toBe(
    "Visible",
  );
});
test("total body deadline destroys a real request rather than waiting for end", async () => {
  let closed!: () => void;
  const close = new Promise<void>((r) => (closed = r));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("partial");
    response.on("close", closed);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address() as { port: number };
  try {
    const port = createKnowledgeFetchPort({
      resolve,
      deadlineMs: 50,
      request: (_url, _options, callback) =>
        httpRequest(
          `http://127.0.0.1:${address.port}`,
          { agent: false },
          callback,
        ),
    });
    await expect(
      port.fetch("https://docs.example/page", allowed),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    await close;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("already aborted requests never connect and signal cancels pending DNS", async () => {
  const aborted = new AbortController();
  aborted.abort();
  let connected = false;
  const first = createKnowledgeFetchPort({
    resolve,
    request: (...args) => {
      connected = true;
      return transport("body")(...args);
    },
  });
  await expect(
    first.fetch("https://docs.example/page", allowed, aborted.signal),
  ).rejects.toMatchObject({ code: "TIMEOUT" });
  expect(connected).toBe(false);
  let cancelObserved = false;
  const controller = new AbortController();
  const second = createKnowledgeFetchPort({
    resolve: async (_host, signal) =>
      new Promise((resolveDns) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelObserved = true;
            resolveDns([]);
          },
          { once: true },
        );
        queueMicrotask(() => controller.abort());
      }),
  });
  await expect(
    second.fetch("https://docs.example/page", allowed, controller.signal),
  ).rejects.toMatchObject({ code: "TIMEOUT" });
  expect(cancelObserved).toBe(true);
});

test.each(["script", "style", "nav"])(
  "self-closing HTML %s syntax still suppresses hidden region contents",
  async (tag) => {
    const port = createKnowledgeFetchPort({
      resolve,
      request: transport(
        `<${tag}/>secret ${tag} payload</${tag}><main>Visible</main>`,
      ),
    });
    expect((await port.fetch("https://docs.example/page", allowed)).text).toBe(
      "Visible",
    );
  },
);
test.each(["script", "style", "nav"])(
  "unclosed HTML %s regions conservatively discard their remaining contents",
  async (tag) => {
    const port = createKnowledgeFetchPort({
      resolve,
      request: transport(`<main>Visible</main><${tag}/>secret payload`),
    });
    expect((await port.fetch("https://docs.example/page", allowed)).text).toBe(
      "Visible",
    );
  },
);
test.each(["script", "style", "nav"])(
  "unterminated HTML %s opener conservatively discards the remaining markup",
  async (tag) => {
    const port = createKnowledgeFetchPort({
      resolve,
      request: transport(`<main>Visible</main><${tag} secret payload`),
    });
    expect((await port.fetch("https://docs.example/page", allowed)).text).toBe(
      "Visible",
    );
  },
);

test.each(["<svg/>", '<svg aria-hidden="true" />'])(
  "self-closing SVG %s preserves the following readable article",
  async (svg) => {
    const port = createKnowledgeFetchPort({
      resolve,
      request: transport(`<main>Before</main>${svg}<main>After</main>`),
    });
    expect((await port.fetch("https://docs.example/page", allowed)).text).toBe(
      "Before\nAfter",
    );
  },
);
