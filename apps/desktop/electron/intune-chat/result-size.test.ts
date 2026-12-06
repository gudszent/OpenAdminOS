import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_GRAPH_READ_SCOPE_NAMES, providerCatalog, type ChatDataTable, type ProviderId, type RunLlmApi, type TenantRecord } from "@openadminos/agent-sdk";

import { AppStateStore } from "../state.js";
import { runAgenticChat } from "./agentic-loop.js";
import { estimateRowTokens, largeResultAnswer, RESULT_SIZE_CLASSES, resultRowTokenLimit, resultSize } from "./result-size.js";
import { GRAPH_CACHE_RESOURCES } from "./planner.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";
import { graphListResult, type IntuneChatToolContext } from "./tools.js";

const tenant: TenantRecord = { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: "2026-06-01T10:00:00.000Z" };
const SENTINEL = /SENTINEL-A2/i;

/** 30 users in Legal, the first five carrying sentinel values, and 5 in Sales. */
function users(): Array<Record<string, unknown>> {
  return [
    ...Array.from({ length: 30 }, (_, i) => i < 5
      ? { id: `u-${i}`, displayName: `SENTINEL-A2-${i}`, userPrincipalName: `SENTINEL-A2-${i}@example.invalid`, accountEnabled: true, userType: "Member", department: "Legal" }
      : { id: `u-${i}`, displayName: `Lawyer ${i}`, userPrincipalName: `lawyer${i}@contoso.example`, accountEnabled: true, userType: "Member", department: "Legal" }),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `s-${i}`, displayName: `Seller ${i}`, userPrincipalName: `seller${i}@contoso.example`, accountEnabled: true, userType: "Member", department: "Sales" })),
  ];
}

describe("result size rule", () => {
  it("applies the rules in order: coverage, completeness, then size", () => {
    // (a) A call that does not cover the question keeps the model path, even incomplete and over the limit.
    assert.deepEqual(resultSize({ covered: false, complete: false, rowTokens: 10_000, rowTokenLimit: 100 }), { large: false });
    // (b) Incomplete is large whatever the size, and with no limit (a hosted provider).
    assert.deepEqual(resultSize({ covered: true, complete: false, rowTokens: 1 }), { large: true, reason: "incomplete" });
    // (c) Over the limit.
    assert.deepEqual(resultSize({ covered: true, complete: true, rowTokens: 101, rowTokenLimit: 100 }), { large: true, reason: "size" });
    // (d) Within the limit, or no limit: small.
    assert.deepEqual(resultSize({ covered: true, complete: true, rowTokens: 100, rowTokenLimit: 100 }), { large: false });
    assert.deepEqual(resultSize({ covered: true, complete: true, rowTokens: 10_000 }), { large: false });
  });

  it("takes the limit from the provider-reported window and the model's size class, for local providers only", () => {
    const measured = RESULT_SIZE_CLASSES.find((entry) => entry.fraction !== undefined)!;
    assert.ok(measured, "at least one size class is measured");
    assert.equal(resultRowTokenLimit({ providerIsLocal: true, model: "unsloth/Qwen3.5-4B-GGUF:Q4_K_M", contextWindow: 65_536 }), Math.floor(measured.fraction! * 65_536));
    assert.equal(resultRowTokenLimit({ providerIsLocal: true, model: "qwen3.5:4b", contextWindow: 8_192 }), Math.floor(measured.fraction! * 8_192));
    // No window reported, no size in the name, a hosted provider or an unmeasured class: rule (c) is off.
    assert.equal(resultRowTokenLimit({ providerIsLocal: true, model: "qwen3.5:4b" }), undefined);
    assert.equal(resultRowTokenLimit({ providerIsLocal: true, model: "my-model", contextWindow: 65_536 }), undefined);
    assert.equal(resultRowTokenLimit({ providerIsLocal: false, model: "qwen3.5:4b", contextWindow: 65_536 }), undefined);
    assert.equal(resultRowTokenLimit({ providerIsLocal: true, model: "gpt-oss:20b", contextWindow: 65_536 }), undefined);
  });

  it("scales the row estimate of one page to the whole match", () => {
    const rows = [{ displayName: "Anna Kovacs" }, { displayName: "Bence Nagy" }];
    assert.equal(estimateRowTokens(rows, 2) * 5 >= estimateRowTokens(rows, 10) - 5, true);
    assert.ok(estimateRowTokens(rows, 10) > estimateRowTokens(rows, 2));
    assert.equal(estimateRowTokens([], 0), 0);
  });

  it("writes a capped log count with the window sentence, never as all of them", () => {
    const answer = largeResultAnswer({
      label: "Entra sign-ins",
      filters: [{ field: "status.errorCode", op: "neq", value: 0 }],
      metadata: { rowCount: 812, complete: false, coverage: "Newest 10,000 entries from the 7 days before refreshedAt. Older entries in that window and all older logs were not collected, so counts are not totals for the 7 days.", fieldNames: [], queryDescription: "" },
    });
    assert.match(answer, /^812 cached Entra sign-ins failed\./);
    assert.match(answer, /Newest 10,000 entries from the 7 days before the last refresh\./);
    assert.match(answer, /counts are not totals for the 7 days/);
    assert.doesNotMatch(answer, /\ball (?:\d|of the|sign-ins|entries from)/i);
    assert.match(answer, /To have them analysed, ask for that separately\./);
  });
});

