import { expect, test } from "vitest";
import { projectHistoryRow } from "../../../packages/domain/src/portability/entities/history.js";
const id = "11111111-1111-4111-8111-111111111111";
const raw = {
  id,
  workspace_id: id,
  email: "fixture@example.test",
  role: "agent",
  accepted_at: null,
  created_at: "2026-10-13T00:00:00.000001Z",
  portable_display_name: "Historical Name",
};
test("pending imported invitation retains inert display metadata", () => {
  expect(
    projectHistoryRow("invitation_intents", raw, {
      workspaceId: id,
      selectedSiteIds: [],
    }),
  ).toMatchObject({ display_name: "Historical Name", role: "agent" });
});
test("pending invitation cannot smuggle unbounded or nontext display metadata", () => {
  for (const value of ["x".repeat(121), {}, ""])
    expect(() =>
      projectHistoryRow(
        "invitation_intents",
        { ...raw, portable_display_name: value },
        { workspaceId: id, selectedSiteIds: [] },
      ),
    ).toThrow();
});
