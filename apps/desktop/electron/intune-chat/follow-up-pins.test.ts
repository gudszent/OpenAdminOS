import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { RunLlmApi } from "@openadminos/agent-sdk";

import { AppStateStore } from "../state.js";
import type { IntelligenceSqliteStore } from "./sqlite-store.js";
import { recordAgenticOutcome } from "./service.js";
import { followUpReference, readChatResultContext, type ChatResultContext } from "./structured-question.js";

/**
 * Follow-ups on the rows an earlier answer showed (SPEC "Follow-ups on pinned
 * ids", owner decision 4): "which of these ..." is answered on those rows with
 * the ids applied by the host, a cache change since is said in one line, and
 * a follow-up with no kept rows says it re-read the current data. Sent through
 * the Chat service with a scripted local model; no model is loaded.
 */
const tenant = { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: "2026-06-01T10:00:00.000Z" };
const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
const OVER_CAP = "The earlier list had more than 500 rows, so this re-read the current data.";
const NOT_KEPT = "The earlier list was not kept, so this re-read the current data.";

const device = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `md-${String(n).padStart(3, "0")}`, deviceName: `W${String(n).padStart(2, "0")}`, operatingSystem: "Windows",
  complianceState: "noncompliant", lastSyncDateTime: recent, isEncrypted: true, ...extra,
});
/** 12 noncompliant Windows devices; W01, W02 and W08 have encryption off. Two compliant ones are not in the list. */
const twelve = [
  ...Array.from({ length: 12 }, (_, i) => device(i + 1, [1, 2, 8].includes(i + 1) ? { isEncrypted: false } : {})),
  device(90, { complianceState: "compliant", isEncrypted: false }),
  device(91, { complianceState: "compliant" }),
];
const user = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `user-${n}`, displayName: `User ${n}`, userPrincipalName: `user${n}@contoso.example`, department: n <= 5 ? "Sales" : "Finance", accountEnabled: true, ...extra,
});
const users = Array.from({ length: 10 }, (_, i) => user(i + 1, i + 1 === 2 || i + 1 === 7 ? { accountEnabled: false } : {}));

type Call = { prompt: string; loop: boolean };
interface Harness {
  store: AppStateStore;
  cache: IntelligenceSqliteStore;
  calls: Call[];
  /** Scripts the loop: the tool call first, then the final answer once an observation came back. */
  loop(tool: string, params: Record<string, unknown>, answer: string): void;
  /** Scripts the loop with several tool calls, one per observation, then the final answer; beforeFinal runs just before it. */
  steps(calls: Array<{ tool: string; params: Record<string, unknown> }>, answer: string, beforeFinal?: () => void): void;
  seed(resource: "managedDevices" | "users", rows: unknown[]): void;
}