describe("large results in the agentic loop", () => {
  const listLegal = JSON.stringify({ tool: "count_cached", params: { resource: "users", where: { department: "Legal" }, list: true } });

  async function run(options: { providerIsLocal: boolean; contextWindow?: number; partial?: boolean; question?: string; replies?: string[]; rows?: Array<Record<string, unknown>>; voice?: boolean; /** What graph_get returns, or what each call returns in turn. */ graph?: Record<string, unknown> | Array<Record<string, unknown>> }) {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-result-size-"));
    const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    try {
      store.replaceGraphResources({
        tenantId: tenant.id, resource: "users", label: "Users", scopeSet: [], refreshedAt: new Date().toISOString(), rows: options.rows ?? users(),
        ...(options.partial ? { pageLimitReached: true, tenantTotal: 500 } : {}),
      });
      const prompts: string[] = [];
      const replies = options.replies ?? [listLegal, JSON.stringify({ final: true, answer: "Done." })];
      const llm: RunLlmApi = {
        available: true, defaultModel: "qwen3.5:4b",
        ...(options.contextWindow ? { contextWindow: async () => options.contextWindow } : {}),
        async complete(request) { prompts.push(`${request.system ?? ""}\n${request.prompt}`); return { text: replies[Math.min(prompts.length - 1, replies.length - 1)]!, model: "qwen3.5:4b" }; },
        async *stream() { /* not used */ },
      };
      const tables: ChatDataTable[] = [];
      const notices: string[] = [];
      let graphCalls = 0;
      const tools: IntuneChatToolContext = {
        tenantId: tenant.id, store, grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES),
        graphForScopes: async () => {
          if (!options.graph) throw new Error("no Graph");
          return { listManagedDevices: async () => [], retireManagedDevice: async () => { throw new Error("no writes"); }, request: async () => (Array.isArray(options.graph) ? options.graph[Math.min(graphCalls++, options.graph.length - 1)] : options.graph) };
        },
        refreshResource: async () => { throw new Error("no refresh"); },
        attachTable: (table: ChatDataTable) => { tables.push(table); return true; },
        noteTableOmission: (note: string) => notices.push(note),
      } as unknown as IntuneChatToolContext;
      const result = await runAgenticChat({
        question: options.question ?? "Which users are in the Legal department?",
        tenant, providerId: options.providerIsLocal ? "ollama" : "anthropic", providerIsLocal: options.providerIsLocal,
        model: "qwen3.5:4b", llm, tools, plannedResources: ["users"], agentSuggestions: [], generatedAt: new Date().toISOString(), maxTokens: 900,
        ...(options.voice ? { voice: true, observationCharBudget: 6000 } : {}),
      });
      return { result, prompts, tables, notices };
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("voice: a large cache list, its breakdown and an incomplete graph_get reach the model as metadata only (follow-up F2)", async () => {
    const replies = [
      listLegal,
      JSON.stringify({ tool: "count_cached", params: { resource: "users", where: { department: "Legal" }, groupBy: "userPrincipalName" } }),
      JSON.stringify({ tool: "graph_get", params: { path: "/users" } }),
      JSON.stringify({ final: true, answer: "Thirty users are in Legal; the rows are in the chat table." }),
    ];
    const graph = { value: users(), "@odata.nextLink": "https://graph.microsoft.com/beta/users?$skiptoken=next" };
    for (const providerIsLocal of [false, true]) {
      const { result, prompts, tables } = await run({ providerIsLocal, partial: true, voice: true, replies, graph });
      assert.equal(result.ok, true);
      // Voice keeps its spoken answer: the model words the count, code does not answer for it.
      assert.equal(result.ok && result.answer, "Thirty users are in Legal; the rows are in the chat table.");
      assert.equal(prompts.length, 4, "every read went back to the model");
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      assert.match(prompts[1]!, /"rowCount":30/);
      assert.match(prompts[2]!, /"withheldGroups":\{"userPrincipalName":30\}/);
      assert.match(prompts[3]!, /graph_get on \/users/);
      assert.match(JSON.stringify(tables), SENTINEL, "the rows are in the tables");
    }
  });

  it("graph_get: a read of another spelling of a path judged large keeps its rows from the model (Astra F2 review)", async () => {
    // A path with no cached resource: its verdict is kept under the path, whatever its spelling.
    const skus = (n: number) => Array.from({ length: n }, (_, i) => ({ skuId: `sku-${i}`, skuPartNumber: `SENTINEL-A2-SKU-${i}` }));
    // The first read has a nextLink, so it is incomplete; the second is small and complete, under another spelling.
    const more = { value: skus(5), "@odata.nextLink": "https://graph.microsoft.com/beta/subscribedSkus?$skiptoken=next" };
    const { result, prompts, tables } = await run({
      providerIsLocal: false,
      replies: [
        JSON.stringify({ tool: "graph_get", params: { path: "/subscribedSkus" } }),
        JSON.stringify({ tool: "graph_get", params: { path: "/SubscribedSkus/", query: { $select: "skuPartNumber,skuId" } } }),
        JSON.stringify({ final: true, answer: "Done." }),
      ],
      graph: [more, { value: skus(2) }],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.toolTrace.every((entry) => !entry.error), JSON.stringify(result.toolTrace.map((entry) => entry.error)));
    assert.equal(prompts.length, 3);
    for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    assert.match(prompts[2]!, /"rowCount":2\b/);
    // Not a cached resource: no table, and the metadata says none is shown.
    assert.equal(tables.length, 0);
    assert.match(prompts[1]!, /no table of them is shown/);
  });

  it("graph_get: with Graph's own count the row count is exact, and the coverage says only that not every row was read (Fable F2 review)", () => {
    const read = graphListResult({} as IntuneChatToolContext, "graph_get", {
      path: "/users", query: { $count: "true", $top: "1" }, rowCountInPage: 1, returnedRows: 1, totalCount: 500, nextLinkPresent: true, truncated: true, rows: [{ id: "u-1" }],
    });
    assert.equal(read?.metadata.rowCount, 500);
    assert.equal(read?.metadata.complete, false);
    assert.match(read?.metadata.coverage ?? "", /reports 500 rows in all, an exact count; this live read returned 1 of them, so not every row was read\./);
    assert.doesNotMatch(read?.metadata.coverage ?? "", /not a full count/);
  });

  it("rule (c): a local model's covered list over its row limit is written by code, with a table and no rows to the model", async () => {
    const { result, prompts, tables } = await run({ providerIsLocal: true, contextWindow: 2_000 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(prompts.length, 1, "no model call after the tool result");
    assert.equal(result.answer, "30 cached Users have department \"Legal\".\n\nThese rows were not sent to the model. To have them analysed, ask for that separately.");
    assert.doesNotMatch(result.answer, SENTINEL);
    assert.equal(tables.length, 1);
    assert.equal(tables[0]!.totalCount, 30);
    assert.match(JSON.stringify(tables[0]!.rows), SENTINEL);
  });

  it("rule (d): the same list within the limit reaches the model as today", async () => {
    const { result, prompts, tables } = await run({ providerIsLocal: true, contextWindow: 10_000_000 });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.answer, "Done.");
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, SENTINEL);
    assert.equal(tables.length, 0);
  });

  it("rule (c) is local only: a hosted provider gets a complete list as today", async () => {
    const { prompts } = await run({ providerIsLocal: false, contextWindow: 2_000 });
    assert.match(prompts[1]!, SENTINEL);
  });

  it("rule (b): an incomplete cache is large for a hosted provider too, and says what the cache covers", async () => {
    const { result, prompts, tables } = await run({ providerIsLocal: false, partial: true });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(prompts.length, 1);
    assert.match(result.answer, /^30 cached Users have department "Legal"\.\n\nThe last refresh stopped before every row was read, so the cache holds part of this resource and counts are not tenant-wide totals\./);
    assert.equal(tables[0]!.partial, true);
  });

  it("rule (a): a call that does not cover the question keeps the model path, rows included", async () => {
    // "enabled" has no filter in this call, so the coverage check declines it.
    const { result, prompts, tables } = await run({ providerIsLocal: true, contextWindow: 2_000, partial: true, question: "Which enabled users are in the Legal department?" });
    assert.equal(result.ok, true);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, SENTINEL);
    assert.equal(tables.length, 0);
  });

  it("a zero or a corrected result on an incomplete cache stays with the model, with the tool's hints (review F1)", async () => {
    // The cache says "Legal Affairs": "Legal" matches nothing, and the result names the cached values.
    const affairs = users().map((row) => (row.department === "Legal" ? { ...row, department: "Legal Affairs" } : row));
    const zero = await run({ providerIsLocal: false, partial: true, rows: affairs });
    assert.ok(zero.prompts.length >= 2);
    assert.match(zero.prompts[1]!, /cachedValues|correctedCount/);
    assert.equal(zero.tables.length, 0);
    // Some rows say "Legal", more contain it: the wider match is the model's to weigh, so the rows reach it as today.
    // (More than ten departments, so the schema lists no values and the tool compares the wider match.)
    const wider = [
      ...users().map((row, i) => (i >= 25 && row.department === "Legal" ? { ...row, department: "Legal Affairs" } : row.department === "Sales" ? { ...row, department: `Sales ${i}` } : row)),
      ...Array.from({ length: 6 }, (_, i) => ({ id: `o-${i}`, displayName: `Operator ${i}`, userPrincipalName: `op${i}@contoso.example`, accountEnabled: true, userType: "Member", department: `Operations ${i}` })),
    ];
    const widened = await run({ providerIsLocal: false, partial: true, rows: wider });
    assert.equal(widened.prompts.length, 2);
    assert.match(widened.prompts[1]!, /widerMatches/);
    assert.equal(widened.tables.length, 0);
  });

  it("an incomplete list read in the filters array form is large like the where form (review N1)", async () => {
    const replies = [JSON.stringify({ tool: "query_cache", params: { resource: "users", filters: [{ field: "department", op: "eq", value: "Legal" }], limit: 50 } })];
    const { result, prompts, tables } = await run({ providerIsLocal: false, partial: true, replies });
    assert.equal(prompts.length, 1);
    assert.equal(result.ok, true);
    if (result.ok) assert.match(result.answer, /^30 cached Users have department "Legal"\./);
    assert.equal(tables[0]!.totalCount, 30);
  });

  it("an incomplete list read with bare field/value pairs in filters is large too (review round 2, N1)", async () => {
    const replies = [JSON.stringify({ tool: "query_cache", params: { resource: "users", filters: [{ department: "Legal" }], limit: 50 } })];
    const { result, prompts, tables } = await run({ providerIsLocal: false, partial: true, replies });
    assert.equal(prompts.length, 1);
    assert.equal(result.ok, true);
    if (result.ok) assert.match(result.answer, /^30 cached Users have department "Legal"\./);
    assert.equal(tables[0]!.totalCount, 30);
  });

  it("a day window in the filters form is read like the same window in where (review round 3, N2)", async () => {
    const question = "Which sign-ins failed in the last 7 days?";
    const conditions = [{ "status.errorCode": { neq: 0 } }, { createdDateTime: { withinLastDays: 7 } }];
    for (const params of [
      { resource: "signIns", where: Object.assign({}, ...conditions), list: true },
      { resource: "signIns", filters: conditions, list: true },
    ]) {
      const dir = await mkdtemp(join(tmpdir(), "openadminos-result-size-"));
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      try {
        store.replaceGraphResources({
          tenantId: tenant.id, resource: "signIns", label: "Sign-ins", scopeSet: [], refreshedAt: new Date().toISOString(), pageLimitReached: true,
          rows: Array.from({ length: 20 }, (_, i) => ({ id: `s-${i}`, createdDateTime: new Date(Date.now() - (i + 1) * 3_600_000).toISOString(), userPrincipalName: `user${i}@contoso.example`, status: { errorCode: i < 12 ? 50126 : 0 } })),
        });
        let calls = 0;
        const llm: RunLlmApi = { available: true, defaultModel: "claude-sonnet-5-5", async complete() { calls += 1; return { text: calls === 1 ? JSON.stringify({ tool: "count_cached", params }) : JSON.stringify({ final: true, answer: "Model answer." }), model: "m" }; }, async *stream() { /* not used */ } };
        const tables: ChatDataTable[] = [];
        const tools = { tenantId: tenant.id, store, grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES), attachTable: (table: ChatDataTable) => { tables.push(table); return true; } } as unknown as IntuneChatToolContext;
        const result = await runAgenticChat({ question, tenant, providerId: "anthropic", providerIsLocal: false, model: "claude-sonnet-5-5", llm, tools, plannedResources: ["signIns"], agentSuggestions: [], generatedAt: new Date().toISOString(), maxTokens: 900 });
        assert.equal(calls, 1, `${Object.keys(params).join("+")}: code wrote the answer`);
        assert.equal(result.ok, true);
        if (result.ok) assert.match(result.answer, /^12 cached Sign-in logs failed and have a time from \d+ \w+ \d{4} \d\d:\d\d UTC to \d+ \w+ \d{4} \d\d:\d\d UTC\./);
        assert.equal(tables[0]!.totalCount, 12);
      } finally {
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("a large result that cannot be answered yet reaches the model as metadata only", async () => {
    // A failed read of another resource is pending, so code does not answer: the model reads the metadata and answers itself.
    const replies = [
      JSON.stringify({ tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } }),
      listLegal,
      JSON.stringify({ final: true, answer: "30 users are in Legal." }),
    ];
    const { prompts, tables } = await run({ providerIsLocal: true, contextWindow: 2_000, replies });
    assert.ok(prompts.length >= 3);
    for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    assert.match(prompts.at(-1)!, /"rowCount":30,"complete":true,"fieldNames":\[[^\]]*"userPrincipalName"[^\]]*\],"queryDescription":"count_cached on users where department eq \\"Legal\\""/);
    assert.equal(tables.length, 1);
  });
});

/**
 * Both turns of a conversation through the app: a large result, then
 * "Summarize that answer". No model request in either turn may hold a row
 * value; the table data does, and the stored text does not.
 */
describe("large results never reach a model request (sentinel)", () => {
  interface Case {
    name: string;
    provider: { id: ProviderId; model: string; local: boolean };
    /** Seeds the cache; Graph answers a refresh of the resource with the same rows. */
    resource: "users" | "signIns";
    rows: Array<Record<string, unknown>>;
    capped: boolean;
    question: string;
    call: Record<string, unknown>;
    /** The call's condition in another form. */
    rewritten: Record<string, unknown>;
    answer: RegExp;
  }

  async function withApp(c: Case, run: (app: { store: AppStateStore; prompts: string[]; script: (replies: unknown[]) => void; /** What a live Graph read of the case's path returns; more adds a nextLink. */ graph: { rows: Array<Record<string, unknown>>; more: boolean } }) => Promise<void>, options: { mode?: "auto" | "always-deterministic"; contextWindow?: number; contextWindowLookup?: RunLlmApi["contextWindow"] } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-result-size-app-"));
    const statePath = join(dir, "state.json");
    await writeFile(statePath, JSON.stringify({
      activeProviderId: c.provider.id, providerChosenByUser: true, activeModelByProviderId: { [c.provider.id]: c.provider.model },
      installedAgents: [], runs: [], tenants: [tenant], activeTenantId: tenant.id,
    }));
    const originalOllamaUrl = process.env.OPENAGENTS_OLLAMA_URL;
    process.env.OPENAGENTS_OLLAMA_URL = "http://127.0.0.1:9";
    const prompts: string[] = [];
    let replies: string[] = [];
    let reply = 0;
    const path = c.resource === "users" ? "/users" : "/auditLogs/signIns";
    const graph = { rows: c.rows, more: false };
    const store = new AppStateStore({
      filePath: statePath, userDataPath: dir, statsApiUrl: "",
      tokenStore: { read: async () => "", write: async () => undefined },
      mcpCatalog: [],
      ...(c.provider.local ? {} : { providerListFactory: () => providerCatalog.map((entry) => (entry.id === c.provider.id ? { ...entry, status: "available" as const, models: [c.provider.model] } : entry)) }),
      graphFactory: () => ({
        listManagedDevices: async () => [],
        retireManagedDevice: async () => { throw new Error("no writes"); },
        request: async (request: { path: string }) => (request.path === path
          ? { value: graph.rows, ...(graph.more ? { "@odata.nextLink": `https://graph.microsoft.com/beta${path}?$skiptoken=next` } : {}) }
          : { value: [] }),
      }),
      llmFactory: () => ({
        available: true, defaultModel: c.provider.model,
        // A small window, so the local 4B's measured share of it is below these rows. Hosted adapters report none.
        ...(c.provider.local ? { contextWindow: options.contextWindowLookup ?? (async () => options.contextWindow ?? 2_000) } : {}),
        async complete(options) {
          prompts.push(`${options.system ?? ""}\n${options.prompt}`);
          return { text: replies[Math.min(reply++, replies.length - 1)]!, model: c.provider.model };
        },
        async *stream(options) {
          prompts.push(`${options.system ?? ""}\n${options.prompt}`);
          const text = replies[Math.min(reply++, replies.length - 1)]!;
          yield { delta: text, accumulated: text, done: false, model: c.provider.model };
          yield { delta: "", accumulated: text, done: true, model: c.provider.model };
        },
      }),
    });
    try {
      await store.setChatInvestigationMode(options.mode ?? "always-agentic");
      const cache = (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore();
      cache.replaceGraphResources({
        tenantId: tenant.id, resource: c.resource, label: c.resource, scopeSet: [...GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === c.resource)!.scopes],
        refreshedAt: new Date().toISOString(), rows: c.rows, ...(c.capped ? { pageLimitReached: true } : {}),
      });
      await run({ store, prompts, graph, script(next) { replies = next.map((item) => (typeof item === "string" ? item : JSON.stringify(item))); reply = 0; } });
    } finally {
      store.close();
      if (originalOllamaUrl === undefined) delete process.env.OPENAGENTS_OLLAMA_URL;
      else process.env.OPENAGENTS_OLLAMA_URL = originalOllamaUrl;
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** 30 failed sign-ins from the last day, the first five by sentinel accounts, and 10 successful ones. */
  const signIns = Array.from({ length: 40 }, (_, i) => ({
    id: `signin-${i}`,
    createdDateTime: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
    userPrincipalName: i < 5 ? `SENTINEL-A2-${i}@example.invalid` : `user${i}@contoso.example`,
    userDisplayName: i < 5 ? `SENTINEL-A2-${i}` : `User ${i}`,
    // Hosted requests redact principal and display names; an app name passes, so it carries a sentinel too. Every
    // row has its own app name: a field with ten values or fewer lists them in the cache schema the prompt carries.
    appDisplayName: i < 5 ? `SENTINEL-A2-APP-${i}` : `App ${i}`,
    status: { errorCode: i < 30 ? 50126 : 0 },
  }));
  const cases: Case[] = [
    {
      name: "local provider, over the 4B row limit (rule c)",
      provider: { id: "ollama", model: "qwen3.5:4b", local: true },
      resource: "users", rows: users(), capped: false,
      question: "Which users are in the Legal department?",
      call: { resource: "users", where: { department: "Legal" }, list: true },
      rewritten: { department: { eq: "Legal" } },
      answer: /^30 cached Users have department "Legal"\./,
    },
    {
      name: "mocked hosted provider, capped sign-in window (rule b)",
      provider: { id: "anthropic", model: "claude-sonnet-5-5", local: false },
      resource: "signIns", rows: signIns, capped: true,
      question: "Which sign-ins failed?",
      call: { resource: "signIns", where: { "status.errorCode": { neq: 0 } }, list: true },
      rewritten: { status: { errorCode: { neq: 0 } } },
      answer: /^30 cached .+ failed\.\n\nNewest 40 entries from the 7 days before the last refresh\./,
    },
  ];
  it("control: the same sign-ins uncapped are small for the hosted model, and the capture sees their values", async () => {
    await withApp({ ...cases[1]!, capped: false }, async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: cases[1]!.call }, { final: true, answer: "Model answer." }]);
      const consent = { hostedProviderConsent: { tenantId: tenant.id, providerId: "anthropic" as const, model: "claude-sonnet-5-5", acknowledgedAt: new Date().toISOString() } };
      const message = (await store.sendIntuneChatMessage({ content: cases[1]!.question, ...consent })).assistantMessage;
      assert.match(message.content, /^Model answer\./);
      assert.ok(prompts.some((prompt) => SENTINEL.test(prompt)));
    });
  });

  for (const c of cases) for (const shape of ["plain", "reread", "grouped", "sorted"] as const) {
    const reread = shape === "reread";
    const label = { plain: "", reread: ", re-read in other shapes after the large verdict (review F2)", grouped: ", re-read as a breakdown by principal after the large verdict (Astra A2 P1)", sorted: ", sorted on the first read (Astra A2 P1)" }[shape];
    it(`${c.name}${label}`, async () => {
      await withApp(c, async ({ store, prompts, script }) => {
        const consent = c.provider.local ? {} : { hostedProviderConsent: { tenantId: tenant.id, providerId: c.provider.id, model: c.provider.model, acknowledgedAt: new Date().toISOString() } };
        const where = c.call.where as Record<string, unknown>;
        const [field, value] = Object.entries(where)[0]!;
        script(reread
          ? [
            // A failed read keeps code from answering, so the model reads on: sorted, paged, projected and in the filters form.
            { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
            { tool: "count_cached", params: c.call },
            { tool: "query_cache", params: { resource: c.call.resource, where, sort: { field: "id", direction: "desc" }, limit: 50 } },
            // The same condition rewritten (an operator object, or a nested path) with a sort, then no condition at all.
            { tool: "query_cache", params: { resource: c.call.resource, where: c.rewritten, sort: { field: "id", direction: "asc" }, limit: 50 } },
            { tool: "query_cache", params: { resource: c.call.resource, limit: 50 } },
            { tool: "query_cache", params: { resource: c.call.resource, where, select: ["id"], offset: 10, limit: 50 } },
            { tool: "query_cache", params: { resource: c.call.resource, filters: [value && typeof value === "object" ? { field, op: Object.keys(value)[0], value: Object.values(value)[0] } : { field, op: "eq", value }], limit: 50 } },
            { final: true, answer: "Model answer." },
          ]
          : shape === "grouped"
            ? [
              { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
              { tool: "count_cached", params: c.call },
              // A breakdown without list: its group keys would be the principals.
              { tool: "count_cached", params: { resource: c.call.resource, where, groupBy: "userPrincipalName" } },
              { final: true, answer: "Model answer." },
            ]
            : shape === "sorted"
            ? [{ kind: "tenant", sources: [], tool: "query_cache", params: { resource: c.call.resource, where, sort: { field: "id", direction: "desc" }, limit: 50 } }, { final: true, answer: "Model answer." }]
            : [{ kind: "tenant", sources: [], tool: "count_cached", params: c.call }, { final: true, answer: "Model answer." }]);
        const first = await store.sendIntuneChatMessage({ content: c.question, ...consent });
        const answer = first.assistantMessage;
        assert.equal(answer.status, "completed", `first turn: ${answer.content}`);
        if (reread) {
          // Every re-read ran and returned (only the deliberate groups read failed), so none passed for want of rows.
          const reads = (answer.toolTrace ?? []).filter((entry) => entry.tool === "query_cache" || (entry.tool === "count_cached" && entry.params && (entry.params as { resource?: string }).resource === c.resource));
          assert.equal(reads.length, 6, JSON.stringify(answer.toolTrace?.map((entry) => entry.tool)));
          for (const entry of reads) assert.equal(entry.error, undefined, entry.error);
        }
        else if (shape === "grouped") {
          const grouped = (answer.toolTrace ?? []).filter((entry) => entry.tool === "count_cached" && (entry.params as { groupBy?: unknown }).groupBy);
          assert.equal(grouped.length, 1);
          assert.equal(grouped[0]!.error, undefined);
          // The breakdown reached the model with how many principals there are, not who they are.
          assert.ok(prompts.some((prompt) => /"withheldGroups":\{"userPrincipalName":30\}/.test(prompt)), "the grouped re-read reached the model without its keys");
        }
        else assert.match(answer.content, c.answer);
        if (shape === "sorted") {
          // The table keeps the order the read asked for.
          const table = answer.dataTables?.[0];
          const ids = table?.rows.map((row) => row[table.columns.indexOf("id")]) ?? [];
          assert.equal(ids.length, 30);
          assert.deepEqual(ids, [...ids].sort().reverse());
        }
        assert.doesNotMatch(answer.content, SENTINEL);
        assert.match(JSON.stringify(answer.dataTables), SENTINEL);
        const firstTurn = prompts.length;
        assert.ok(firstTurn >= 1);

        // A local model must read tenant data before it answers a tenant question, so its follow-up counts again first.
        script([
          ...(c.provider.local ? [{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: c.call.resource, where: c.call.where } }] : []),
          { kind: "tenant", sources: [], final: true, answer: "That answer counted 30 rows." },
        ]);
        const second = await store.streamIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id, ...consent }, () => {});
        assert.equal(second.assistantMessage.status, "completed", second.assistantMessage.content);
        assert.ok(prompts.length > firstTurn, "the follow-up made a model request");
        // The earlier answer's text reached the follow-up as memory; no row value did, in any request of either turn.
        if (shape === "plain" || shape === "sorted") assert.ok(prompts.slice(firstTurn).some((prompt) => prompt.includes("30 cached")), "the follow-up carried the first answer");
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
        const stored = (await store.getIntuneChatMessages(first.conversation.id)).find((message) => message.id === answer.id)!;
        assert.doesNotMatch(stored.content, SENTINEL);
        assert.match(JSON.stringify(stored.dataTables), SENTINEL);
      });
    });
  }
  for (const c of cases) it(`${c.name}: "Summarize that answer" keeps the rows from the model and the earlier list for "these" (e2e round 2, D6)`, async () => {
    await withApp(c, async ({ store, prompts, script }) => {
      const consent = c.provider.local ? {} : { hostedProviderConsent: { tenantId: tenant.id, providerId: c.provider.id, model: c.provider.model, acknowledgedAt: new Date().toISOString() } };
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: c.call }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: c.question, ...consent });
      assert.match(first.assistantMessage.content, c.answer);
      // The follow-up names no resource and reads a 25-row page of every row, the first ones carrying sentinels.
      script([
        { kind: "tenant", sources: [], tool: "query_cache", params: { resource: c.resource, limit: 25 } },
        { tool: "count_cached", params: { resource: c.resource, groupBy: c.resource === "users" ? "userPrincipalName" : "appDisplayName" } },
        { final: true, answer: "That answer listed 30 rows." },
      ]);
      const before = prompts.length;
      const second = (await store.streamIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id, ...consent }, () => {})).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.ok(prompts.length > before + 1, "the model read both results");
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      assert.match(second.content, /^That answer listed 30 rows\.\n\nThe .+ rows behind the earlier answer were not given to the model\./);
      assert.equal(second.dataTables, undefined, "no table of the page");
      // "These" still means the 30 rows of the first answer, not the page the summary read.
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: c.resource } }, { final: true, answer: "Counted." }]);
      const third = prompts.length;
      await store.streamIntuneChatMessage({ content: "How many of these are there?", conversationId: first.conversation.id, ...consent }, () => {});
      assert.ok(prompts.slice(third).some((prompt) => /"pinnedRows":30\b/.test(prompt)), "the follow-up read the 30 pinned rows");
    });
  });

  // graph_get follows the same rule (follow-up F2): a live list over the local budget, or one Graph says has more
  // rows, reaches the model as metadata with its rows in a table; a later turn's read of those rows gets no rows either.
  for (const [c, rule] of [[cases[0]!, "over the 4B row limit (rule c)"], [cases[1]!, "with a nextLink (rule b)"]] as const) {
    it(`graph_get, ${c.provider.local ? "local" : "mocked hosted"} provider, ${rule}: no row value in either turn (follow-up F2)`, async () => {
      await withApp(c, async ({ store, prompts, script, graph }) => {
        const consent = c.provider.local ? {} : { hostedProviderConsent: { tenantId: tenant.id, providerId: c.provider.id, model: c.provider.model, acknowledgedAt: new Date().toISOString() } };
        const path = c.resource === "users" ? "/users" : "/auditLogs/signIns";
        graph.more = !c.provider.local;
        script([{ kind: "tenant", sources: [], tool: "graph_get", params: { path } }, { final: true, answer: "Model answer." }]);
        const first = await store.sendIntuneChatMessage({ content: c.question, ...consent });
        const answer = first.assistantMessage;
        assert.equal(answer.status, "completed", answer.content);
        const read = (answer.toolTrace ?? []).find((entry) => entry.tool === "graph_get");
        assert.ok(read && !read.error, JSON.stringify(read));
        assert.ok(prompts.some((prompt) => /"rowCount":\d+/.test(prompt) && prompt.includes(`graph_get on ${path}`)), "the model read the metadata");
        assert.equal(prompts.some((prompt) => /"complete":false/.test(prompt)), !c.provider.local);
        assert.match(JSON.stringify(answer.dataTables), SENTINEL, "the rows are in the table");
        assert.ok(answer.dataTables?.every((table) => table.liveCoverage), "the table reads as collected, not cached");
        assert.doesNotMatch(answer.content, SENTINEL);
        const firstTurn = prompts.length;

        // A small, complete read of the same rows in the next turn: the earlier answer kept them from the model.
        graph.rows = c.rows.slice(0, 3);
        graph.more = false;
        script([{ kind: "tenant", sources: [], tool: "graph_get", params: { path, query: { $top: 3 } } }, { kind: "tenant", sources: [], final: true, answer: "That answer read the rows." }]);
        const second = (await store.streamIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id, ...consent }, () => {})).assistantMessage;
        assert.equal(second.status, "completed", second.content);
        assert.ok(prompts.length > firstTurn, "the follow-up made a model request");
        assert.ok(prompts.slice(firstTurn).some((prompt) => /"rowCount":3\b/.test(prompt)), "the follow-up read the metadata");
        assert.equal(second.dataTables, undefined, "no table of rows the model was kept from");
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
        const stored = (await store.getIntuneChatMessages(first.conversation.id)).find((message) => message.id === answer.id)!;
        assert.doesNotMatch(stored.content, SENTINEL);
        assert.match(JSON.stringify(stored.dataTables), SENTINEL);
      });
    });
  }

  it("control: a small complete graph_get read reaches the hosted model with its rows (follow-up F2)", async () => {
    await withApp(cases[1]!, async ({ store, prompts, script }) => {
      const c = cases[1]!;
      script([{ kind: "tenant", sources: [], tool: "graph_get", params: { path: "/auditLogs/signIns" } }, { final: true, answer: "Model answer." }]);
      const consent = { hostedProviderConsent: { tenantId: tenant.id, providerId: c.provider.id, model: c.provider.model, acknowledgedAt: new Date().toISOString() } };
      const message = (await store.sendIntuneChatMessage({ content: c.question, ...consent })).assistantMessage;
      assert.equal(message.status, "completed", message.content);
      assert.ok(prompts.some((prompt) => SENTINEL.test(prompt)));
      assert.equal(message.dataTables, undefined);
    });
  });

  it("\"Summarize that answer\" reading two different pages keeps both from the model and shows no table (Astra D6)", async () => {
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      const c = cases[0]!;
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: c.call }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: c.question });
      assert.match(first.assistantMessage.content, c.answer);
      script([
        { kind: "tenant", sources: [], tool: "query_cache", params: { resource: c.resource, limit: 25 } },
        { tool: "query_cache", params: { resource: c.resource, limit: 10, offset: 5 } },
        { final: true, answer: "That answer listed 30 rows." },
      ]);
      const before = prompts.length;
      const second = (await store.sendIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id })).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.ok(prompts.length > before + 1, "the model read both results");
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      assert.equal(second.dataTables, undefined, "no table of either page");
      assert.match(second.content, /The .+ rows behind the earlier answer were not given to the model\./);
    });
  });

  it("the earlier answer's mark expires after a turn that read nothing of it: a later read gets rows as usual (review of D6)", async () => {
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      const c = cases[0]!;
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: c.call }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: c.question });
      assert.match(first.assistantMessage.content, c.answer);
      // A question on another resource reads no users.
      const cache = (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore();
      cache.replaceGraphResources({ tenantId: tenant.id, resource: "groups", label: "groups", scopeSet: [...GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === "groups")!.scopes], refreshedAt: new Date().toISOString(), rows: [{ id: "g-1", displayName: "Legal team", securityEnabled: true }] });
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups" } }, { final: true, answer: "One group." }]);
      const second = await store.sendIntuneChatMessage({ content: "How many groups are there?", conversationId: first.conversation.id });
      assert.equal(second.assistantMessage.status, "completed", second.assistantMessage.content);
      assert.equal(second.assistantMessage.cacheRows?.withheld, undefined, "nothing withheld is recorded again");
      script([{ kind: "tenant", sources: [], tool: "query_cache", params: { resource: "users", limit: 25 } }, { final: true, answer: "Read." }]);
      const before = prompts.length;
      const third = await store.sendIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id });
      assert.equal(third.assistantMessage.status, "completed", third.assistantMessage.content);
      assert.ok(prompts.slice(before).some((prompt) => SENTINEL.test(prompt)), "the read's rows reached the model");
      assert.doesNotMatch(third.assistantMessage.content, /behind the earlier answer were not given/);
    });
  });

  it("a breakdown after the large verdict forwards listed values only, key by key: 'All' passes, object ids are counted (Astra A2 round 2)", async () => {
    const ids = ["5e171ae1-0000-4000-8000-00000000a2a1", "5e171ae1-0000-4000-8000-00000000a2a2"];
    const rows = users().map((row, i) => ({ ...row, assignmentScope: i < 10 ? "All" : ids[i % 2] }));
    await withApp({ ...cases[0]!, rows }, async ({ store, prompts, script }) => {
      script([
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
        { tool: "count_cached", params: cases[0]!.call },
        { tool: "count_cached", params: { resource: "users", where: { department: "Legal" }, groupBy: "assignmentScope" } },
        { final: true, answer: "Model answer." },
      ]);
      const message = (await store.sendIntuneChatMessage({ content: cases[0]!.question })).assistantMessage;
      assert.equal(message.status, "completed", message.content);
      const toModel = prompts.join("\n");
      assert.match(toModel, /"groups":\{"assignmentScope":\{"All":10\}\}/);
      assert.match(toModel, /"withheldGroups":\{"assignmentScope":2\}/);
      for (const id of ids) assert.ok(!toModel.includes(id), `${id} reached the model`);
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    });
  });

  it("a breakdown after the large verdict forwards department keys and withholds companyName (owner decision 2026-12-06)", async () => {
    const rows = users().map((row, i) => ({ ...row, companyName: i % 2 ? "Contoso Ltd" : "Fabrikam Inc" }));
    await withApp({ ...cases[0]!, rows }, async ({ store, prompts, script }) => {
      script([
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
        { tool: "count_cached", params: cases[0]!.call },
        { tool: "count_cached", params: { resource: "users", where: { accountEnabled: true }, groupBy: "department" } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Legal" }, groupBy: "companyName" } },
        { final: true, answer: "Model answer." },
      ]);
      const message = (await store.sendIntuneChatMessage({ content: cases[0]!.question })).assistantMessage;
      assert.equal(message.status, "completed", message.content);
      const toModel = prompts.join("\n");
      assert.match(toModel, /"groups":\{"department":\{"Legal":30,"Sales":5\}\}/);
      assert.match(toModel, /"withheldGroups":\{"companyName":2\}/);
      assert.ok(!toModel.includes("Contoso Ltd") && !toModel.includes("Fabrikam Inc"), "a company name reached the model");
    });
  });

  it("a raw value that reads like the host's summary bucket is withheld like any other (Astra A2 round 3)", async () => {
    // Twelve scope texts: too many for the schema to list, one of them reading like "(N other values)".
    const scopes = ["(123 other values)", ...Array.from({ length: 11 }, (_, i) => `Scope ${i}`)];
    const rows = users().map((row, i) => ({ ...row, assignmentScope: scopes[i % scopes.length] }));
    await withApp({ ...cases[0]!, rows }, async ({ store, prompts, script }) => {
      script([
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
        { tool: "count_cached", params: cases[0]!.call },
        // A miss lists the values the field holds (cachedValues); a breakdown lists them as group keys.
        { tool: "count_cached", params: { resource: "users", where: { assignmentScope: "Nowhere" } } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Legal" }, groupBy: "assignmentScope" } },
        { final: true, answer: "Model answer." },
      ]);
      const message = (await store.sendIntuneChatMessage({ content: cases[0]!.question })).assistantMessage;
      assert.equal(message.status, "completed", message.content);
      const reads = (message.toolTrace ?? []).filter((entry) => (entry.params as { resource?: string }).resource === "users");
      assert.equal(reads.length, 3);
      for (const entry of reads) assert.equal(entry.error, undefined, entry.error);
      const toModel = prompts.join("\n");
      assert.match(toModel, /"withheldGroups":\{"assignmentScope":12\}/);
      assert.ok(!toModel.includes("123 other values"), "the raw value reached the model");
    });
  });

  it("after the large verdict, a breakdown keeps its no-value bucket and its comparison (Fable A2 round 4)", async () => {
    // Three Legal users have no userType: their "not reported" bucket is the store's own, not a row value.
    const rows = [...users(), ...Array.from({ length: 3 }, (_, i) => ({ id: `n-${i}`, displayName: `Nobody ${i}`, userPrincipalName: `nobody${i}@contoso.example`, accountEnabled: true, department: "Legal" }))];
    await withApp({ ...cases[0]!, rows }, async ({ store, prompts, script }) => {
      script([
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
        { tool: "count_cached", params: cases[0]!.call },
        // Filtered to one userType and grouped by it: comparison counts every userType in Legal.
        { tool: "count_cached", params: { resource: "users", where: { department: "Legal", userType: "Member" }, groupBy: "userType" } },
        { final: true, answer: "Model answer." },
      ]);
      const message = (await store.sendIntuneChatMessage({ content: cases[0]!.question })).assistantMessage;
      assert.equal(message.status, "completed", message.content);
      const toModel = prompts.join("\n");
      assert.match(toModel, /"groups":\{"userType":\{"Member":30\}\},"comparison":\{"userType":\{"Member":30,"not reported":3\}\}/);
      assert.doesNotMatch(toModel, /withheldGroups/);
    });
  });

  it("Stop during a stalled context window lookup ends the Chat turn promptly (Astra A2b)", { timeout: 10_000 }, async () => {
    const controller = new AbortController();
    let lookupSignal: AbortSignal | undefined;
    // The provider never answers the lookup on its own; only its signal ends it.
    const stalled: RunLlmApi["contextWindow"] = (_model, lookup) => {
      lookupSignal = lookup?.signal;
      setTimeout(() => controller.abort(), 20);
      return new Promise<undefined>((resolve) => lookup?.signal?.addEventListener("abort", () => resolve(undefined), { once: true }));
    };
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: cases[0]!.call }, { final: true, answer: "Model answer." }]);
      const started = Date.now();
      const result = await store.streamIntuneChatMessage({ content: cases[0]!.question }, () => {}, { signal: controller.signal });
      assert.equal(result.assistantMessage.status, "cancelled", result.assistantMessage.content);
      assert.ok(Date.now() - started < 5_000, "the turn ended at Stop");
      assert.equal(lookupSignal?.aborted, true, "the adapter's lookup got the Chat signal");
      assert.equal(prompts.length, 1, "no model call after Stop");
    }, { contextWindowLookup: stalled });
  });

  it("Stop ends the turn even when the provider ignores the lookup's signal (Astra A2b round 2)", { timeout: 10_000 }, async () => {
    const controller = new AbortController();
    // The lookup never settles and never reads its signal.
    const ignoring: RunLlmApi["contextWindow"] = () => {
      setTimeout(() => controller.abort(), 20);
      return new Promise<undefined>(() => {});
    };
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: cases[0]!.call }, { final: true, answer: "Model answer." }]);
      const started = Date.now();
      const result = await store.streamIntuneChatMessage({ content: cases[0]!.question }, () => {}, { signal: controller.signal });
      assert.equal(result.assistantMessage.status, "cancelled", result.assistantMessage.content);
      assert.ok(Date.now() - started < 5_000, "the turn ended at Stop");
      assert.equal(prompts.length, 1, "no model call after Stop");
    }, { contextWindowLookup: ignoring });
  });

  /**
   * The answer pack (A2c): a 1-6B local model in auto mode skips the tool
   * loop, and a hosted provider set to always use the pack does too. The same
   * rule applies: no row of a large or incomplete result reaches a model
   * request in the answer turn or the follow-up.
   */
  const packCases: Array<{ name: string; c: Case; mode: "auto" | "always-deterministic"; answer: RegExp }> = [
    { name: "local 4B, capped sign-in window (rule b)", c: { ...cases[1]!, provider: cases[0]!.provider }, mode: "auto", answer: /^30 cached .+ failed\.\n\nNewest 40 entries from the 7 days before the last refresh\./ },
    { name: "local 4B, complete list over the row budget (rule c)", c: { ...cases[0]!, question: "Which users do we have?" }, mode: "auto", answer: /^35 Users are cached\./ },
    { name: "mocked hosted provider, capped sign-in window (rule b)", c: cases[1]!, mode: "always-deterministic", answer: /^30 cached .+ failed\./ },
  ];
  for (const { name, c, mode, answer: expected } of packCases) {
    it(`answer pack: ${name}`, async () => {
      await withApp(c, async ({ store, prompts, script }) => {
        const consent = c.provider.local ? {} : { hostedProviderConsent: { tenantId: tenant.id, providerId: c.provider.id, model: c.provider.model, acknowledgedAt: new Date().toISOString() } };
        script(["Model answer."]);
        const first = await store.sendIntuneChatMessage({ content: c.question, ...consent });
        const answer = first.assistantMessage;
        assert.equal(answer.status, "completed", answer.content);
        assert.match(answer.content, expected);
        assert.equal(answer.model, undefined, "code wrote the answer");
        assert.doesNotMatch(answer.content, SENTINEL);
        assert.match(JSON.stringify(answer.dataTables), SENTINEL);
        const firstTurn = prompts.length;

        script(["That answer counted the rows."]);
        const second = await store.streamIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id, ...consent }, () => {});
        assert.equal(second.assistantMessage.status, "completed", second.assistantMessage.content);
        assert.ok(prompts.length > firstTurn, "the follow-up made a model request");
        assert.ok(prompts.slice(firstTurn).some((prompt) => prompt.includes("No sample rows: these rows are incomplete or too many")), "the follow-up's pack withheld the rows");
        // Never silently: the follow-up says the rows were not given to the model (review round 2, S1).
        assert.match(second.assistantMessage.content, /rows behind the earlier answer were not given to the model\./);
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
        const stored = (await store.getIntuneChatMessages(first.conversation.id)).find((message) => message.id === answer.id)!;
        assert.doesNotMatch(stored.content, SENTINEL);
        assert.match(JSON.stringify(stored.dataTables), SENTINEL);
      }, { mode });
    });
  }

  for (const { name, c, mode } of packCases.filter((entry) => entry.c.provider.local)) {
    it(`voice answer pack: ${name}: the model reads counts only, with no code answer and no table (Astra)`, async () => {
      await withApp(c, async ({ store, prompts, script }) => {
        script(["Thirty."]);
        const message = (await store.streamIntuneChatMessage({ content: c.question }, () => {}, { voice: true })).assistantMessage;
        assert.equal(message.status, "completed", message.content);
        assert.equal(message.content, "Thirty.", "the spoken answer is the model's, with no table line");
        assert.equal(message.dataTables, undefined, "no table");
        assert.ok(prompts.length > 0, "the model answered");
        assert.ok(prompts.some((prompt) => prompt.includes("No sample rows: these rows are incomplete or too many")), "the pack withheld the rows");
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      }, { mode });
    });
  }

  it("answer pack: a question the pack's filter does not cover reads a large result as metadata only", async () => {
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Which users are in the Legal department?" })).assistantMessage;
      assert.equal(message.content, "Model answer.\n\nThe Users rows were not given to the model, as they are too many for it, so this answer rests on their counts only.");
      assert.equal(message.dataTables, undefined);
      assert.ok(prompts.some((prompt) => /"fieldNames":\s*\[[^\]]*"userPrincipalName"/.test(prompt)));
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    }, { mode: "auto" });
  });

  it("answer pack control: a small complete result reaches the model as today", async () => {
    // Five users, all carrying sentinels, so every sampled row would show one.
    await withApp({ ...cases[0]!, rows: users().slice(0, 5), question: "Which users do we have?" }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Which users do we have?" })).assistantMessage;
      assert.equal(message.content, "Model answer.");
      assert.equal(message.dataTables, undefined);
      assert.ok(prompts.some((prompt) => SENTINEL.test(prompt)));
    }, { mode: "auto", contextWindow: 10_000_000 });
  });
  const cacheOf = (store: AppStateStore) => (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore();
  const signInRows = cases[1]!.rows;
  /** The capped sign-ins on the local 4B. */
  const localSignIns: Case = { ...cases[1]!, provider: cases[0]!.provider };

  it("answer pack: a covered small result is probed without side effects and keeps the pack path (review item 1)", async () => {
    const sixty = Array.from({ length: 60 }, (_, i) => ({ id: `u-${i}`, displayName: `Person ${i}`, userPrincipalName: `person${i}@contoso.example`, accountEnabled: true }));
    await withApp({ ...cases[0]!, rows: sixty }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Which users do we have?" })).assistantMessage;
      assert.equal(message.content, "Model answer.");
      assert.equal(message.dataTables, undefined, "no table");
      assert.doesNotMatch(message.content, /cached rows match|table/i, "no notice");
      assert.equal(prompts.length, 1);
      assert.match(prompts[0]!, /Person \d/);
    }, { mode: "auto", contextWindow: 65_536 });
  });

  it("answer pack: 12 device rows fit a 4B model's budget at a 65,536 window and stay in the pack (review item 2)", async () => {
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      cacheOf(store).replaceGraphResources({
        tenantId: tenant.id, resource: "managedDevices", label: "managedDevices", scopeSet: [], refreshedAt: new Date().toISOString(),
        rows: Array.from({ length: 12 }, (_, i) => ({ id: `md-${i}`, deviceName: `PACK-DEVICE-${i}`, operatingSystem: "Windows", osVersion: "10.0.22631.4602", complianceState: "noncompliant", lastSyncDateTime: new Date().toISOString(), userPrincipalName: `user${i}@contoso.example`, model: "Latitude 7440", manufacturer: "Dell", isEncrypted: true })),
      });
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Tell me about the devices" })).assistantMessage;
      assert.equal(message.content, "Model answer.");
      assert.ok(prompts.some((prompt) => /PACK-DEVICE-11/.test(prompt) && /PACK-DEVICE-0\b/.test(prompt)), "every device row reached the model");
    }, { mode: "auto", contextWindow: 65_536 });
  });

  it("answer pack: an uncovered question on a capped log gets its rows within the budget, with a note that they are incomplete (owner decision)", async () => {
    for (const contextWindow of [10_000_000, 2_000]) {
      await withApp(localSignIns, async ({ store, prompts, script }) => {
        script(["Model answer."]);
        const message = (await store.sendIntuneChatMessage({ content: "Why did SENTINEL-A2-1's sign-in fail?" })).assistantMessage;
        const toModel = prompts.join("\n").replace(/Why did SENTINEL-A2-1's sign-in fail\?/g, "");
        if (contextWindow > 2_000) {
          assert.match(toModel, SENTINEL, "rows within the budget reach the model");
          assert.match(message.content, /^Model answer\.\n\nNewest 40 entries from the 7 days before the last refresh\./);
        } else {
          assert.doesNotMatch(toModel, SENTINEL, "over the budget, no row reaches the model");
          assert.match(toModel, /No sample rows: these rows are incomplete or too many/);
          assert.match(message.content, /^Model answer\.\n\nThe Sign-in logs rows were not given to the model, as they are too many for it/);
        }
        assert.equal(message.dataTables, undefined);
      }, { mode: "auto", contextWindow });
    }
  });

  it("answer pack: a withheld resource's breakdown keeps only values the cache schema lists (Astra A2c round 2)", async () => {
    // A client app per row is too many values for the schema to list, so each is a row value; two risk states are listed.
    // One client app reads like the host's summary bucket; it is a row value too (Astra A2c round 3).
    const rows = signInRows.map((row, i) => ({ ...row, clientAppUsed: i === 0 ? "(123 other values)" : `SENTINEL-A2-CLIENT-${i}`, riskState: i % 2 ? "atRisk" : "none" }));
    await withApp({ ...localSignIns, rows }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Why did the sign-ins fail?" })).assistantMessage;
      assert.match(message.content, /^Model answer\.\n\nThe Sign-in logs rows were not given to the model, as they are too many for it/);
      assert.equal(prompts.length, 1);
      const pack = prompts[0]!;
      assert.match(pack, /No sample rows: these rows are incomplete or too many/);
      assert.match(pack, /"fieldNames":\s*\[[^\]]*"clientAppUsed"/);
      const context = JSON.parse(/<tenant_data source="chat:answer-pack"[^>]*>\n([\s\S]*?)\n<\/tenant_data/.exec(pack)![1]!) as { resources: Array<Record<string, unknown>> };
      const block = context.resources.find((entry) => entry.resource === "signIns")! as { breakdowns: Record<string, Record<string, number>>; withheldBreakdownValues?: Record<string, number> };
      assert.deepEqual(block.breakdowns.riskState, { atRisk: 20, none: 20 });
      assert.equal(block.breakdowns.clientAppUsed, undefined);
      assert.equal(block.withheldBreakdownValues?.clientAppUsed, 40);
      assert.doesNotMatch(pack, SENTINEL);
      assert.ok(!pack.includes("123 other values"), "the raw value reached the model");
    }, { mode: "auto", contextWindow: 2_000 });
  });

  it("answer pack: 'these' after a large code answer is answered by code when covered (owner decision)", async () => {
    await withApp(localSignIns, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const first = (await store.sendIntuneChatMessage({ content: "Show the sign-ins" })).assistantMessage;
      assert.match(first.content, /^40 Sign-in logs are cached\./);
      // A sign-in a refresh added since is not in the earlier list.
      cacheOf(store).replaceGraphResources({ tenantId: tenant.id, resource: "signIns", label: "signIns", scopeSet: [], refreshedAt: new Date().toISOString(), pageLimitReached: true,
        rows: [...signInRows, { ...signInRows[0]!, id: "signin-new", createdDateTime: new Date().toISOString() }] });
      const followUp = (await store.sendIntuneChatMessage({ content: "Which of these failed?", conversationId: first.conversationId })).assistantMessage;
      assert.equal(prompts.length, 0, "no model call in either turn");
      assert.match(followUp.content, /30 cached Sign-in logs of the earlier list failed\./);
      assert.equal(followUp.dataTables?.[0]?.totalCount, 30);
      assert.doesNotMatch(followUp.content, SENTINEL);
    }, { mode: "auto" });
  });

  it("answer pack: a covered zero is stated by code, with no pack rows (Astra A2c)", async () => {
    // Every sign-in succeeded; the cache holds the whole window.
    await withApp({ ...localSignIns, capped: false, rows: signInRows.map((row) => ({ ...row, status: { errorCode: 0 } })) }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Which sign-ins failed?" })).assistantMessage;
      assert.match(message.content, /^None of the cached Sign-in logs failed\./);
      assert.equal(prompts.length, 0, "no model call");
      assert.equal(message.cacheRows?.withheld, undefined, "no row was kept from the model");
    }, { mode: "auto", contextWindow: 10_000_000 });
  });

  it("voice answer pack: a covered zero reaches the model withheld, with field names and no row value, recorded as read (Fable)", async () => {
    await withApp({ ...localSignIns, capped: false, rows: signInRows.map((row) => ({ ...row, status: { errorCode: 0 } })) }, async ({ store, prompts, script }) => {
      script(["None failed."]);
      const message = (await store.streamIntuneChatMessage({ content: "Which sign-ins failed?" }, () => {}, { voice: true })).assistantMessage;
      assert.equal(message.status, "completed", message.content);
      assert.equal(message.content, "None failed.", "the model states the zero; code writes no answer");
      assert.equal(message.dataTables, undefined, "no table");
      assert.equal(message.cacheRows?.withheld, undefined, "no row was kept from the model");
      const pack = prompts.find((prompt) => prompt.includes('source="chat:answer-pack"'))!;
      assert.ok(pack, "the model read the pack");
      assert.match(pack, /"matchingRows":\s*0\b/);
      assert.match(pack, /No sample rows: these rows are incomplete or too many/);
      assert.match(pack, /"fieldNames":\s*\[[^\]]*"userPrincipalName"/);
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    }, { mode: "auto", contextWindow: 10_000_000 });
  });

  it("answer pack: a covered zero says the rows the comparison left out for want of a value (Astra A2c round 2)", async () => {
    // 12 devices: 8 synced yesterday, 4 with no lastSyncDateTime.
    const devices = Array.from({ length: 12 }, (_, i) => ({ id: `md-${i}`, deviceName: `D${String(i + 1).padStart(2, "0")}`, operatingSystem: "Windows", complianceState: "compliant",
      ...(i < 8 ? { lastSyncDateTime: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() } : {}) }));
    await withApp(cases[0]!, async ({ store, prompts, script }) => {
      cacheOf(store).replaceGraphResources({ tenantId: tenant.id, resource: "managedDevices", label: "managedDevices", scopeSet: [], refreshedAt: new Date().toISOString(), rows: devices });
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Which managed devices last synced more than 30 days ago?" })).assistantMessage;
      assert.equal(prompts.length, 0, "code answered");
      assert.match(message.content, /^None of the cached Intune managed devices have a last sync before .+\.\n\n4 more have no last sync value and are not counted: D09, D10, D11, D12\./);
    }, { mode: "auto", contextWindow: 10_000_000 });
  });

  for (const mode of ["auto", "always-agentic"] as const) {
    it(`${mode === "auto" ? "answer pack" : "tool loop"}: a large code answer says the rows the comparison left out, without names (Fable A2c round 3)`, async () => {
      // 40 devices: 30 last synced 200 days ago, 6 an hour ago, 4 never.
      const now = Date.now();
      const devices = Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, deviceName: `PC-${i}`, operatingSystem: "Windows", complianceState: "compliant", userPrincipalName: `owner${i}@contoso.example`,
        lastSyncDateTime: i < 30 ? new Date(now - 200 * 86_400_000).toISOString() : i < 36 ? new Date(now - 3_600_000).toISOString() : null }));
      await withApp(cases[0]!, async ({ store, prompts, script }) => {
        cacheOf(store).replaceGraphResources({ tenantId: tenant.id, resource: "managedDevices", label: "managedDevices", scopeSet: [], refreshedAt: new Date().toISOString(), rows: devices });
        script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "managedDevices", where: { lastSyncDateTime: { olderThanDays: 90 } }, list: true } }, { final: true, answer: "Model answer." }]);
        const message = (await store.sendIntuneChatMessage({ content: "Which devices have not synced for 90 days?" })).assistantMessage;
        // The loop's answer names the model that wrote the tool call; the pack's code answer names none.
        if (mode === "auto") assert.equal(message.model, undefined, "code wrote the answer");
        assert.match(message.content, /^30 cached Intune managed devices have a last sync before .+\.\n\n4 more have no last sync value and are not counted\.\n\nThese rows were not sent to the model\./);
        assert.doesNotMatch(message.content, /PC-3[6-9]/);
        assert.equal(message.dataTables?.[0]?.totalCount, 30);
        if (mode === "auto") assert.equal(prompts.length, 0);
      }, { mode: mode === "auto" ? "auto" : undefined, contextWindow: 2_000 });
    });
  }

  it("answer pack: a covered zero on the pinned rows of a large answer is stated by code (Astra A2c)", async () => {
    // Every sign-in succeeded.
    const rows = signInRows.map((row) => ({ ...row, status: { errorCode: 0 } }));
    await withApp({ ...localSignIns, rows }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const first = (await store.sendIntuneChatMessage({ content: "Show the sign-ins" })).assistantMessage;
      assert.match(first.content, /^40 Sign-in logs are cached\./);
      const followUp = (await store.sendIntuneChatMessage({ content: "Which of these failed?", conversationId: first.conversationId })).assistantMessage;
      assert.equal(prompts.length, 0, "no model call in either turn");
      assert.match(followUp.content, /^None of the cached Sign-in logs of the earlier list failed\.\n\nNewest 40 entries from the 7 days before the last refresh\./);
      assert.equal(followUp.dataTables, undefined);
    }, { mode: "auto" });
  });

  it("answer pack: 'these' not covered gets the pinned rows within the budget, else their counts with a line (owner decision)", async () => {
    for (const contextWindow of [10_000_000, 2_000]) {
      await withApp(localSignIns, async ({ store, prompts, script }) => {
        script(["Model answer."]);
        const first = (await store.sendIntuneChatMessage({ content: "Show the sign-ins" })).assistantMessage;
        assert.match(first.content, /^40 Sign-in logs are cached\./);
        const followUp = (await store.sendIntuneChatMessage({ content: "Which of these were for Contoso Portal?", conversationId: first.conversationId })).assistantMessage;
        assert.equal(prompts.length, 1, "the model answered the follow-up");
        if (contextWindow > 2_000) {
          assert.match(prompts[0]!, SENTINEL, "the pinned rows reach the model within its budget");
          assert.match(followUp.content, /Model answer\.\n\n.*the 7 days before the last refresh/);
        } else {
          assert.doesNotMatch(prompts[0]!, SENTINEL);
          assert.match(followUp.content, /Model answer\.\n\nThe rows of the earlier list were not sent to the model, as they are too many for it/);
        }
      }, { mode: "auto", contextWindow });
    }
  });
  it("answer pack: a later question that names the resource is the separate request, judged fresh (review round 2, S1)", async () => {
    for (const contextWindow of [10_000_000, 2_000]) {
      await withApp(localSignIns, async ({ store, prompts, script }) => {
        script(["Model answer."]);
        const first = (await store.sendIntuneChatMessage({ content: "Show the sign-ins" })).assistantMessage;
        assert.match(first.content, /^40 Sign-in logs are cached\./);
        assert.equal(prompts.length, 0);
        const second = (await store.sendIntuneChatMessage({ content: "Analyse the sign-ins for patterns", conversationId: first.conversationId })).assistantMessage;
        const third = (await store.sendIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversationId })).assistantMessage;
        assert.equal(prompts.length, 2);
        if (contextWindow > 2_000) {
          // Within the budget: the rows reach the model, with the code-written note that the log window is capped.
          assert.match(prompts[0]!, SENTINEL);
          assert.match(second.content, /^Model answer\.\n\nNewest 40 entries from the 7 days before the last refresh\./);
          // A fresh verdict carries no earlier mark forward.
          assert.equal(second.cacheRows?.withheld, undefined);
          assert.match(prompts[1]!, SENTINEL);
        } else {
          assert.doesNotMatch(prompts.join("\n"), SENTINEL);
          assert.match(second.content, /^Model answer\.\n\nThe Sign-in logs rows were not given to the model, as they are too many for it/);
          assert.match(third.content, /rows behind the earlier answer were not given to the model\./);
        }
      }, { mode: "auto", contextWindow });
    }
  });

  it("answer pack: a count_cached table over 50 rows whose first rows the model saw is not withheld later (review round 2, N1)", async () => {
    const sixty = Array.from({ length: 60 }, (_, i) => ({ id: `u-${i}`, displayName: i < 5 ? `SENTINEL-A2-${i}` : `Seller ${i}`, userPrincipalName: `seller${i}@contoso.example`, accountEnabled: true, department: "Sales" }));
    await withApp({ ...cases[0]!, rows: sixty }, async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } }, { final: true, answer: "Sixty users." }]);
      const first = (await store.sendIntuneChatMessage({ content: "Which users are in the Sales department?" })).assistantMessage;
      assert.equal(first.content.split("\n\n")[0], "Sixty users.");
      assert.equal(first.dataTables?.[0]?.totalCount, 60);
      assert.deepEqual(first.cacheRows, { shown: true, resources: ["users"] });
      await store.setChatInvestigationMode("always-deterministic");
      const turn = prompts.length;
      script(["Model answer."]);
      const second = (await store.sendIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversationId })).assistantMessage;
      assert.equal(second.content, "Model answer.");
      assert.match(prompts.slice(turn).join("\n"), /Seller \d/);
    }, { contextWindow: 10_000_000 });
  });

  it("answer pack: a covered small result states its exact match count (review round 2, N3)", async () => {
    await withApp({ ...localSignIns, capped: false }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const message = (await store.sendIntuneChatMessage({ content: "Which sign-ins failed?" })).assistantMessage;
      assert.equal(message.content, "Model answer.");
      assert.match(prompts[0]!, /"matchingRows":\s*30,\s*"matchConditions":\s*"status\.errorCode neq 0"/);
    }, { mode: "auto", contextWindow: 10_000_000 });
  });
  it("answer pack: a term that stands for the rows ('the guests') names the resource, so it is judged fresh (review round 3, S1b)", async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => ({ id: `u-${i}`, displayName: `Person ${i}`, userPrincipalName: `person${i}@contoso.example`, accountEnabled: true, userType: i % 4 === 0 ? "Guest" : "Member" }));
    await withApp({ ...cases[0]!, rows: hundred }, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const first = (await store.sendIntuneChatMessage({ content: "Show the users" })).assistantMessage;
      assert.match(first.content, /^100 Users are cached\./);
      assert.equal(prompts.length, 0);
      const second = (await store.sendIntuneChatMessage({ content: "Analyse the guests for anything unusual", conversationId: first.conversationId })).assistantMessage;
      assert.equal(prompts.length, 1);
      assert.match(prompts[0]!, /Person \d/, "judged fresh: rows within the budget reach the model");
      assert.doesNotMatch(second.content, /question of their own/);
    }, { mode: "auto", contextWindow: 20_000 });
  });

  it("answer pack: an unrelated question after a large answer gets no withheld line (review round 3)", async () => {
    await withApp(localSignIns, async ({ store, prompts, script }) => {
      script(["Model answer."]);
      const first = (await store.sendIntuneChatMessage({ content: "Show the sign-ins" })).assistantMessage;
      assert.match(first.content, /^40 Sign-in logs are cached\./);
      const second = (await store.sendIntuneChatMessage({ content: "What is Conditional Access?", conversationId: first.conversationId })).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.doesNotMatch(second.content, /not given to the model/);
      assert.doesNotMatch(prompts.join("\n"), SENTINEL);
    }, { mode: "auto" });
  });
});
