import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runPrivacyOperator } from "../../apps/api/src/cli/privacy-operations.js";
import { LocalTransferGateLedger } from "../../packages/adapters/src/portability/transfer/gate-ledger.js";

const execFileAsync = promisify(execFile);
const retainedFrom = "2026-10-01T00:00:00.000Z";

async function privatePair(name: string) {
  const root = await mkdtemp("/var/tmp/osc-transfer-enroll-cli-");
  await chmod(root, 0o700);
  const directory = path.join(root, `${name}-a`);
  const backupDirectory = path.join(root, `${name}-b`);
  await mkdir(directory, { mode: 0o700 });
  await mkdir(backupDirectory, { mode: 0o700 });
  return { root, directory, backupDirectory };
}

function enrollEnv(
  directory: string,
  backupDirectory: string,
  originId: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    OSC_OPERATOR_COMMAND: "enroll-transfer",
    OSC_ENROLL_JOURNAL_DIRECTORY: directory,
    OSC_ENROLL_JOURNAL_MIRROR: backupDirectory,
    OSC_ENROLL_ORIGIN_ID: originId,
    OSC_ENROLL_REQUIRED_FROM: retainedFrom,
    ...overrides,
  };
}

async function fileBytes(root: string) {
  const found = new Map<string, Buffer>();
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.set(full, await readFile(full));
    }
  }
  await walk(root);
  return found;
}

async function pinsOf(
  directory: string,
  backupDirectory: string,
  originId: string,
) {
  const coverage = await new LocalTransferGateLedger({
    directory,
    backupDirectory,
    originId,
  }).coverage();
  return {
    ok: true as const,
    operation: "enroll-transfer" as const,
    ledger_id: coverage.ledger_id,
    origin_id: coverage.origin_id,
    required_from: coverage.retained_from,
    cursor: coverage.head.cursor,
    digest: coverage.head.digest,
  };
}

