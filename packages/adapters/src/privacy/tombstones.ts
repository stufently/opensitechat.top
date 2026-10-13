// packages/adapters/src/privacy/tombstones.ts
//
// Layout (both directory and backupDirectory, same bytes):
//   header.json                 committed genesis, mode 0600, no trailing newline
//   head.json                   acknowledged tip, mode 0600: {"cursor","digest","ledger_id"}
//   records/<cursor>.json       committed records, cursor "1".."N" contiguous, mode 0600
//   .lock                       flock target only, never a coverage signal
//   .tmp-<pid>-<16hex>.part     unpublished; readers ignore these and never truncate commits
//
// header bytes (key-sorted): {"ledger_id","origin_id","retained_from","version":1}
// genesis digest = hex(sha256(header bytes))
// intent bytes (key-sorted): command_key_id, deleted_command_hashes, id, origin_id,
//   requested_at, subject, version, workspace_id
// subject key-sorted. range: conversation_id, cutoff, kind, through_seq
// preimage (key-sorted): {"cursor","intent":<intent bytes>,"prev_digest"}
// record digest = hex(sha256(preimage)); file adds "digest" in key order
// cursor "0" is genesis only (no record file). Chain: prev_digest(1)=genesis digest.
// SHA-256 links mirrors and detects torn bytes. It is not an authenticity signature:
// a process with the same uid can rewrite both trees. No HMAC key is defined.
//
// flock(1) argv holds each lock for the whole read/repair/append/fsync. The shell
// string is the constant "printf ready\\n; cat" and never contains a path.
// Paths are separate argv. Abort kills only that process group.
// fsync(file)+link(no-clobber)+fsync(dir) on one tree, then the same on the other,
// before a receipt. head.json is the acknowledged tip and is published with
// fsync(file)+rename+fsync(dir), never link-clobber. A chain shorter than either
// head fails closed. A longer valid suffix is adopted and both heads move forward.
// One-sided suffix with a shared prefix is copied. Two bytestrings for one cursor,
// or two different extensions, fail closed. ACK waits for both record dirs and roots.

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  link,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { getuid } from "node:process";

import type {
  TombstoneIntent,
  TombstoneReceipt,
  TombstoneRecord,
  TombstoneCoverage,
  TombstonePort,
} from "../../../domain/src/ports/tombstones.js";

const MAX = 512 * 1024;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,38})$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{3})?Z$/;
const TEMP = /^\.tmp-[0-9]+-[0-9a-f]{16}\.part$/;
const REC = /^([1-9][0-9]{0,38})\.json$/;

function fail(
  kind: "invalid" | "coverage" | "corruption" | "aborted",
  detail: string,
): never {
  const e = new Error(`tombstone: ${kind}: ${detail}`);
  if (kind === "aborted") e.name = "AbortError";
  throw e;
}
function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) fail("aborted", "signal");
}
function j(s: string): string {
  return JSON.stringify(s);
}
function sha256hex(b: Buffer | string): string {
  return createHash("sha256").update(b).digest("hex");
}
function uid(): number {
  const u = getuid?.();
  if (u === undefined) fail("invalid", "uid unavailable");
  return u;
}
function iso(s: string): void {
  const m = ISO.exec(s);
  if (!m) fail("invalid", "timestamp");
  const ys = m[1],
    mos = m[2],
    ds = m[3],
    hs = m[4],
    mis = m[5],
    ss = m[6];
  if (
    ys === undefined ||
    mos === undefined ||
    ds === undefined ||
    hs === undefined ||
    mis === undefined ||
    ss === undefined
  ) {
    fail("invalid", "timestamp");
  }
  const year = Number(ys),
    month = Number(mos),
    day = Number(ds);
  const hour = Number(hs),
    minute = Number(mis),
    second = Number(ss);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    fail("invalid", "timestamp");
  const dim = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = month === 2 && leap ? 29 : dim[month - 1];
  if (maxDay === undefined || day > maxDay) fail("invalid", "timestamp");
}
function uuid(s: string, what: string): void {
  if (!UUID.test(s)) fail("invalid", what);
}
function decimal(s: string, what: string): bigint {
  if (!DECIMAL.test(s)) fail("invalid", what);
  return BigInt(s);
}
function keysOf(o: object, allow: string[]): void {
  const k = Object.keys(o);
  if (k.length !== allow.length || allow.some((a) => !Object.hasOwn(o, a)))
    fail("invalid", "shape");
}

