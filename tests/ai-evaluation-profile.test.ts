import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { expect, test } from "vitest";
import { isPersonalProfile } from "./ai/profile.js";

test.each([".codex", ".grok"])(
  "symlinked personal %s root is rejected while an independent application profile is accepted",
  async (name) => {
    const root = await mkdtemp("/var/tmp/osc-eval-profile-test-");
    try {
      await mkdir(`${root}/home`, { mode: 0o700 });
      await mkdir(`${root}/personal`, { mode: 0o700 });
      await mkdir(`${root}/app`, { mode: 0o700 });
      await writeFile(`${root}/personal/auth.json`, "{}", { mode: 0o600 });
      await writeFile(`${root}/app/auth.json`, "{}", { mode: 0o600 });
      await symlink(`${root}/personal`, `${root}/home/${name}`);
      expect(
        await isPersonalProfile(`${root}/personal/auth.json`, `${root}/home`),
      ).toBe(true);
      expect(
        await isPersonalProfile(`${root}/app/auth.json`, `${root}/home`),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
