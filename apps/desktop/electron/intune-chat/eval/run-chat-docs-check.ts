/**
 * Chat docs check: runs documentation questions through the real agentic
 * loop with a local model and reports how each run behaved. The cache eval
 * beside it covers tenant questions only; this covers what a documentation
 * question can get wrong without any tenant data: answering in prose where
 * the JSON protocol is asked for (which loses the follow-ups and the title),
 * guessing a Graph path where find_graph_endpoint would look it up, and
 * reaching for a tenant tool.
 *
 *   node --import tsx electron/intune-chat/eval/run-chat-docs-check.ts \
 *     [--runs 5] [--endpoint http://localhost:1234] \
 *     [--model OpenAdminOS/openadmin-8b:Q4_K_M] [--out results.json]
 *
 * It scores no answer text. Compare two prompt versions by running it on
 * each: one run per question is not evidence, because a small model's
 * replies vary from run to run.
 *
 * Contributor tooling only. It needs a running OpenAI-compatible local
 * model server and sends nothing anywhere else.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_GRAPH_READ_SCOPE_NAMES, type RunLlmApi } from "@openadminos/agent-sdk";
import { createLmStudioLlm } from "@openadminos/runtime";
import { runAgenticChat } from "../agentic-loop.js";
import { IntelligenceSqliteStore } from "../sqlite-store.js";
import { isTenantTool, type IntuneChatToolContext } from "../tools.js";

const arg = (name: string, fallback?: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const runs = Number(arg("runs", "5"));
const endpoint = arg("endpoint", "http://localhost:1234")!;
const model = arg("model", "OpenAdminOS/openadmin-8b:Q4_K_M")!;
const out = arg("out");

/** `lookup` marks a question whose answer is a Graph path, which find_graph_endpoint knows and a small model guesses. */
const QUESTIONS: ReadonlyArray<{ question: string; lookup?: true }> = [
  { question: "What is the difference between retire and wipe in Intune?" },
  { question: "How does a compliance policy grace period work?" },
  { question: "What does report-only mode do in a Conditional Access policy?" },
  { question: "How do I assign a compliance policy to a group in Intune?" },
  { question: "Which Graph endpoint lists Conditional Access named locations?", lookup: true },
  { question: "What is the Graph path for Intune managed devices?", lookup: true },
];

const refreshedAt = "2026-06-01T10:00:00.000Z";
const dir = await mkdtemp(join(tmpdir(), "oaos-chat-docs-check-"));
const store = new IntelligenceSqliteStore(join(dir, "check.db"));
// A cache exists, as in a connected organization, so reaching for it is possible and shows up as a tenant tool call.
store.replaceGraphResources({
  tenantId: "tenant-check", resource: "managedDevices", label: "Intune managed devices", scopeSet: ["DeviceManagementManagedDevices.Read.All"], refreshedAt,
  rows: Array.from({ length: 20 }, (_, index) => ({ id: `device-${index}`, deviceName: `WIN-${index}`, operatingSystem: "Windows", complianceState: index % 3 ? "compliant" : "noncompliant", lastSyncDateTime: refreshedAt })),
});
const tools = {
  tenantId: "tenant-check",
  store,
  grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES),
  graphForScopes: async () => ({
    async listManagedDevices() { return []; },
    async retireManagedDevice() { throw new Error("The check never writes."); },
    async request() { return { value: [] }; },
  }),
  refreshResource: async (resource: string) => ({ resource, label: resource, rowCount: 0, refreshedAt }),
} as unknown as IntuneChatToolContext;

const llm: RunLlmApi = createLmStudioLlm({ endpoint, defaultModel: model, timeoutMs: 300_000 });

const results: Array<Record<string, unknown>> = [];
for (const item of QUESTIONS) {
  const tally = { answered: 0, jsonFinal: 0, lookedUp: 0, tenantTool: 0, followUps: 0, modelCalls: 0 };
  for (let run = 0; run < runs; run += 1) {
    const calledTools: string[] = [];
    let lastReply = "";
    let modelCalls = 0;
    const recording: RunLlmApi = {
      ...llm,
      complete: async (options) => {
        modelCalls += 1;
        const completion = await llm.complete(options);
        lastReply = completion.text;
        return completion;
      },
    };
    let answered = false;
    let followUps = 0;
    let failure: string | undefined;
    try {
      const result = await runAgenticChat({
        question: item.question,
        adminQuestion: item.question,
        budget: "compact",
        questionKind: "docs",
        tenant: { id: "tenant-check", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home", addedAt: refreshedAt },
        providerId: "lm-studio",
        providerIsLocal: true,
        model,
        llm: recording,
        tools,
        plannedResources: [],
        agentSuggestions: [],
        generatedAt: refreshedAt,
        maxTokens: 900,
        onToolFinish: ({ traceEntry }) => calledTools.push(traceEntry.tool),
      });
      answered = result.ok;
      if (result.ok) followUps = result.followUps?.length ?? 0;
      else failure = result.reason;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    // A final the model wrote as prose is accepted as the answer, and carries no follow-ups and no title.
    const jsonFinal = /"final"\s*:\s*true/.test(lastReply);
    const lookedUp = calledTools.includes("find_graph_endpoint");
    const tenantTool = calledTools.some((tool) => isTenantTool(tool));
    tally.answered += Number(answered);
    tally.jsonFinal += Number(answered && jsonFinal);
    tally.lookedUp += Number(lookedUp);
    tally.tenantTool += Number(tenantTool);
    tally.followUps += followUps;
    tally.modelCalls += modelCalls;
    results.push({ question: item.question, run, answered, jsonFinal, lookedUp, tenantTool, followUps, modelCalls, calledTools, ...(failure ? { failure } : {}) });
  }
  console.log(`${item.question}\n     answered ${tally.answered}/${runs} · JSON final ${tally.jsonFinal}/${runs}${item.lookup ? ` · looked the path up ${tally.lookedUp}/${runs}` : ""} · tenant tool ${tally.tenantTool}/${runs} · follow-ups ${tally.followUps} · model calls ${tally.modelCalls}`);
}

const total = results.length;
const count = (key: string) => results.filter((result) => result[key] === true).length;
const lookups = results.filter((result) => QUESTIONS.find((item) => item.question === result.question)?.lookup);
console.log(`\nanswered ${count("answered")}/${total} · JSON final ${count("jsonFinal")}/${total} · looked the path up ${lookups.filter((result) => result.lookedUp).length}/${lookups.length} · tenant tool ${count("tenantTool")}/${total} · model calls ${results.reduce((sum, result) => sum + (result.modelCalls as number), 0)}`);
if (out) await writeFile(out, JSON.stringify({ model, runs, results }, null, 2));
store.close();
await rm(dir, { recursive: true, force: true });
