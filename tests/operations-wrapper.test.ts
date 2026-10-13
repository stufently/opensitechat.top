import { afterEach, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const sourceRoot = process.env.OSC_TASK14_SOURCE_ROOT ?? process.cwd();
const image = `ops@sha256:${"ab".repeat(32)}`;
const canary = "canary-secret-not-argv";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function ownDir(parent: string, name: string) {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function fixture() {
  expect(tmpdir()).not.toBe("/tmp");
  const root = mkdtempSync("/var/tmp/osc-task14-wrap-");
  chmodSync(root, 0o700);
  roots.push(root);
  const bin = ownDir(root, "bin");
  const capture = join(root, "docker-argv.json");
  const docker = join(bin, "docker");
  writeFileSync(
    docker,
    `#!/usr/bin/env node
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
const out = ${JSON.stringify(capture)};
const next = [];
try { next.push(...JSON.parse(readFileSync(out, "utf8"))); } catch {}
next.push(process.argv.slice(2));
writeFileSync(out, JSON.stringify(next), { mode: 0o600 });
chmodSync(out, 0o600);
`,
    { mode: 0o700 },
  );
  chmodSync(docker, 0o700);
  const helper = join(root, "host-helper.mjs");
  writeFileSync(
    helper,
    `#!/usr/bin/env node
import { chmodSync, writeFileSync } from "node:fs";
const out = ${JSON.stringify(capture)};
writeFileSync(out, JSON.stringify([process.argv.slice(2)]), { mode: 0o600 });
chmodSync(out, 0o600);
`,
    { mode: 0o700 },
  );
  chmodSync(helper, 0o700);
  return { root, bin, capture, helper };
}

function invoke(
  script: string,
  args: string[],
  box: ReturnType<typeof fixture>,
  helper = false,
) {
  return spawnSync("bash", [join(sourceRoot, "scripts", script), ...args], {
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      PATH: `${box.bin}:${process.env.PATH ?? ""}`,
      TMPDIR: "/var/tmp",
      OSC_TASK14_CANARY: canary,
      ...(helper
        ? { OSC_OPERATIONS_HOST_HELPER: box.helper }
        : { OSC_OPERATIONS_IMAGE: image }),
    },
  });
}

function argvOf(capture: string) {
  expect(existsSync(capture), "docker argv capture").toBe(true);
  expect(lstatSync(capture).mode & 0o777).toBe(0o600);
  const text = readFileSync(capture, "utf8");
  expect(text).not.toContain(canary);
  expect(text).not.toContain("OSC_OPERATIONS_IMAGE");
  const parsed = JSON.parse(text) as string[][];
  expect(Array.isArray(parsed[0])).toBe(true);
  return parsed;
}

function bindMounts(argv: string[]) {
  const found: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--mount") continue;
    const spec = argv[i + 1] ?? "";
    const src = /(?:^|,)src=([^,]+)/.exec(spec)?.[1];
    const dst = /(?:^|,)dst=([^,]+)/.exec(spec)?.[1];
    found.push(`${src}=>${dst}`);
  }
  return found;
}

function expectTrustedDocker(argv: string[], command: string) {
  expect(argv).toContain("--label");
  expect(argv).toContain("io.opensitechat.operation-helper=true");
  expect(argv).toContain("--user");
  expect(argv).toContain("0");
  expect(argv).toContain("--network");
  expect(argv).toContain("host");
  expect(argv).toContain(image);
  expect(argv.slice(argv.indexOf("node"))).toEqual([
    "node",
    "/app/dist/operations.mjs",
    command,
    ...argv.slice(argv.indexOf(command) + 1),
  ]);
  expect(bindMounts(argv)).toContain(
    "/var/run/docker.sock=>/var/run/docker.sock",
  );
}

function refuse(script: string, args: string[]) {
  const box = fixture();
  const result = invoke(script, args, box);
  expect(result.status).not.toBe(0);
  expect(result.stdout ?? "").not.toContain(canary);
  expect(result.stderr ?? "").not.toContain(canary);
  expect(result.stderr ?? "").toContain("INVALID_ARGUMENT");
  expect(existsSync(box.capture)).toBe(false);
}

