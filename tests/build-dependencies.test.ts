import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import preact from "@preact/preset-vite";
import { build } from "vite";
import { expect, test } from "vitest";

test("the lockfile only resolves domutils releases without known advisories", async () => {
  const lock = await readFile(resolve("pnpm-lock.yaml"), "utf8");
  const versions = [...lock.matchAll(/^ {2}domutils@(\d+)\.(\d+)\./gm)];
  expect(versions.length).toBeGreaterThan(0);
  for (const [, major, minor] of versions) {
    // First patched release: 4.1.0.
    expect(Number(major) * 1000 + Number(minor)).toBeGreaterThanOrEqual(4001);
  }
});

// The preset's prerenderer is the only consumer of the overridden HTML parser,
// and the widget build does not reach it.
test("the Preact preset still prerenders with the overridden HTML parser", async () => {
  const root = await mkdtemp("/var/tmp/osc-prerender-");
  try {
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "index.html"),
      '<!doctype html><html><head><title>Old</title></head><body><!-- kept --><main class="shell"><div id="app"></div></main><script prerender type="module" src="/src/main.js"></script></body></html>',
    );
    await writeFile(
      join(root, "src/main.js"),
      `export async function prerender({ url }) {
        return {
          html: "<p>Page " + url + "</p>",
          links: new Set(["/about"]),
          head: {
            lang: "ru",
            title: "A & B",
            elements: new Set([
              { type: "meta", props: { name: "description", content: "Demo" } },
            ]),
          },
        };
      }`,
    );
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        preact({
          prerender: { enabled: true, renderTarget: ".shell > #app" },
        }),
      ],
    });
    for (const [file, url] of [
      ["index.html", "/"],
      ["about/index.html", "/about"],
    ] as const) {
      const html = await readFile(join(root, "dist", file), "utf8");
      expect(html).toContain('<html lang="ru">');
      expect(html).toContain("<title>A &amp; B</title>");
      expect(html).toContain('<meta name="description" content="Demo">');
      expect(html).toContain("<!-- kept -->");
      expect(html).toContain(`<div id="app"><p>Page ${url}</p></div>`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
