import { expect, test } from "vitest";
import type { Pool } from "pg";
import { KnowledgeImportWorker } from "../apps/worker/src/handlers/knowledge.js";

test("imports use two slots and at most one slot per workspace; held workspaces are excluded from the next query", async () => {
  const started: string[] = [],
    aborted: string[] = [],
    finish = new Map<string, () => void>();
  let args: unknown[] = [];
  const jobs = {
    async query(sql: string, params: unknown[]) {
      expect(sql).toContain("due_knowledge_imports");
      args = params;
      return {
        rows: [
          { workspace_id: "a", ref_id: "a1" },
          { workspace_id: "a", ref_id: "a2" },
          { workspace_id: "b", ref_id: "b1" },
        ],
      };
    },
  } as unknown as Pool;
  const worker = new KnowledgeImportWorker(jobs, {
    async execute(workspace: string, id: string, signal?: AbortSignal) {
      started.push(`${workspace}:${id}`);
      await new Promise<void>((resolve) => {
        finish.set(id, resolve);
        signal?.addEventListener(
          "abort",
          () => {
            aborted.push(id);
            resolve();
          },
          { once: true },
        );
      });
    },
  });
  await worker.tick();
  expect(started).toEqual(["a:a1", "b:b1"]);
  await worker.tick();
  expect(started).toHaveLength(2);
  finish.get("a1")!();
  await new Promise((resolve) => setImmediate(resolve));
  await worker.tick();
  expect(args[1]).toEqual(["b"]);
  expect(started).toEqual(["a:a1", "b:b1", "a:a1"]);
  await worker.stop();
  expect(aborted).toContain("b1");
});

test("a rejected import releases its slot and stopping waits for physical cancellation", async () => {
  let calls = 0,
    ended = false;
  const jobs = {
    async query() {
      return { rows: [{ workspace_id: "a", ref_id: "a1" }] };
    },
  } as unknown as Pool;
  const worker = new KnowledgeImportWorker(jobs, {
    async execute(_workspace: string, _id: string, signal?: AbortSignal) {
      calls++;
      if (calls === 1) throw new Error("private fetch details");
      await new Promise<void>((resolve) =>
        signal?.addEventListener(
          "abort",
          () => {
            ended = true;
            resolve();
          },
          { once: true },
        ),
      );
    },
  });
  await worker.tick();
  await new Promise((resolve) => setImmediate(resolve));
  await worker.tick();
  expect(calls).toBe(2);
  await worker.stop();
  expect(ended).toBe(true);
  await worker.tick();
  expect(calls).toBe(2);
});

test("overlapping ticks and a stop during metadata selection cannot start another effect", async () => {
  let finish!: () => void,
    queries = 0,
    calls = 0;
  const jobs = {
    async query() {
      queries++;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { rows: [{ workspace_id: "a", ref_id: "a1" }] };
    },
  } as unknown as Pool;
  const worker = new KnowledgeImportWorker(jobs, {
    async execute() {
      calls++;
    },
  });
  const first = worker.tick();
  await worker.tick();
  const stopped = worker.stop();
  finish();
  await Promise.all([first, stopped]);
  expect(queries).toBe(1);
  expect(calls).toBe(0);
});