test("install mounts the directory parent and the journal directories themselves", () => {
  const box = fixture();
  const dirParent = ownDir(box.root, "dir-parent");
  const directory = join(dirParent, "site");
  const journalHome = ownDir(box.root, "journals");
  const journal = ownDir(journalHome, "journal");
  const mirror = ownDir(journalHome, "mirror");
  const result = invoke(
    "install.sh",
    [
      "--directory",
      directory,
      "--image",
      image,
      "--public-url",
      "https://install.example.test",
      "--privacy-journal",
      journal,
      "--privacy-journal-mirror",
      mirror,
      "--privacy-origin-id",
      randomUUID(),
      "--privacy-required-from",
      "2020-01-01T00:00:00.000Z",
    ],
    box,
  );
  expect(result.status).toBe(0);
  expect(result.stdout ?? "").not.toContain(canary);
  expect(result.stderr ?? "").not.toContain(canary);
  const runs = argvOf(box.capture).filter((args) => args[0] === "run");
  expect(runs).toHaveLength(1);
  const argv = runs[0] ?? [];
  expectTrustedDocker(argv, "install");
  const binds = bindMounts(argv).filter(
    (item) => !item.startsWith("/var/run/docker.sock"),
  );
  expect(binds).toEqual([
    `${dirParent}=>${dirParent}`,
    `${journal}=>${journal}`,
    `${mirror}=>${mirror}`,
  ]);
  expect(binds).not.toContain(`${box.root}=>${box.root}`);
  expect(binds).not.toContain(`${journalHome}=>${journalHome}`);
  expect(binds).not.toContain(`${directory}=>${directory}`);
});

test("restore mounts source and journals exactly and dedups the shared archive parent", () => {
  const box = fixture();
  const artifacts = ownDir(box.root, "artifacts");
  const source = ownDir(box.root, "live-source");
  const journalHome = ownDir(box.root, "journals");
  const journal = ownDir(journalHome, "journal");
  const mirror = ownDir(journalHome, "mirror");
  const result = invoke(
    "restore.sh",
    [
      "--archive",
      join(artifacts, "backup.tar"),
      "--directory",
      join(artifacts, "restored"),
      "--image",
      image,
      "--public-url",
      "https://restore.example.test",
      "--source-installation",
      source,
      "--privacy-journal",
      journal,
      "--privacy-journal-mirror",
      mirror,
      "--privacy-origin-id",
      randomUUID(),
      "--privacy-ledger-id",
      randomUUID(),
      "--privacy-required-from",
      "2020-01-01T00:00:00.000Z",
    ],
    box,
  );
  expect(result.status).toBe(0);
  const argv = argvOf(box.capture).filter((args) => args[0] === "run")[0] ?? [];
  expectTrustedDocker(argv, "restore");
  const binds = bindMounts(argv).filter(
    (item) => !item.startsWith("/var/run/docker.sock"),
  );
  expect(binds).toEqual([
    `${artifacts}=>${artifacts}`,
    `${source}=>${source}`,
    `${journal}=>${journal}`,
    `${mirror}=>${mirror}`,
  ]);
  expect(
    binds.filter((item) => item === `${artifacts}=>${artifacts}`),
  ).toHaveLength(1);
  expect(binds).not.toContain(`${dirname(source)}=>${dirname(source)}`);
  expect(binds).not.toContain(`${journalHome}=>${journalHome}`);
});

test("resume.sh mounts installation, source, and both journals", () => {
  const script = join(sourceRoot, "scripts", "resume.sh");
  expect(existsSync(script)).toBe(true);
  const box = fixture();
  const installation = ownDir(box.root, "installation");
  const source = ownDir(box.root, "live-source");
  const journalHome = ownDir(box.root, "journals");
  const journal = ownDir(journalHome, "journal");
  const mirror = ownDir(journalHome, "mirror");
  const args = [
    "--installation",
    installation,
    "--source-installation",
    source,
    "--privacy-journal",
    journal,
    "--privacy-journal-mirror",
    mirror,
  ];
  const result = invoke("resume.sh", args, box);
  expect(result.status).toBe(0);
  expect(result.stdout ?? "").not.toContain(canary);
  const argv = argvOf(box.capture).filter((item) => item[0] === "run")[0] ?? [];
  expectTrustedDocker(argv, "resume");
  const binds = bindMounts(argv).filter(
    (item) => !item.startsWith("/var/run/docker.sock"),
  );
  expect(binds).toEqual([
    `${installation}=>${installation}`,
    `${source}=>${source}`,
    `${journal}=>${journal}`,
    `${mirror}=>${mirror}`,
  ]);
  expect(binds).not.toContain(
    `${dirname(installation)}=>${dirname(installation)}`,
  );
  expect(binds).not.toContain(`${journalHome}=>${journalHome}`);
});

test("backup and upgrade keep parent mounts, socket, label, and image", () => {
  const box = fixture();
  const installation = ownDir(box.root, "installation");
  const outputParent = ownDir(box.root, "out");
  const backup = invoke(
    "backup.sh",
    [
      "--installation",
      installation,
      "--output",
      join(outputParent, "backup.tar"),
    ],
    box,
  );
  expect(backup.status).toBe(0);
  const backupArgv =
    argvOf(box.capture).filter((args) => args[0] === "run")[0] ?? [];
  expectTrustedDocker(backupArgv, "backup");
  expect(
    bindMounts(backupArgv).filter(
      (item) => !item.startsWith("/var/run/docker.sock"),
    ),
  ).toEqual([
    `${installation}=>${installation}`,
    `${outputParent}=>${outputParent}`,
  ]);
  rmSync(box.capture, { force: true });
  const upgrade = invoke(
    "upgrade.sh",
    [
      "--installation",
      installation,
      "--image",
      image,
      "--backup-output",
      join(outputParent, "upgrade.tar"),
    ],
    box,
  );
  expect(upgrade.status).toBe(0);
  const upgradeArgv =
    argvOf(box.capture).filter((args) => args[0] === "run")[0] ?? [];
  expectTrustedDocker(upgradeArgv, "upgrade");
  expect(
    bindMounts(upgradeArgv).filter(
      (item) => !item.startsWith("/var/run/docker.sock"),
    ),
  ).toEqual([
    `${installation}=>${installation}`,
    `${outputParent}=>${outputParent}`,
  ]);
});