function canonicalSubject(s: TombstoneIntent["subject"]): string {
  if (s.kind === "workspace") {
    keysOf(s, ["kind"]);
    return '{"kind":"workspace"}';
  }
  if (s.kind === "visitor") {
    keysOf(s, ["kind", "visitor_id"]);
    uuid(s.visitor_id, "visitor_id");
    return `{"kind":"visitor","visitor_id":${j(s.visitor_id)}}`;
  }
  if (s.kind === "range") {
    keysOf(s, ["kind", "conversation_id", "cutoff", "through_seq"]);
    uuid(s.conversation_id, "conversation_id");
    iso(s.cutoff);
    decimal(s.through_seq, "through_seq");
    return `{"conversation_id":${j(s.conversation_id)},"cutoff":${j(s.cutoff)},"kind":"range","through_seq":${j(s.through_seq)}}`;
  }
  fail("invalid", "subject");
}

function canonicalIntent(i: TombstoneIntent): string {
  if (i === null || typeof i !== "object") fail("invalid", "intent");
  keysOf(i, [
    "version",
    "id",
    "origin_id",
    "workspace_id",
    "requested_at",
    "subject",
    "command_key_id",
    "deleted_command_hashes",
  ]);
  if (i.version !== 1) fail("invalid", "version");
  uuid(i.id, "id");
  uuid(i.origin_id, "origin_id");
  uuid(i.workspace_id, "workspace_id");
  uuid(i.command_key_id, "command_key_id");
  iso(i.requested_at);
  if (
    !Array.isArray(i.deleted_command_hashes) ||
    i.deleted_command_hashes.length > 1000
  )
    fail("invalid", "hashes");
  const seen = new Set<string>();
  for (const h of i.deleted_command_hashes) {
    if (typeof h !== "string" || !DIGEST.test(h) || seen.has(h))
      fail("invalid", "hash");
    seen.add(h);
  }
  const subject = canonicalSubject(i.subject);
  const hashes = `[${i.deleted_command_hashes.map((h) => j(h)).join(",")}]`;
  const text = `{"command_key_id":${j(i.command_key_id)},"deleted_command_hashes":${hashes},"id":${j(i.id)},"origin_id":${j(i.origin_id)},"requested_at":${j(i.requested_at)},"subject":${subject},"version":1,"workspace_id":${j(i.workspace_id)}}`;
  if (Buffer.byteLength(text) > MAX) fail("invalid", "record exceeds 512KiB");
  return text;
}

function headerBytes(ledger: string, origin: string, retained: string): Buffer {
  return Buffer.from(
    `{"ledger_id":${j(ledger)},"origin_id":${j(origin)},"retained_from":${j(retained)},"version":1}`,
  );
}
function parseHeader(raw: Buffer): {
  ledger_id: string;
  origin_id: string;
  retained_from: string;
  digest: string;
} {
  if (raw.length > MAX) fail("corruption", "header size");
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    fail("corruption", "header json");
  }
  keysOf(v, ["ledger_id", "origin_id", "retained_from", "version"]);
  if (
    v.version !== 1 ||
    typeof v.ledger_id !== "string" ||
    typeof v.origin_id !== "string" ||
    typeof v.retained_from !== "string"
  ) {
    fail("corruption", "header");
  }
  uuid(v.ledger_id, "ledger_id");
  uuid(v.origin_id, "origin_id");
  iso(v.retained_from);
  const again = headerBytes(v.ledger_id, v.origin_id, v.retained_from);
  if (!again.equals(raw)) fail("corruption", "header canonical");
  return {
    ledger_id: v.ledger_id,
    origin_id: v.origin_id,
    retained_from: v.retained_from,
    digest: sha256hex(again),
  };
}

type HeadPin = { cursor: string; digest: string };

function headBytes(ledger: string, cursor: string, digest: string): Buffer {
  return Buffer.from(
    `{"cursor":${j(cursor)},"digest":${j(digest)},"ledger_id":${j(ledger)}}`,
  );
}
function parseHead(raw: Buffer, ledger: string): HeadPin {
  if (raw.length > MAX) fail("corruption", "head size");
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    fail("corruption", "head json");
  }
  keysOf(v, ["cursor", "digest", "ledger_id"]);
  if (
    typeof v.cursor !== "string" ||
    typeof v.digest !== "string" ||
    v.ledger_id !== ledger
  )
    fail("corruption", "head");
  decimal(v.cursor, "cursor");
  if (!DIGEST.test(v.digest)) fail("corruption", "head digest");
  const again = headBytes(ledger, v.cursor, v.digest);
  if (!again.equals(raw)) fail("corruption", "head canonical");
  return { cursor: v.cursor, digest: v.digest };
}