const originalProviderUrls = new Map<string, string | undefined>();
before(() => {
  for (const key of ["OPENAGENTS_OLLAMA_URL", "OPENADMINOS_LM_STUDIO_URL", "OPENADMINOS_LEMONADE_URL"]) {
    originalProviderUrls.set(key, process.env[key]);
    process.env[key] = "http://127.0.0.1:9";
  }
});
after(() => {
  for (const [key, value] of originalProviderUrls) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function withHarness(run: (harness: Harness) => Promise<void>, options: { model?: string; contextWindow?: number } = {}): Promise<void> {
  const model = options.model ?? "openadminos/openadmin-8b";
  const dir = await mkdtemp(join(tmpdir(), "openadminos-follow-up-pins-"));
  const statePath = join(dir, "state.json");
  await writeFile(statePath, JSON.stringify({
    activeProviderId: "ollama", providerChosenByUser: true, activeModelByProviderId: { ollama: model },
    installedAgents: [], runs: [], tenants: [tenant], activeTenantId: tenant.id,
  }));
  const calls: Call[] = [];
  let reply: (call: Call) => string = () => "No reply scripted.";
  const answer = (options: { system?: string; prompt: string }) => {
    const call = { prompt: options.prompt, loop: (options.system ?? "").includes("JSON protocol:") };
    calls.push(call);
    return reply(call);
  };
  const llm: RunLlmApi = {
    available: true,
    defaultModel: model,
    async complete(options) { return { text: answer(options), model }; },
    async *stream(options) { const text = answer(options); yield { delta: text, accumulated: text, done: true, model }; },
    ...(options.contextWindow ? { contextWindow: async () => options.contextWindow } : {}),
  };
  recordAgenticOutcome("ollama", model, true);
  const store = new AppStateStore({
    filePath: statePath, userDataPath: dir, statsApiUrl: "",
    tokenStore: { read: async () => "", write: async () => undefined },
    graphFactory: () => ({
      listManagedDevices: async () => [],
      retireManagedDevice: async () => { throw new Error("no writes"); },
      request: async () => ({ value: [] }),
    }),
    llmFactory: () => llm,
  });
  try {
    const cache = (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore();
    const seed: Harness["seed"] = (resource, rows) => cache.replaceGraphResources({ tenantId: tenant.id, resource, label: resource, scopeSet: [], refreshedAt: new Date().toISOString(), rows });
    seed("managedDevices", twelve);
    seed("users", users);
    await run({
      store, cache, calls, seed,
      loop(tool, params, final) {
        calls.length = 0;
        reply = ({ loop, prompt }) => (!loop ? "unused" : prompt.includes("Observation:")
          ? JSON.stringify({ final: true, answer: final })
          : JSON.stringify({ kind: "tenant", sources: [], tool, params }));
      },
      steps(script, final, beforeFinal) {
        calls.length = 0;
        reply = ({ loop, prompt }) => {
          if (!loop) return "unused";
          const next = script[prompt.split("Observation:").length - 1];
          if (!next) beforeFinal?.();
          return next ? JSON.stringify({ kind: "tenant", sources: [], tool: next.tool, params: next.params }) : JSON.stringify({ final: true, answer: final });
        };
      },
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** The tool result the model read: the prompt of the call after the observation. */
function observation(calls: readonly Call[]): string {
  const call = calls.find((entry) => entry.loop && entry.prompt.includes("Observation:"));
  assert.ok(call, "the model read a tool result");
  return call.prompt.slice(call.prompt.lastIndexOf("Observation:"));
}

const send = (store: AppStateStore, content: string, conversationId?: string) =>
  store.sendIntuneChatMessage({ content, refreshIfStale: false, ...(conversationId ? { conversationId } : {}) });

describe("follow-ups on pinned ids", () => {
  it("answers 'which of these' on the 12 shown devices and says the one a refresh added is not included", async () => {
    await withHarness(async ({ store, cache, calls, loop, seed }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      assert.equal(calls.length, 0, "code answered the list");
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.equal(stored.version, 2);
      assert.equal(stored.ids?.length, 12);
      assert.ok(stored.revision?.snapshotId, "the cache revision is kept");
      // A refresh adds one more noncompliant Windows device with encryption off.
      seed("managedDevices", [...twelve, device(13, { isEncrypted: false })]);
      loop("count_cached", { resource: "managedDevices", where: { isEncrypted: false }, list: true }, "W01, W02 and W08 have encryption off.");
      const followUp = (await send(store, "Which of these have encryption off?", first.conversation.id)).assistantMessage;
      const seen = observation(calls);
      assert.match(seen, /"totalCount":\s*3\b/, "counted on the 12 pinned devices");
      assert.doesNotMatch(seen, /W13|md-013|W90/);
      assert.match(seen, /earlier answer's list/);
      assert.ok(followUp.content.startsWith("1 device was added since that list; it is not included.\n\n"), followUp.content);
      assert.ok(!followUp.content.includes("re-read"));
    });
  });

  it("pins the devices a direct device answer listed, in display order (e2e D3)", async () => {
    await withHarness(async ({ store, cache, calls, loop }) => {
      // Always investigative, as in the e2e: no computed answer, the direct device answer lists the devices.
      await store.setChatInvestigationMode("always-agentic");
      const first = await send(store, "Which Windows devices are non-compliant?");
      assert.equal(calls.length, 0, "code answered the list");
      assert.match(first.assistantMessage.content, /12 Windows devices are marked non-compliant/);
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.equal(stored?.version, 2);
      const shown = [...first.assistantMessage.content.matchAll(/^- (W\d\d)$/gm)].map((match) => `md-0${match[1]!.slice(1)}`);
      assert.deepEqual(stored.ids, shown, "the ids in the order the answer listed them");
      assert.equal(stored.total, 12);
      loop("count_cached", { resource: "managedDevices", where: { isEncrypted: false }, list: true }, "W01, W02 and W08 have encryption off.");
      const followUp = (await send(store, "Which of these have encryption off?", first.conversation.id)).assistantMessage;
      assert.match(observation(calls), /"totalCount":\s*3\b/, "counted on the 12 pinned devices");
      assert.ok(!followUp.content.includes("re-read"), followUp.content);
    });
  });

  it("uses display order for 'the first five'", async () => {
    await withHarness(async ({ store, calls, loop }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      loop("count_cached", { resource: "managedDevices", where: { isEncrypted: false }, list: true }, "Two of them.");
      const followUp = (await send(store, "Which of the first five have encryption off?", first.conversation.id)).assistantMessage;
      const seen = observation(calls);
      assert.match(seen, /"totalCount":\s*2\b/);
      assert.doesNotMatch(seen, /W08/);
      // Same cache as the list: no line.
      assert.equal(followUp.content, "Two of them.");
    });
  });

  it("pins a users list the loop showed and narrows it on a later 'which of them'", async () => {
    await withHarness(async ({ store, cache, calls, loop, seed }) => {
      loop("count_cached", { resource: "users", where: { department: "Sales" }, list: true }, "Five users are in Sales.");
      const first = await send(store, "Which users are in the Sales department?");
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.equal(stored.resource, "users");
      assert.deepEqual(stored.ids, ["user-1", "user-2", "user-3", "user-4", "user-5"]);
      seed("users", [...users, user(11, { department: "Sales", accountEnabled: false })]);
      loop("count_cached", { resource: "users", where: { accountEnabled: false }, list: true }, "User 2 is disabled.");
      const followUp = (await send(store, "Which of them are disabled?", first.conversation.id)).assistantMessage;
      const seen = observation(calls);
      assert.match(seen, /"totalCount":\s*1\b/);
      assert.doesNotMatch(seen, /user-7|user-11/);
      assert.equal(followUp.content, "1 user was added since that list; it is not included.\n\nUser 2 is disabled.");
    });
  });

  it("keeps the earlier list when a later turn reads only a page of the same set (e2e round 2, D6)", async () => {
    await withHarness(async ({ store, cache, loop }) => {
      loop("count_cached", { resource: "users", where: { department: "Sales" }, list: true }, "Five users are in Sales.");
      const first = await send(store, "Which users are in the Sales department?");
      loop("query_cache", { resource: "users", where: { department: "Sales" }, limit: 3 }, "Five users, all in Sales.");
      await send(store, "Summarize that answer", first.conversation.id);
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.deepEqual(stored.ids, ["user-1", "user-2", "user-3", "user-4", "user-5"]);
      assert.equal(stored.partOfMatch, undefined);
    });
  });

  it("a page of the earlier list keeps it only when the question does not name the rows (review of D6)", async () => {
    await withHarness(async ({ store, cache, loop }) => {
      loop("count_cached", { resource: "users", where: { department: "Sales" }, list: true }, "Five users are in Sales.");
      const first = await send(store, "Which users are in the Sales department?");
      const five = ["user-1", "user-2", "user-3", "user-4", "user-5"];
      // "The next two" of the same list: a page of rows the list holds, with no noun of its own.
      loop("query_cache", { resource: "users", where: { department: "Sales" }, offset: 3, limit: 2 }, "User 4 and User 5.");
      await send(store, "Show the next 2", first.conversation.id);
      assert.deepEqual(readChatResultContext(cache, first.conversation.id, tenant.id)!.ids, five);
      // A question that names the rows asks for a new list, though its page is of the same set.
      loop("query_cache", { resource: "users", where: { department: "Sales" }, limit: 3 }, "User 1, User 2 and User 3.");
      await send(store, "Show 3 Sales users", first.conversation.id);
      const replaced = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.deepEqual(replaced.ids, ["user-1", "user-2", "user-3"]);
      assert.equal(replaced.partOfMatch, true);
    });
  });

  it("re-reads over 500 rows and always says so", async () => {
    await withHarness(async ({ store, cache, calls, loop, seed }) => {
      seed("managedDevices", Array.from({ length: 501 }, (_, i) => device(i + 1)));
      const first = await send(store, "Which devices are not compliant?");
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.equal(stored.total, 501);
      assert.equal(stored.ids, undefined);
      assert.ok(!first.assistantMessage.content.includes("W01"), "a large list is in the table, not the text");
      assert.equal(first.assistantMessage.dataTables?.[0]?.totalCount, 501);
      loop("count_cached", { resource: "managedDevices", where: { operatingSystem: "Windows", complianceState: "noncompliant" } }, "501 are Windows.");
      const followUp = (await send(store, "Which of those are Windows?", first.conversation.id)).assistantMessage;
      assert.ok(calls.length > 0, "the planner answered");
      // A "which" count is listed by the host, so the 501 rows come as a table under the answer.
      assert.ok(followUp.content.startsWith(`${OVER_CAP}\n\n501 are Windows.`), followUp.content);
      assert.equal(followUp.content.split(OVER_CAP).length, 2, "said once");
    });
  });

  it("says a 'these' follow-up re-read the data when the earlier answer showed rows and kept no list", async () => {
    await withHarness(async ({ store, cache, loop, steps }) => {
      // Two different lists in one answer: a later "these" could mean either, so none is kept.
      steps([
        { tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Finance" }, list: true } },
      ], "Five in Sales, five in Finance.");
      const first = await send(store, "Which users are in Sales, and which in Finance?");
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id), undefined);
      loop("count_cached", { resource: "users", where: { accountEnabled: false }, list: true }, "Two are disabled.");
      const followUp = (await send(store, "Which of these are disabled?", first.conversation.id)).assistantMessage;
      assert.equal(followUp.content, `${NOT_KEPT}\n\nTwo are disabled.`);
    });
  });

  it("keeps the rows the answer read when a refresh replaces the cache before the answer ends (Astra A7)", async () => {
    await withHarness(async ({ store, cache, steps, seed }) => {
      const sales = ["user-1", "user-2", "user-3", "user-4", "user-5"];
      // After the read and before the answer ends, a refresh puts five other users in Sales.
      steps([{ tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } }], "Five users are in Sales.",
        () => seed("users", Array.from({ length: 15 }, (_, i) => user(i + 1, { department: i + 1 > 10 ? "Sales" : "Finance" }))));
      const read = cache.graphCacheRevision(tenant.id, "users");
      const first = await send(store, "Which users are in Sales?");
      assert.equal(first.assistantMessage.content, "Five users are in Sales.");
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.deepEqual([...stored.ids!].sort(), sales, "the rows the admin saw, not the ones the refresh matched");
      assert.equal(stored.total, 5);
      assert.deepEqual(stored.revision, read, "the revision the rows were read from");
      assert.notDeepEqual(cache.graphCacheRevision(tenant.id, "users"), read);
    });
  });

  it("says nothing was re-read when the follow-up's read of the earlier resource failed (Astra A7)", async () => {
    await withHarness(async ({ store, cache, steps }) => {
      steps([
        { tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Finance" }, list: true } },
      ], "Five in Sales, five in Finance.");
      const first = await send(store, "Which users are in Sales, and which in Finance?");
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id), undefined);
      // The users read is rejected for its field; the one that succeeds reads another resource.
      steps([
        { tool: "count_cached", params: { resource: "users", where: { nosuchfield: "x" } } },
        { tool: "count_cached", params: { resource: "managedDevices" } },
      ], "14 devices are cached.");
      const followUp = (await send(store, "Which of these are disabled?", first.conversation.id)).assistantMessage;
      const users = (followUp.toolTrace ?? []).filter((entry) => (entry.params as { resource?: string }).resource === "users");
      assert.equal(users.length, 1);
      assert.ok(users[0]!.error, "the users read failed");
      assert.ok(!followUp.content.includes("re-read"), followUp.content);
    });
  });

  it("says the answer pack re-read the data only when the pack read the earlier resource (Astra A7 round 2)", async () => {
    await withHarness(async ({ store, cache, calls, steps }) => {
      steps([
        { tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Finance" }, list: true } },
      ], "Five in Sales, five in Finance.");
      const first = await send(store, "Which users are in Sales, and which in Finance?");
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id), undefined);
      await store.setChatInvestigationMode("always-deterministic");
      calls.length = 0;
      const followUp = (await send(store, "Which of these users are disabled?", first.conversation.id)).assistantMessage;
      assert.ok(calls.some((call) => !call.loop && /"resource":"users"/.test(call.prompt) && /User 2/.test(call.prompt)), "the pack read the users rows");
      assert.ok(followUp.content.startsWith(`${NOT_KEPT}\n\n`), followUp.content);
    });
  });

  it("adds no re-read line when the earlier answer's resource is not known (Astra A7 round 2)", async () => {
    await withHarness(async ({ store, cache, loop }) => {
      // The answer pack sent user rows and kept no list; it records their resource.
      await store.setChatInvestigationMode("always-deterministic");
      const first = await send(store, "Tell me about the users in Sales");
      assert.ok(first.assistantMessage.cacheRows?.shown && first.assistantMessage.cacheRows.resources?.includes("users"), JSON.stringify(first.assistantMessage.cacheRows));
      // As an answer stored before resources were recorded: it showed rows, of a resource it does not name.
      (cache as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void } } }).db
        .prepare(`UPDATE chat_messages SET answer_meta_json = json_set(answer_meta_json, '$.cacheRows', json('{"shown":true}')) WHERE id = ?`)
        .run(first.assistantMessage.id);
      await store.setChatInvestigationMode("always-agentic");
      loop("count_cached", { resource: "users", where: { accountEnabled: false }, list: true }, "Two are disabled.");
      const followUp = (await send(store, "Which of these are disabled?", first.conversation.id)).assistantMessage;
      assert.equal(followUp.content, "Two are disabled.");
    });
  });

  it("does not count a tool that names the earlier resource without reading its rows (Astra A7 round 3)", async () => {
    await withHarness(async ({ store, cache, steps }) => {
      steps([
        { tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Finance" }, list: true } },
      ], "Five in Sales, five in Finance.");
      const first = await send(store, "Which users are in Sales, and which in Finance?");
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id), undefined);
      steps([
        { tool: "list_cached_resources", params: { resource: "users" } },
        { tool: "count_cached", params: { resource: "managedDevices" } },
      ], "14 devices are cached.");
      const followUp = (await send(store, "Which of these are disabled?", first.conversation.id)).assistantMessage;
      const listed = (followUp.toolTrace ?? []).find((entry) => entry.tool === "list_cached_resources");
      assert.ok(listed && !listed.error, "list_cached_resources ran");
      assert.ok(!followUp.content.includes("re-read"), followUp.content);
    });
  });

  it("adds neither line to a fresh question or a narrowing shape", async () => {
    await withHarness(async ({ store, loop }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      const narrowed = (await send(store, "only Windows", first.conversation.id)).assistantMessage;
      assert.ok(!/re-read|added since/.test(narrowed.content), narrowed.content);
      loop("count_cached", { resource: "users" }, "10 users.");
      const fresh = (await send(store, "How many users are there?", first.conversation.id)).assistantMessage;
      assert.ok(!/re-read|added since/.test(fresh.content), fresh.content);
    });
  });

  it("still narrows a stored version 1 context", async () => {
    await withHarness(async ({ store, cache }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      const v1 = { version: 1, tenantId: tenant.id, question: "Which Windows devices are not compliant?", resource: "managedDevices", filters: [{ field: "complianceState", op: "eq", value: "noncompliant" }], label: "Intune managed devices not compliant", total: 3, ids: ["md-001", "md-002", "md-003"], computedAt: new Date().toISOString() };
      cache.setChatResultContext(first.conversation.id, v1, new Date().toISOString());
      const read = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.equal(read.version, 2);
      assert.equal(read.revision, undefined);
      const followUp = (await send(store, "only Windows", first.conversation.id)).assistantMessage;
      assert.match(followUp.content, /Windows among the 3 /);
      for (const name of ["W01", "W02", "W03"]) assert.ok(followUp.content.includes(name), name);
      assert.ok(!followUp.content.includes("W04"));
    });
  });

  it("keeps a large computed list's names out of the text, so memory cannot carry them to the model", async () => {
    await withHarness(async ({ store, cache, calls, loop }) => {
      // A partial cache makes the list incomplete, so it is large at any size (SPEC "Large results", rule b).
      cache.replaceGraphResources({ tenantId: tenant.id, resource: "managedDevices", label: "managedDevices", scopeSet: [], refreshedAt: new Date().toISOString(), rows: twelve, pageLimitReached: true });
      const first = (await send(store, "Which Windows devices are not compliant?")).assistantMessage;
      assert.ok(!/W\d\d/.test(first.content), first.content);
      assert.equal(first.dataTables?.[0]?.totalCount, 12);
      loop("count_cached", { resource: "users" }, "10 users.");
      await send(store, "How many users are there?", first.conversationId);
      assert.ok(calls.length > 0);
      for (const call of calls) assert.ok(!/W\d\d|md-0/.test(call.prompt), "no device name reaches the model");
    });
  });

  it("says nothing about the pinned list when the answer did not read it", async () => {
    await withHarness(async ({ store, loop, seed }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      seed("managedDevices", [...twelve, device(13, { isEncrypted: false })]);
      loop("count_cached", { resource: "users", where: { accountEnabled: false } }, "2 users are disabled.");
      const unrelated = (await send(store, "How many users are disabled, not counting those in Sales?", first.conversation.id)).assistantMessage;
      assert.ok(!/added since|re-read/.test(unrelated.content), unrelated.content);
      // "these users" points back, but the answer read users, not the pinned devices: the restriction never ran.
      const again = await send(store, "Which Windows devices are not compliant?");
      seed("managedDevices", [...twelve, device(14, { isEncrypted: false })]);
      loop("count_cached", { resource: "users", where: { accountEnabled: false }, list: true }, "2 users are disabled.");
      const otherResource = (await send(store, "Which of these users are disabled?", again.conversation.id)).assistantMessage;
      assert.ok(!/added since/.test(otherResource.content), otherResource.content);
    });
  });

  it("answers 'why are these devices noncompliant' on the pinned rows, not with a direct answer over every device", async () => {
    await withHarness(async ({ store, calls, loop, seed }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      seed("managedDevices", [...twelve, device(13)]);
      loop("query_cache", { resource: "managedDevices", where: { complianceState: "noncompliant" }, limit: 50 }, "The cache does not say which setting failed.");
      const followUp = (await send(store, "Why are these devices noncompliant?", first.conversation.id)).assistantMessage;
      assert.ok(calls.length > 0, "the loop answered");
      const seen = observation(calls);
      assert.match(seen, /"totalCount":\s*12\b/);
      assert.doesNotMatch(seen, /W13/);
      assert.ok(followUp.content.startsWith("1 device was added since that list; it is not included."), followUp.content);
    });
  });

  it("restricts the answer pack to the pinned rows in always-deterministic mode", async () => {
    await withHarness(async ({ store, calls, seed }) => {
      await store.setChatInvestigationMode("always-deterministic");
      const first = await send(store, "Which Windows devices are not compliant?");
      seed("managedDevices", [...twelve, device(13, { isEncrypted: false })]);
      const followUp = (await send(store, "Which of these have encryption off?", first.conversation.id)).assistantMessage;
      const pack = calls.map((call) => call.prompt).join("\n");
      assert.ok(pack.includes("W08"), "the pack holds the pinned rows");
      assert.ok(!/W13|W90|W91/.test(pack), "and nothing outside them");
      assert.ok(followUp.content.startsWith("1 device was added since that list; it is not included.\n\n"), followUp.content);
    });
  });

  it("gives the answer pack the whole pinned list when it is larger than the pack's rows", async () => {
    await withHarness(async ({ store, calls, seed }) => {
      await store.setChatInvestigationMode("always-deterministic");
      // 60 listed devices, 20 with encryption off; 10 compliant ones with encryption off are outside the list.
      seed("managedDevices", [
        ...Array.from({ length: 60 }, (_, i) => device(i + 1, i < 20 ? { isEncrypted: false } : {})),
        ...Array.from({ length: 10 }, (_, i) => device(i + 70, { complianceState: "compliant", isEncrypted: false })),
      ]);
      const first = await send(store, "Which Windows devices are not compliant?");
      await send(store, "How many of these have encryption off?", first.conversation.id);
      const pack = calls.map((call) => call.prompt).join("\n");
      assert.match(pack, /the earlier list/);
      assert.match(pack, /"cachedRows":\s*60\b/);
      assert.match(pack, /"isEncrypted":\s*\{[^}]*"false":\s*20\b/, "counted over all 60 pinned rows, not the pack's sample or the cache");
      assert.doesNotMatch(pack, /W7\d/);
    });
  });

  it("pins no page of a large read that showed no rows and attached no table", async () => {
    await withHarness(async ({ store, cache, loop }) => {
      // Over the 10,000-row table cap and from a partial cache: large, so the model sees no rows and no table is attached.
      cache.replaceGraphResources({ tenantId: tenant.id, resource: "users", label: "users", scopeSet: [], refreshedAt: new Date().toISOString(), rows: Array.from({ length: 10_001 }, (_, i) => user(i + 1, { department: "Sales" })), pageLimitReached: true });
      loop("query_cache", { resource: "users", where: { department: "Sales" }, limit: 25 }, "unused");
      const first = await send(store, "Which users are in the Sales department?");
      assert.equal(first.assistantMessage.dataTables, undefined);
      assert.doesNotMatch(first.assistantMessage.content, /User \d/);
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id), undefined);
    });
  });

  it("keeps a pinned capped sign-in list marked as capped in the answer pack", async () => {
    await withHarness(async ({ store, cache, calls, loop }) => {
      const signIn = (n: number, errorCode: number) => ({ id: `si-${n}`, userPrincipalName: `user${n}@contoso.example`, createdDateTime: recent, status: { errorCode } });
      cache.replaceGraphResources({ tenantId: tenant.id, resource: "signIns", label: "signIns", scopeSet: [], refreshedAt: new Date().toISOString(),
        rows: Array.from({ length: 6 }, (_, i) => signIn(i + 1, i < 4 ? 50126 : 0)), pageLimitReached: true });
      loop("count_cached", { resource: "signIns", where: { "status.errorCode": 50126 }, list: true }, "Four failed sign-ins.");
      const first = await send(store, "Which sign-ins failed with error 50126?");
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id)?.ids?.length, 4);
      await store.setChatInvestigationMode("always-deterministic");
      calls.length = 0;
      await send(store, "Which of these were for user1?", first.conversation.id);
      const pack = calls.map((call) => call.prompt).join("\n");
      assert.match(pack, /the earlier list/);
      assert.ok(pack.includes("The earlier list of 4 entries, taken from the newest 6 entries of the 7 days before refreshedAt; older entries were not collected."), "the capped window is the cache's, the count the list's");
      assert.doesNotMatch(pack, /All entries from the|Newest 4 entries/);
    });
  });

  it("pins the page a query_cache read showed, in its sort order", async () => {
    await withHarness(async ({ store, cache, loop }) => {
      loop("query_cache", { resource: "managedDevices", where: { complianceState: "noncompliant" }, sort: { field: "deviceName", direction: "desc" }, limit: 3 }, "W12, W11 and W10.");
      const first = await send(store, "Show me three noncompliant devices, last name first");
      const stored = readChatResultContext(cache, first.conversation.id, tenant.id)!;
      assert.deepEqual(stored.ids, ["md-012", "md-011", "md-010"]);
      assert.equal(stored.total, 3);
      assert.equal(stored.partOfMatch, true);
    });
  });

  it("shows a complete 20-row list as a table when it exceeds the local model's row budget", async () => {
    await withHarness(async ({ store }) => {
      // Qwen3.5-4B class: 0.058 of a 4,000-token window is 232 tokens, less than 20 device rows.
      await store.setChatInvestigationMode("auto");
      const { cache } = { cache: (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore() };
      cache.replaceGraphResources({ tenantId: tenant.id, resource: "managedDevices", label: "managedDevices", scopeSet: [], refreshedAt: new Date().toISOString(), rows: Array.from({ length: 20 }, (_, i) => device(i + 1)) });
      const message = (await send(store, "Which Windows devices are not compliant?")).assistantMessage;
      assert.ok(!/W\d\d/.test(message.content), message.content);
      assert.equal(message.dataTables?.[0]?.totalCount, 20);
    }, { model: "qwen3.5-4b", contextWindow: 4000 });
  });

  it("says a long 'these' follow-up re-read the data", async () => {
    await withHarness(async ({ store, loop, steps }) => {
      steps([
        { tool: "count_cached", params: { resource: "users", where: { department: "Sales" }, list: true } },
        { tool: "count_cached", params: { resource: "users", where: { department: "Finance" }, list: true } },
      ], "Five in Sales, five in Finance.");
      const first = await send(store, "Which users are in Sales, and which in Finance?");
      loop("count_cached", { resource: "users", where: { accountEnabled: false }, list: true }, "Two are disabled.");
      const followUp = (await send(store, "Which of these accounts are disabled and have also not been used by anyone in the last ninety days?", first.conversation.id)).assistantMessage;
      assert.ok(followUp.content.startsWith(`${NOT_KEPT}\n\n`), followUp.content);
    });
  });

  it("clears the stored list when a turn is stopped", async () => {
    await withHarness(async ({ store, cache }) => {
      const first = await send(store, "Which Windows devices are not compliant?");
      assert.ok(readChatResultContext(cache, first.conversation.id, tenant.id));
      const controller = new AbortController();
      const stopped = await store.streamIntuneChatMessage({ content: "Which recent sign-ins failed?", conversationId: first.conversation.id }, (event) => {
        if (event.type === "status" && event.message.startsWith("Refreshing")) controller.abort();
      }, { signal: controller.signal });
      assert.equal(stopped.assistantMessage.status, "cancelled");
      assert.equal(readChatResultContext(cache, first.conversation.id, tenant.id), undefined);
    });
  });

  it("adds no re-read line to 'those' after an answer that showed no rows (tenant-data regression)", async () => {
    await withHarness(async ({ store, loop }) => {
      loop("count_cached", { resource: "users" }, "10 users.");
      const first = await send(store, "How many users are there?");
      loop("count_cached", { resource: "users", where: { accountEnabled: false } }, "Two are disabled.");
      const followUp = (await send(store, "Explain those users.", first.conversation.id)).assistantMessage;
      assert.equal(followUp.content, "Two are disabled.");
    });
  });

  it("reads a follow-up's reference without a model", () => {
    const previous: ChatResultContext = { version: 2, tenantId: "t", question: "q", resource: "users", filters: [], label: "users", total: 3, ids: ["a", "b", "c"], computedAt: "2026-12-06T00:00:00.000Z" };
    const at = "2026-12-06T00:00:00.000Z";
    assert.deepEqual(followUpReference({ question: "which of the first two are guests?", previous, previousQuestion: "q", generatedAt: at }), { kind: "pin", context: previous, ids: ["a", "b"] });
    assert.equal(followUpReference({ question: "how many users are there?", previous, previousQuestion: "q", generatedAt: at }), undefined);
    assert.equal(followUpReference({ question: "which of these are guests?", previous, generatedAt: at }), undefined, "no earlier question, nothing to refer to");
    assert.equal(followUpReference({ question: "how many users are disabled, not counting those in sales?", previous, previousQuestion: "q", generatedAt: at }), undefined, "a qualified 'those' names a new set");
    // "of these" and "of those" point back whatever qualifier follows.
    for (const question of [
      "which of these with encryption off are Windows?",
      "which of those in Sales are disabled?",
      "how many of those with Windows 11 are compliant?",
      "are any of these on iOS 17?",
      "any of these without a primary user",
    ]) assert.equal(followUpReference({ question, previous, previousQuestion: "q", generatedAt: at })?.kind, "pin", question);
    assert.deepEqual(followUpReference({ question: "which of them are guests?", previous: { ...previous, ids: undefined, total: 900 }, previousQuestion: "q", generatedAt: at }), { kind: "re-read", reason: "over-cap" });
    assert.equal(followUpReference({ question: "explain those users.", previousQuestion: "q", generatedAt: at }), undefined, "no rows were shown, so there was no list to keep");
    assert.deepEqual(followUpReference({ question: "explain those users.", previousQuestion: "q", earlierShowedRows: true, generatedAt: at }), { kind: "re-read", reason: "not-kept" });
  });
});
