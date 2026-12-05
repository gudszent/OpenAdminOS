/**
 * Chat cache eval: runs the real agentic loop with a local model against
 * a synthetic Graph-shaped tenant and scores the final answers.
 *
 *   node --import tsx electron/intune-chat/eval/run-chat-cache-eval.ts \
 *     [--split dev|holdout|all] [--only d01,d02] [--prefix e,i,s] [--endpoint http://localhost:1234] \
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
import { EVAL_QUESTIONS, type EvalExpectation } from "./questions.js";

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

const llm: RunLlmApi = createLmStudioLlm({ endpoint, defaultModel: model, timeoutMs: 300_000 });

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];

/** Numbers stated in an answer, as digits or as words ("Seven devices"). */
function statedNumbers(answer: string): Set<number> {
  // Digits inside a field name (isMicrosoft365Group) are not a stated number.
  const numbers = new Set((answer.replace(/(\d),(\d{3})/g, "$1$2").match(/(?<![A-Za-z\d])\d+(?:\.\d+)?(?![A-Za-z\d])/g) ?? []).map(Number));
  for (const word of answer.toLowerCase().match(/[a-z]+/g) ?? []) {
    const value = NUMBER_WORDS.indexOf(word);
    if (value >= 0) numbers.add(value);
  }
  return numbers;
}

export function score(answer: string, expected: EvalExpectation): string[] {
  const misses: string[] = [];
  const numbers = statedNumbers(answer);
  // "No failed sign-ins came from Vienna" states zero without the digit, but only when no other count is stated.
  // Dates, times, the "last 7 days" window, the cache size ("40 rows") and error codes are not the count asked for.
  const counts = statedNumbers(answer
    .replace(/\b\d+\s*days?\b/gi, "")
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,\s*\d{4})?/gi, "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b20\d{2}\b/g, "")
    // The cache size ("contains 40 entries", "40 rows are cached"), not a claimed match count ("3 rows matched").
    .replace(/\b(contains|covers|holds|of|all|total of)\s+\d+\s+((cached|total)\s+)?(rows|entries|records|groups|users|devices|accounts|sign-ins)\b|\b\d+\s+(cached\s+)?(rows|entries|records)\s+(are cached|in (the|this) cache|total)\b/gi, "")
    .replace(/\b\d{5,}\b/g, "")
    // A product name, not a count.
    .replace(/\b(microsoft|office|m)\s*365\b/gi, ""));
  const statesNone = /\b(no|none)\b/i.test(answer) && [...counts].every(value => value === 0);
  for (const value of expected.numbers ?? []) if (!numbers.has(value) && !(value === 0 && statesNone)) misses.push(`number ${value}`);
  // Names are compared without diacritics: the fixture's names are unaccented Hungarian ones, and a model that
  // writes "Horváth" for the principal name eva.horvath has named the right user.
  const plain = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  for (const text of expected.texts ?? []) if (!text.split("|").some(form => plain(answer).includes(plain(form)))) misses.push(`text ${text}`);
  for (const text of expected.absent ?? []) if (plain(answer).includes(plain(text))) misses.push(`extra ${text}`);
  return misses;
}

const selected = EVAL_QUESTIONS.filter(q => (split === "all" || q.split === split) && (!only || only.includes(q.id)) && (!prefixes || prefixes.some(prefix => q.id.startsWith(prefix))));
const results: Array<Record<string, unknown>> = [];
let passed = 0;
for (const item of selected) {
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
  const pass = misses.length === 0;
  if (pass) passed += 1;
  const toolErrors = trace.filter(entry => entry.error).length;
  console.log(`${pass ? "PASS" : "FAIL"} ${item.id} ${(Date.now() - started) / 1000 | 0}s calls=${trace.length} errors=${toolErrors}${pass ? "" : ` · ${reason ?? misses.join(", ")}`} · ${item.question}`);
  if (verbose || !pass) {
    for (const entry of trace) console.log(`     ${entry.tool} ${JSON.stringify(entry.params).slice(0, 220)} -> ${(entry.error ?? entry.summary).slice(0, 200)}`);
    if (ok) console.log(`     answer: ${answer.replace(/\s+/g, " ").slice(0, 300)}`);
  }
  results.push({ id: item.id, question: item.question, pass, misses, reason, answer, trace, expected });
}
const rate = selected.length ? (100 * passed) / selected.length : 0;
console.log(`\n${split}: ${passed}/${selected.length} = ${rate.toFixed(1)}%`);
if (out) await writeFile(out, JSON.stringify({ model, split, passed, total: selected.length, results }, null, 2));
store.close();
await rm(dir, { recursive: true, force: true });
