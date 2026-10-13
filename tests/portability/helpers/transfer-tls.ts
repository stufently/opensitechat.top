import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as httpsRequest } from "node:https";
import Fastify, { type FastifyInstance } from "fastify";
import { expect } from "vitest";
import type { KnowledgeRequest } from "../../../packages/adapters/src/network/safe-https.js";
export async function withTransferTls(
  fn: (f: {
    app: FastifyInstance;
    origin: string;
    request: KnowledgeRequest;
    pins: string[];
  }) => Promise<void>,
) {
  const directory = await mkdtemp("/var/tmp/osc-transfer-tls-");
  const key = join(directory, "key.pem"),
    cert = join(directory, "cert.pem");
  await promisify(execFile)(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=source.example",
      "-addext",
      "subjectAltName=DNS:source.example",
    ],
    { env: { ...process.env, TMPDIR: "/var/tmp" }, timeout: 15000 },
  );
  const ca = await readFile(cert);
  const app = Fastify({
    logger: false,
    https: { key: await readFile(key), cert: ca },
  });
  const pins: string[] = [];
  // Trusted test transport routes the verified public IP to our owned TLS listener;
  // production hostname validation remains enabled against our explicit fixture CA.
  const request: KnowledgeRequest = (url, options, callback) => {
    expect(options.agent).toBe(false);
    expect(options.rejectUnauthorized).not.toBe(false);
    expect(options.servername).toBe("source.example");
    expect(options.lookup).toBeTypeOf("function");
    const lookup = options.lookup as (
      hostname: string,
      options: { all?: boolean },
      callback: (error: Error | null, address: string) => void,
    ) => void;
    lookup("source.example", {}, (error: Error | null, address: string) => {
      expect(error).toBeNull();
      pins.push(address);
    });
    return httpsRequest(
      url,
      {
        ...options,
        ca,
        lookup: ((
          _h: string,
          o: { all?: boolean },
          cb: (
            error: Error | null,
            address: string | { address: string; family: number }[],
            family?: number,
          ) => void,
        ) =>
          o.all
            ? cb(null, [{ address: "127.0.0.1", family: 4 }])
            : cb(null, "127.0.0.1", 4)) as NonNullable<
          import("node:https").RequestOptions["lookup"]
        >,
      },
      callback,
    );
  };
  try {
    await fn({
      app: app as unknown as FastifyInstance,
      get origin() {
        return `https://source.example:${(app.server.address() as { port: number }).port}`;
      },
      request,
      pins,
    });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}
