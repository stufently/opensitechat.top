import { CliAIProvider } from "./cli.js";
import type { AIProvider } from "../../../domain/src/ports/ai-provider.js";
import type { AppConfig } from "../../../contracts/src/config.js";
export function createCLIProviders(config: AppConfig): Map<string, AIProvider> {
  const profiles = new Map<string, AIProvider>();
  // Shared CLI credentials must not become a platform-funded SaaS entitlement by accident.
  if (config.mode === "saas") return profiles;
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
