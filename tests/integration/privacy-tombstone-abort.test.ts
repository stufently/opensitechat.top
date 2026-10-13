import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.ts";

import type { TombstoneIntent } from "../../packages/domain/src/ports/tombstones.js";

const gate = vi.hoisted(() => ({
  armed: false,
  controller: null as AbortController | null,
}));

vi.mock("node:fs/promises", async () => {
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const fh = await actual.open(...args);
      const target = args[0];
      const ctl = gate.controller;
      if (
        gate.armed &&
        ctl &&
        !ctl.signal.aborted &&
        typeof target === "string"
      ) {
        const base = path.basename(target);
        const parent = path.basename(path.dirname(target));
        if (
          parent !== "records" &&
          /^\.tmp-[0-9]+-[0-9a-f]{16}\.part$/.test(base)
        ) {
          gate.armed = false;
          ctl.abort();
        }
      }
      return fh;
    }) as typeof actual.open,
  };
});

const roots: string[] = [];

async function privateDir(): Promise<string> {
  const dir = path.join("/var/tmp", `tombstone-abort-${randomUUID()}`);
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o700);
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  gate.armed = false;
  gate.controller = null;
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function intent(origin: string): TombstoneIntent {
  return {
    version: 1,
    id: randomUUID(),
    origin_id: origin,
    workspace_id: randomUUID(),
    requested_at: "2026-10-12T00:00:00.000Z",
    subject: { kind: "workspace" },
    command_key_id: randomUUID(),
    deleted_command_hashes: [createHash("sha256").update("one").digest("hex")],
  };
}

function recordDigest(body: TombstoneIntent, prev: string): string {
  const hashes = `[${body.deleted_command_hashes.map((h) => JSON.stringify(h)).join(",")}]`;
  const canon = `{"command_key_id":${JSON.stringify(body.command_key_id)},"deleted_command_hashes":${hashes},"id":${JSON.stringify(body.id)},"origin_id":${JSON.stringify(body.origin_id)},"requested_at":${JSON.stringify(body.requested_at)},"subject":{"kind":"workspace"},"version":1,"workspace_id":${JSON.stringify(body.workspace_id)}}`;
  const pre = `{"cursor":"1","intent":${canon},"prev_digest":${JSON.stringify(prev)}}`;
  return createHash("sha256").update(pre).digest("hex");
}

describe("LocalTombstoneStore abort", () => {
  it("does not ack an append aborted while publishing the head", async () => {
    const originId = randomUUID();
    const directory = await privateDir();
    const backupDirectory = await privateDir();
    const enrolled = await enrollLocalTombstoneStore({
      directory,
      backupDirectory,
      originId,
      retainedFrom: "2026-10-01T00:00:00.000Z",
    });
    const body = intent(originId);
    const expected = recordDigest(body, enrolled.head.digest);
    const ac = new AbortController();
    gate.controller = ac;
    gate.armed = true;
    const store = new LocalTombstoneStore({
      directory,
      backupDirectory,
      originId,
    });
    await expect(
      store.appendAndSync(body, { signal: ac.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    gate.armed = false;
    const first = await store.appendAndSync(body);
    const second = await store.appendAndSync(body);
    expect(first.cursor).toBe("1");
    expect(first.digest).toBe(expected);
    expect(second).toEqual(first);
  });
});
