import { afterEach, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sourceRoot = process.env.OSC_TASK14_SOURCE_ROOT ?? process.cwd();
const canary = "canary-secret-not-argv";
const image = `sha256:${"a".repeat(64)}`;
const requiredFrom = "2020-01-01T00:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function loadRuntime() {
  const runtime = await import(
    pathToFileURL(join(sourceRoot, "scripts/operations/runtime.ts")).href
  );
  const privacy = await import(
    pathToFileURL(join(sourceRoot, "scripts/operations/privacy-operations.ts"))
      .href
  );
  const operations = await import(
    pathToFileURL(join(sourceRoot, "scripts/operations.ts")).href
  );
  return {
    createInstallation:
      runtime.createInstallation as typeof import("../scripts/operations/runtime.ts").createInstallation,
    state:
      runtime.state as typeof import("../scripts/operations/runtime.ts").state,
    writeRetirementBinding:
      privacy.writeRetirementBinding as typeof import("../scripts/operations/privacy-operations.ts").writeRetirementBinding,
    resumeInstallation:
      operations.resumeInstallation as typeof import("../scripts/operations.ts").resumeInstallation,
  };
}

function cli(args: string[]) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      join(process.cwd(), "node_modules/tsx/dist/loader.mjs"),
      join(sourceRoot, "scripts/operations.ts"),
      ...args,
    ],
    {
      cwd: sourceRoot,
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, TMPDIR: "/var/tmp", OSC_TASK14_CANARY: canary },
    },
  );
}

