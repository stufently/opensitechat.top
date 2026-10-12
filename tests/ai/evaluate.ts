import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  scoreEvaluation,
  type EvaluationCase,
  type EvaluationOutput,
  type EvaluationMetadata,
  type ManualLabel,
} from "./scoring.js";

export type EvaluationOptions = {
  synthetic: boolean;
  live: boolean;
  provider: "codex" | "grok";
  workspace?: string;
};
async function main() {
  const args = process.argv.slice(2).filter((x) => x !== "--");
  const options: EvaluationOptions = {
    synthetic: false,
    live: false,
    provider: "codex",
  };
  let grade: string | undefined, labels: string | undefined;
  const invalid = () => {
    throw new Error("AI_EVAL_ARGUMENTS");
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--synthetic") options.synthetic = true;
    else if (arg === "--live") options.live = true;
    else if (arg === "--provider") {
      const kind = args[++i];
      if (kind !== "codex" && kind !== "grok") invalid();
      options.provider = kind as "codex" | "grok";
    } else if (arg === "--workspace") {
      options.workspace = args[++i];
      if (!options.workspace || !/^[a-f0-9-]{36}$/i.test(options.workspace))
        invalid();
    } else if (arg === "--grade") grade = args[++i] || invalid();
    else if (arg === "--labels") labels = args[++i] || invalid();
    else invalid();
  }
  if (
    (options.live && options.synthetic) ||
    Boolean(grade) !== Boolean(labels) ||
    (grade && (options.live || options.synthetic))
  )
    invalid();
  if (grade && labels) {
    const run = JSON.parse(await readFile(grade, "utf8")) as {
      cases: EvaluationCase[];
      outputs: EvaluationOutput[];
      metadata: EvaluationMetadata;
      synthetic: boolean;
      sources: unknown[];
      dataset_jsonl: string;
    };
    try {
      const sha = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      if (
        typeof run.synthetic !== "boolean" ||
        typeof run.dataset_jsonl !== "string" ||
        !Array.isArray(run.sources) ||
        sha(run.dataset_jsonl) !== run.metadata.dataset_sha256 ||
        sha(JSON.stringify(run.sources)) !==
          run.metadata.source_snapshot_sha256 ||
        JSON.stringify(
          run.dataset_jsonl
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ) !== JSON.stringify(run.cases)
      )
        throw new Error("invalid");
    } catch {
      throw new Error("AI_EVAL_ARTIFACT_INVALID");
    }
    const review = JSON.parse(await readFile(labels, "utf8")) as ManualLabel[];
    const report = scoreEvaluation(
      run.cases,
      run.outputs,
      review,
      run.metadata,
      run.synthetic,
    );
    const directory = await mkdtemp("/var/tmp/osc-ai-grade-");
    await writeFile(
      `${directory}/report.json`,
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    process.stdout.write(
      `${JSON.stringify({
        state: report.state,
        quality_gate_passed: report.quality_gate_passed,
        directory,
      })}\n`,
    );
    process.exitCode = report.quality_gate_passed ? 0 : 2;
    return;
  }
  if (!options.live && !options.synthetic) {
    process.stdout.write(
      `${JSON.stringify({
        state: "not_run",
        quality_gate_passed: false,
        code: "AI_EVAL_NOT_RUN",
      })}\n`,
    );
    process.exitCode = 2;
    return;
  }
  const { runEvaluation } = await import("./run.js");
  await runEvaluation(options);
}
main().catch((error: unknown) => {
  const code =
    error instanceof Error && error.message.startsWith("AI_EVAL_")
      ? error.message
      : "AI_EVAL_FAILED";
  process.stderr.write(
    `${JSON.stringify({ state: "not_run", quality_gate_passed: false, code })}\n`,
  );
  process.exitCode = 2;
});
