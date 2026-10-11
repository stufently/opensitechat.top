import { beforeEach, afterEach, test, expect } from "vitest";
import {
  mkdtemp,
  writeFile,
  chmod,
  readFile,
  rm,
  access,
} from "node:fs/promises";
import { join } from "node:path";
import { CliAIProvider } from "../packages/adapters/src/ai/cli.js";
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp("/var/tmp/opensitechat-ai-test-");
  await chmod(directory, 0o700);
  await writeFile(join(directory, "auth.json"), "{}", { mode: 0o600 });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
const input = {
  locale: "en" as const,
  question: "x; touch SHOULD_NOT_EXECUTE",
  messages: [{ sender: "visitor" as const, text: "Hello" }],
  sources: [{ id: "source-1", text: "Published facts" }],
};
async function fake(body: string, kind: "codex" | "grok" = "grok") {
  const binary = join(directory, "fake.mjs");
  await writeFile(binary, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
  return new CliAIProvider({
    kind,
    binary,
    authFile: join(directory, "auth.json"),
    tempRoot: "/var/tmp",
    model: kind === "grok" ? "grok-4.7-build-fast" : undefined,
    concurrency: 1,
  });
}
test("CLI receives safe argv, no application secrets and an isolated auth profile; temporary data is removed", async () => {
  const capture = join(directory, "capture.json");
  const provider = await fake(
    `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(capture)},JSON.stringify({args:process.argv.slice(2),env:Object.keys(process.env),home:process.env.GROK_HOME,cwd:process.cwd()}));console.log(JSON.stringify({answer:'Answer',citation_ids:['source-1'],handoff:false}));`,
  );
  const old = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "must-not-leak";
  try {
    expect((await provider.generate(input, { timeoutMs: 2000 })).answer).toBe(
      "Answer",
    );
  } finally {
    if (old === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = old;
  }
  const data = JSON.parse(await readFile(capture, "utf8"));
  expect(data.env).not.toContain("DATABASE_URL");
  expect(data.args.join(" ")).not.toContain(input.question);
  expect(data.args).toContain("--prompt-file");
  expect(data.args).toContain("--tools");
  expect(data.args[data.args.indexOf("--tools") + 1]).toBe("");
  expect(data.args).toContain("--no-subagents");
  expect(data.args).toContain("--disable-web-search");
  expect(data.args).toContain("--sandbox");
  expect(data.cwd).toContain("/var/tmp/");
  await expect(access(data.home)).rejects.toThrow();
});
test("malformed output and fabricated citations are rejected rather than sent", async () => {
  const bad = await fake(
    `console.log(JSON.stringify({answer:'Answer',citation_ids:['foreign-source'],handoff:false}));`,
  );
  await expect(bad.generate(input, { timeoutMs: 2000 })).rejects.toMatchObject({
    code: "INVALID_OUTPUT",
  });
  const malformed = await fake(`console.log('not json');`);
  await expect(
    malformed.generate(input, { timeoutMs: 2000 }),
  ).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
});
test("Codex tool activity is rejected even if a final answer follows", async () => {
  const provider = await fake(
    `console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'echo danger'}}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({answer:'Unsafe',citation_ids:[],handoff:false})}}));`,
    "codex",
  );
  await expect(
    provider.generate(input, { timeoutMs: 2000 }),
  ).rejects.toMatchObject({ code: "TOOLS_ATTEMPTED" });
});
test("Codex fail-closed host warning is tolerated, other errors are rejected", async () => {
  const warning =
    "Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.";
  const provider = await fake(
    `console.log(JSON.stringify({type:'item.completed',item:{type:'error',message:${JSON.stringify(warning)}}}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({answer:'Supported',citation_ids:['source-1'],handoff:false})}}));`,
    "codex",
  );
  expect((await provider.generate(input, { timeoutMs: 2000 })).answer).toBe(
    "Supported",
  );
  const failed = await fake(
    `console.log(JSON.stringify({type:'item.completed',item:{type:'error',message:'Unknown failure'}}));`,
    "codex",
  );
  await expect(
    failed.generate(input, { timeoutMs: 2000 }),
  ).rejects.toMatchObject({ code: "PROVIDER_FAILED" });
});
test("UTF-8 text remains intact across stdout chunk boundaries", async () => {
  const provider = await fake(
    `const bytes=Buffer.from(JSON.stringify({answer:'Привет',citation_ids:['source-1'],handoff:false}));const at=bytes.indexOf(Buffer.from('П'))+1;process.stdout.write(bytes.subarray(0,at));setTimeout(()=>process.stdout.write(bytes.subarray(at)),50);`,
  );
  expect((await provider.generate(input, { timeoutMs: 2000 })).answer).toBe(
    "Привет",
  );
});
test("deadline kills a process group and never retries the model", async () => {
  const marker = join(directory, "late-marker"),
    started = join(directory, "started");
  const provider = await fake(
    `import{spawn}from'node:child_process';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(started)},'1');spawn(process.execPath,['-e',${JSON.stringify(`setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad'),500)`)}],{stdio:'ignore'});setInterval(()=>{},1000);`,
  );
  await expect(
    provider.generate(input, { timeoutMs: 200 }),
  ).rejects.toMatchObject({ code: "TIMEOUT" });
  await new Promise((resolve) => setTimeout(resolve, 650));
  await expect(access(marker)).rejects.toThrow();
  expect(await readFile(started, "utf8")).toBe("1");
});
test("output and parallel process count are bounded", async () => {
  const flooding = await fake(
    `process.stdout.write('X'.repeat(300000));setInterval(()=>{},1000);`,
  );
  await expect(
    flooding.generate(input, { timeoutMs: 2000 }),
  ).rejects.toMatchObject({ code: "OUTPUT_LIMIT" });
  const slow = await fake(
    `setTimeout(()=>console.log(JSON.stringify({answer:'ok',citation_ids:[],handoff:true})),300);`,
  );
  const first = slow.generate(input, { timeoutMs: 2000 });
  await expect(slow.generate(input, { timeoutMs: 2000 })).rejects.toMatchObject(
    { code: "BUSY" },
  );
  await first;
});
test("dedicated persistent CLI profiles retain refreshed credentials and serialize across adapter instances", async () => {
  const home = join(directory, "dedicated");
  await import("node:fs/promises").then((fs) =>
    fs.mkdir(home, { mode: 0o700 }),
  );
  const authFile = join(home, "auth.json");
  await writeFile(authFile, JSON.stringify({ generation: 1 }), { mode: 0o600 });
  const binary = join(directory, "refresh.mjs");
  await writeFile(
    binary,
    `#!/usr/bin/env node\nimport{readFileSync,writeFileSync}from'node:fs';const file=process.env.GROK_HOME+'/auth.json';const auth=JSON.parse(readFileSync(file));writeFileSync(file,JSON.stringify({generation:auth.generation+1}));setTimeout(()=>console.log(JSON.stringify({answer:'ok',citation_ids:['source-1'],handoff:false})),150);`,
    { mode: 0o700 },
  );
  const config = {
    kind: "grok" as const,
    binary,
    authFile,
    tempRoot: "/var/tmp",
    concurrency: 1,
    persistentAuth: true,
  };
  const first = new CliAIProvider(config),
    second = new CliAIProvider(config);
  const active = first.generate(input, { timeoutMs: 2000 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  await expect(
    second.generate(input, { timeoutMs: 2000 }),
  ).rejects.toMatchObject({ code: "BUSY" });
  await active;
  expect(JSON.parse(await readFile(authFile, "utf8")).generation).toBe(2);
  await second.generate(input, { timeoutMs: 2000 });
  expect(JSON.parse(await readFile(authFile, "utf8")).generation).toBe(3);
});
