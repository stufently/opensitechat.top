import { expect, test } from "vitest";
import {
  SafeTransferHttps,
  normalizeTransferOrigin,
} from "../../../packages/adapters/src/portability/transfer/safe-https.js";
import { withTransferTls } from "../helpers/transfer-tls.js";
const credential = `11111111-1111-4111-8111-111111111111.${"a".repeat(43)}`;
async function collect(body: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

test("HTTPS transfer pins approved DNS, validates TLS, uses only fixed endpoints and never follows redirects", async () => {
  await withTransferTls(async (f) => {
    let seen = 0;
    f.app.get("/api/v1/transfer-authority/proof", async (req, _reply) => {
      seen++;
      expect(req.headers.authorization).toBe(`Bearer ${credential}`);
      return { ok: true };
    });
    f.app.post("/api/v1/transfer-authority/current", async (_req, reply) =>
      reply
        .code(302)
        .header("location", "https://elsewhere.example/secret")
        .send(),
    );
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const client = new SafeTransferHttps({
      resolve: async () => [{ address: "8.8.8.8", family: 4 }],
      request: f.request,
    });
    expect(
      await collect(await client.request(f.origin, "proof", credential)),
    ).toBe('{"ok":true}');
    expect(f.pins).toEqual(["8.8.8.8"]);
    expect(seen).toBe(1);
    await expect(
      client.request(f.origin, "current", credential, {}),
    ).rejects.toThrow();
    expect(seen).toBe(1);
    const mixed = new SafeTransferHttps({
      resolve: async () => [
        { address: "8.8.8.8", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      request: () => {
        throw new Error("NETWORK_MUST_NOT_RUN");
      },
    });
    await expect(
      mixed.request(f.origin, "proof", credential),
    ).rejects.not.toThrow("NETWORK_MUST_NOT_RUN");
    for (const origin of [
      "http://source.example",
      "https://user:pass@source.example",
      "https://source.example/path",
      "https://source.example?x=1",
      "https://127.0.0.1",
      "https://[::1]",
    ])
      expect(() => normalizeTransferOrigin(origin)).toThrow();
  });
}, 30000);
test("HTTPS transfer bounds metadata and destroys stalled streams on abort without plaintext errors", async () => {
  await withTransferTls(async (f) => {
    f.app.get("/api/v1/transfer-authority/proof", async (_req, reply) =>
      reply.type("application/json").send(`"${"x".repeat(65536)}"`),
    );
    let closed!: () => void;
    const ended = new Promise<void>((r) => (closed = r));
    f.app.post("/api/v1/transfer-authority/records", async (_req, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, { "content-type": "application/x-ndjson" });
      reply.raw.write("{}\n");
      reply.raw.on("close", closed);
    });
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const client = new SafeTransferHttps({
      resolve: async () => [{ address: "8.8.8.8", family: 4 }],
      request: f.request,
      metadataTimeoutMs: 1000,
      streamTimeoutMs: 2000,
    });
    await expect(
      client.request(f.origin, "proof", credential).then(collect),
    ).rejects.toThrow();
    const abort = new AbortController();
    const running = collect(
      await client.request(f.origin, "records", credential, {}, abort.signal),
    );
    abort.abort();
    await expect(running).rejects.not.toThrow(credential);
    await ended;
  });
}, 30000);
