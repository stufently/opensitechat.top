import { CliAIProvider } from "./cli.js";
import type { AIProvider } from "../../../domain/src/ports/ai-provider.js";
import type { AppConfig } from "../../../contracts/src/config.js";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
export function createCLIProviders(config: AppConfig): Map<string, AIProvider> {
  const profiles = new Map<string, AIProvider>();
  if (config.mode === "saas") {
    const owners = new Map<string, string>();
    for (const profile of config.saasCLIProfiles ?? []) {
      const workspaceId = profile.workspaceId.toLowerCase();
      let directory = resolve(dirname(profile.authFile)),
        inode: string | undefined;
      try {
        directory = realpathSync(directory);
        const file = lstatSync(profile.authFile);
        if (!file.isFile() || file.isSymbolicLink() || file.mode & 0o077)
          throw new Error();
        inode = `${file.dev}:${file.ino}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("INVALID_CLI_PROFILE_CONFIGURATION");
      }
      for (const key of [directory, ...(inode ? [inode] : [])]) {
        if (owners.has(key) && owners.get(key) !== workspaceId)
          throw new Error("INVALID_CLI_PROFILE_CONFIGURATION");
        owners.set(key, workspaceId);
      }
      const key = `${workspaceId}:${profile.kind}`;
      if (profiles.has(key))
        throw new Error("INVALID_CLI_PROFILE_CONFIGURATION");
      profiles.set(
        key,
        new CliAIProvider({
          ...profile,
          concurrency: 1,
          tempRoot: "/var/tmp",
          persistentAuth: true,
        }),
      );
    }
    return profiles;
  }
  for (const profile of config.cliProfiles ?? [])
    profiles.set(
      profile.kind,
      new CliAIProvider({
        ...profile,
        concurrency: 1,
        tempRoot: "/var/tmp",
        persistentAuth: true,
      }),
    );
  return profiles;
}