type Rec = {
  cursor: string;
  digest: string;
  prev: string;
  intent: TombstoneIntent;
  canon: string;
  raw: Buffer;
};

function buildRecord(
  cursor: string,
  prev: string,
  canon: string,
): { digest: string; raw: Buffer } {
  const pre = `{"cursor":${j(cursor)},"intent":${canon},"prev_digest":${j(prev)}}`;
  const digest = sha256hex(pre);
  const text = `{"cursor":${j(cursor)},"digest":${j(digest)},"intent":${canon},"prev_digest":${j(prev)}}`;
  if (Buffer.byteLength(text) > MAX) fail("invalid", "record exceeds 512KiB");
  return { digest, raw: Buffer.from(text) };
}
function parseRecord(raw: Buffer): Rec {
  if (raw.length > MAX) fail("corruption", "record size");
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    fail("corruption", "record json");
  }
  keysOf(v, ["cursor", "digest", "intent", "prev_digest"]);
  if (
    typeof v.cursor !== "string" ||
    typeof v.digest !== "string" ||
    typeof v.prev_digest !== "string" ||
    v.intent === null ||
    typeof v.intent !== "object"
  ) {
    fail("corruption", "record");
  }
  decimal(v.cursor, "cursor");
  if (!DIGEST.test(v.digest) || !DIGEST.test(v.prev_digest))
    fail("corruption", "digest");
  const intent = v.intent as TombstoneIntent;
  const canon = canonicalIntent(intent);
  const built = buildRecord(v.cursor, v.prev_digest, canon);
  if (built.digest !== v.digest || !built.raw.equals(raw))
    fail("corruption", "record canonical");
  return {
    cursor: v.cursor,
    digest: v.digest,
    prev: v.prev_digest,
    intent,
    canon,
    raw,
  };
}
function chain(
  genesis: string,
  list: Rec[],
): { cursor: string; digest: string } {
  let prev = genesis;
  let n = 0n;
  for (const r of list) {
    n += 1n;
    if (BigInt(r.cursor) !== n || r.prev !== prev) fail("corruption", "chain");
    const built = buildRecord(r.cursor, prev, r.canon);
    if (built.digest !== r.digest || !built.raw.equals(r.raw))
      fail("corruption", "chain");
    prev = r.digest;
  }
  return { cursor: n.toString(), digest: prev };
}

async function syncDir(dir: string): Promise<void> {
  const d = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await d.sync();
  } finally {
    await d.close();
  }
}
async function privatePath(p: string, owner: number): Promise<string> {
  if (!path.isAbsolute(p)) fail("invalid", "path");
  const abs = path.resolve(p);
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(abs);
  } catch {
    fail("coverage", "path missing");
  }
  if (st.isSymbolicLink() || !st.isDirectory())
    fail("invalid", "symlink or not directory");
  if (st.uid !== owner || (st.mode & 0o077) !== 0)
    fail("invalid", "owner or mode");
  const real = await realpath(abs);
  if (real !== abs) fail("invalid", "symlink in path");
  return real;
}
function nested(a: string, b: string): boolean {
  const r = path.relative(a, b);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}
async function assertPair(
  directory: string,
  backup: string,
): Promise<[string, string]> {
  const owner = uid();
  const a = await privatePath(directory, owner);
  const b = await privatePath(backup, owner);
  const [sa, sb] = await Promise.all([lstat(a), lstat(b)]);
  if (sa.dev !== sb.dev) {
    /* different devices are the independent case */
  }
  if (sa.dev === sb.dev && sa.ino === sb.ino) fail("invalid", "same directory");
  if (nested(a, b) || nested(b, a)) fail("invalid", "nested paths");
  return [a, b];
}

type Held = { release: () => Promise<void> };

