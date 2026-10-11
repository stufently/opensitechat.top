import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as archive from "../../scripts/operations/archive.js";
let root: string;
beforeEach(async () => {
  root = await mkdtemp("/var/tmp/osc-archive-");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
async function fixture() {
  const staging = join(root, "source");
  await mkdir(join(staging, "files"), { recursive: true });
  const payloads = {
    "database.dump": Buffer.from("PGDMP-private-test"),
    "installation-secrets.json": Buffer.from(
      JSON.stringify({
        AUTH_SECRET: "a".repeat(64),
        CREDENTIAL_MASTER_KEY: "b".repeat(64),
        SESSION_HASH_KEY: "c".repeat(64),
      }),
    ),
    "files/object-123": Buffer.from([1, 2, 3, 4]),
  };
  for (const [path, b] of Object.entries(payloads))
    await writeFile(join(staging, path), b, { mode: 0o600 });
  const manifest = {
    format: "opensitechat-operational-backup",
    schema_version: 1,
    backup_id: randomUUID(),
    installation_id: randomUUID(),
    created_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    consistency: "quiesced-db-and-local-files",
    source: { image: `sha256:${"a".repeat(64)}` },
    postgres_major: 17,
    migrations: [{ filename: "0001-system.sql", checksum: "b".repeat(64) }],
    storage: { kind: "local", file_count: 1, byte_size: 4 },
    entries: Object.entries(payloads).map(([path, b]) => ({
      path,
      byte_size: b.length,
      sha256: hash(b),
    })),
  };
  await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest));
  return { staging, manifest, payloads };
}
function tarEntry(name: string, bytes: Buffer, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000600\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.fill(32, 148, 156);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([
    h,
    bytes,
    Buffer.alloc((512 - (bytes.length % 512)) % 512),
  ]);
}
describe("private operational archive", () => {
  it("streams an exact DB/files/key roundtrip and publishes only a private complete archive", async () => {
    const f = await fixture(),
      output = join(root, "backup.tar");
    const result = await archive.writeArchive(f.staging, output);
    expect(result.manifest_sha256).toBe(
      hash(await readFile(join(f.staging, "manifest.json"))),
    );
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    const verified = await archive.verifyArchive(output, {
      temporaryRoot: root,
    });
    try {
      expect(verified.manifest).toEqual(f.manifest);
      for (const [path, b] of Object.entries(f.payloads))
        expect(await readFile(join(verified.staging, path))).toEqual(b);
    } finally {
      await verified.cleanup();
    }
  });
  it("refuses existing output without changing its bytes", async () => {
    const f = await fixture(),
      out = join(root, "existing");
    await writeFile(out, "untouched");
    await expect(archive.writeArchive(f.staging, out)).rejects.toMatchObject({
      code: "TARGET_EXISTS",
    });
    expect(await readFile(out, "utf8")).toBe("untouched");
  });
  it.each(["../escape", "/absolute", "C:/drive", "files/../../escape"])(
    "rejects unsafe %s before extraction",
    async (name) => {
      const file = join(root, "bad.tar");
      await writeFile(
        file,
        Buffer.concat([
          tarEntry(name, Buffer.from("private")),
          Buffer.alloc(1024),
        ]),
      );
      await expect(
        archive.verifyArchive(file, { temporaryRoot: root }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
    },
  );
  it.each(["1", "2", "x", "g", "L", "K"])(
    "rejects special tar type %s",
    async (type) => {
      const file = join(root, "bad.tar");
      await writeFile(
        file,
        Buffer.concat([
          tarEntry("database.dump", Buffer.alloc(0), type),
          Buffer.alloc(1024),
        ]),
      );
      await expect(
        archive.verifyArchive(file, { temporaryRoot: root }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
    },
  );
  it("rejects duplicate paths, missing manifest and expanded-size overflow", async () => {
    for (const [parts, limits] of [
      [
        [
          tarEntry("database.dump", Buffer.from("x")),
          tarEntry("database.dump", Buffer.from("y")),
        ],
        {},
      ],
      [[tarEntry("database.dump", Buffer.from("x"))], {}],
      [[tarEntry("database.dump", Buffer.alloc(10))], { maxBytes: 5 }],
    ] as const) {
      const file = join(root, randomUUID());
      await writeFile(file, Buffer.concat([...parts, Buffer.alloc(1024)]));
      await expect(
        archive.verifyArchive(file, { temporaryRoot: root, ...limits }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
    }
  });
  it("rejects truncated, missing required payload and corrupted payload archives without leaving staging", async () => {
    const f = await fixture(),
      file = join(root, "good");
    await archive.writeArchive(f.staging, file);
    const bytes = await readFile(file);
    const truncated = join(root, "truncated");
    await writeFile(truncated, bytes.subarray(0, bytes.length - 513));
    await expect(
      archive.verifyArchive(truncated, { temporaryRoot: root }),
    ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
    const corrupt = Buffer.from(bytes),
      needle = Buffer.from("PGDMP-private-test"),
      position = corrupt.indexOf(needle);
    expect(position).toBeGreaterThan(0);
    corrupt[position + 6] = corrupt[position + 6]! ^ 1;
    const bad = join(root, "corrupt");
    await writeFile(bad, corrupt);
    await expect(
      archive.verifyArchive(bad, { temporaryRoot: root }),
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
    await rm(join(f.staging, "files/object-123"));
    await expect(
      archive.writeArchive(f.staging, join(root, "missing")),
    ).rejects.toMatchObject({ code: "FILE_MISSING" });
  });
});
it("rejects a checksummed secrets payload with extra provider credentials before any restore target exists", async () => {
  const f = await fixture();
  const secret = Buffer.from(
    JSON.stringify({
      AUTH_SECRET: "a".repeat(64),
      CREDENTIAL_MASTER_KEY: "b".repeat(64),
      SESSION_HASH_KEY: "c".repeat(64),
      SMTP_URL: "smtps://secret-fixture",
    }),
  );
  await writeFile(join(f.staging, "installation-secrets.json"), secret);
  const e = f.manifest.entries.find(
    (x) => x.path === "installation-secrets.json",
  )!;
  e.byte_size = secret.length;
  e.sha256 = hash(secret);
  await writeFile(join(f.staging, "manifest.json"), JSON.stringify(f.manifest));
  const out = join(root, "invalid-secrets");
  await archive.writeArchive(f.staging, out);
  await expect(
    archive.verifyArchive(out, { temporaryRoot: root }),
  ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
});
it("rejects missing declared payloads, corrupt header checksum and entry-limit overflow", async () => {
  const f = await fixture(),
    out = join(root, "valid.tar");
  await archive.writeArchive(f.staging, out);
  await expect(
    archive.verifyArchive(out, { temporaryRoot: root, maxEntries: 1 }),
  ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
  const valid = await readFile(out),
    broken = Buffer.from(valid);
  broken[100] = 49;
  const bad = join(root, "bad-header");
  await writeFile(bad, broken);
  await expect(
    archive.verifyArchive(bad, { temporaryRoot: root }),
  ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
  const missing = join(root, "missing-dump");
  await writeFile(
    missing,
    Buffer.concat([
      tarEntry("manifest.json", Buffer.from(JSON.stringify(f.manifest))),
      tarEntry(
        "installation-secrets.json",
        f.payloads["installation-secrets.json"],
      ),
      tarEntry("files/object-123", f.payloads["files/object-123"]),
      Buffer.alloc(1024),
    ]),
  );
  await expect(
    archive.verifyArchive(missing, { temporaryRoot: root }),
  ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
});
it("rejects a valid-but-oversized secret JSON payload at its header and manifest bounds", async () => {
  const f = await fixture(),
    payload = Buffer.concat([
      f.payloads["installation-secrets.json"],
      Buffer.alloc(65537 - f.payloads["installation-secrets.json"].length, 32),
    ]);
  const entry = f.manifest.entries.find(
    (e) => e.path === "installation-secrets.json",
  )!;
  entry.byte_size = payload.length;
  entry.sha256 = hash(payload);
  expect(() => archive.validateManifest(f.manifest)).toThrow();
});
it("refuses an oversized secret entry before buffering its otherwise valid JSON", async () => {
  const f = await fixture(),
    payload = Buffer.concat([
      f.payloads["installation-secrets.json"],
      Buffer.alloc(65537 - f.payloads["installation-secrets.json"].length, 32),
    ]);
  const entry = f.manifest.entries.find(
    (e) => e.path === "installation-secrets.json",
  )!;
  entry.byte_size = payload.length;
  entry.sha256 = hash(payload);
  const file = join(root, "oversized-secrets.tar");
  await writeFile(
    file,
    Buffer.concat([
      tarEntry("manifest.json", Buffer.from(JSON.stringify(f.manifest))),
      tarEntry("database.dump", f.payloads["database.dump"]),
      tarEntry("installation-secrets.json", payload),
      tarEntry("files/object-123", f.payloads["files/object-123"]),
      Buffer.alloc(1024),
    ]),
  );
  await expect(
    archive.verifyArchive(file, { temporaryRoot: root }),
  ).rejects.toMatchObject({ code: "ARCHIVE_INVALID" });
});
