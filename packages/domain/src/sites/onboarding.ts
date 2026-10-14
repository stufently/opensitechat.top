import type { Pool } from "pg";
import { DomainError } from "../../../contracts/src/common.js";

// userId is the authenticated session subject. Mode comes from this constructor.
export class OnboardingService {
  constructor(
    _pool: Pool,
    private readonly auth: Pool,
    private readonly mode: "saas" | "selfhosted",
  ) {}

  async provision(
    userId: string,
    name: string,
  ): Promise<{ workspaceId: string }> {
    if (!bounded(userId, 200) || !bounded(name, 120) || !name.trim()) {
      throw new DomainError(400, "INVALID_ACCOUNT");
    }
    try {
      const result = await this.auth.query<{ id: string }>(
        "SELECT create_workspace($1, $2, $3) AS id",
        [userId, name.trim(), this.mode],
      );
      const workspaceId = result.rows[0]?.id;
      if (typeof workspaceId !== "string" || workspaceId.length === 0) {
        throw new DomainError(503, "ONBOARDING_UNAVAILABLE");
      }
      return { workspaceId };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      const pg = error as { code?: string; message?: string };
      if (
        pg.code === "42501" &&
        (pg.message ?? "").includes("email unverified")
      ) {
        throw new DomainError(403, "EMAIL_UNVERIFIED");
      }
      throw new DomainError(503, "ONBOARDING_UNAVAILABLE");
    }
  }
}

function bounded(value: string, max: number): boolean {
  return typeof value === "string" && value.length >= 1 && value.length <= max;
}