function cliCode(args: string[]) {
  const result = cli(args);
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  expect(text).not.toContain(canary);
  expect(result.status).toBe(1);
  const line =
    (result.stderr ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
  return JSON.parse(line) as { ok: false; operation: string; code: string };
}

async function fixture(withPlan = true) {
  expect(tmpdir()).not.toBe("/tmp");
  const root = await mkdtemp("/var/tmp/osc-task14-resume-");
  roots.push(root);
  const target = join(root, "target");
  const source = join(root, "source");
  const journal = join(root, "journal");
  const mirror = join(root, "mirror");
  await mkdir(journal, { mode: 0o700 });
  await mkdir(mirror, { mode: 0o700 });
  const { createInstallation, state, writeRetirementBinding } =
    await loadRuntime();
  const createdTarget = await createInstallation(target, {
    image,
    publicUrl: "https://target.example.test",
    project: "osc-target-task",
    appOwned: false,
  });
  const createdSource = await createInstallation(source, {
    image,
    publicUrl: "https://source.example.test",
    project: "osc-source-task",
    appOwned: false,
  });
  const stamp = new Date().toISOString();
  await state(
    target,
    {
      schema_version: 1,
      installation_id: createdTarget.installation_id,
      operation_id: randomUUID(),
      kind: "restore",
      stage: "verifying",
      started_at: stamp,
      updated_at: stamp,
    },
    false,
  );
  const originId = randomUUID();
  const ledgerId = randomUUID();
  const pins = {
    hostJournal: journal,
    hostMirror: mirror,
    originId,
    ledgerId,
    requiredFrom,
  };
  const planPath = join(target, "operations", "privacy-restore.json");
  if (withPlan) {
    await writeFile(
      planPath,
      JSON.stringify({ schema_version: 1, source_directory: source, ...pins }),
      { mode: 0o600 },
    );
    await writeRetirementBinding(
      join(target, "operations", "retirement.json"),
      [source],
      {
        sourceInstallationId: createdSource.installation_id,
        sourceWorkspaceId: randomUUID(),
        targetWorkspaceId: randomUUID(),
        archiveHash: "ab".repeat(32),
        pins,
        head: { cursor: "1", digest: "cd".repeat(32) },
      },
    );
  }
  const statePath = join(target, "operations", "state.json");
  return {
    root,
    target,
    source,
    journal,
    mirror,
    pins,
    planPath,
    statePath,
    planBefore: withPlan ? await readFile(planPath) : undefined,
    stateBefore: await readFile(statePath),
    createdSource,
  };
}

function sentinelRuntime(
  directory: string,
  installation: {
    installation_id: string;
    project: string;
    image: string;
    public_url: string;
    storage: "local";
    schema_version: 1;
    created_at: string;
  },
  calls: string[],
) {
  return {
    directory,
    installation,
    async assertOwned() {
      calls.push("source:assertOwned");
      const error = new Error("bounded-source-owned");
      (error as { code?: string }).code = "SENTINEL_OWNED";
      throw error;
    },
    async runningServices() {
      calls.push("source:runningServices");
      return [];
    },
    async stopWriters() {
      calls.push("source:stopWriters");
    },
    async startServices() {
      calls.push("source:startServices");
    },
  };
}

function targetRuntime(calls: string[]) {
  return {
    async assertOwned() {
      calls.push("target:assertOwned");
    },
    async runningServices() {
      calls.push("target:runningServices");
      return [];
    },
    async stopWriters() {
      calls.push("target:stopWriters");
    },
    async startServices() {
      calls.push("target:startServices");
    },
    async migrate() {
      calls.push("target:migrate");
    },
    async verifyHealth() {
      calls.push("target:verifyHealth");
    },
    async database() {
      calls.push("target:database");
      throw Object.assign(new Error("bounded-target-database"), {
        code: "SENTINEL_DATABASE",
      });
    },
  };
}

test("complete install privacy flags reach image validation", async () => {
  const root = await mkdtemp("/var/tmp/osc-task14-install-");
  roots.push(root);
  const journal = join(root, "journal");
  const mirror = join(root, "mirror");
  await mkdir(journal, { mode: 0o700 });
  await mkdir(mirror, { mode: 0o700 });
  const target = join(root, "missing-target");
  const body = cliCode([
    "install",
    "--directory",
    target,
    "--image",
    "not-a-digest",
    "--public-url",
    "https://install.example.test",
    "--privacy-journal",
    journal,
    "--privacy-journal-mirror",
    mirror,
    "--privacy-required-from",
    requiredFrom,
  ]);
  expect(body).toEqual({
    ok: false,
    operation: "install",
    code: "INVALID_IMAGE",
  });
  await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
});

test("partial install privacy flags stay invalid arguments", async () => {
  const root = await mkdtemp("/var/tmp/osc-task14-install-");
  roots.push(root);
  const journal = join(root, "journal");
  await mkdir(journal, { mode: 0o700 });
  const target = join(root, "missing-target");
  expect(
    cliCode([
      "install",
      "--directory",
      target,
      "--image",
      "not-a-digest",
      "--public-url",
      "https://install.example.test",
      "--privacy-journal",
      journal,
    ]).code,
  ).toBe("INVALID_ARGUMENT");
  expect(
    cliCode([
      "install",
      "--directory",
      target,
      "--image",
      image,
      "--public-url",
      "https://install.example.test",
      "--privacy-origin-id",
      randomUUID(),
    ]).code,
  ).toBe("INVALID_ARGUMENT");
});

test("resume CLI accepts the three path flags together or not at all", async () => {
  const root = await mkdtemp("/var/tmp/osc-task14-resume-cli-");
  roots.push(root);
  const journal = join(root, "journal");
  const mirror = join(root, "mirror");
  const source = join(root, "source");
  await mkdir(journal, { mode: 0o700 });
  await mkdir(mirror, { mode: 0o700 });
  await mkdir(source, { mode: 0o700 });
  const missing = join(root, "missing-installation");
  const accepted = cliCode([
    "resume",
    "--installation",
    missing,
    "--source-installation",
    source,
    "--privacy-journal",
    journal,
    "--privacy-journal-mirror",
    mirror,
  ]);
  expect(accepted.operation).toBe("resume");
  expect(accepted.code).toBe("UNRECOGNIZED_INSTALLATION");
  expect(
    cliCode([
      "resume",
      "--installation",
      missing,
      "--source-installation",
      source,
      "--privacy-journal",
      journal,
    ]).code,
  ).toBe("INVALID_ARGUMENT");
  expect(
    cliCode([
      "resume",
      "--installation",
      missing,
      "--privacy-origin-id",
      randomUUID(),
      "--privacy-ledger-id",
      randomUUID(),
    ]).code,
  ).toBe("INVALID_ARGUMENT");
  const linked = join(root, "linked-journal");
  await symlink(journal, linked);
  expect(
    cliCode([
      "resume",
      "--installation",
      missing,
      "--source-installation",
      source,
      "--privacy-journal",
      linked,
      "--privacy-journal-mirror",
      mirror,
    ]).code,
  ).toBe("INVALID_ARGUMENT");
});

test("mismatched resume paths fail before runtime and leave the plan unchanged", async () => {
  const box = await fixture();
  const calls: string[] = [];
  const { resumeInstallation } = await loadRuntime();
  const other = join(box.root, "other-journal");
  await mkdir(other, { mode: 0o700 });
  await expect(
    resumeInstallation(box.target, {
      runtime: targetRuntime(calls),
      sourceRuntime: sentinelRuntime(box.source, box.createdSource, calls),
      ...{
        resumePaths: {
          sourceDirectory: box.source,
          hostJournal: other,
          hostMirror: box.mirror,
        },
      },
    }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(calls).toEqual([]);
  expect(await readFile(box.planPath)).toEqual(box.planBefore);
  expect(await readFile(box.statePath)).toEqual(box.stateBefore);
});

test("flags with no saved plan are rejected before runtime", async () => {
  const box = await fixture(false);
  const calls: string[] = [];
  const { resumeInstallation } = await loadRuntime();
  await expect(
    resumeInstallation(box.target, {
      runtime: targetRuntime(calls),
      sourceRuntime: sentinelRuntime(box.source, box.createdSource, calls),
      ...{
        resumePaths: {
          sourceDirectory: box.source,
          hostJournal: box.journal,
          hostMirror: box.mirror,
        },
      },
    }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(calls).toEqual([]);
  await expect(readFile(box.planPath)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(box.statePath)).toEqual(box.stateBefore);
});

test("exact resume paths pass the path check and stop at the database sentinel", async () => {
  const box = await fixture();
  const calls: string[] = [];
  const { resumeInstallation } = await loadRuntime();
  await expect(
    resumeInstallation(box.target, {
      runtime: targetRuntime(calls),
      sourceRuntime: sentinelRuntime(box.source, box.createdSource, calls),
      ...{
        resumePaths: {
          sourceDirectory: box.source,
          hostJournal: box.journal,
          hostMirror: box.mirror,
        },
      },
    }),
  ).rejects.toMatchObject({ code: "SENTINEL_DATABASE" });
  expect(calls).toEqual(["target:database"]);

  expect(await readFile(box.planPath)).toEqual(box.planBefore);
  expect(await readFile(box.statePath)).toEqual(box.stateBefore);
});

test("resume without path flags keeps the legacy database sentinel", async () => {
  const box = await fixture();
  const calls: string[] = [];
  const { resumeInstallation } = await loadRuntime();
  await expect(
    resumeInstallation(box.target, {
      runtime: targetRuntime(calls),
      sourceRuntime: sentinelRuntime(box.source, box.createdSource, calls),
    }),
  ).rejects.toMatchObject({ code: "SENTINEL_DATABASE" });
  expect(calls).toEqual(["target:database"]);
  expect(await readFile(box.planPath)).toEqual(box.planBefore);
  expect(await readFile(box.statePath)).toEqual(box.stateBefore);
});

test("symlink resume paths are not treated as the saved plan", async () => {
  const box = await fixture();
  const calls: string[] = [];
  const linked = join(box.root, "linked-journal");
  await symlink(box.journal, linked);
  const { resumeInstallation } = await loadRuntime();
  await expect(
    resumeInstallation(box.target, {
      runtime: targetRuntime(calls),
      sourceRuntime: sentinelRuntime(box.source, box.createdSource, calls),
      ...{
        resumePaths: {
          sourceDirectory: box.source,
          hostJournal: linked,
          hostMirror: box.mirror,
        },
      },
    }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(calls).toEqual([]);
  expect(await readFile(box.planPath)).toEqual(box.planBefore);
});
