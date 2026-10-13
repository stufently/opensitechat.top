import { expect, test } from "vitest";
import { validateManifest } from "../../packages/domain/src/portability/protocol/manifest.js";
const W = "11111111-1111-4111-8111-111111111111";
function manifest(stamp: string) {
  return {
    format: "opensitechat.workspace",
    schema_version: "1.0",
    archive_id: W,
    created_at: stamp,
    source_app_version: "test",
    source: {
      workspace_id: W,
      origin_id: W,
      ledger_id: W,
      snapshot_at: stamp,
      journal_head: { cursor: "0", digest: "00".repeat(32) },
    },
    scope: { site_ids: [] },
    source_ids: { workspace: [W] },
    entities: [
      {
        name: "workspace",
        path: "entities/workspace.ndjson",
        count: 1,
        bytes: "2",
        sha256: "00".repeat(32),
      },
    ],
    files: [],
    dropped_metadata: [],
  };
}
test.each([
  "0000-02-29T00:00:00.123456Z",
  "0099-01-01T00:00:00.000Z",
  "2026-10-13T10:00:00.123456Z",
  "2026-10-13T10:00:00.1Z",
  "2026-10-13T10:00:00Z",
])("manifest preserves valid calendar instant %s", (stamp) => {
  expect(validateManifest(manifest(stamp)).source.snapshot_at).toBe(stamp);
});
test.each([
  "0001-02-29T00:00:00.123456Z",
  "2026-02-30T00:00:00.123Z",
  "2026-10-13T10:00:00.1234567Z",
  "2026-13-01T00:00:00Z",
])("manifest rejects invalid calendar instant %s", (stamp) => {
  expect(() => validateManifest(manifest(stamp))).toThrowError(
    "manifest_timestamp",
  );
});
