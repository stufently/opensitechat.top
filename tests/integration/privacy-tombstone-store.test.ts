// tests/integration/privacy-tombstone-store.test.ts
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";

// DEFERRED (no public hook / no committed-file identity): torn vs unpublished
// junk as a distinct error; abort after append has started; adapter-internal
// mirror retry count; intent byte cap other than the 1000/1001 hash bound.

const MODULE = pathToFileURL(
  fileURLToPath(
    new URL(
      "../../packages/adapters/src/privacy/tombstones.ts",
      import.meta.url,
    ),
  ),
).href;
const RETAINED = "2026-10-01T00:00:00.000Z";
const HASH = "ab".repeat(32);
const roots: string[] = [];

function uuid(label: string): string {
  const hex = createHash("sha256")
    .update(label)
    .digest("hex")
    .slice(0, 32)
    .split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const raw = hex.join("");
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}

const ORIGIN = uuid("origin-1");
const WS = uuid("ws");
const CONV = uuid("c1");
const COMMAND_KEY = uuid("command-key");

type Intent = Parameters<LocalTombstoneStore["appendAndSync"]>[0];
type Coverage = Awaited<ReturnType<LocalTombstoneStore["coverage"]>>;

function intent(id: string, patch: Record<string, unknown> = {}): Intent {
  return {
    version: 1,
    id,
    origin_id: ORIGIN,
    workspace_id: WS,
    requested_at: "2026-10-12T00:00:00.000Z",
    subject: { kind: "workspace" },
    command_key_id: COMMAND_KEY,
    deleted_command_hashes: [HASH],
    ...patch,
  } as Intent;
}

function revKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).reverse()) {
      out[key] = revKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

async function pair(): Promise<{ directory: string; backupDirectory: string }> {
  const root = await mkdtemp("/var/tmp/pts-");
  await chmod(root, 0o700);
  roots.push(root);
  const directory = path.join(root, "log");
  const backupDirectory = path.join(root, "bak");
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  return { directory, backupDirectory };
}

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true, recursive: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));
}

async function collect(stream: Readable): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts).toString("utf8");
}

afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

