/**
 * Chat cache eval: runs the real agentic loop with a local model against
 * a synthetic Graph-shaped tenant and scores the final answers.
 *
 *   node --import tsx electron/intune-chat/eval/run-chat-cache-eval.ts \
 *     [--split dev|regression|fresh|all] [--only d01,d02] [--prefix e,i,s] [--endpoint http://localhost:1234] \
 *     [--model OpenAdminOS/openadmin-8b:Q4_K_M] [--out results.json]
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
import { GRAPH_CACHE_RESOURCES, planChatContext } from "../planner.js";
import { IntelligenceSqliteStore } from "../sqlite-store.js";
import type { IntuneChatToolContext } from "../tools.js";
import { buildEvalTenant } from "./fixtures.js";
import { EVAL_QUESTIONS } from "./questions.js";
import { score } from "./score.js";

const arg = (name: string, fallback?: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const split = arg("split", "dev")!;
const only = arg("only")?.split(",");
// Question id prefixes, for one domain: d and h (devices, users, groups, sign-ins), e (Entra ID), i (Intune), s (Defender).
const prefixes = arg("prefix")?.split(",");
const endpoint = arg("endpoint", "http://localhost:1234")!;
const model = arg("model", "OpenAdminOS/openadmin-8b:Q4_K_M")!;
const out = arg("out");
const verbose = process.argv.includes("--verbose");

const tenant = buildEvalTenant();
const dir = await mkdtemp(join(tmpdir(), "oaos-chat-eval-"));
const store = new IntelligenceSqliteStore(join(dir, "eval.db"));
// Every number a lookup returned in this question (totals and per-value counts), for the grounding check.
const returnedNumbers = new Set<number>();
// A grouped count ran in this question: a value missing from its groups has zero rows.
let groupedLookup = false;
const countGraphCache = store.countGraphCache.bind(store);
store.countGraphCache = (input) => {
  const counted = countGraphCache(input);
  returnedNumbers.add(counted.total);
  if (input.groupBy?.length) groupedLookup = true;
  for (const buckets of Object.values(counted.groups)) for (const rows of Object.values(buckets)) returnedNumbers.add(rows);
  return counted;
};
const queryGraphCache = store.queryGraphCache.bind(store);
store.queryGraphCache = (input) => {
  const result = queryGraphCache(input);
  returnedNumbers.add(result.totalCount);
  return result;
};
const refreshedAt = new Date(tenant.now).toISOString();
// Every resource the synthetic tenant holds is seeded with the scopes its cache definition asks for.
const seeded = GRAPH_CACHE_RESOURCES.filter(definition => Array.isArray((tenant as unknown as Record<string, unknown>)[definition.resource]));
for (const definition of seeded) {
  store.replaceGraphResources({ tenantId: "tenant-eval", resource: definition.resource, label: definition.label, scopeSet: [...definition.scopes], refreshedAt, rows: (tenant as unknown as Record<string, Array<Record<string, unknown>>>)[definition.resource]! });
}

const tools = {
  tenantId: "tenant-eval",
  store,
  grantedScopes: new Set([...DEFAULT_GRAPH_READ_SCOPE_NAMES, ...seeded.flatMap(definition => definition.scopes)]),
  graphForScopes: async () => ({
    async listManagedDevices() { return []; },
    async retireManagedDevice() { throw new Error("The eval never writes."); },
    async request() { return { value: [] }; },
  }),
  refreshResource: async (resource: string) => ({ resource, label: resource, rowCount: 0, refreshedAt }),
} as unknown as IntuneChatToolContext;

const server: RunLlmApi = createLmStudioLlm({ endpoint, defaultModel: model, timeoutMs: 300_000 });
// Model calls per question: an answer after one call was written by code from the count.
let modelCalls = 0;
const llm: RunLlmApi = { ...server, complete: (options) => { modelCalls += 1; return server.complete(options); }, stream: (options) => { modelCalls += 1; return server.stream(options); } };

const selected = EVAL_QUESTIONS.filter(q => (split === "all" || q.split === split) && (!only || only.includes(q.id)) && (!prefixes || prefixes.some(prefix => q.id.startsWith(prefix))));
const results: Array<Record<string, unknown>> = [];
let passed = 0;
let totalCalls = 0;
let oneCall = 0;
for (const item of selected) {
  modelCalls = 0;
  const expected = item.expect(tenant);
  const trace: Array<{ tool: string; params: unknown; error?: string; summary: string }> = [];
  returnedNumbers.clear();
  groupedLookup = false;
  const started = Date.now();
  let answer = "";
  let ok = false;
  let reason: string | undefined;
  try {
    const result = await runAgenticChat({
      question: item.question,
      adminQuestion: item.question,
      budget: "compact",
      questionKind: "tenant",
      tenant: { id: "tenant-eval", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home", addedAt: refreshedAt },
      providerId: "lm-studio",
      providerIsLocal: true,
      model,
      llm,
      tools,
      plannedResources: planChatContext(item.question).resources,
      agentSuggestions: [],
      generatedAt: new Date(tenant.now).toISOString(),
      maxTokens: 1200,
      onToolFinish: ({ traceEntry }) => trace.push({ tool: traceEntry.tool, params: traceEntry.params, ...(traceEntry.error ? { error: traceEntry.error } : {}), summary: traceEntry.resultSummary }),
    });
    ok = result.ok;
    answer = result.ok ? result.answer : "";
    if (!result.ok) reason = result.failureReason;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const misses = ok ? score(answer, expected) : ["no answer"];
  // A single expected count must also come from a lookup: a right number
  // that no tool returned was not read from the data.
  if (ok && expected.numbers?.length === 1 && !expected.texts?.length && !expected.valueRead) {
    const value = expected.numbers[0]!;
    // A grouped count carries its numbers in the groups, not the summary.
    // A read that matched nothing returns zero ("no rows matched this filter").
    // Grounded only when a lookup actually returned that number, as a total or a per-value count.
    const grounded = returnedNumbers.has(value) || (value === 0 && groupedLookup);
    if (!grounded) misses.push(`no lookup returned ${value}`);
  }
  // A split is read from a grouped lookup: every count in it must be one a lookup returned.
  if (ok && expected.breakdown) for (const value of Object.values(expected.breakdown)) if (!returnedNumbers.has(value)) misses.push(`no lookup returned ${value}`);
  totalCalls += modelCalls;
  if (ok && modelCalls === 1) oneCall += 1;
  const pass = misses.length === 0;
  if (pass) passed += 1;
  const toolErrors = trace.filter(entry => entry.error).length;
  console.log(`${pass ? "PASS" : "FAIL"} ${item.id} ${(Date.now() - started) / 1000 | 0}s calls=${trace.length} model=${modelCalls} errors=${toolErrors}${pass ? "" : ` · ${reason ?? misses.join(", ")}`} · ${item.question}`);
  if (verbose || !pass) {
    for (const entry of trace) console.log(`     ${entry.tool} ${JSON.stringify(entry.params).slice(0, 220)} -> ${(entry.error ?? entry.summary).slice(0, 200)}`);
    if (ok) console.log(`     answer: ${answer.replace(/\s+/g, " ").slice(0, 300)}`);
  }
  results.push({ id: item.id, question: item.question, pass, misses, reason, answer, trace, expected, modelCalls });
}
const rate = selected.length ? (100 * passed) / selected.length : 0;
console.log(`\n${split}: ${passed}/${selected.length} = ${rate.toFixed(1)}% · model calls ${totalCalls} · answered in one call ${oneCall}`);
if (out) await writeFile(out, JSON.stringify({ model, split, passed, total: selected.length, modelCalls: totalCalls, oneCall, results }, null, 2));
store.close();
await rm(dir, { recursive: true, force: true });
