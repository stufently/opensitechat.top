import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";

export async function isPersonalProfile(authFile: string, home = homedir()) {
  const directory = dirname(await realpath(authFile));
  for (const name of [".codex", ".grok"]) {
    const lexicalRoot = resolve(home, name);
    let root: string;
    try {
      root = await realpath(lexicalRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      root = lexicalRoot;
    }
    if (directory === root || directory.startsWith(`${root}/`)) return true;
  }
  return false;
}
