import { execFileSync } from "node:child_process";
import {
  readFile,
  writeFile,
  mkdir,
  realpath,
  readdir,
  lstat,
  copyFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
process.env.TMPDIR = "/var/tmp";
process.umask(0o077);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let output = resolve(root, "release/sbom.spdx.json");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--output" && args[i + 1]) output = resolve(args[++i]);
  else throw new Error("SBOM_ARGUMENTS");
}
const sha = (x) => createHash("sha256").update(x).digest("hex");
const git = (...a) =>
  execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD"),
  epoch =
    process.env.SOURCE_DATE_EPOCH ?? git("show", "-s", "--format=%ct", "HEAD");
if (!/^\d{1,12}$/.test(epoch)) throw new Error("SOURCE_DATE_EPOCH");
const lock = sha(await readFile(join(root, "pnpm-lock.yaml"))),
  modules = await realpath(join(root, "node_modules"));
const inventory = JSON.parse(
  execFileSync("pnpm", ["licenses", "list", "--json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }),
);
const pkgRoot = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const outputRoot = dirname(output);
await mkdir(outputRoot, { recursive: true, mode: 0o700 });
if ((await lstat(outputRoot)).isSymbolicLink())
  throw new Error("OUTPUT_SYMLINK");
const existing = await lstat(output).catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});
if (existing) throw new Error("SBOM_OUTPUT_EXISTS");
const notices = join(outputRoot, "third-party-notices");
await mkdir(notices, { recursive: true, mode: 0o700 });
const records = new Map();
let noticeCount = 0;
for (const group of Object.values(inventory))
  for (const item of group)
    for (const path of item.paths ?? []) {
      const directory = await realpath(resolve(root, path));
      if (directory !== modules && !directory.startsWith(modules + "/"))
        throw new Error("PACKAGE_PATH_ESCAPE");
      const bytes = await readFile(join(directory, "package.json")),
        pkg = JSON.parse(bytes);
      const key = pkg.name + "@" + pkg.version;
      if (records.has(key)) continue;
      const id = "SPDXRef-Package-" + sha(key).slice(0, 24),
        observed =
          typeof pkg.license === "string"
            ? pkg.license
            : typeof item.license === "string"
              ? item.license
              : "NOASSERTION";
      const declared =
        /^[\w.()+ -]+$/.test(observed) &&
        !["Unknown", "UNLICENSED"].includes(observed) &&
        !observed.startsWith("SEE ")
          ? observed
          : "NOASSERTION";
      records.set(key, {
        name: pkg.name,
        versionInfo: pkg.version,
        SPDXID: id,
        downloadLocation: "NOASSERTION",
        filesAnalyzed: false,
        licenseDeclared: declared,
        licenseConcluded: "NOASSERTION",
        copyrightText: "NOASSERTION",
        checksums: [{ algorithm: "SHA256", checksumValue: sha(bytes) }],
        comment: `Observed package license: ${observed}`,
      });
      let visited = 0;
      async function collect(dir, depth) {
        for (const entry of (await readdir(dir, { withFileTypes: true })).sort(
          (a, b) => a.name.localeCompare(b.name),
        )) {
          if (++visited > 5000) throw new Error("LICENSE_SCAN_LIMIT");
          if (entry.isSymbolicLink() || entry.name === "node_modules") continue;
          const file = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (depth < 3) await collect(file, depth + 1);
            continue;
          }
          if (
            !entry.isFile() ||
            !/^(LICENSE|LICENCE|COPYING|NOTICE)(?:[._-].*)?$/i.test(entry.name)
          )
            continue;
          if ((await lstat(file)).size > 1048576)
            throw new Error("LICENSE_FILE_LIMIT");
          const target = join(notices, id, relative(directory, file));
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await copyFile(file, target);
          noticeCount++;
        }
      }
      await collect(directory, 0);
    }
const packages = [...records.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([, v]) => v);
const document = {
  spdxVersion: "SPDX-2.3",
  dataLicense: "CC0-1.0",
  SPDXID: "SPDXRef-DOCUMENT",
  name: `${pkgRoot.name}-${pkgRoot.version}-npm-inventory`,
  documentNamespace: `https://opensitechat.top/sbom/${commit}/${lock}`,
  creationInfo: {
    creators: ["Tool: OpenSiteChat dependency inventory"],
    created: new Date(Number(epoch) * 1000).toISOString(),
  },
  packages,
  relationships: packages.map((p) => ({
    spdxElementId: "SPDXRef-DOCUMENT",
    relatedSpdxElement: p.SPDXID,
    relationshipType: "DESCRIBES",
  })),
  annotations: [
    {
      annotationDate: new Date(Number(epoch) * 1000).toISOString(),
      annotationType: "OTHER",
      annotator: "Tool: OpenSiteChat dependency inventory",
      comment: `pnpm-lock.yaml SHA256 ${lock}; installed runtime and build/test NPM packages only. Base OS/container components are outside this inventory. License conclusions are not asserted.`,
    },
  ],
};
await writeFile(output, JSON.stringify(document, null, 2) + "\n", {
  mode: 0o600,
  flag: "wx",
});
console.log(
  JSON.stringify({
    packages: packages.length,
    notices: noticeCount,
    unresolved: packages.filter((x) => x.licenseDeclared === "NOASSERTION")
      .length,
  }),
);
