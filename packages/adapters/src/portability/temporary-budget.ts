import type { Pool } from "pg";
import {
  type AppConfig,
  parsePortabilityTemporaryBudget,
} from "../../../contracts/src/config.js";

export async function configurePortabilityTemporaryBudget(
  config: AppConfig,
  jobs: Pool,
) {
  const bytes = parsePortabilityTemporaryBudget(
    config.portabilityTemporaryBudgetBytes,
  );
  await jobs.query(
    "SELECT public.portability_configure_temp_budget($1::bigint)",
    [bytes],
  );
}
