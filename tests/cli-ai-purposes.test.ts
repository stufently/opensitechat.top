import { mkdtemp, chmod, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { CliAIProvider } from "../packages/adapters/src/ai/cli.js";
for (const kind of ["codex", "grok"] as const)
  for (const purpose of ["rephrase", "translate", "summary"] as const) {
    test(`${kind} ${purpose} accepts citationless transformation and constrained prompt`, async () => {
      const directory = await mkdtemp("/var/tmp/osc-ai-purpose-");
      await chmod(directory, 0o700);
      try {
        const capture = join(directory, "prompt"),
          binary = join(directory, "fake.mjs"),
          authFile = join(directory, "auth.json");
        await writeFile(authFile, "{}", { mode: 0o600 });
        const reply = JSON.stringify({
          answer: "Private text",
          citation_ids: [],
          handoff: false,
        });
        await writeFile(
          binary,
          `#!/usr/bin/env node\nimport{readFileSync,writeFileSync}from'node:fs';const args=process.argv.slice(2);const prompt=${kind === "codex" ? "readFileSync(0,'utf8')" : "readFileSync(args[args.indexOf('--prompt-file')+1],'utf8')"};writeFileSync(${JSON.stringify(capture)},prompt);console.log(${JSON.stringify(kind === "codex" ? JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }) : reply)});`,
          { mode: 0o700 },
        );
        const provider = new CliAIProvider({
          kind,
          binary,
          authFile,
          tempRoot: "/var/tmp",
          concurrency: 1,
        });
        const result = await provider.generate(
          {
            purpose,
            locale: "en",
            question: "",
            selected_text:
              purpose === "summary" ? undefined : "Public selected text",
            target_locale: purpose === "translate" ? "ru" : undefined,
            messages: [{ sender: "visitor", text: "Public history" }],
            sources: [],
          },
          { timeoutMs: 2000 },
        );
        expect(result.answer).toBe("Private text");
        const prompt = await readFile(capture, "utf8");
        expect(prompt).toContain(purpose);
        expect(prompt).toContain("Do not invent");
        expect(prompt).toContain("No tools");
        if (purpose !== "summary") expect(prompt).toContain("selected text");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

test("codex output schema satisfies strict server required-field validation", async () => {
  const directory = await mkdtemp("/var/tmp/osc-ai-strict-schema-");
  await chmod(directory, 0o700);
  try {
    const binary = join(directory, "strict-codex.mjs"),
      authFile = join(directory, "auth.json");
    await writeFile(authFile, "{}", { mode: 0o600 });
    await writeFile(
      binary,
      `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
const args=process.argv.slice(2);
const schema=JSON.parse(readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
const fields=Object.keys(schema.properties).sort();
if(schema.type!=='object'||schema.additionalProperties!==false||JSON.stringify(fields)!==JSON.stringify([...schema.required].sort())||schema.properties.clarification.type!=='boolean'){
 console.log(JSON.stringify({type:'turn.failed',error:{message:'strict schema requires every declared property'}}));process.exit(1);
}
const reply={answer:'Private text',citation_ids:[],handoff:false,clarification:false};
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(reply)}}));
`,
      { mode: 0o700 },
    );
    const provider = new CliAIProvider({
      kind: "codex",
      binary,
      authFile,
      tempRoot: "/var/tmp",
      concurrency: 1,
    });
    await expect(
      provider.generate(
        {
          purpose: "summary",
          locale: "en",
          question: "",
          messages: [{ sender: "visitor", text: "Public history" }],
          sources: [],
        },
        { timeoutMs: 2000 },
      ),
    ).resolves.toMatchObject({ answer: "Private text", clarification: false });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