function holdOne(lockPath: string, signal?: AbortSignal): Promise<Held> {
  aborted(signal);
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(
      "flock",
      ["-x", "-w", "60", "--", lockPath, "sh", "-c", "printf ready\\n; cat"],
      { detached: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let settled = false;
    const err: Buffer[] = [];
    child.stderr?.on("data", (c: Buffer) => {
      err.push(c);
    });
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (e) reject(e);
    };
    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, sig);
        } catch {
          /* already gone */
        }
      }
    };
    const onAbort = () => {
      killGroup("SIGTERM");
      finish(
        Object.assign(new Error("tombstone: aborted: signal"), {
          name: "AbortError",
        }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (c: Buffer) => {
      if (settled || !c.toString("utf8").includes("ready") || !child.pid)
        return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve({
        release: () =>
          new Promise<void>((done) => {
            const t = setTimeout(() => {
              killGroup("SIGKILL");
            }, 1000);
            child.once("exit", () => {
              clearTimeout(t);
              done();
            });
            child.stdin?.end();
          }),
      });
    });
    child.once("exit", (code) => {
      if (!settled)
        finish(
          new Error(
            `tombstone: invalid: flock exit ${code ?? "null"} ${Buffer.concat(err).toString("utf8").slice(0, 200)}`,
          ),
        );
    });
    child.once("error", (e) => finish(e));
  });
}

async function openLock(dir: string): Promise<void> {
  const p = path.join(dir, ".lock");
  const fh = await open(
    p,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.chmod(0o600);
    const st = await fh.stat();
    if (!st.isFile() || st.uid !== uid() || (st.mode & 0o077) !== 0)
      fail("invalid", "lock");
  } finally {
    await fh.close();
  }
}

async function lockBoth(
  a: string,
  b: string,
  signal?: AbortSignal,
): Promise<Held> {
  const [first, second] = a < b ? [a, b] : [b, a];
  await openLock(first);
  await openLock(second);
  const h1 = await holdOne(path.join(first, ".lock"), signal);
  try {
    const h2 = await holdOne(path.join(second, ".lock"), signal);
    return {
      release: async () => {
        await h2.release();
        await h1.release();
      },
    };
  } catch (e) {
    await h1.release();
    throw e;
  }
}

async function readNamed(dir: string, name: string): Promise<Buffer | null> {
  const p = path.join(dir, name);
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (st.isSymbolicLink()) fail("invalid", "symlink");
  if (!st.isFile()) fail("corruption", name);
  if (st.uid !== uid() || (st.mode & 0o077) !== 0) fail("invalid", "file mode");
  if (st.size > MAX) fail("corruption", "size");
  const fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const b = await fh.readFile();
    if (b.length !== st.size) fail("corruption", "short read");
    return b;
  } finally {
    await fh.close();
  }
}

type Side = {
  header: Buffer | null;
  head: Buffer | null;
  records: Map<string, Buffer>;
};
async function listSide(dir: string): Promise<Side> {
  const ents = await readdir(dir, { withFileTypes: true });
  const records = new Map<string, Buffer>();
  let header: Buffer | null = null;
  let head: Buffer | null = null;
  for (const ent of ents) {
    if (ent.isSymbolicLink()) fail("invalid", "symlink");
    const n = ent.name;
    if (n === ".lock" || TEMP.test(n)) continue;
    if (n === "header.json") {
      if (!ent.isFile()) fail("corruption", "header");
      header = await readNamed(dir, n);
      continue;
    }
    if (n === "head.json") {
      if (!ent.isFile()) fail("corruption", "head");
      head = await readNamed(dir, n);
      continue;
    }
    if (n === "records") {
      if (!ent.isDirectory()) fail("corruption", "records");
      const rst = await lstat(path.join(dir, n));
      if (rst.uid !== uid() || (rst.mode & 0o077) !== 0)
        fail("invalid", "records mode");
      const inner = await readdir(path.join(dir, "records"), {
        withFileTypes: true,
      });
      for (const f of inner) {
        if (f.isSymbolicLink()) fail("invalid", "symlink");
        if (TEMP.test(f.name)) continue;
        const m = REC.exec(f.name);
        if (!m || !f.isFile()) fail("corruption", "unexpected file");
        const cursor = m[1];
        if (cursor === undefined) fail("corruption", "unexpected file");
        const raw = await readNamed(path.join(dir, "records"), f.name);
        if (!raw) fail("corruption", "record vanished");
        records.set(cursor, raw);
      }
      continue;
    }
    fail("corruption", "unexpected file");
  }
  return { header, head, records };
}

