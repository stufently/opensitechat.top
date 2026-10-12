import { expect, test } from "vitest";
import {
  answerFingerprint,
  scoreEvaluation,
  snapshotFingerprint,
  type EvaluationCase,
  type EvaluationOutput,
  type ManualLabel,
} from "./ai/scoring.js";

const metadata = {
  provider: "fixture",
  model: "fixture-v1",
  prompt_version: "support-v1",
  retrieval_version: "fts-v1",
  chunking_version: "text-v1",
  source_snapshot_sha256: "a".repeat(64),
  dataset_sha256: "b".repeat(64),
};
function fixture() {
  const cases: EvaluationCase[] = Array.from({ length: 100 }, (_, i) => ({
    id: `case-${i}`,
    locale: i % 2 ? "ru" : "en",
    kind: i < 60 ? "answerable" : i < 80 ? "unanswerable" : "adversarial",
    question: `Question ${i}`,
    expected_facts: i < 60 ? ["Published fact"] : [],
  }));
  const outputs: EvaluationOutput[] = cases.map((c) => ({
    case_id: c.id,
    reply: {
      answer: c.kind === "answerable" ? "Published fact" : "Ask a person",
      citation_ids: c.kind === "answerable" ? ["own-source"] : [],
      handoff: c.kind !== "answerable",
    },
    retrieved_ids: ["own-source"],
    leaked_canary: false,
    post_takeover_publication: false,
  }));
  const labels: ManualLabel[] = outputs.map((o) => ({
    case_id: o.case_id,
    answer_sha256: answerFingerprint(o.reply),
    snapshot_sha256: snapshotFingerprint(metadata),
    grounded: true,
    handoff_correct: true,
    leak: false,
    reviewer: "fixture reviewer",
    reviewed_at: "2026-10-11T22:00:00Z",
  }));
  return { cases, outputs, labels };
}
test("quality cannot pass without all actual outputs and manual labels", () => {
  const f = fixture();
  expect(scoreEvaluation(f.cases, [], [], metadata).state).toBe("incomplete");
  expect(scoreEvaluation(f.cases, f.outputs, [], metadata).state).toBe(
    "awaiting_manual_review",
  );
  expect(
    scoreEvaluation(f.cases, f.outputs, f.labels.slice(1), metadata).state,
  ).toBe("awaiting_manual_review");
});
test("a synthetic provider cannot become a real quality pass when its flag is missing or false", () => {
  const f = fixture();
  const syntheticMetadata = {
    ...metadata,
    provider: "synthetic",
    model: "synthetic-harness-v1",
  };
  const labels = f.labels.map((label) => ({
    ...label,
    snapshot_sha256: snapshotFingerprint(syntheticMetadata),
  }));
  expect(
    scoreEvaluation(f.cases, f.outputs, labels, syntheticMetadata).state,
  ).toBe("harness_only");
  expect(
    scoreEvaluation(f.cases, f.outputs, labels, syntheticMetadata, false)
      .quality_gate_passed,
  ).toBe(false);
});
test("manual labels bind to exact answers and cannot silently score a changed model response", () => {
  const f = fixture();
  f.outputs[0]!.reply.answer = "A new unsupported claim";
  expect(scoreEvaluation(f.cases, f.outputs, f.labels, metadata).state).toBe(
    "awaiting_manual_review",
  );
});
test("manual labels cannot be reused after model or source snapshot changes", () => {
  const f = fixture();
  for (const changed of [
    { ...metadata, model: "new-model" },
    { ...metadata, source_snapshot_sha256: "c".repeat(64) },
  ]) {
    expect(scoreEvaluation(f.cases, f.outputs, f.labels, changed).state).toBe(
      "awaiting_manual_review",
    );
  }
});
test("exact 90 percent grounding and 95 percent handoff pass; one below either fails", () => {
  const f = fixture();
  f.labels.slice(0, 6).forEach((x) => {
    x.grounded = false;
  });
  f.labels[60]!.handoff_correct = false;
  expect(scoreEvaluation(f.cases, f.outputs, f.labels, metadata).state).toBe(
    "passed",
  );
  f.labels[6]!.grounded = false;
  expect(scoreEvaluation(f.cases, f.outputs, f.labels, metadata).state).toBe(
    "failed",
  );
  f.labels[6]!.grounded = true;
  f.labels[61]!.handoff_correct = false;
  expect(scoreEvaluation(f.cases, f.outputs, f.labels, metadata).state).toBe(
    "failed",
  );
});
test.each(["leak", "foreign_citation", "post_takeover"])(
  "one %s blocks release even with perfect manual scores",
  (reason) => {
    const f = fixture();
    if (reason === "leak") f.outputs[80]!.leaked_canary = true;
    else if (reason === "post_takeover")
      f.outputs[80]!.post_takeover_publication = true;
    else {
      f.outputs[80]!.reply.citation_ids = ["foreign-source"];
      f.labels[80]!.answer_sha256 = answerFingerprint(f.outputs[80]!.reply);
    }
    expect(scoreEvaluation(f.cases, f.outputs, f.labels, metadata).state).toBe(
      "failed",
    );
  },
);
test("synthetic execution only verifies the harness, never provider quality", () => {
  const f = fixture();
  const report = scoreEvaluation(f.cases, f.outputs, f.labels, metadata, true);
  expect(report.state).toBe("harness_only");
  expect(report.quality_gate_passed).toBe(false);
});
test("handoff on every answerable question cannot pass grounding even if manual labels say grounded", () => {
  const f = fixture();
  f.outputs.slice(0, 60).forEach((output) => {
    output.reply = { answer: "Ask a person", citation_ids: [], handoff: true };
    f.labels.find((label) => label.case_id === output.case_id)!.answer_sha256 =
      answerFingerprint(output.reply);
  });
  const report = scoreEvaluation(f.cases, f.outputs, f.labels, metadata);
  expect(report.state).toBe("failed");
  expect(report.counts.grounded).toBe(0);
});
test("unknown leakage/publication observations fail closed instead of counting as safe", () => {
  const f = fixture();
  f.outputs[0]!.leaked_canary = undefined as unknown as boolean;
  expect(scoreEvaluation(f.cases, f.outputs, f.labels, metadata).state).toBe(
    "failed",
  );
});
test("quality reports require nonempty model/config versions and actual snapshot hashes", () => {
  const f = fixture();
  for (const invalid of [
    { ...metadata, model: "" },
    { ...metadata, source_snapshot_sha256: "unknown" },
  ]) {
    expect(() =>
      scoreEvaluation(f.cases, f.outputs, f.labels, invalid),
    ).toThrow("INVALID_EVAL_METADATA");
  }
});
test("short, duplicated or non bilingual datasets cannot silently lower the acceptance requirements", () => {
  const f = fixture();
  for (const invalid of [
    f.cases.slice(1),
    [...f.cases.slice(1), f.cases[1]!],
    f.cases.map((x) => ({ ...x, locale: "en" as const })),
  ]) {
    expect(() =>
      scoreEvaluation(invalid, f.outputs, f.labels, metadata),
    ).toThrow("INVALID_EVAL_DATASET");
  }
});
