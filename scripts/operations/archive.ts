import { constants } from "node:fs";
import {
  open,
  mkdir,
  mkdtemp,
  lstat,
  link,
  unlink,
  rm,
  readFile,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
export class OperationError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
export type ArchiveEntry = { path: string; byte_size: number; sha256: string };
export type BackupManifest = {
  format: "opensitechat-operational-backup";
  schema_version: 1;
  backup_id: string;
  installation_id: string;
  created_at: string;
  completed_at: string;
  consistency: "quiesced-db-and-local-files";
  source: { image: string; revision?: string };
  postgres_major: 17;
  migrations: { filename: string; checksum: string }[];
  storage: { kind: "local"; file_count: number; byte_size: number };
  entries: ArchiveEntry[];
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  hex = /^[0-9a-f]{64}$/,
  iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export function immutableImage(image: unknown): image is string {
  return (
    typeof image === "string" &&
    /^(?:sha256:[0-9a-f]{64}|[a-zA-Z0-9][a-zA-Z0-9._/:-]*@sha256:[0-9a-f]{64})$/.test(
      image,
    )
  );
}
const invalid = () => {
  throw new OperationError("ARCHIVE_INVALID");
};
function exact(o: any, keys: string[]) {
  if (
    !o ||
    typeof o !== "object" ||
    Array.isArray(o) ||
    Object.keys(o).some((k) => !keys.includes(k))
  )
    invalid();
}
function count(v: unknown) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
export function archivePath(value: string) {
  if (
    typeof value !== "string" ||
    value.length > 255 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(value) ||
    value.split("/").some((p) => !p || p === "." || p === "..")
  )
    invalid();
  if (
    !["manifest.json", "database.dump", "installation-secrets.json"].includes(
      value,
    ) &&
    !value.startsWith("files/")
  )
    invalid();
  return value;
}
export function validateManifest(v: any): BackupManifest {
  exact(v, [
    "format",
    "schema_version",
    "backup_id",
    "installation_id",
    "created_at",
    "completed_at",
    "consistency",
    "source",
    "postgres_major",
    "migrations",
    "storage",
    "entries",
  ]);
  if (
    v.format !== "opensitechat-operational-backup" ||
    v.schema_version !== 1 ||
    !uuid.test(v.backup_id) ||
    !uuid.test(v.installation_id) ||
    ![v.created_at, v.completed_at].every(
      (x) =>
        typeof x === "string" && iso.test(x) && Number.isFinite(Date.parse(x)),
    ) ||
    Date.parse(v.completed_at) < Date.parse(v.created_at) ||
    v.consistency !== "quiesced-db-and-local-files" ||
    v.postgres_major !== 17
  )
    invalid();
  exact(v.source, ["image", "revision"]);
  if (
    !immutableImage(v.source.image) ||
    (v.source.revision !== undefined &&
      !/^[a-f0-9]{40}$/.test(v.source.revision))
  )
    invalid();
  if (
    !Array.isArray(v.migrations) ||
    !v.migrations.length ||
    v.migrations.length > 10000
  )
    invalid();
  let prior = "";
  for (const m of v.migrations) {
    exact(m, ["filename", "checksum"]);
    if (
      typeof m.filename !== "string" ||
      !/^\d{4,}-[a-z0-9-]+\.sql$/.test(m.filename) ||
      m.filename <= prior ||
      !hex.test(m.checksum)
    )
      invalid();
    prior = m.filename;
  }
  exact(v.storage, ["kind", "file_count", "byte_size"]);
  if (
    v.storage.kind !== "local" ||
    !count(v.storage.file_count) ||
    !count(v.storage.byte_size)
  )
    invalid();
  if (!Array.isArray(v.entries) || v.entries.length >= 100000) invalid();
  const paths = new Set<string>();
  let files = 0,
    bytes = 0;
  for (const e of v.entries) {
    exact(e, ["path", "byte_size", "sha256"]);
    archivePath(e.path);
    if (
      e.path === "manifest.json" ||
      paths.has(e.path) ||
      !count(e.byte_size) ||
      (e.path === "installation-secrets.json" && e.byte_size > 65536) ||
      !hex.test(e.sha256)
    )
      invalid();
    paths.add(e.path);
    if (e.path.startsWith("files/")) {
      files++;
      bytes += e.byte_size;
    }
  }
  if (
    !paths.has("database.dump") ||
    !paths.has("installation-secrets.json") ||
    v.storage.file_count !== files ||
    v.storage.byte_size !== bytes
  )
    invalid();
  return v;
}
export function validateSecrets(value: any): Record<string, string> {
  exact(value, ["AUTH_SECRET", "CREDENTIAL_MASTER_KEY", "SESSION_HASH_KEY"]);
  if (
    !value ||
    !hex.test(value.CREDENTIAL_MASTER_KEY) ||
    !["AUTH_SECRET", "SESSION_HASH_KEY"].every(
      (key) =>
        typeof value[key] === "string" &&
        /^[A-Za-z0-9_+/=-]{32,512}$/.test(value[key]),
    )
  )
    invalid();
  return value;
}
export async function syncDirectory(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
async function safeInput(root: string, path: string) {
  archivePath(path);
  let dir = root;
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part);
    const s = await lstat(dir);
    if (!s.isDirectory() || s.isSymbolicLink()) invalid();
  }
  const f = await open(
    join(root, path),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => {
    throw new OperationError("FILE_MISSING");
  });
  const s = await f.stat();
  if (!s.isFile()) {
    await f.close();
    invalid();
  }
  return f;
}
function header(path: string, size: number) {
  const h = Buffer.alloc(512);
  let name = path,
    prefix = "";
  if (Buffer.byteLength(path) > 100) {
    const split = path.lastIndexOf("/");
    if (split < 0) invalid();
    prefix = path.slice(0, split);
    name = path.slice(split + 1);
    if (Buffer.byteLength(prefix) > 155 || Buffer.byteLength(name) > 100)
      invalid();
  }
  h.write(name, 0, 100);
  h.write(prefix, 345, 155);
  h.write("0000600\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  const octal = size.toString(8);
  if (octal.length > 11) invalid();
  h.write(`${octal.padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.fill(32, 148, 156);
  h.write("0", 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  h.write(
    `${h
      .reduce((s, b) => s + b, 0)
      .toString(8)
      .padStart(6, "0")}\0 `,
    148,
  );
  return h;
}
async function writeAll(f: Awaited<ReturnType<typeof open>>, b: Buffer) {
  let offset = 0;
  while (offset < b.length) {
    const { bytesWritten } = await f.write(b, offset, b.length - offset);
    if (!bytesWritten) invalid();
    offset += bytesWritten;
  }
}
export async function writeArchive(
  staging: string,
  output: string,
  signal?: AbortSignal,
): Promise<{ manifest_sha256: string }> {
  try {
    await lstat(output);
    throw new OperationError("TARGET_EXISTS");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const raw = await readFile(join(staging, "manifest.json"));
  if (raw.length > 10 * 1024 * 1024) invalid();
  let manifest: BackupManifest;
  try {
    manifest = validateManifest(JSON.parse(raw.toString()));
  } catch {
    invalid();
  }
  if (
    manifest!.entries.reduce((n, e) => n + e.byte_size, raw.length) >
    10 * 1024 ** 3
  )
    invalid();
  const temporary = join(
    dirname(output),
    `.osc-backup-${manifest!.backup_id}.partial`,
  );
  const out = await open(temporary, "wx", 0o600);
  try {
    for (const entry of [
      {
        path: "manifest.json",
        byte_size: raw.length,
        sha256: createHash("sha256").update(raw).digest("hex"),
      },
      ...manifest!.entries,
    ]) {
      signal?.throwIfAborted();
      const input = await safeInput(staging, entry.path);
      try {
        if ((await input.stat()).size !== entry.byte_size)
          throw new OperationError("CHECKSUM_MISMATCH");
        await writeAll(out, header(entry.path, entry.byte_size));
        const digest = createHash("sha256"),
          buffer = Buffer.alloc(65536);
        let left = entry.byte_size;
        while (left) {
          signal?.throwIfAborted();
          const { bytesRead } = await input.read(
            buffer,
            0,
            Math.min(buffer.length, left),
          );
          if (!bytesRead) invalid();
          const b = buffer.subarray(0, bytesRead);
          digest.update(b);
          await writeAll(out, b);
          left -= bytesRead;
        }
        if (digest.digest("hex") !== entry.sha256)
          throw new OperationError("CHECKSUM_MISMATCH");
        await writeAll(
          out,
          Buffer.alloc((512 - (entry.byte_size % 512)) % 512),
        );
      } finally {
        await input.close();
      }
    }
    await writeAll(out, Buffer.alloc(1024));
    await out.sync();
    await out.close();
    signal?.throwIfAborted();
    await link(temporary, output).catch((e) => {
      if (e.code === "EEXIST") throw new OperationError("TARGET_EXISTS");
      throw e;
    });
    await unlink(temporary);
    await syncDirectory(dirname(output));
    return { manifest_sha256: createHash("sha256").update(raw).digest("hex") };
  } finally {
    await out.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}
export type ArchiveLimits = {
  temporaryRoot?: string;
  maxBytes?: number;
  maxEntries?: number;
  signal?: AbortSignal;
};
export async function verifyArchive(
  file: string,
  options: ArchiveLimits = {},
): Promise<{
  manifest: BackupManifest;
  staging: string;
  manifest_sha256: string;
  cleanup: () => Promise<void>;
}> {
  const staging = await mkdtemp(
    join(options.temporaryRoot ?? "/var/tmp", "osc-restore-"),
  );
  let input: Awaited<ReturnType<typeof open>> | undefined;
  try {
    input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await input.stat()).isFile()) invalid();
    let position = 0,
      total = 0;
    const found = new Map<string, ArchiveEntry>();
    const readExact = async (size: number) => {
      const b = Buffer.alloc(size);
      let done = 0;
      while (done < size) {
        options.signal?.throwIfAborted();
        const r = await input!.read(b, done, size - done, position);
        if (!r.bytesRead) invalid();
        done += r.bytesRead;
        position += r.bytesRead;
      }
      return b;
    };
    const text = (h: Buffer, start: number, length: number) => {
      const b = h.subarray(start, start + length),
        nul = b.indexOf(0);
      if (nul >= 0 && b.subarray(nul).some((x) => x !== 0)) invalid();
      return b.subarray(0, nul < 0 ? b.length : nul).toString("utf8");
    };
    while (true) {
      const h = await readExact(512);
      if (h.every((x) => x === 0)) {
        if (!(await readExact(512)).every((x) => x === 0)) invalid();
        const tail = Buffer.alloc(65536);
        while (true) {
          const r = await input.read(tail, 0, tail.length, position);
          if (!r.bytesRead) break;
          if (tail.subarray(0, r.bytesRead).some((x) => x !== 0)) invalid();
          position += r.bytesRead;
        }
        break;
      }
      if (
        h.toString("ascii", 257, 263) !== "ustar\0" ||
        h.toString("ascii", 263, 265) !== "00" ||
        ![0, 48].includes(h[156]!) ||
        h.subarray(157, 257).some((x) => x !== 0)
      )
        invalid();
      const check = h.toString("ascii", 148, 156);
      if (!/^[0-7]{6}\0 $/.test(check)) invalid();
      const sum = h.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0);
      if (parseInt(check, 8) !== sum) invalid();
      const sizeRaw = h.toString("ascii", 124, 136);
      if (!/^[0-7]{11}\0$/.test(sizeRaw)) invalid();
      const size = parseInt(sizeRaw, 8),
        name = text(h, 0, 100),
        prefix = text(h, 345, 155),
        path = archivePath(prefix ? `${prefix}/${name}` : name);
      total += size;
      if (
        found.has(path) ||
        found.size >= (options.maxEntries ?? 100000) ||
        !Number.isSafeInteger(size) ||
        total > (options.maxBytes ?? 10 * 1024 ** 3) ||
        (path === "manifest.json" && size > 10 * 1024 ** 2) ||
        (path === "installation-secrets.json" && size > 65536)
      )
        invalid();
      await mkdir(dirname(join(staging, path)), {
        recursive: true,
        mode: 0o700,
      });
      const output = await open(join(staging, path), "wx", 0o600),
        digest = createHash("sha256");
      try {
        let left = size;
        while (left) {
          const b = await readExact(Math.min(left, 65536));
          digest.update(b);
          await writeAll(output, b);
          left -= b.length;
        }
        await output.sync();
      } finally {
        await output.close();
      }
      const padding = (512 - (size % 512)) % 512;
      if (padding && (await readExact(padding)).some((x) => x !== 0)) invalid();
      found.set(path, { path, byte_size: size, sha256: digest.digest("hex") });
    }
    if (!found.has("manifest.json")) invalid();
    let manifest: BackupManifest;
    try {
      manifest = validateManifest(
        JSON.parse(await readFile(join(staging, "manifest.json"), "utf8")),
      );
    } catch {
      invalid();
    }
    if (found.size !== manifest!.entries.length + 1) invalid();
    for (const e of manifest!.entries) {
      const actual = found.get(e.path);
      if (!actual) throw new OperationError("FILE_MISSING");
      if (actual.sha256 !== e.sha256 || actual.byte_size !== e.byte_size)
        throw new OperationError("CHECKSUM_MISMATCH");
    }
    try {
      validateSecrets(
        JSON.parse(
          await readFile(join(staging, "installation-secrets.json"), "utf8"),
        ),
      );
    } catch {
      invalid();
    }
    return {
      manifest: manifest!,
      staging,
      manifest_sha256: found.get("manifest.json")!.sha256,
      cleanup: () => rm(staging, { recursive: true, force: true }),
    };
  } catch (e) {
    await rm(staging, { recursive: true, force: true });
    if (e instanceof OperationError) throw e;
    throw new OperationError("ARCHIVE_INVALID");
  } finally {
    await input?.close();
  }
}
