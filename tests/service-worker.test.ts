import type { Pool } from "pg";
import { expect, test, vi } from "vitest";
import { ServiceCycleWorker } from "../apps/worker/src/handlers/service-cycles.js";
test("service workers bound workspaces, avoid overlap and drain on shutdown", async () => {
  const releases: (() => void)[] = [];
  const query = vi.fn(async (_sql: string, args: unknown[]) => ({
    rows: ["a", "b", "c"]
      .filter((id) => !(args[1] as string[]).includes(id))
      .map((workspace_id) => ({ workspace_id })),
  }));
  const scanWorkspace = vi.fn(async () => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return 1;
  });
  const worker = new ServiceCycleWorker(
    { query } as unknown as Pool,
    { scanWorkspace },
    async () => false,
  );
  const ticking = worker.tick();
  await vi.waitFor(() => expect(scanWorkspace.mock.calls).toHaveLength(2));
  expect(scanWorkspace.mock.calls).toHaveLength(2);
  await worker.tick();
  expect(query).toHaveBeenCalledTimes(1);
  let stopped = false;
  const shutdown = worker.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  for (const release of releases) release();
  await ticking;
  await shutdown;
  expect(stopped).toBe(true);
  await worker.tick();
  expect(query).toHaveBeenCalledTimes(1);
});
test("a single bounded pass serves every selected workspace with separate queue kind", async () => {
  let active = 0,
    max = 0;
  const scanned: string[] = [];
  const query = vi.fn(async () => ({
    rows: Array.from({ length: 100 }, (_, i) => ({ workspace_id: String(i) })),
  }));
  const worker = new ServiceCycleWorker(
    { query } as unknown as Pool,
    {
      scanWorkspace: async (id) => {
        active++;
        max = Math.max(max, active);
        await Promise.resolve();
        scanned.push(id);
        active--;
        return 0;
      },
    },
    async () => false,
    "sla",
  );
  await worker.tick();
  expect(scanned).toHaveLength(100);
  expect(new Set(scanned).size).toBe(100);
  expect(max).toBeLessThanOrEqual(2);
  expect(query.mock.calls[0]).toEqual([
    "SELECT * FROM due_service_workspaces($1,$2::uuid[],$3)",
    [100, [], "sla"],
  ]);
  await worker.stop();
});
test("maintenance blocks new selection and scheduler failures do not wedge the loop", async () => {
  let blocked = true;
  const query = vi
    .fn()
    .mockRejectedValueOnce(new Error("temporary"))
    .mockResolvedValue({ rows: [] });
  const worker = new ServiceCycleWorker(
    { query } as unknown as Pool,
    { scanWorkspace: async () => 0 },
    async () => blocked,
  );
  await worker.tick();
  expect(query).not.toHaveBeenCalled();
  blocked = false;
  await expect(worker.tick()).rejects.toThrow("temporary");
  await worker.tick();
  expect(query).toHaveBeenCalledTimes(2);
  await worker.stop();
});