describe("LocalTombstoneStore", () => {
  it("does not enroll on construct; enroll is stable and once-only", async () => {
    expect(Number(process.versions.node.split(".")[0])).toBeGreaterThanOrEqual(
      24,
    );
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await expect(store.coverage()).rejects.toThrow();
    const cov = await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    expect(cov.origin_id).toBe(ORIGIN);
    expect(cov.retained_from).toBe(RETAINED);
    expect(cov.ledger_id.length).toBeGreaterThan(0);
    expect(cov.head.cursor.length).toBeGreaterThan(0);
    expect(cov.head.digest.length).toBeGreaterThan(0);
    expect(await store.coverage()).toEqual(cov);
    expect(
      await new LocalTombstoneStore({ ...paths, originId: ORIGIN }).coverage(),
    ).toEqual(cov);
    const none: unknown[] = [];
    for await (const rec of store.records({ through: cov.head.cursor }))
      none.push(rec);
    expect(none).toEqual([]);
    await expect(
      enrollLocalTombstoneStore({
        ...paths,
        originId: ORIGIN,
        retainedFrom: "2020-01-01T00:00:00.000Z",
      }),
    ).rejects.toThrow();
    expect(await store.coverage()).toEqual(cov);
  });

  it("acks the mirrored head and pages records with exclusive after", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const first = intent(uuid("id-1"));
    const second = intent(uuid("id-2"), {
      subject: {
        kind: "range",
        conversation_id: CONV,
        cutoff: RETAINED,
        through_seq: "1",
      },
    });
    const r1 = await store.appendAndSync(first);
    const r2 = await store.appendAndSync(second);
    const cov = await store.coverage();
    expect(cov.ledger_id).toBe(r2.ledger_id);
    expect(cov.head).toEqual({ cursor: r2.cursor, digest: r2.digest });
    const through = async (bound: { after?: string; through: string }) => {
      const ids: string[] = [];
      for await (const rec of store.records(bound)) ids.push(rec.intent.id);
      return ids;
    };
    expect(await through({ through: r1.cursor })).toEqual([uuid("id-1")]);
    expect(await through({ through: r2.cursor })).toEqual([
      uuid("id-1"),
      uuid("id-2"),
    ]);
    expect(await through({ after: r1.cursor, through: r2.cursor })).toEqual([
      uuid("id-2"),
    ]);
    expect(await through({ after: r2.cursor, through: r2.cursor })).toEqual([]);
    const seen: Intent[] = [];
    for await (const rec of store.records({ through: r2.cursor }))
      seen.push(rec.intent);
    expect(seen[0]).toMatchObject(first);
    expect(seen[1]).toMatchObject(second);
  });

  it("retries a stable id with reordered keys and rejects a different body", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const body = intent(uuid("stable-1"));
    const first = await store.appendAndSync(body);
    const again = await store.appendAndSync(revKeys(body) as Intent);
    expect(again).toEqual(first);
    const head = await store.coverage();
    await expect(
      store.appendAndSync(
        intent(uuid("stable-1"), { workspace_id: uuid("ws-other") }),
      ),
    ).rejects.toThrow();
    expect(await store.coverage()).toEqual(head);
  });

  it("rejects invalid intents before moving the head", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    const enrolled = await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const hashes = Array.from({ length: 1000 }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    const kept = await store.appendAndSync(
      intent(uuid("many"), { deleted_command_hashes: hashes }),
    );
    const before = await store.coverage();
    expect(before.head).toEqual({ cursor: kept.cursor, digest: kept.digest });
    expect(before.ledger_id).toBe(enrolled.ledger_id);
    const bad: Intent[] = [
      intent(uuid("bad-origin-uuid"), { origin_id: uuid("stranger") }),
      intent(uuid("bad-origin-raw"), { origin_id: "other-origin" }),
      intent(uuid("bad-kind"), { subject: { kind: "nope" } }),
      intent(uuid("bad-visitor"), { subject: { kind: "visitor" } }),
      intent(uuid("bad-range"), {
        subject: { kind: "range", conversation_id: CONV, cutoff: RETAINED },
      }),
      intent(uuid("bad-conv"), {
        subject: {
          kind: "range",
          conversation_id: "c",
          cutoff: RETAINED,
          through_seq: "1",
        },
      }),
      ...["01", "-1", "1.0", "1e2", "1n", "", " 1", "0x10"].map(
        (through_seq, n) =>
          intent(uuid(`bad-seq-${n}`), {
            subject: {
              kind: "range",
              conversation_id: CONV,
              cutoff: RETAINED,
              through_seq,
            },
          }),
      ),
      intent(uuid("bad-1001"), {
        deleted_command_hashes: [...hashes, "f".repeat(64)],
      }),
    ];
    for (const item of bad) {
      await expect((async () => store.appendAndSync(item))()).rejects.toThrow();
      expect(await store.coverage()).toEqual(before);
    }
    for (const originId of ["nope", uuid("stranger")] as const) {
      let opened: Coverage | undefined;
      try {
        opened = await new LocalTombstoneStore({
          ...paths,
          originId,
        }).coverage();
      } catch {
        opened = undefined;
      }
      expect(opened).toBeUndefined();
    }
    expect(await store.coverage()).toEqual(before);
  });

  it("does not ack a pre-aborted append", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const before = await store.coverage();
    const signal = AbortSignal.abort();
    await expect(
      store.appendAndSync(intent(uuid("aborted")), { signal }),
    ).rejects.toThrow();
    expect(await store.coverage()).toEqual(before);
  });

  it("rejects symlink, loose mode, same path, and nested path", async () => {
    const paths = await pair();
    const root = path.dirname(paths.directory);
    const link = path.join(root, "link");
    await symlink(paths.directory, link);
    await expect(
      enrollLocalTombstoneStore({
        directory: link,
        backupDirectory: paths.backupDirectory,
        originId: ORIGIN,
        retainedFrom: RETAINED,
      }),
    ).rejects.toThrow();
    await expect(
      enrollLocalTombstoneStore({
        directory: paths.directory,
        backupDirectory: link,
        originId: ORIGIN,
        retainedFrom: RETAINED,
      }),
    ).rejects.toThrow();
    await chmod(paths.directory, 0o755);
    await expect(
      enrollLocalTombstoneStore({
        ...paths,
        originId: ORIGIN,
        retainedFrom: RETAINED,
      }),
    ).rejects.toThrow();
    await chmod(paths.directory, 0o700);
    await expect(
      enrollLocalTombstoneStore({
        directory: paths.directory,
        backupDirectory: paths.directory,
        originId: ORIGIN,
        retainedFrom: RETAINED,
      }),
    ).rejects.toThrow();
    await expect(
      enrollLocalTombstoneStore({
        directory: paths.directory,
        backupDirectory: path.join(paths.directory, "."),
        originId: ORIGIN,
        retainedFrom: RETAINED,
      }),
    ).rejects.toThrow();
    const inner = path.join(paths.directory, "inner");
    await mkdir(inner, { mode: 0o700 });
    await expect(
      enrollLocalTombstoneStore({
        directory: paths.directory,
        backupDirectory: inner,
        originId: ORIGIN,
        retainedFrom: RETAINED,
      }),
    ).rejects.toThrow();
    await rm(inner, { recursive: true });
    expect(await filesUnder(paths.directory)).toEqual([]);
    const cov = await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    expect(cov.origin_id).toBe(ORIGIN);
  });

  it("keeps private modes on enumerated files", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    await store.appendAndSync(intent(uuid("mode-1")));
    for (const root of [paths.directory, paths.backupDirectory]) {
      expect((await stat(root)).mode & 0o777).toBe(0o700);
      const entries = await readdir(root, {
        withFileTypes: true,
        recursive: true,
      });
      expect(entries.some((e) => e.isFile())).toBe(true);
      for (const entry of entries) {
        const mode =
          (await stat(path.join(entry.parentPath, entry.name))).mode & 0o777;
        if (entry.isDirectory()) expect(mode).toBe(0o700);
        else if (entry.isFile()) expect(mode).toBe(0o600);
        else throw new Error("unexpected node type");
      }
    }
  });

  it("does not ack while the mirror path is unusable, then retries that id once", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const before = await store.coverage();
    const aside = `${paths.backupDirectory}-aside`;
    await rename(paths.backupDirectory, aside);
    await writeFile(paths.backupDirectory, "not-a-directory", { mode: 0o600 });
    await expect(
      store.appendAndSync(intent(uuid("mirror-1"))),
    ).rejects.toThrow();
    await rm(paths.backupDirectory);
    await rename(aside, paths.backupDirectory);
    expect(await store.coverage()).toEqual(before);
    const body = intent(uuid("mirror-1"));
    const receipt = await store.appendAndSync(body);
    expect(await store.appendAndSync(revKeys(body) as Intent)).toEqual(receipt);
    expect((await store.coverage()).head).toEqual({
      cursor: receipt.cursor,
      digest: receipt.digest,
    });
  });

  it("fails closed when enumerated committed files are corrupted or removed", async () => {
    for (const harm of ["flip", "unlink"] as const) {
      const paths = await pair();
      const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
      await enrollLocalTombstoneStore({
        ...paths,
        originId: ORIGIN,
        retainedFrom: RETAINED,
      });
      await store.appendAndSync(intent(uuid(`keep-${harm}`)));
      const targets = [
        ...(await filesUnder(paths.directory)),
        ...(await filesUnder(paths.backupDirectory)),
      ];
      expect(targets.length).toBeGreaterThan(0);
      for (const file of targets) {
        if (harm === "unlink") {
          await rm(file);
          continue;
        }
        const buf = await readFile(file);
        const byte = buf[0];
        if (byte === undefined) await writeFile(file, Buffer.from([0xff]));
        else {
          buf[0] = byte ^ 0xff;
          await writeFile(file, buf);
        }
      }
      const reopened = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
      await expect(reopened.coverage()).rejects.toThrow();
      await expect(
        reopened.appendAndSync(intent(uuid(`after-${harm}`))),
      ).rejects.toThrow();
    }
  });

  it("serializes two child appends into one retained chain", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    const enrolled = await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const script = path.join(path.dirname(paths.directory), "child.mts");
    await writeFile(
      script,
      [
        'import { writeSync } from "node:fs";',
        "const arg = JSON.parse(process.argv[2]);",
        'if (process.env.TMPDIR !== "/var/tmp") process.exit(9);',
        "const { LocalTombstoneStore } = await import(arg.moduleHref);",
        'writeSync(3, "READY\\n");',
        'await new Promise((resolve) => process.stdin.once("data", resolve));',
        "const store = new LocalTombstoneStore({ directory: arg.directory, backupDirectory: arg.backupDirectory, originId: arg.originId });",
        'const receipt = await store.appendAndSync({ version: 1, id: arg.id, origin_id: arg.originId, workspace_id: arg.workspaceId, requested_at: "2026-10-12T00:00:00.000Z", subject: { kind: "workspace" }, command_key_id: arg.commandKeyId, deleted_command_hashes: [arg.hash] });',
        'process.stdout.write(JSON.stringify(receipt) + "\\n");',
      ].join("\n"),
      { mode: 0o600 },
    );
    const start = (id: string) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          script,
          JSON.stringify({
            ...paths,
            originId: ORIGIN,
            workspaceId: WS,
            commandKeyId: COMMAND_KEY,
            id,
            hash: createHash("sha256").update(id).digest("hex"),
            moduleHref: MODULE,
          }),
        ],
        {
          env: { ...process.env, TMPDIR: "/var/tmp" },
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        },
      );
      const out = child.stdout;
      const err = child.stderr;
      const readyPipe = child.stdio[3];
      if (out === null || err === null || !(readyPipe instanceof Readable)) {
        child.kill();
        throw new Error("child stdio was not piped");
      }
      const stdout = collect(out);
      const stderr = collect(err);
      const exited = once(child, "exit").then(([code]) =>
        typeof code === "number" ? code : null,
      );
      const gate = Promise.race([
        once(readyPipe, "data").then(() => "ready" as const),
        exited.then((code) => code),
      ]);
      return { child, stdout, stderr, gate, exited };
    };
    const kids = [start(uuid("child-a")), start(uuid("child-b"))];
    try {
      const gates = await Promise.all(
        kids.map(async (kid) => {
          const gate = await kid.gate;
          if (gate !== "ready")
            throw new Error(
              `child exited ${String(gate)} before READY\n${await kid.stderr}`,
            );
          return gate;
        }),
      );
      expect(gates).toEqual(["ready", "ready"]);
      for (const kid of kids) {
        const stdin = kid.child.stdin;
        if (stdin === null) throw new Error("missing child stdin");
        stdin.end("\n");
      }
      const finished = await Promise.all(
        kids.map(async (kid) => ({
          code: await kid.exited,
          stdout: await kid.stdout,
          stderr: await kid.stderr,
        })),
      );
      if (finished.some((item) => item.code !== 0)) {
        throw new Error(
          finished
            .map((item) => `exit ${String(item.code)}\n${item.stderr}`)
            .join("\n---\n"),
        );
      }
      const acks = new Map(
        finished.map((item) => {
          const receipt = JSON.parse(item.stdout) as {
            ledger_id: string;
            cursor: string;
            digest: string;
          };
          return [receipt.cursor, receipt] as const;
        }),
      );
      const cov = await store.coverage();
      expect(cov.ledger_id).toBe(enrolled.ledger_id);
      const chain: {
        id: string;
        cursor: string;
        digest: string;
        ledger_id: string;
      }[] = [];
      for await (const rec of store.records({ through: cov.head.cursor })) {
        chain.push({
          id: rec.intent.id,
          cursor: rec.receipt.cursor,
          digest: rec.receipt.digest,
          ledger_id: rec.receipt.ledger_id,
        });
      }
      const firstRec = chain[0];
      const headRec = chain[1];
      if (firstRec === undefined || headRec === undefined) {
        throw new Error(`expected two retained records, got ${chain.length}`);
      }
      expect(chain.map((rec) => rec.id).sort()).toEqual(
        [uuid("child-a"), uuid("child-b")].sort(),
      );
      expect(new Set(chain.map((rec) => rec.cursor)).size).toBe(2);
      expect(cov.head).toEqual({
        cursor: headRec.cursor,
        digest: headRec.digest,
      });
      for (const rec of chain) {
        expect(rec.ledger_id).toBe(cov.ledger_id);
        expect(acks.get(rec.cursor)).toMatchObject({
          cursor: rec.cursor,
          digest: rec.digest,
          ledger_id: rec.ledger_id,
        });
      }
      const prefix: string[] = [];
      for await (const rec of store.records({ through: firstRec.cursor }))
        prefix.push(rec.intent.id);
      expect(prefix).toEqual([firstRec.id]);
      const rest: string[] = [];
      for await (const rec of store.records({
        after: firstRec.cursor,
        through: headRec.cursor,
      }))
        rest.push(rec.intent.id);
      expect(rest).toEqual([headRec.id]);
    } finally {
      for (const kid of kids) {
        kid.child.stdin?.end();
        if (kid.child.exitCode === null && kid.child.signalCode === null)
          kid.child.kill();
      }
      await Promise.all(
        kids.map(async (kid) => {
          await kid.exited;
          await kid.stdout;
          await kid.stderr;
        }),
      );
    }
  }, 30_000);

  it("fails closed when only the acknowledged tail record is removed", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const first = await store.appendAndSync(intent(uuid("tail-1")));
    const second = await store.appendAndSync(intent(uuid("tail-2")));
    expect(first.cursor).not.toBe(second.cursor);
    const kept = path.join("records", `${first.cursor}.json`);
    const tail = path.join("records", `${second.cursor}.json`);
    for (const root of [paths.directory, paths.backupDirectory]) {
      expect((await stat(path.join(root, "header.json"))).isFile()).toBe(true);
      expect((await stat(path.join(root, kept))).isFile()).toBe(true);
      expect((await stat(path.join(root, tail))).isFile()).toBe(true);
    }
    for (const root of [paths.directory, paths.backupDirectory])
      await rm(path.join(root, tail));
    for (const root of [paths.directory, paths.backupDirectory]) {
      expect((await stat(path.join(root, "header.json"))).isFile()).toBe(true);
      expect((await stat(path.join(root, kept))).isFile()).toBe(true);
      await expect(stat(path.join(root, tail))).rejects.toThrow();
    }
    const reopened = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await expect((async () => reopened.coverage())()).rejects.toThrow();
    await expect(
      (async () => reopened.appendAndSync(intent(uuid("tail-3"))))(),
    ).rejects.toThrow();
  });

  it("rejects when the primary head pin is missing and does not mint one", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const receipt = await store.appendAndSync(intent(uuid("missing-head")));
    const record = path.join("records", `${receipt.cursor}.json`);
    const head = path.join(paths.directory, "head.json");
    expect((await stat(head)).isFile()).toBe(true);
    expect(
      (await stat(path.join(paths.directory, "header.json"))).isFile(),
    ).toBe(true);
    expect((await stat(path.join(paths.directory, record))).isFile()).toBe(
      true,
    );
    await rm(head);
    const reopened = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await expect((async () => reopened.coverage())()).rejects.toThrow();
    await expect(
      (async () => reopened.appendAndSync(intent(uuid("missing-head-next"))))(),
    ).rejects.toThrow();
    await expect(stat(head)).rejects.toThrow();
    expect(
      (await stat(path.join(paths.directory, "header.json"))).isFile(),
    ).toBe(true);
    expect((await stat(path.join(paths.directory, record))).isFile()).toBe(
      true,
    );
  });

  it("rejects a head pin whose digest was changed without reordering keys", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const receipt = await store.appendAndSync(intent(uuid("bad-digest")));
    const flipped =
      receipt.digest.length === 0
        ? "0"
        : `${receipt.digest.slice(0, -1)}${receipt.digest.endsWith("0") ? "1" : "0"}`;
    const pinned = JSON.stringify({
      cursor: receipt.cursor,
      digest: flipped,
      ledger_id: receipt.ledger_id,
    });
    expect(pinned.indexOf('"cursor"')).toBeLessThan(pinned.indexOf('"digest"'));
    expect(pinned.indexOf('"digest"')).toBeLessThan(
      pinned.indexOf('"ledger_id"'),
    );
    for (const root of [paths.directory, paths.backupDirectory]) {
      await writeFile(path.join(root, "head.json"), pinned, { mode: 0o600 });
    }
    const reopened = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await expect((async () => reopened.coverage())()).rejects.toThrow();
    await expect(
      (async () => reopened.appendAndSync(intent(uuid("bad-digest-next"))))(),
    ).rejects.toThrow();
  });

  it("restores one missing primary tail record from the mirror and keeps the ack", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    const body = intent(uuid("restore-2"));
    const first = await store.appendAndSync(intent(uuid("restore-1")));
    const second = await store.appendAndSync(body);
    const tail = path.join("records", `${second.cursor}.json`);
    const primaryTail = path.join(paths.directory, tail);
    const mirrorTail = path.join(paths.backupDirectory, tail);
    const mirrorBytes = await readFile(mirrorTail);
    expect((await stat(path.join(paths.directory, "head.json"))).isFile()).toBe(
      true,
    );
    expect(
      (await stat(path.join(paths.backupDirectory, "head.json"))).isFile(),
    ).toBe(true);
    expect(
      (
        await stat(
          path.join(paths.directory, "records", `${first.cursor}.json`),
        )
      ).isFile(),
    ).toBe(true);
    await rm(primaryTail);
    const reopened = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    expect((await reopened.coverage()).head).toEqual({
      cursor: second.cursor,
      digest: second.digest,
    });
    expect((await readFile(primaryTail)).equals(mirrorBytes)).toBe(true);
    expect(await reopened.appendAndSync(body)).toEqual(second);
  });

  it("adopts the mirror tip when the primary head pin is an older valid capture", async () => {
    const paths = await pair();
    const store = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    await enrollLocalTombstoneStore({
      ...paths,
      originId: ORIGIN,
      retainedFrom: RETAINED,
    });
    await store.appendAndSync(intent(uuid("older-1")));
    const older = await readFile(path.join(paths.directory, "head.json"));
    const second = await store.appendAndSync(intent(uuid("older-2")));
    const mirrorHead = await readFile(
      path.join(paths.backupDirectory, "head.json"),
    );
    expect(Buffer.compare(older, mirrorHead)).not.toBe(0);
    expect(
      (
        await stat(
          path.join(paths.directory, "records", `${second.cursor}.json`),
        )
      ).isFile(),
    ).toBe(true);
    expect(
      (
        await stat(
          path.join(paths.backupDirectory, "records", `${second.cursor}.json`),
        )
      ).isFile(),
    ).toBe(true);
    await writeFile(path.join(paths.directory, "head.json"), older, {
      mode: 0o600,
    });
    const reopened = new LocalTombstoneStore({ ...paths, originId: ORIGIN });
    expect((await reopened.coverage()).head).toEqual({
      cursor: second.cursor,
      digest: second.digest,
    });
    expect(
      (await readFile(path.join(paths.directory, "head.json"))).equals(
        mirrorHead,
      ),
    ).toBe(true);
  });
});
