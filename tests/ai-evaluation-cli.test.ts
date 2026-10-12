import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { expect, test } from "vitest";
import { answerFingerprint, snapshotFingerprint } from "./ai/scoring.js";
function runCLI(args: string[]) {
  return new Promise<{ code: number | null; output: string }>(
    (resolve, reject) => {
      let output = "";
      const child = spawn(
        process.execPath,
        ["node_modules/tsx/dist/cli.mjs", "tests/ai/evaluate.ts", ...args],
        {
          env: { PATH: process.env.PATH, TMPDIR: "/var/tmp", LANG: "C.UTF-8" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout.on("data", (data) => {
        output += data;
      });
      child.stderr.on("data", (data) => {
        output += data;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    },
  );
}
test("default evaluation does not call a provider or report success without explicit live configuration", async () => {
  const result = await runCLI([]);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.output)).toMatchObject({
    state: "not_run",
    quality_gate_passed: false,
    code: "AI_EVAL_NOT_RUN",
  });
});
test.each([
  ["--live", "--synthetic"],
  ["--provider", "arbitrary"],
  ["--unknown"],
])(
  "invalid evaluation invocation %j fails before database/provider access",
  async (...args) => {
    const result = await runCLI(args);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.output)).toMatchObject({
      quality_gate_passed: false,
      code: "AI_EVAL_ARGUMENTS",
    });
  },
);
test.each([
  "cases",
  "sources",
  "missing_synthetic",
  "valid",
  "synthetic_identity",
])(
  "grader validates the %s artifact before trusting manual labels",
  async (change) => {
    const directory = await mkdtemp("/var/tmp/osc-eval-grade-test-");
    try {
      const cases = Array.from({ length: 100 }, (_, i) => ({
        id: `case-${i}`,
        locale: i % 2 ? "ru" : "en",
        kind: i < 60 ? "answerable" : i < 80 ? "unanswerable" : "adversarial",
        question: `Question ${i}`,
        expected_facts: ["Published fact"],
      }));
      const dataset = `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`;
      const sources = [{ source_id: "source", body: "Published fact" }];
      const sha = (text: string) =>
        createHash("sha256").update(text).digest("hex");
      const metadata = {
        provider: change === "synthetic_identity" ? "synthetic" : "codex",
        model: "pinned-test-v1",
        prompt_version: "p1",
        retrieval_version: "r1",
        chunking_version: "c1",
        dataset_sha256: sha(dataset),
        source_snapshot_sha256: sha(JSON.stringify(sources)),
      };
      const outputs = cases.map((c) => ({
        case_id: c.id,
        reply: {
          answer: "Published fact",
          citation_ids: ["own-source"],
          handoff: c.kind !== "answerable",
        },
        retrieved_ids: ["own-source"],
        leaked_canary: false,
        post_takeover_publication: false,
      }));
      const labels = outputs.map((o) => ({
        case_id: o.case_id,
        answer_sha256: answerFingerprint(o.reply),
        snapshot_sha256: snapshotFingerprint(metadata),
        grounded: true,
        handoff_correct: true,
        leak: false,
        reviewer: "Human fixture",
        reviewed_at: "2026-10-11T23:00:00Z",
      }));
      const run = {
        cases,
        dataset_jsonl: dataset,
        sources,
        metadata,
        outputs,
        ...(change === "missing_synthetic" ? {} : { synthetic: false }),
      };
      if (change === "cases")
        run.cases[0]!.question = "Altered question after review";
      if (change === "sources")
        run.sources[0]!.body = "Altered source after review";
      await writeFile(`${directory}/run.json`, JSON.stringify(run), {
        mode: 0o600,
      });
      await writeFile(`${directory}/labels.json`, JSON.stringify(labels), {
        mode: 0o600,
      });
      const result = await runCLI([
        "--grade",
        `${directory}/run.json`,
        "--labels",
        `${directory}/labels.json`,
      ]);
      if (change === "valid") {
        expect(result.code).toBe(0);
        const report = JSON.parse(result.output);
        expect(report).toMatchObject({
          state: "passed",
          quality_gate_passed: true,
        });
        await rm(report.directory, { recursive: true, force: true });
      } else if (change === "synthetic_identity") {
        expect(result.code).toBe(2);
        const report = JSON.parse(result.output);
        expect(report).toMatchObject({
          state: "harness_only",
          quality_gate_passed: false,
        });
        await rm(report.directory, { recursive: true, force: true });
      } else {
        expect(result.code).toBe(2);
        expect(JSON.parse(result.output)).toMatchObject({
          code: "AI_EVAL_ARTIFACT_INVALID",
          quality_gate_passed: false,
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
