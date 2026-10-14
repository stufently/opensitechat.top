import { getEventListeners } from "node:events";
import type { Resolver } from "node:dns/promises";
import { expect, test } from "vitest";
import { createDomainProofPort } from "../packages/adapters/src/network/domain-proof.js";
import { resolvePublic } from "../packages/adapters/src/network/safe-https.js";
import type { KnowledgeFetchPort } from "../packages/domain/src/ports/knowledge-fetch.js";

const host = "proof.example.com";
const txtName = `_opensitechat.${host}`;
const origin = `https://${host}`;
const fileUrl = `${origin}/.well-known/opensitechat-verification.txt`;
const publicAnswer = { address: "8.8.8.8", family: 4 as const };

function signal(): AbortSignal {
  return AbortSignal.timeout(5_000);
}

test("resolvePublic stays exported for the proof adapter", () => {
  expect(typeof resolvePublic).toBe("function");
});

test("mixed public and private answers block before TXT", async () => {
  let txtCalls = 0;
  const port = createDomainProofPort({
    resolve: async () => [publicAnswer, { address: "10.1.2.3", family: 4 }],
    readTxt: async () => {
      txtCalls += 1;
      return [["should-not-run"]];
    },
  });
  await expect(port.readTxt(txtName, signal())).rejects.toThrow(
    "PRIVATE_ADDRESS",
  );
  expect(txtCalls).toBe(0);
});

test("empty DNS does not query TXT", async () => {
  let txtCalls = 0;
  const port = createDomainProofPort({
    resolve: async () => [],
    readTxt: async () => {
      txtCalls += 1;
      return [["nope"]];
    },
  });
  await expect(port.readTxt(`_opensitechat.${host}`, signal())).rejects.toThrow(
    "EMPTY_DNS",
  );
  expect(txtCalls).toBe(0);
});

test("concatenates chunked TXT records after every address is public", async () => {
  const seen: string[] = [];
  const port = createDomainProofPort({
    resolve: async () => [
      publicAnswer,
      { address: "2606:4700:4700::1111", family: 6 },
    ],
    readTxt: async (name) => {
      seen.push(name);
      return [["opensite", "chat"], ["other"]];
    },
  });
  expect(await port.readTxt(host, signal())).toEqual(["opensitechat", "other"]);
  expect(seen).toEqual([txtName]);
});

test("abort cancels the resolver and drops listeners", async () => {
  const caller = new AbortController();
  let cancelled = 0;
  const resolver = {
    cancel() {
      cancelled += 1;
    },
    resolveTxt() {
      caller.abort();
      return new Promise<string[][]>(() => {});
    },
  } as unknown as Resolver;
  const port = createDomainProofPort({
    resolve: async () => [publicAnswer],
    resolver,
  });
  const pending = port.readTxt(txtName, caller.signal);
  const rejection = expect(pending).rejects.toThrow("TIMEOUT");
  await rejection;
  expect(cancelled).toBeGreaterThan(0);
  expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
});

test("already-aborted caller does not read TXT", async () => {
  const caller = new AbortController();
  caller.abort();
  let txtCalls = 0;
  const port = createDomainProofPort({
    resolve: async () => [publicAnswer],
    readTxt: async () => {
      txtCalls += 1;
      return [["late"]];
    },
  });
  await expect(port.readTxt(txtName, caller.signal)).rejects.toThrow("TIMEOUT");
  expect(txtCalls).toBe(0);
  expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
});

test("rejects literal, local, and IP names before DNS", async () => {
  let looked = 0;
  const port = createDomainProofPort({
    resolve: async () => {
      looked += 1;
      return [publicAnswer];
    },
  });
  for (const name of [
    "127.0.0.1",
    "8.8.8.8",
    "localhost",
    "app.localhost",
    "printer.local",
    "_opensitechat.10.0.0.1",
    "_opensitechat.localhost",
  ]) {
    await expect(port.readTxt(name, signal())).rejects.toThrow(
      "INVALID_DOMAIN",
    );
  }
  expect(looked).toBe(0);
});

test("file proof requires the exact well-known URL", async () => {
  const seen: Array<{ url: string; origins: readonly string[] }> = [];
  const fetch: KnowledgeFetchPort = {
    async fetch(url, allowedOrigins) {
      seen.push({ url, origins: allowedOrigins });
      return { text: "token-value", url };
    },
  };
  const port = createDomainProofPort({ fetch });
  expect(await port.readFile(fileUrl, origin, signal())).toEqual({
    text: "token-value",
    url: fileUrl,
  });
  expect(seen).toEqual([{ url: fileUrl, origins: [origin] }]);
});

test("redirected file URL is a mismatch", async () => {
  const fetch: KnowledgeFetchPort = {
    async fetch() {
      return { text: "token-value", url: `${origin}/moved.txt` };
    },
  };
  const port = createDomainProofPort({ fetch });
  await expect(port.readFile(fileUrl, origin, signal())).rejects.toThrow(
    "URL_MISMATCH",
  );
});

test("file body over 4096 bytes is rejected", async () => {
  const fetch: KnowledgeFetchPort = {
    async fetch(url) {
      return { text: "a".repeat(4097), url };
    },
  };
  const port = createDomainProofPort({ fetch });
  await expect(port.readFile(fileUrl, origin, signal())).rejects.toThrow(
    "BODY_LIMIT",
  );
});

test("4096-byte file body is accepted", async () => {
  const text = "b".repeat(4096);
  const fetch: KnowledgeFetchPort = {
    async fetch(url) {
      return { text, url };
    },
  };
  const port = createDomainProofPort({ fetch });
  expect((await port.readFile(fileUrl, origin, signal())).text).toBe(text);
});

test("unsafe origins never reach the file fetch", async () => {
  let calls = 0;
  const fetch: KnowledgeFetchPort = {
    async fetch(url) {
      calls += 1;
      return { text: "x", url };
    },
  };
  const port = createDomainProofPort({ fetch });
  for (const bad of [
    "http://proof.example.com",
    "https://127.0.0.1",
    "https://10.0.0.1",
    "https://localhost",
    "https://printer.local",
    "https://user:pw@proof.example.com",
    "https://proof.example.com/extra",
  ]) {
    await expect(
      port.readFile(
        `${bad}/.well-known/opensitechat-verification.txt`,
        bad,
        signal(),
      ),
    ).rejects.toThrow("INVALID_DOMAIN");
  }
  await expect(
    port.readFile(`${origin}/other.txt`, origin, signal()),
  ).rejects.toThrow("INVALID_URL");
  expect(calls).toBe(0);
});

test("abort during DNS address resolution settles without starting TXT", async () => {
  const caller = new AbortController();
  let txtCalls = 0;
  const port = createDomainProofPort({
    resolve: () => new Promise(() => {}),
    readTxt: async () => {
      txtCalls++;
      return [];
    },
  });
  const pending = port.readTxt(txtName, caller.signal);
  const rejection = expect(pending).rejects.toThrow("TIMEOUT");
  caller.abort();
  await rejection;
  expect(txtCalls).toBe(0);
});
