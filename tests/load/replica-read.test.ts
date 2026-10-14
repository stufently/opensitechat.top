import { expect, test } from "vitest";
import { createServer } from "node:http";
import { replicaRead } from "./replica-read.js";

test("readonly gateway failover uses the live replica after a connection failure", async () => {
  const visited: number[] = [];
  expect(
    await replicaRead(0, async (replica) => {
      visited.push(replica);
      if (replica === 0)
        throw new TypeError("fetch failed", {
          cause: { code: "ECONNREFUSED" },
        });
      return "live";
    }),
  ).toEqual({ value: "live", replica: 1 });
  expect(visited).toEqual([0, 1]);
});
test.each([401, 403, 404, 429, 503])(
  "HTTP %s is authoritative and never retried on another replica",
  async (status) => {
    let calls = 0;
    const error = Object.assign(new Error("HTTP_FAILED"), { status });
    await expect(
      replicaRead(1, async () => {
        calls++;
        throw error;
      }),
    ).rejects.toBe(error);
    expect(calls).toBe(1);
  },
);
test("malformed reply is not a connection failure", async () => {
  let calls = 0;
  const error = new SyntaxError("invalid JSON");
  await expect(
    replicaRead(0, async () => {
      calls++;
      throw error;
    }),
  ).rejects.toBe(error);
  expect(calls).toBe(1);
});

test.each([0, 1])(
  "real fetch socket failure fails over from replica%s",
  async (preferred) => {
    const failed = createServer((request) => request.socket.destroy());
    const healthy = createServer((_request, response) =>
      response.end("healthy"),
    );
    const servers = preferred === 0 ? [failed, healthy] : [healthy, failed];
    try {
      for (const server of servers)
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
      const causes: string[] = [];
      const result = await replicaRead(preferred, async (replica) => {
        const address = servers[replica]!.address() as { port: number };
        try {
          return await (await fetch(`http://127.0.0.1:${address.port}`)).text();
        } catch (error) {
          causes.push(
            (error as { cause?: { code?: string } }).cause?.code ?? "none",
          );
          throw error;
        }
      });
      expect(result).toEqual({ value: "healthy", replica: 1 - preferred });
      expect(causes).toContain("UND_ERR_SOCKET");
    } finally {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    }
  },
);
test("status0 with a concrete network cause is not an HTTP authorization response", async () => {
  let calls = 0;
  expect(
    await replicaRead(1, async (replica) => {
      calls++;
      if (replica === 1)
        throw Object.assign(
          new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
          { status: 0 },
        );
      return "live";
    }),
  ).toEqual({ value: "live", replica: 0 });
  expect(calls).toBe(2);
});
