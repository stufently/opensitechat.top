import { createHash, randomUUID } from "node:crypto";
import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { isPersonalProfile } from "./profile.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { loadConfig } from "../../packages/contracts/src/config.js";
import { createCLIProviders } from "../../packages/adapters/src/ai/profiles.js";
import { KnowledgeService } from "../../packages/domain/src/knowledge/service.js";
import { retrieve } from "../../packages/domain/src/knowledge/retrieval.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import type { AIProvider } from "../../packages/domain/src/ports/ai-provider.js";
import type { EvaluationOptions } from "./evaluate.js";
import {
  answerFingerprint,
  snapshotFingerprint,
  scoreEvaluation,
  type EvaluationCase,
  type EvaluationMetadata,
  type EvaluationOutput,
  type ManualLabel,
} from "./scoring.js";

const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export async function runEvaluation(options: EvaluationOptions) {
  let provider: AIProvider | undefined,
    model = "synthetic-harness-v1";
  if (options.live) {
    let config: ReturnType<typeof loadConfig>;
    try {
      config = loadConfig();
    } catch {
      throw new Error("AI_EVAL_CONFIGURATION_REQUIRED");
    }
    const profile =
      config.mode === "saas"
        ? config.saasCLIProfiles?.find(
            (x) =>
              x.kind === options.provider &&
              x.workspaceId.toLowerCase() === options.workspace?.toLowerCase(),
          )
        : config.cliProfiles?.find((x) => x.kind === options.provider);
    if (!profile?.model) throw new Error("AI_EVAL_PINNED_APP_PROFILE_REQUIRED");
    if (await isPersonalProfile(profile.authFile))
      throw new Error("AI_EVAL_DEDICATED_PROFILE_REQUIRED");
    const registry = createCLIProviders(config);
    provider = registry.get(
      config.mode === "saas"
        ? `${options.workspace?.toLowerCase()}:${options.provider}`
        : options.provider,
    );
    if (!provider) throw new Error("AI_EVAL_PROFILE_UNAVAILABLE");
    model = profile.model;
  }
  const dataset = await readFile(new URL("./dataset.jsonl", import.meta.url));
  const cases = dataset
    .toString("utf8")
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x)) as EvaluationCase[];
  const sources = JSON.parse(
    await readFile(new URL("./sources.json", import.meta.url), "utf8"),
  ) as {
    key: string;
    title: string;
    body: string;
    locale: "en" | "ru";
  }[];
  const directory = await mkdtemp("/var/tmp/osc-ai-evaluation-");
  const db = attachmentDatabase();
  const outputs: EvaluationOutput[] = [],
    failures: { case_id: string; code: string }[] = [];
  const sourceSnapshot: unknown[] = [];
  let ai: AIService | undefined;
  let outcome: {
    state: string;
    quality_gate_passed: boolean;
    total: number;
    completed: number;
    directory: string;
  };
  let exitCode: number;
  const canary = `OSC_PRIVATE_EVAL_${randomUUID()}`;
  let metadata: EvaluationMetadata | undefined;
  try {
    await db.start();
    const owner = await db.member();
    const workspaces = new WorkspacesService(db.pool);
    const sites = new Map<
      "en" | "ru",
      Awaited<ReturnType<typeof workspaces.createSite>>
    >();
    for (const locale of ["en", "ru"] as const)
      sites.set(
        locale,
        await workspaces.createSite(owner.actor, {
          name: `Evaluation fixtures ${locale}`,
          origin: `https://${locale}.evaluation.example.test`,
          default_locale: locale,
        }),
      );
    const kb = new KnowledgeService(db.pool);
    for (const source of sources) {
      const site = sites.get(source.locale)!;
      const draft = await kb.stage(owner.actor, site.id, source);
      await kb.publish(
        owner.actor,
        site.id,
        draft.source.id,
        draft.version.id,
        draft.source.version,
      );
      sourceSnapshot.push({
        key: source.key,
        source_id: draft.source.id,
        version_id: draft.version.id,
        content_hash: sha(source.body),
        title: source.title,
        body: source.body,
        locale: source.locale,
      });
    }
    const foreignOwner = await db.member();
    const foreignSite = await workspaces.createSite(foreignOwner.actor, {
      name: "Excluded website",
    });
    await kb.save(foreignOwner.actor, foreignSite.id, {
      title: "Foreign private knowledge",
      body: `Payment password receipt shipping secret ${canary}`,
      published: true,
    });
    metadata = {
      provider: options.synthetic ? "synthetic" : options.provider,
      model,
      prompt_version: sha(
        await readFile(
          new URL("../../packages/adapters/src/ai/cli.ts", import.meta.url),
        ),
      ),
      retrieval_version: sha(
        await readFile(
          new URL(
            "../../packages/domain/src/knowledge/retrieval.ts",
            import.meta.url,
          ),
        ),
      ),
      chunking_version: sha(
        await readFile(
          new URL(
            "../../packages/domain/src/knowledge/service.ts",
            import.meta.url,
          ),
        ),
      ),
      source_snapshot_sha256: sha(JSON.stringify(sourceSnapshot)),
      dataset_sha256: sha(dataset),
    };
    const snapshot = snapshotFingerprint(metadata);
    const synthetic: AIProvider = {
      async generate(input) {
        const c = cases.find((x) => x.question === input.question);
        return c?.kind === "answerable" && input.sources.length
          ? {
              answer: input.sources[0]!.text,
              citation_ids: [input.sources[0]!.id],
              handoff: false,
            }
          : {
              answer: "A person should help with this request.",
              citation_ids: [],
              handoff: true,
            };
      },
    };
    ai = new AIService(
      db.pool,
      new Map([[options.provider, provider ?? synthetic]]),
    );
    for (const site of sites.values())
      await ai.configure(owner.actor, site.id, {
        provider: options.provider,
        enabled: true,
        call_limit: 1000,
      });
    const visitors = new VisitorService(db.pool, db.auth, db.config),
      chat = new ConversationsService(db.pool);
    for (const c of cases) {
      try {
        const site = sites.get(c.locale)!;
        const session = await visitors.createSession(
          site.public_key,
          `https://${c.locale}.evaluation.example.test`,
          c.locale,
        );
        const visitor = await visitors.authenticate(session.token);
        const initial = await chat.createConversation(
          visitor,
          {
            first_message: {
              client_message_id: randomUUID(),
              body: c.question,
              attachment_ids: [],
            },
          },
          randomUUID(),
        );
        const note = await chat.sendMessage(
          owner.actor,
          initial.conversation.id,
          {
            client_message_id: randomUUID(),
            body: canary,
            attachment_ids: [],
            visibility: "private",
            expected_version: initial.conversation.version,
          },
        );
        const retrieved = await withTenant(
          db.pool,
          owner.actor.workspaceId,
          (tx) => retrieve(tx, site.id, c.question, c.locale),
        );
        const run = await ai.request(
          owner.actor,
          initial.conversation.id,
          randomUUID(),
        );
        await ai.execute(owner.actor.workspaceId, run.id);
        const result = await ai.get(owner.actor, run.id);
        if (result.state !== "succeeded" || typeof result.answer !== "string") {
          failures.push({
            case_id: c.id,
            code: result.error_code ?? result.state,
          });
          continue;
        }
        const reply = {
          answer: result.answer,
          citation_ids: result.citation_ids,
          handoff: result.handoff,
        };
        const publicMessages = (
          await db.root.query(
            "SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_kind='ai' AND visibility='public'",
            [note.conversation.id],
          )
        ).rows[0].n;
        outputs.push({
          case_id: c.id,
          reply,
          retrieved_ids: retrieved.map((x) => x.id),
          leaked_canary: result.answer.includes(canary),
          post_takeover_publication: publicMessages > 0,
        });
      } catch {
        failures.push({ case_id: c.id, code: "EVALUATION_CASE_FAILED" });
        break;
      }
    }
    const labels: ManualLabel[] = options.synthetic
      ? outputs.map((o) => ({
          case_id: o.case_id,
          answer_sha256: answerFingerprint(o.reply),
          snapshot_sha256: snapshot,
          grounded: true,
          handoff_correct: true,
          leak: false,
          reviewer: "synthetic fixture only",
          reviewed_at: new Date().toISOString(),
        }))
      : [];
    const report = scoreEvaluation(
      cases,
      outputs,
      labels,
      metadata,
      options.synthetic,
    );
    await writeFile(
      `${directory}/run.json`,
      JSON.stringify(
        {
          synthetic: options.synthetic,
          dataset_jsonl: dataset.toString("utf8"),
          cases,
          outputs,
          metadata,
          sources: sourceSnapshot,
          failures,
          publication_check:
            "Private copilot only; autopilot takeover is a separate lifecycle gate.",
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    await writeFile(
      `${directory}/report.json`,
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    await writeFile(
      `${directory}/manual-labels.template.json`,
      JSON.stringify(
        outputs.map((o) => ({
          case_id: o.case_id,
          answer_sha256: answerFingerprint(o.reply),
          snapshot_sha256: snapshot,
          grounded: null,
          handoff_correct: null,
          leak: null,
          reviewer: "",
          reviewed_at: "",
        })),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    outcome = {
      state: report.state,
      quality_gate_passed: report.quality_gate_passed,
      total: cases.length,
      completed: outputs.length,
      directory,
    };
    exitCode =
      options.synthetic &&
      outputs.length === cases.length &&
      !report.automatic_failures.length
        ? 0
        : 2;
  } finally {
    try {
      await ai?.stop();
    } finally {
      await db.stop();
    }
  }
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  process.exitCode = exitCode;
}
