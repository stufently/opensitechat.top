import { execFileSync, spawn } from "node:child_process";
import {
  readFile,
  writeFile,
  mkdir,
  lstat,
  readdir,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { createHash } from "node:crypto";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
process.env.TMPDIR = "/var/tmp";
process.umask(0o077);
const root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  args = process.argv.slice(2);
let output = join(root, "release"),
  allowDirty = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--output" && args[i + 1]) output = resolve(args[++i]);
  else if (args[i] === "--allow-dirty") allowDirty = true;
  else throw new Error("RELEASE_ARGUMENTS");
}
const git = (...a) =>
  execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD"),
  epoch =
    process.env.SOURCE_DATE_EPOCH ?? git("show", "-s", "--format=%ct", "HEAD");
if (!/^\d{1,12}$/.test(epoch)) throw new Error("SOURCE_DATE_EPOCH");
const dirty = !!git("status", "--porcelain");
if (dirty && !allowDirty) throw new Error("RELEASE_SOURCE_DIRTY");
await mkdir(output, { recursive: true, mode: 0o700 });
if ((await lstat(output)).isSymbolicLink()) throw new Error("OUTPUT_SYMLINK");
for (const f of ["dist/api.mjs", "dist/worker.mjs"])
  if (!(await lstat(join(root, f))).isFile()) throw new Error("BUILD_REQUIRED");
if (!(await lstat(join(output, "sbom.spdx.json"))).isFile())
  throw new Error("SBOM_REQUIRED");
const version = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
).version;
if (!/^[\w.+-]+$/.test(version)) throw new Error("RELEASE_VERSION");
const filename = `opensitechat-${version}-${commit.slice(0, 12)}.tar.gz`,
  archive = join(output, filename);
for (const name of [filename, "release-manifest.json", "SHA256SUMS"]) {
  const existing = await lstat(join(output, name)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) throw new Error("RELEASE_OUTPUT_EXISTS");
}
const sha = (x) => createHash("sha256").update(x).digest("hex"),
  files = {},
  stage = await mkdtemp("/var/tmp/osc-release-");
async function copy(source, name) {
  if (name.startsWith("/") || name.split("/").includes(".."))
    throw new Error("RELEASE_PATH");
  const stat = await lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("RELEASE_FILE_TYPE");
  const data = await readFile(source);
  const destination = join(stage, name);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, data, { mode: 0o600 });
  files[name] = sha(data);
}
async function tree(directory, prefix) {
  const stat = await lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error("RELEASE_DIRECTORY_TYPE");
  for (const e of (await readdir(directory, { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    if (e.isSymbolicLink()) throw new Error("RELEASE_SYMLINK");
    const p = join(directory, e.name),
      n = prefix + "/" + e.name;
    if (e.isDirectory()) await tree(p, n);
    else if (e.isFile()) await copy(p, n);
  }
}
try {
  const roots = new Set([
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "biome.json",
    "Dockerfile",
    "README.md",
    "LICENSE",
    "NOTICE",
    ".dockerignore",
  ]);
  const candidates = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "-z"],
    { cwd: root },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  for (const name of [...new Set(candidates)].sort()) {
    if (
      !(roots.has(name) || /^(apps|packages|deploy|scripts|docs)\//.test(name))
    )
      continue;
    if (
      /(^|\/)(?:node_modules|\.data|\.git|profiles|release|private|tmp)(\/|$)/.test(
        name,
      ) ||
      /\.(log|tar\.gz|pem|key)$/.test(name)
    )
      continue;
    if (
      /(^|\/)\.env(?:\.|$)/.test(name) &&
      name !== "deploy/compose/.env.example"
    )
      continue;
    await copy(join(root, name), name);
  }
  await tree(join(root, "dist"), "dist");
  await copy(join(output, "sbom.spdx.json"), "metadata/sbom.spdx.json");
  await tree(
    join(output, "third-party-notices"),
    "metadata/third-party-notices",
  );
  const tar = spawn(
    "tar",
    [
      "--sort=name",
      `--mtime=@${epoch}`,
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mode=u=rwX,go=rX",
      "-C",
      stage,
      "-cf",
      "-",
      ".",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  tar.stderr.on("data", (b) => {
    if (stderr.length < 4096) stderr += b;
  });
  const completed = new Promise((resolve, reject) => {
    tar.once("error", reject);
    tar.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error("ARCHIVE_TAR_FAILED")),
    );
  });
  try {
    await Promise.all([
      completed,
      pipeline(
        tar.stdout,
        createGzip(),
        createWriteStream(archive, { mode: 0o600, flags: "wx" }),
      ),
    ]);
  } catch (e) {
    tar.kill("SIGTERM");
    await completed.catch(() => {});
    throw e;
  }
  const manifest = {
    version,
    commit,
    dirty,
    source_date_epoch: Number(epoch),
    archive: {
      filename,
      bytes: (await lstat(archive)).size,
      sha256: sha(await readFile(archive)),
    },
    files,
  };
  await writeFile(
    join(output, "release-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  const sums = [];
  for (const name of [filename, "sbom.spdx.json", "release-manifest.json"])
    sums.push(`${sha(await readFile(join(output, name)))}  ${name}`);
  await writeFile(join(output, "SHA256SUMS"), sums.join("\n") + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    JSON.stringify({
      archive: filename,
      bytes: manifest.archive.bytes,
      files: Object.keys(files).length,
      dirty,
    }),
  );
} finally {
  await rm(stage, { recursive: true, force: true });
}