describe("transfer enrollment cli", () => {
  it("returns the public pins from both independent mirrors", async () => {
    const originId = randomUUID();
    const pair = await privatePair("valid");
    const childOrigin = randomUUID();
    const child = await privatePair("cli");
    try {
      const result = await runPrivacyOperator(
        ["enroll-transfer"],
        enrollEnv(pair.directory, pair.backupDirectory, originId),
      );
      expect(result).toEqual(
        await pinsOf(pair.directory, pair.backupDirectory, originId),
      );
      const primary = await fileBytes(pair.directory);
      const mirror = await fileBytes(pair.backupDirectory);
      expect(primary.size).toBeGreaterThan(0);
      expect([...primary.keys()].sort()).toEqual(
        [...mirror.keys()]
          .map((item) => item.replace(pair.backupDirectory, pair.directory))
          .sort(),
      );
      for (const [file, bytes] of primary) {
        const mirrored = file.replace(pair.directory, pair.backupDirectory);
        expect(mirror.get(mirrored)?.equals(bytes)).toBe(true);
      }

      const executed = await execFileAsync(
        process.execPath,
        [
          "--import",
          "tsx",
          "apps/api/src/cli/privacy-operations.ts",
          "enroll-transfer",
        ],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            ...enrollEnv(child.directory, child.backupDirectory, childOrigin),
          },
        },
      );
      expect(executed.stderr).toBe("");
      const printed = JSON.parse(executed.stdout) as Record<string, unknown>;
      expect(Object.keys(printed).sort()).toEqual([
        "cursor",
        "digest",
        "ledger_id",
        "ok",
        "operation",
        "origin_id",
        "required_from",
      ]);
      expect(printed).toEqual(
        await pinsOf(child.directory, child.backupDirectory, childOrigin),
      );
      expect(executed.stdout).not.toContain(child.directory);
      expect(executed.stdout).not.toContain("OSC_");
    } finally {
      await rm(pair.root, { recursive: true, force: true });
      await rm(child.root, { recursive: true, force: true });
    }
  });

  it("refuses a second enroll and leaves the header bytes unchanged", async () => {
    const originId = randomUUID();
    const pair = await privatePair("dup");
    try {
      await runPrivacyOperator(
        ["enroll-transfer"],
        enrollEnv(pair.directory, pair.backupDirectory, originId),
      );
      const before = new Map([
        ...(await fileBytes(pair.directory)),
        ...(await fileBytes(pair.backupDirectory)),
      ]);
      expect(before.size).toBeGreaterThan(0);
      await expect(
        runPrivacyOperator(
          ["enroll-transfer"],
          enrollEnv(pair.directory, pair.backupDirectory, originId),
        ),
      ).rejects.toThrow();
      const after = new Map([
        ...(await fileBytes(pair.directory)),
        ...(await fileBytes(pair.backupDirectory)),
      ]);
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      for (const [file, bytes] of before)
        expect(after.get(file)?.equals(bytes)).toBe(true);
    } finally {
      await rm(pair.root, { recursive: true, force: true });
    }
  });

  it("refuses a missing operator pin or a customer flag before creating a header", async () => {
    const cases: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = [];
    const roots: string[] = [];
    try {
      const missingOperator = await privatePair("operator");
      roots.push(missingOperator.root);
      cases.push({
        argv: ["enroll-transfer"],
        env: enrollEnv(
          missingOperator.directory,
          missingOperator.backupDirectory,
          randomUUID(),
          { OSC_OPERATOR_COMMAND: undefined },
        ),
      });
      const missingPin = await privatePair("pin");
      roots.push(missingPin.root);
      cases.push({
        argv: ["enroll-transfer"],
        env: enrollEnv(
          missingPin.directory,
          missingPin.backupDirectory,
          randomUUID(),
          {
            OSC_ENROLL_REQUIRED_FROM: undefined,
          },
        ),
      });
      const flagged = await privatePair("flag");
      roots.push(flagged.root);
      cases.push({
        argv: ["enroll-transfer", "--trusted"],
        env: enrollEnv(
          flagged.directory,
          flagged.backupDirectory,
          randomUUID(),
        ),
      });
      for (const item of cases) {
        await expect(runPrivacyOperator(item.argv, item.env)).rejects.toThrow(
          "INVALID_ARGUMENT",
        );
      }
      for (const item of cases) {
        const directory = item.env.OSC_ENROLL_JOURNAL_DIRECTORY ?? "";
        const mirror = item.env.OSC_ENROLL_JOURNAL_MIRROR ?? "";
        expect(await readdir(directory)).toEqual([]);
        expect(await readdir(mirror)).toEqual([]);
      }
    } finally {
      await Promise.all(
        roots.map((root) => rm(root, { recursive: true, force: true })),
      );
    }
  });

  it("refuses a symlink, a non-private directory, and overlapping directories", async () => {
    const roots: string[] = [];
    try {
      const linked = await privatePair("link");
      roots.push(linked.root);
      await rm(linked.backupDirectory, { recursive: true });
      await symlink(linked.directory, linked.backupDirectory);
      await expect(
        runPrivacyOperator(
          ["enroll-transfer"],
          enrollEnv(linked.directory, linked.backupDirectory, randomUUID()),
        ),
      ).rejects.toThrow();

      const open = await privatePair("mode");
      roots.push(open.root);
      await chmod(open.directory, 0o755);
      await expect(
        runPrivacyOperator(
          ["enroll-transfer"],
          enrollEnv(open.directory, open.backupDirectory, randomUUID()),
        ),
      ).rejects.toThrow();

      const overlap = await privatePair("overlap");
      roots.push(overlap.root);
      await expect(
        runPrivacyOperator(
          ["enroll-transfer"],
          enrollEnv(overlap.directory, overlap.directory, randomUUID()),
        ),
      ).rejects.toThrow();
    } finally {
      await Promise.all(
        roots.map((root) => rm(root, { recursive: true, force: true })),
      );
    }
  });
});