async function publish(dir: string, rel: string, bytes: Buffer): Promise<void> {
  const dest = path.join(dir, rel);
  const parent = path.dirname(dest);
  const tmp = path.join(
    parent,
    `.tmp-${process.pid}-${randomBytes(8).toString("hex")}.part`,
  );
  const fh = await open(
    tmp,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } catch (e) {
    await fh.close();
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fh.close();
  try {
    await link(tmp, dest);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const cur = await readNamed(parent, path.basename(dest));
    if (!cur?.equals(bytes)) fail("corruption", "clobber");
    await syncDir(parent);
    if (parent !== dir) await syncDir(dir);
    return;
  }
  await unlink(tmp);
  await syncDir(parent);
  if (parent !== dir) await syncDir(dir);
}

async function publishHead(dir: string, bytes: Buffer): Promise<void> {
  const dest = path.join(dir, "head.json");
  let existing: { isSymbolicLink: () => boolean } | undefined;
  try {
    existing = await lstat(dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (existing?.isSymbolicLink()) fail("invalid", "symlink");
  const tmp = path.join(
    dir,
    `.tmp-${process.pid}-${randomBytes(8).toString("hex")}.part`,
  );
  const fh = await open(
    tmp,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.chmod(0o600);
    await fh.writeFile(bytes);
    await fh.sync();
  } catch (e) {
    await fh.close();
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await fh.close();
  await rename(tmp, dest);
  const after = await lstat(dest);
  if (
    after.isSymbolicLink() ||
    !after.isFile() ||
    after.uid !== uid() ||
    (after.mode & 0o077) !== 0
  ) {
    fail("invalid", "head");
  }
  await syncDir(dir);
}

async function durable(dir: string): Promise<void> {
  const records = path.join(dir, "records");
  try {
    await syncDir(records);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await syncDir(dir);
}

async function ensureRecordsDir(dir: string): Promise<void> {
  const p = path.join(dir, "records");
  try {
    await mkdir(p, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const st = await lstat(p);
  if (
    st.isSymbolicLink() ||
    !st.isDirectory() ||
    st.uid !== uid() ||
    (st.mode & 0o077) !== 0
  )
    fail("invalid", "records");
}

type View = {
  header: ReturnType<typeof parseHeader>;
  list: Rec[];
  head: { cursor: string; digest: string };
};

function assertPinned(view: View, pin: HeadPin): void {
  if (BigInt(pin.cursor) > BigInt(view.head.cursor))
    fail("corruption", "acknowledged tail missing");
  const digest =
    pin.cursor === "0"
      ? view.header.digest
      : view.list.find((r) => r.cursor === pin.cursor)?.digest;
  if (digest !== pin.digest) fail("corruption", "head digest");
}

function decode(
  headerRaw: Buffer,
  map: Map<string, Buffer>,
  originId: string,
): View {
  const header = parseHeader(headerRaw);
  if (header.origin_id !== originId) fail("coverage", "origin mismatch");
  const cursors = [...map.keys()].sort((x, y) =>
    BigInt(x) < BigInt(y) ? -1 : BigInt(x) > BigInt(y) ? 1 : 0,
  );
  const list = cursors.map((c) => parseRecord(map.get(c)!));
  const head = chain(header.digest, list);
  return { header, list, head };
}

async function seal(
  a: string,
  b: string,
  view: View,
  ha: Buffer | null,
  hb: Buffer | null,
): Promise<View> {
  const bytes = headBytes(
    view.header.ledger_id,
    view.head.cursor,
    view.head.digest,
  );
  if (!ha?.equals(bytes)) await publishHead(a, bytes);
  else await syncDir(a);
  if (!hb?.equals(bytes)) await publishHead(b, bytes);
  else await syncDir(b);
  await durable(a);
  await durable(b);
  return view;
}

async function reconcile(
  a: string,
  b: string,
  originId: string,
): Promise<View> {
  const [sa, sb] = await Promise.all([listSide(a), listSide(b)]);
  if (!sa.header && !sb.header) fail("coverage", "missing");
  if ((sa.header && !sa.head) || (sb.header && !sb.head))
    fail("coverage", "missing head");
  if (
    (!sa.header && (sa.head !== null || sa.records.size !== 0)) ||
    (!sb.header && (sb.head !== null || sb.records.size !== 0))
  ) {
    fail("corruption", "partial side");
  }
  if (!sa.header || !sb.header || !sa.head || !sb.head) {
    const src = sa.header ? sa : sb;
    const srcPath = sa.header ? a : b;
    const dest = sa.header ? b : a;
    if (!src.header || !src.head) fail("coverage", "missing head");
    const view = decode(src.header, src.records, originId);
    assertPinned(view, parseHead(src.head, view.header.ledger_id));
    await publish(dest, "header.json", src.header);
    if (view.list.length) {
      await ensureRecordsDir(dest);
      for (const r of view.list) {
        const raw = src.records.get(r.cursor);
        if (raw === undefined) fail("corruption", "record vanished");
        await publish(dest, path.join("records", `${r.cursor}.json`), raw);
      }
    }
    return seal(srcPath, dest, view, src.head, null);
  }
  if (!sa.header.equals(sb.header)) fail("corruption", "header fork");
  const header = parseHeader(sa.header);
  if (header.origin_id !== originId) fail("coverage", "origin mismatch");
  const pinA = parseHead(sa.head, header.ledger_id);
  const pinB = parseHead(sb.head, header.ledger_id);
  for (const c of new Set([...sa.records.keys(), ...sb.records.keys()])) {
    const pa = sa.records.get(c);
    const pb = sb.records.get(c);
    if (pa && pb && !pa.equals(pb)) fail("corruption", "record fork");
  }
  const only = (x: Map<string, Buffer>, y: Map<string, Buffer>) =>
    [...x.keys()].filter((k) => !y.has(k));
  const aOnly = only(sa.records, sb.records);
  const bOnly = only(sb.records, sa.records);
  if (aOnly.length && bOnly.length) fail("corruption", "divergent tails");
  const union = new Map<string, Buffer>(sa.records);
  for (const [k, v] of sb.records) union.set(k, v);
  const view = decode(sa.header, union, originId);
  assertPinned(view, pinA);
  assertPinned(view, pinB);
  const missing = aOnly.length ? aOnly : bOnly;
  const srcMap = aOnly.length ? sa.records : sb.records;
  const dst = aOnly.length ? b : a;
  if (missing.length) {
    await ensureRecordsDir(dst);
    const ordered = [...missing].sort((x, y) =>
      BigInt(x) < BigInt(y) ? -1 : 1,
    );
    for (const c of ordered) {
      const raw = srcMap.get(c);
      if (raw === undefined) fail("corruption", "record vanished");
      await publish(dst, path.join("records", `${c}.json`), raw);
    }
  }
  return seal(a, b, view, sa.head, sb.head);
}

export class LocalTombstoneStore implements TombstonePort {
  constructor(
    private readonly opts: {
      directory: string;
      backupDirectory: string;
      originId: string;
    },
  ) {
    uuid(opts.originId, "origin_id");
    if (
      !path.isAbsolute(opts.directory) ||
      !path.isAbsolute(opts.backupDirectory)
    )
      fail("invalid", "path");
  }

  private async enter<T>(
    signal: AbortSignal | undefined,
    fn: (a: string, b: string) => Promise<T>,
  ): Promise<T> {
    aborted(signal);
    const [a, b] = await assertPair(
      this.opts.directory,
      this.opts.backupDirectory,
    );
    const held = await lockBoth(a, b, signal);
    let result: T;
    try {
      aborted(signal);
      result = await fn(a, b);
    } finally {
      await held.release();
    }
    aborted(signal);
    return result;
  }

  coverage(options?: { signal?: AbortSignal }): Promise<TombstoneCoverage> {
    return this.enter(options?.signal, async (a, b) => {
      const v = await reconcile(a, b, this.opts.originId);
      return {
        ledger_id: v.header.ledger_id,
        origin_id: v.header.origin_id,
        retained_from: v.header.retained_from,
        head: v.head,
      };
    });
  }

  verifyHead(input: {
    cursor: string;
    digest: string;
    signal?: AbortSignal;
  }): Promise<void> {
    decimal(input.cursor, "cursor");
    if (!DIGEST.test(input.digest)) fail("invalid", "digest");
    return this.enter(input.signal, async (a, b) => {
      const view = await reconcile(a, b, this.opts.originId);
      assertPinned(view, input);
    });
  }

  appendAndSync(
    intent: TombstoneIntent,
    options?: { signal?: AbortSignal },
  ): Promise<TombstoneReceipt> {
    const canon = canonicalIntent(intent);
    return this.enter(options?.signal, async (a, b) => {
      const v = await reconcile(a, b, this.opts.originId);
      if (intent.origin_id !== v.header.origin_id) fail("invalid", "origin");
      const prior = v.list.find((r) => r.intent.id === intent.id);
      if (prior) {
        if (prior.canon !== canon) fail("corruption", "intent id conflict");
        await durable(a);
        await durable(b);
        return {
          ledger_id: v.header.ledger_id,
          cursor: prior.cursor,
          digest: prior.digest,
        };
      }
      aborted(options?.signal);
      const cursor = (BigInt(v.head.cursor) + 1n).toString();
      const built = buildRecord(cursor, v.head.digest, canon);
      await ensureRecordsDir(a);
      await publish(a, path.join("records", `${cursor}.json`), built.raw);
      await ensureRecordsDir(b);
      await publish(b, path.join("records", `${cursor}.json`), built.raw);
      const tip = headBytes(v.header.ledger_id, cursor, built.digest);
      await publishHead(a, tip);
      await publishHead(b, tip);
      await durable(a);
      await durable(b);
      return { ledger_id: v.header.ledger_id, cursor, digest: built.digest };
    });
  }

  async *records(input: {
    after?: string;
    through: string;
    signal?: AbortSignal;
  }): AsyncIterable<TombstoneRecord> {
    aborted(input.signal);
    const throughN = decimal(input.through, "through");
    const afterN =
      input.after === undefined ? -1n : decimal(input.after, "after");
    if (afterN > throughN) fail("invalid", "after");
    const [a, b] = await assertPair(
      this.opts.directory,
      this.opts.backupDirectory,
    );
    const held = await lockBoth(a, b, input.signal);
    try {
      const v = await reconcile(a, b, this.opts.originId);
      const headN = BigInt(v.head.cursor);
      if (throughN > headN) fail("invalid", "unknown cursor");
      if (input.after !== undefined && afterN !== 0n && afterN > headN)
        fail("invalid", "unknown cursor");
      if (
        input.after !== undefined &&
        afterN !== 0n &&
        !v.list.some((r) => r.cursor === input.after)
      )
        fail("invalid", "unknown cursor");
      const pinned =
        throughN === 0n
          ? v.header.digest
          : v.list[Number(throughN) - 1]!.digest;
      if (throughN === headN && pinned !== v.head.digest)
        fail("corruption", "head");
      for (const r of v.list) {
        aborted(input.signal);
        const c = BigInt(r.cursor);
        if (c <= afterN) continue;
        if (c > throughN) break;
        yield {
          intent: r.intent,
          receipt: {
            ledger_id: v.header.ledger_id,
            cursor: r.cursor,
            digest: r.digest,
          },
        };
      }
    } finally {
      await held.release();
    }
  }
}

export async function enrollLocalTombstoneStore(input: {
  directory: string;
  backupDirectory: string;
  originId: string;
  retainedFrom: string;
}): Promise<TombstoneCoverage> {
  uuid(input.originId, "origin_id");
  iso(input.retainedFrom);
  if (
    !path.isAbsolute(input.directory) ||
    !path.isAbsolute(input.backupDirectory)
  )
    fail("invalid", "path");
  const [a, b] = await assertPair(input.directory, input.backupDirectory);
  const held = await lockBoth(a, b);
  try {
    const [sa, sb] = await Promise.all([listSide(a), listSide(b)]);
    if (
      sa.header ||
      sb.header ||
      sa.head ||
      sb.head ||
      sa.records.size ||
      sb.records.size
    )
      fail("coverage", "not a new ledger");
    const ledger = randomUUID();
    const raw = headerBytes(ledger, input.originId, input.retainedFrom);
    const digest = sha256hex(raw);
    const tip = headBytes(ledger, "0", digest);
    await publish(a, "header.json", raw);
    await publish(b, "header.json", raw);
    await publishHead(a, tip);
    await publishHead(b, tip);
    await ensureRecordsDir(a);
    await ensureRecordsDir(b);
    await durable(a);
    await durable(b);
    return {
      ledger_id: ledger,
      origin_id: input.originId,
      retained_from: input.retainedFrom,
      head: { cursor: "0", digest },
    };
  } finally {
    await held.release();
  }
}