test("directory and archive flags still mount the existing parent", () => {
  const box = fixture();
  const dirParent = ownDir(box.root, "dir-parent");
  const result = invoke(
    "install.sh",
    [
      "--directory",
      join(dirParent, "site"),
      "--image",
      image,
      "--public-url",
      "https://install.example.test",
    ],
    box,
  );
  expect(result.status).toBe(0);
  const binds = bindMounts(
    argvOf(box.capture).filter((args) => args[0] === "run")[0] ?? [],
  ).filter((item) => !item.startsWith("/var/run/docker.sock"));
  expect(binds).toEqual([`${dirParent}=>${dirParent}`]);
});

test("host helper bypass keeps the command argv and does not need an image", () => {
  const box = fixture();
  const args = ["--directory", "/var/tmp/not-validated", "--image", "not-used"];
  const result = invoke("install.sh", args, box, true);
  expect(result.status).toBe(0);
  expect(result.stdout ?? "").not.toContain(canary);
  expect(result.stderr ?? "").not.toContain(canary);
  expect(argvOf(box.capture)[0]).toEqual(["install", ...args]);
  rmSync(box.capture, { force: true });
  const restoreArgs = ["--archive", "a", "--directory", "b"];
  const restore = invoke("restore.sh", restoreArgs, box, true);
  expect(restore.status).toBe(0);
  expect(argvOf(box.capture)[0]).toEqual(["restore", ...restoreArgs]);
});

test("wrappers reject missing, symlink, root, comma, newline, and relative paths before docker", () => {
  const box = fixture();
  const real = ownDir(box.root, "real");
  const child = ownDir(real, "child");
  const linked = join(box.root, "linked");
  symlinkSync(real, linked);
  const ancestor = join(box.root, "ancestor-link");
  symlinkSync(real, ancestor);
  const viaAncestor = join(ancestor, "child");
  refuse("backup.sh", [
    "--installation",
    join(box.root, "missing"),
    "--output",
    join(real, "out.tar"),
  ]);
  refuse("backup.sh", [
    "--installation",
    linked,
    "--output",
    join(real, "out.tar"),
  ]);
  refuse("backup.sh", [
    "--installation",
    viaAncestor,
    "--output",
    join(real, "out.tar"),
  ]);
  refuse("backup.sh", [
    "--installation",
    "/",
    "--output",
    join(real, "out.tar"),
  ]);
  refuse("backup.sh", [
    "--installation",
    "/var/tmp/osc-task14/../../..",
    "--output",
    join(real, "out.tar"),
  ]);
  refuse("backup.sh", [
    "--installation",
    child,
    "--output",
    join(box.root, "has,comma", "out.tar"),
  ]);
  refuse("backup.sh", [
    "--installation",
    child,
    "--output",
    `${real}/bad\nname.tar`,
  ]);
  refuse("backup.sh", [
    "--installation",
    "relative/install",
    "--output",
    join(real, "out.tar"),
  ]);
  refuse("install.sh", [
    "--directory",
    join(real, "site"),
    "--image",
    image,
    "--public-url",
    "https://install.example.test",
    "--privacy-journal",
    join(box.root, "missing-journal"),
    "--privacy-journal-mirror",
    join(real, "mirror"),
  ]);
  refuse("install.sh", [
    "--directory",
    join(real, "site"),
    "--image",
    image,
    "--public-url",
    "https://install.example.test",
    "--privacy-journal",
    linked,
    "--privacy-journal-mirror",
    child,
  ]);
  refuse("install.sh", [
    "--directory",
    join(real, "site"),
    "--image",
    image,
    "--public-url",
    "https://install.example.test",
    "--privacy-journal",
    viaAncestor,
    "--privacy-journal-mirror",
    child,
  ]);
  refuse("restore.sh", [
    "--archive",
    join(real, "backup.tar"),
    "--directory",
    join(real, "restored"),
    "--source-installation",
    "/var/tmp/osc-task14/../../..",
    "--privacy-journal",
    child,
    "--privacy-journal-mirror",
    join(real, "elsewhere"),
  ]);
  expect(existsSync(box.capture)).toBe(false);
});
