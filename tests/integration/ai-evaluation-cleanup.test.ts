import { afterEach, expect, test, vi } from "vitest";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { runEvaluation } from "../ai/run.js";

const control = vi.hoisted(() => ({
  failStart: false,
  database: undefined as any,
  stop: undefined as any,
}));
vi.mock("../fixtures/attachment-database.js", async (original) => {
  const module =
    await original<typeof import("../fixtures/attachment-database.js")>();
  return {
    ...module,
    attachmentDatabase() {
      const db = module.attachmentDatabase();
      control.database = db;
      const start = db.start.bind(db);
      control.stop = vi.spyOn(db, "stop");
      db.start = async () => {
        await start();
        if (control.failStart)
          throw new Error("Controlled partial startup failure");
      };
      return db;
    },
  };
});
afterEach(async () => {
  if (control.database && !control.stop?.mock.calls.length)
    await control.database.stop();
  control.database = undefined;
  control.stop = undefined;
  control.failStart = false;
  vi.restoreAllMocks();
});

test("evaluation closes its real disposable database and emits no success when AI stop fails", async () => {
  const original = AIService.prototype.stop;
  vi.spyOn(AIService.prototype, "stop").mockImplementationOnce(async function (
    this: AIService,
  ) {
    await original.call(this);
    throw new Error("Controlled AI stop failure");
  });
  const writes: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: any) => {
    writes.push(String(chunk));
    return true;
  });
  await expect(
    runEvaluation({ synthetic: true, live: false, provider: "codex" }),
  ).rejects.toThrow("Controlled AI stop failure");
  expect(control.stop).toHaveBeenCalledTimes(1);
  expect(writes.filter((text) => text.includes('"completed":100'))).toEqual([]);
}, 60000);

test("evaluation cleans a real database created before a startup failure", async () => {
  control.failStart = true;
  await expect(
    runEvaluation({ synthetic: true, live: false, provider: "codex" }),
  ).rejects.toThrow("Controlled partial startup failure");
  expect(control.stop).toHaveBeenCalledTimes(1);
});
