import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_GRAPH_READ_SCOPE_NAMES, type GraphCacheResourceKind, type RunLlmApi } from "@openadminos/agent-sdk";

import { questionShape, runAgenticChat, termLinks, unaskedOutcomeNote } from "./agentic-loop.js";
import { buildReplySchema } from "./reply-schema.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";
import { executeIntuneChatTool, type IntuneChatToolContext } from "./tools.js";

/**
 * Regressions from the 2026-12-05 review of code-written count answers:
 * each case is a wrong number, a wrong winner or a read outside the grant
 * that the earlier code produced.
 */
const TENANT = "tenant-1";

function context(store: IntelligenceSqliteStore, scopes: readonly string[] = DEFAULT_GRAPH_READ_SCOPE_NAMES): IntuneChatToolContext {
  return {
    tenantId: TENANT,
    store,
    grantedScopes: new Set(scopes),
    graphForScopes: async () => ({ async listManagedDevices() { return []; }, async retireManagedDevice() { throw new Error("write should not run"); }, async request() { return { value: [] }; } }),
    refreshResource: async (resource) => ({ resource, label: resource, rows: 0, refreshedAt: new Date().toISOString(), ok: true }),
    getDriftTimeline: async () => ({ tenantId: TENANT, entries: [], hasMore: false, limit: 500 }),
  } as IntuneChatToolContext;
}

async function withStore(run: (store: IntelligenceSqliteStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "openadminos-answer-accuracy-"));
  const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
  try { await run(store); } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

function cache(store: IntelligenceSqliteStore, resource: GraphCacheResourceKind, scope: string, rows: Array<Record<string, unknown>>): void {
  store.replaceGraphResources({ tenantId: TENANT, resource, label: resource, scopeSet: [scope], refreshedAt: new Date().toISOString(), rows });
}

const count = async (ctx: IntuneChatToolContext, params: Record<string, unknown>) => (await executeIntuneChatTool(ctx, "count_cached", params)).result as Record<string, unknown>;

describe("exact text equality", () => {
  it("keeps values that differ by punctuation or spaces apart, and still ignores case", async () => {
    await withStore(async (store) => {
      cache(store, "applications", "Application.Read.All", [
        { id: "a1", displayName: "Agent" }, { id: "a2", displayName: "Agent." }, { id: "a3", displayName: "Agent " }, { id: "a4", displayName: "Other" },
      ]);
      const filters = (op: "eq" | "neq" | "in", value: unknown) => store.countGraphCache({ tenantId: TENANT, resource: "applications", filters: [{ field: "displayName", op, value } as never], groupBy: [] }).total;
      assert.equal(filters("eq", "Agent"), 1);
      assert.equal(filters("eq", "agent."), 1);
      assert.equal(filters("neq", "Agent"), 3);
      assert.equal(filters("in", ["Agent", "Agent."]), 2);
    });
  });
});

describe("rows with no value in a grouped field", () => {
  it("are counted apart from a real value that reads the same", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", [
        ...Array.from({ length: 3 }, (_, i) => ({ id: `n${i}`, location: { city: null } })),
        ...Array.from({ length: 2 }, (_, i) => ({ id: `r${i}`, location: { city: "not reported" } })),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `b${i}`, location: { city: "Budapest" } })),
      ]);
      const counted = store.countGraphCache({ tenantId: TENANT, resource: "signIns", groupBy: ["location.city"] });
      assert.deepEqual(counted.groups, { "location.city": { "not reported": 5, Budapest: 4 } });
      assert.deepEqual(counted.missing, { "location.city": 3 });
      const result = await count(context(store), { resource: "signIns", groupBy: ["location.city"] });
      assert.deepEqual(result.missingGroups, { "location.city": 3 });
      assert.match(String(result.missingGroupsNote), /They are not a group/);
      // Two grouped fields are two separate splits, and the result says so.
      assert.match(String((await count(context(store), { resource: "signIns", groupBy: ["location.city", "id"] })).groupsNote), /not counts of combinations/);
    });
  });
});

describe("day windows and time order", () => {
  it("ends a recent window now, and reports no missing dates for it", async () => {
    await withStore(async (store) => {
      const day = 86_400_000;
      cache(store, "applications", "Application.Read.All", [
        { id: "a1", displayName: "Yesterday", createdDateTime: new Date(Date.now() - day).toISOString() },
        { id: "a2", displayName: "Tomorrow", createdDateTime: new Date(Date.now() + day).toISOString() },
        { id: "a3", displayName: "Long ago", createdDateTime: new Date(Date.now() - 40 * day).toISOString() },
        { id: "a4", displayName: "No date", createdDateTime: null },
      ]);
      const recent = await count(context(store), { resource: "applications", where: { createdDateTime: { withinLastDays: 7 } } });
      assert.equal(recent.totalCount, 1);
      assert.equal(recent.missingValues, undefined);
      // "Older than" still reports the row with no date: it may be older than any date.
      const old = await count(context(store), { resource: "applications", where: { createdDateTime: { olderThanDays: 30 } } });
      assert.equal(old.totalCount, 1);
      assert.deepEqual(old.missingValues, [{ field: "createdDateTime", rows: 1, names: ["No date"] }]);
      // "Not this value" cannot be said of a row with no value: it is reported, not silently left out.
      cache(store, "entraDevices", "Device.Read.All", [{ id: "d1", displayName: "PC-1", trustType: "ServerAd" }, { id: "d2", displayName: "PC-2", trustType: "AzureAd" }, { id: "d3", displayName: "PC-3", trustType: null }]);
      const others = await count(context(store), { resource: "entraDevices", where: { trustType: { neq: "ServerAd" } } });
      assert.equal(others.totalCount, 1);
      assert.deepEqual(others.missingValues, [{ field: "trustType", rows: 1, names: ["PC-3"] }]);
    });
  });

  it("sorts a timestamp field by its instant, with unreadable times last", async () => {
    await withStore(async (store) => {
      cache(store, "secureScores", "SecurityEvents.Read.All", [
        { id: "s1", createdDateTime: "2026-12-05T12:00:00Z", currentScore: 1 },
        { id: "s2", createdDateTime: "2026-12-05T12:00:00.500Z", currentScore: 2 },
        { id: "s3", createdDateTime: "2026-12-04T12:00:00Z", currentScore: 3 },
        { id: "s4", createdDateTime: null, currentScore: 4 },
        // Text that is no time must not win a "newest" read.
        { id: "s5", createdDateTime: "unknown", currentScore: 5 },
      ]);
      const ids = (direction: "asc" | "desc") => store.queryGraphCache({ tenantId: TENANT, resource: "secureScores", sort: { field: "createdDateTime", direction }, limit: 10 }).rows.map(entry => (entry.row as { id: string }).id);
      // As text, "12:00:00Z" sorts after "12:00:00.500Z" although it is the earlier instant.
      assert.deepEqual(ids("desc").slice(0, 3), ["s2", "s1", "s3"]);
      assert.deepEqual(ids("asc").slice(0, 3), ["s3", "s1", "s2"]);
      assert.deepEqual(ids("desc").slice(3).sort(), ["s4", "s5"]);
      // A number field still sorts as numbers.
      assert.deepEqual(store.queryGraphCache({ tenantId: TENANT, resource: "secureScores", sort: { field: "currentScore", direction: "desc" }, limit: 2 }).rows.map(entry => (entry.row as { id: string }).id), ["s5", "s4"]);
    });
  });
});

describe("extremes of a numeric measure", () => {
  const apps = (counts: number[]) => counts.map((deviceCount, i) => ({ id: `app-${i}`, displayName: `App ${i}`, deviceCount }));
  type Extremes = Record<string, { highest: { value: number; rows: string[]; moreTied?: boolean }; lowest: { value: number; rows: string[]; moreTied?: boolean } }>;

  it("names the one app on 100 devices when every other app is on one", async () => {
    await withStore(async (store) => {
      // Two distinct values: the earlier code reported no extremes here, and the grouped answer then called it a tie.
      cache(store, "detectedApps", "DeviceManagementManagedDevices.Read.All", apps([100, 1, 1, 1, 1, 1, 1]));
      const result = await count(context(store), { resource: "detectedApps", groupBy: ["displayName"] });
      const extremes = result.extremes as Extremes;
      assert.deepEqual(extremes.deviceCount!.highest, { value: 100, rows: ["App 0"] });
      assert.equal(extremes.deviceCount!.lowest.value, 1);
      // Six apps tie at the low end: three are named and the tie is said to go on.
      assert.equal(extremes.deviceCount!.lowest.rows.length, 3);
      assert.equal(extremes.deviceCount!.lowest.moreTied, true);
    });
  });

  it("reports a measure every row shares as a tie, and exactly three tied rows without a marker", async () => {
    await withStore(async (store) => {
      cache(store, "detectedApps", "DeviceManagementManagedDevices.Read.All", apps([5, 5, 5, 5]));
      const all = (await count(context(store), { resource: "detectedApps" })).extremes as Extremes;
      assert.equal(all.deviceCount!.highest.value, 5);
      assert.equal(all.deviceCount!.highest.moreTied, true);
      cache(store, "detectedApps", "DeviceManagementManagedDevices.Read.All", apps([9, 9, 9, 2]));
      const three = (await count(context(store), { resource: "detectedApps" })).extremes as Extremes;
      assert.deepEqual(three.deviceCount!.highest, { value: 9, rows: ["App 0", "App 1", "App 2"] });
    });
  });
});

describe("a display name in a principal name filter", () => {
  const signIn = (i: number, upn: string) => ({ id: `s${i}`, userPrincipalName: upn, userDisplayName: "Alex Kim" });
  const user = (i: number) => ({ id: `u${i}`, displayName: "Alex Kim", userPrincipalName: `alex.kim${i}@contoso.example`, userType: "Member" });

  it("counts the sign-ins of every user with the name, not of the first five", async () => {
    await withStore(async (store) => {
      cache(store, "users", "User.Read.All", Array.from({ length: 6 }, (_, i) => user(i)));
      cache(store, "signIns", "AuditLog.Read.All", Array.from({ length: 6 }, (_, i) => signIn(i, `alex.kim${i}@contoso.example`)));
      const result = await count(context(store), { resource: "signIns", where: { userPrincipalName: "Alex Kim" } });
      assert.equal(result.totalCount, 0);
      assert.equal(result.correctedCount, 6);
      assert.equal((result.resolvedNames as Array<{ userPrincipalNames: string[] }>)[0]!.userPrincipalNames.length, 6);
    });
  });

  it("offers no corrected count when more users share the name than one filter can hold", async () => {
    await withStore(async (store) => {
      cache(store, "users", "User.Read.All", Array.from({ length: 21 }, (_, i) => user(i)));
      cache(store, "signIns", "AuditLog.Read.All", Array.from({ length: 21 }, (_, i) => signIn(i, `alex.kim${i}@contoso.example`)));
      const result = await count(context(store), { resource: "signIns", where: { userPrincipalName: "Alex Kim" } });
      assert.equal(result.correctedCount, undefined);
      assert.equal(result.resolvedNames, undefined);
    });
  });

  it("does not read the users cache without the users grant", async () => {
    await withStore(async (store) => {
      cache(store, "users", "User.Read.All", [user(0)]);
      cache(store, "signIns", "AuditLog.Read.All", [signIn(0, "alex.kim0@contoso.example")]);
      const ctx = context(store, ["AuditLog.Read.All"]);
      const reads: string[] = [];
      const countGraphCache = store.countGraphCache.bind(store);
      store.countGraphCache = (input) => { reads.push(input.resource); return countGraphCache(input); };
      const result = await count(ctx, { resource: "signIns", where: { userPrincipalName: "Alex Kim" } });
      assert.equal(result.totalCount, 0);
      assert.equal(result.correctedCount, undefined);
      assert.equal(result.resolvedNames, undefined);
      assert.equal(reads.includes("users"), false);
    });
  });
});

describe("a grant control that is only one option", () => {
  it("says how many of the counted policies offer the control under operator OR", async () => {
    await withStore(async (store) => {
      const policy = (id: string, displayName: string, operator: string, builtInControls: string[], extra: Record<string, unknown> = {}) => ({ id, displayName, state: "enabled", grantControls: { operator, builtInControls, ...extra } });
      cache(store, "conditionalAccessPolicies", "Policy.Read.All", [
        policy("p1", "Require MFA for admins", "OR", ["mfa"]),
        policy("p2", "Require MFA and compliant device", "AND", ["mfa", "compliantDevice"]),
        policy("p3", "Require MFA or compliant device", "OR", ["mfa", "compliantDevice"]),
        policy("p4", "MFA or terms of use", "OR", ["mfa"], { termsOfUse: ["tou-1"] }),
        policy("p5", "Block legacy authentication", "OR", ["block"]),
      ]);
      const result = await count(context(store), { resource: "conditionalAccessPolicies", where: { "grantControls.builtInControls": { contains: "mfa" } } });
      assert.equal(result.totalCount, 4);
      const alternatives = result.grantAlternatives as { rows: number; names: string[]; note: string };
      assert.equal(alternatives.rows, 2);
      assert.deepEqual(alternatives.names.sort(), ["MFA or terms of use", "Require MFA or compliant device"]);
      assert.match(alternatives.note, /one option there and not a requirement/);
      // No such policy among the matches: nothing is added.
      assert.equal((await count(context(store), { resource: "conditionalAccessPolicies", where: { "grantControls.builtInControls": { contains: "block" } } })).grantAlternatives, undefined);
    });
  });
});

describe("question wording and the reply schema", () => {
  it("does not take a duration comparison for a ranking", () => {
    const atLeast = questionShape("How many devices have not synced for at least 30 days?", ["managedDevices.lastSyncDateTime"]);
    assert.equal(atLeast.grouped, false);
    assert.deepEqual(atLeast.requiredFilters, { managedDevices: ["lastSyncDateTime"] });
    assert.equal(questionShape("How many detected apps are installed on at most 10 devices?").grouped, false);
    // A real ranking next to a duration keeps its group.
    assert.equal(questionShape("Which operating system has the fewest devices that have not synced for at least 30 days?").grouped, true);
    assert.match(termLinks("How many devices have not synced for at least 30 days?", ["managedDevices.lastSyncDateTime"]), /managedDevices where \{"lastSyncDateTime":\{"olderThanDays":30\}\}/);
  });

  it("names the filter for successful sign-ins and does not tell the model to count every outcome", () => {
    assert.match(termLinks("How many sign-ins succeeded?"), /successful sign-in: signIns where \{"status\.errorCode":0\}/);
    assert.deepEqual(questionShape("How many sign-ins succeeded?").requiredFilters, { signIns: ["status.errorCode"] });
    assert.equal(unaskedOutcomeNote("How many sign-ins succeeded?"), "");
    assert.equal(unaskedOutcomeNote("How many successful sign-ins were there?"), "");
    assert.match(unaskedOutcomeNote("Show the number of sign-ins per city."), /count all sign-ins/);
  });

  it("names the complement for a negated term, never the term's own filter", () => {
    assert.match(termLinks("How many Entra devices are not hybrid joined?"), /not hybrid joined: entraDevices where \{"trustType":\{"neq":"ServerAd"\}\}/);
    assert.doesNotMatch(termLinks("How many Entra devices are not hybrid joined?"), /where \{"trustType":"ServerAd"\}/);
    assert.match(termLinks("How many non-guest user accounts exist?"), /not guest: users where \{"userType":\{"neq":"Guest"\}\}/);
    assert.match(termLinks("How many groups are not security-enabled?"), /not security enabled: groups where \{"securityEnabled":false\}/);
    // The complement of "unresolved" (status not resolved) is "resolved", and of "failed" (errorCode not 0) errorCode 0.
    assert.match(termLinks("How many alerts are not unresolved?"), /where \{"status":"resolved"\}/);
    assert.match(termLinks("How many sign-ins were not failed sign-ins?"), /where \{"status\.errorCode":0\}/);
  });

  it("forces the newest Secure Score snapshot only for a current-score question", () => {
    assert.deepEqual(Object.keys(questionShape("What is our current Secure Score?").sortedReads), ["secureScores"]);
    assert.deepEqual(Object.keys(questionShape("What is our Secure Score?").sortedReads), ["secureScores"]);
    assert.deepEqual(questionShape("What was our lowest Secure Score?").sortedReads, {});
    assert.deepEqual(questionShape("How has our Secure Score changed over the last 30 days?").sortedReads, {});
  });

  it("keeps a category filter on the forced sorted read, and nothing else", () => {
    const schema = { rows: 28, fields: [
      { path: "title", types: ["text" as const], filled: 28 },
      { path: "azureTenantId", types: ["text" as const], filled: 28 },
      { path: "controlCategory", types: ["text" as const], filled: 28, values: ["Device", "Identity"], counts: [9, 11] },
      { path: "maxScore", types: ["number" as const], filled: 28 },
    ] };
    const sorted = (filter: boolean) => JSON.stringify(buildReplySchema({ resources: [{ resource: "secureScoreControlProfiles", schema }], otherResources: [], otherTools: [], sortedReads: { secureScoreControlProfiles: { field: "maxScore", direction: "desc", limit: 5, filter } } }));
    // "Which Identity action is worth the most" can say its category; an identifier filter cannot be written.
    assert.match(sorted(true), /"where":\{"type":"object","properties":\{"controlCategory"/);
    assert.doesNotMatch(sorted(true), /azureTenantId/);
    assert.match(sorted(true), /"sort":\{"type":"object","properties":\{"field":\{"const":"maxScore"\},"direction":\{"const":"desc"\}\}/);
    assert.doesNotMatch(sorted(false), /"where"/);
  });

  it("offers no groupBy for a question that asks for no split", () => {
    assert.equal(questionShape("How many detected apps are installed on more than 10 devices?").splits, false);
    assert.equal(questionShape("How many devices are not Windows?").splits, false);
    assert.equal(questionShape("How many devices are owned by the company?").splits, false);
    // Only a comparison or a negation takes groupBy away; a plain two-condition count keeps it.
    assert.deepEqual([questionShape("How many devices are not Windows?").negates, questionShape("How many detected apps are installed on more than 10 devices?").compares], [true, true]);
    const plain = questionShape("How many sign-ins from Budapest came from managed devices?");
    assert.deepEqual([plain.compares, plain.negates], [false, false]);
    for (const question of ["Show the number of sign-ins per city.", "How many sign-ins by tenant?", "Break down the alerts by severity.", "Which app had the most sign-ins?"]) assert.equal(questionShape(question).splits, true, question);
    const schema = { rows: 3, fields: [{ path: "deviceCount", types: ["number" as const], filled: 3 }, { path: "displayName", types: ["text" as const], filled: 3 }] };
    const reply = (allowGroupBy: boolean) => JSON.stringify(buildReplySchema({ resources: [{ resource: "detectedApps", schema }], otherResources: [], otherTools: [], countOnly: true, allowGroupBy }));
    assert.doesNotMatch(reply(false), /"groupBy"/);
    assert.match(reply(true), /"groupBy"/);
  });

  it("requires a filter when the question compares a number", () => {
    assert.equal(questionShape("How many detected apps are installed on at least 10 devices?").compares, true);
    assert.equal(questionShape("How many policies have 20 or more settings?").compares, true);
    assert.equal(questionShape("How many Windows 11 devices are there?").compares, false);
    const schema = { rows: 3, fields: [{ path: "deviceCount", types: ["number" as const], filled: 3 }] };
    const reply = JSON.parse(JSON.stringify(buildReplySchema({ resources: [{ resource: "detectedApps", schema }], otherResources: [], otherTools: [], countOnly: true, requireFilter: true }))) as { anyOf: Array<{ properties: { params?: { required?: string[]; properties?: { where?: { minProperties?: number } } } } }> };
    const params = reply.anyOf.find(envelope => envelope.properties.params?.properties?.where)!.properties.params!;
    assert.deepEqual(params.required, ["resource", "where"]);
    assert.equal(params.properties!.where!.minProperties, 1);
  });

  it("offers no final answer where the loop would reject it", () => {
    const schema = { rows: 3, fields: [{ path: "displayName", types: ["text" as const], filled: 3 }] };
    const reply = (noFinal: boolean) => JSON.stringify(buildReplySchema({ resources: [{ resource: "groups", schema }], otherResources: [], otherTools: [], noFinal }));
    assert.doesNotMatch(reply(true), /"final"/);
    assert.match(reply(false), /"final":\{"const":true\}/);
  });
});

describe("code-written answers in the loop", () => {
  const tenant = { id: TENANT, displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home", addedAt: "2026-06-01T10:00:00.000Z" };
  const scripted = (replies: string[]): RunLlmApi & { prompts: string[] } => {
    const prompts: string[] = [];
    let index = 0;
    return {
      prompts,
      available: true,
      defaultModel: "mock-model",
      async complete(options) { prompts.push(options.prompt); const text = replies[index] ?? replies.at(-1) ?? ""; index += 1; return { text, model: "mock-model" }; },
      async *stream() { yield { delta: "", accumulated: "", done: true, model: "mock-model" }; },
    };
  };
  const signIns = () => Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, userPrincipalName: `user${i % 4}@contoso.example`, appDisplayName: "Teams", createdDateTime: new Date(Date.now() - 3_600_000).toISOString(), status: { errorCode: i < 25 ? 0 : 50126 } }));
  const ask = (store: IntelligenceSqliteStore, llm: RunLlmApi, question: string, providerIsLocal = true) => runAgenticChat({
    question, adminQuestion: question, budget: "compact", questionKind: "tenant", tenant, providerId: "lm-studio", providerIsLocal, model: "mock-model", llm,
    tools: context(store, [...DEFAULT_GRAPH_READ_SCOPE_NAMES, "AuditLog.Read.All"]), plannedResources: ["signIns"], agentSuggestions: [], generatedAt: new Date().toISOString(), maxTokens: 900,
  });
  const call = (params: Record<string, unknown>) => JSON.stringify({ tool: "count_cached", params });

  it("does not finalize an unfiltered count for a question that names an outcome", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      // The reproduced failure: the model counts with no filter, then corrects itself after the host's note.
      const llm = scripted([call({ resource: "signIns", where: {} }), call({ resource: "signIns", where: { "status.errorCode": 0 } })]);
      const result = await ask(store, llm, "How many sign-ins succeeded?");
      assert.equal(result.ok, true);
      assert.match(result.ok ? result.answer : "", /^25 of 40 Sign-in logs match status\.errorCode is 0 \(success\)\./);
      assert.equal(result.toolTrace.length, 2);
      // The unfiltered result went back to the model, with the filter the wording means said first.
      assert.match(llm.prompts[1] ?? "", /questionCheck[^\n]*successful sign-in: signIns where/);
    });
  });

  it("says when a count filters the sign-in result although the question names none", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns().map((row, i) => ({ ...row, location: { city: i % 4 === 0 ? "Budapest" : "Vienna" } })));
      // Seen in the app on the real tenant: the failed sign-ins outside Budapest, stated as all sign-ins outside Budapest.
      // The question is covered without the two filters it has no words for, so the host counts again without them.
      const llm = scripted([call({ resource: "signIns", where: { "location.city": { neq: "Budapest" }, "status.errorCode": { neq: 0 }, userPrincipalName: { neq: "" } } })]);
      const result = await ask(store, llm, "How many sign-ins did not come from Budapest?");
      assert.match(result.ok ? result.answer : "", /^30 of 40 Sign-in logs match location\.city is not "Budapest"\./);
      assert.equal(llm.prompts.length, 1);
      // Both counts are in the trace: the model's, and the one the answer states.
      assert.deepEqual(result.toolTrace.map(entry => Object.keys((entry.params as { where: object }).where)), [["location.city", "status.errorCode", "userPrincipalName"], ["location.city"]]);
    });
  });

  it("notes a sign-in result filter the question has no words for, without demanding a recount", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      // Not covered even without the filter ("suspicious" has no filter), so the model keeps the answer. The host
      // found no words for the result filter and says so in the result; it does not send the answer back for it.
      const llm = scripted([
        call({ resource: "signIns", where: { "status.errorCode": { neq: 0 } } }),
        JSON.stringify({ final: true, answer: "I cannot tell which sign-ins are suspicious." }),
      ]);
      const result = await ask(store, llm, "How many sign-ins look suspicious?");
      assert.match(llm.prompts[1] ?? "", /questionCheck[^\n]*names no sign-in result, and this count filters status\.errorCode/);
      assert.equal(llm.prompts.length, 2);
      assert.equal(result.ok && result.answer, "I cannot tell which sign-ins are suspicious.");
    });
  });

  it("sends an answer back once when a known term's filter is missing from the count", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      const llm = scripted([
        call({ resource: "signIns", where: {} }),
        JSON.stringify({ final: true, answer: "40 sign-ins succeeded." }),
        JSON.stringify({ final: true, answer: "40 sign-ins are cached; the successful ones were not counted." }),
      ]);
      const result = await ask(store, llm, "How many sign-ins succeeded?");
      assert.match(llm.prompts[2] ?? "", /The last count does not answer the question\. The question says "sign-ins succeeded"/);
      assert.equal(result.ok && result.answer, "40 sign-ins are cached; the successful ones were not counted.");
    });
  });

  it("keeps a filter the question asks for through the recount, and the model's answer where the gate cannot decide", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      const final = JSON.stringify({ final: true, answer: "The model's own answer." });
      // "My sign-ins" with the admin's principal name is the right query: it is not counted again without that filter.
      const mine = scripted([call({ resource: "signIns", where: { "status.errorCode": 0, userPrincipalName: "user0@contoso.example" } }), final]);
      const result = await ask(store, mine, "How many of my sign-ins succeeded?");
      assert.equal(result.ok && result.answer, "The model's own answer.");
      assert.equal(result.toolTrace.length, 1);
      // A code the question gives is its own outcome: no note tells the model to drop it, and the answer is not sent back.
      const coded = scripted([call({ resource: "signIns", where: { "status.errorCode": 50126 } }), final]);
      const codedResult = await ask(store, coded, "How many sign-ins returned code 50126?");
      assert.equal(codedResult.ok && codedResult.answer, "The model's own answer.");
      assert.equal(coded.prompts.length, 2);
      assert.doesNotMatch(coded.prompts[1] ?? "", /questionCheck/);
    });
  });

  it("answers from a city filter only when the state of that name gives the same count", async () => {
    await withStore(async (store) => {
      const rows = (stateOf: (i: number) => string) => signIns().map((row, i) => ({ ...row, location: { city: i < 10 ? "Georgia" : "Tbilisi", state: stateOf(i) } }));
      const final = JSON.stringify({ final: true, answer: "The model's own answer." });
      cache(store, "signIns", "AuditLog.Read.All", rows(i => (i < 10 ? "Georgia" : "Other")));
      const same = await ask(store, scripted([call({ resource: "signIns", where: { "location.city": "Georgia" } }), final]), "How many sign-ins came from Georgia?");
      assert.match(same.ok ? same.answer : "", /^10 of 40 Sign-in logs match location\.city is "Georgia"\./);
      cache(store, "signIns", "AuditLog.Read.All", rows(i => (i < 25 ? "Georgia" : "Other")));
      const differs = await ask(store, scripted([call({ resource: "signIns", where: { "location.city": "Georgia" } }), final]), "How many sign-ins came from Georgia?");
      assert.equal(differs.ok && differs.answer, "The model's own answer.");
    });
  });

  it("checks fields with too many values to list, and never answers a split when the value sits in two fields", async () => {
    await withStore(async (store) => {
      const final = JSON.stringify({ final: true, answer: "The model's own answer." });
      // More than ten cities and states, so the schema lists neither: one row has the city, two others the state.
      const rows = Array.from({ length: 81 }, (_, i) => ({ id: `s${i}`, appDisplayName: i === 0 ? "App A" : "App B", createdDateTime: new Date(Date.now() - 3_600_000).toISOString(), status: { errorCode: 0 },
        location: { city: i === 0 ? "Georgia" : `City ${i % 20}`, state: i === 1 || i === 2 ? "Georgia" : `State ${i % 20}` } }));
      cache(store, "signIns", "AuditLog.Read.All", rows);
      const differs = await ask(store, scripted([call({ resource: "signIns", where: { "location.city": "Georgia" } }), final]), "How many sign-ins came from Georgia?");
      assert.equal(differs.ok && differs.answer, "The model's own answer.");
      // The same total either way (one row each) is still two different splits.
      cache(store, "signIns", "AuditLog.Read.All", rows.filter((_, i) => i !== 2));
      const total = await ask(store, scripted([call({ resource: "signIns", where: { "location.city": "Georgia" } }), final]), "How many sign-ins came from Georgia?");
      assert.match(total.ok ? total.answer : "", /^1 of 80 Sign-in logs match location\.city is "Georgia"\./);
      const split = await ask(store, scripted([call({ resource: "signIns", where: { "location.city": "Georgia" }, groupBy: ["appDisplayName"] }), final]), "How many sign-ins came from Georgia per app?");
      assert.equal(split.ok && split.answer, "The model's own answer.");
    });
  });

  it("answers in one call when the call carries the question's filter", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      const llm = scripted([call({ resource: "signIns", where: { "status.errorCode": { neq: 0 } } })]);
      const result = await ask(store, llm, "How many sign-ins failed?");
      assert.match(result.ok ? result.answer : "", /^15 of 40 Sign-in logs match status\.errorCode is not 0 \(success\)\./);
      assert.equal(llm.prompts.length, 1);
    });
  });

  it("leaves a wrong operator, an extra filter and unknown wording to the model", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      const final = JSON.stringify({ final: true, answer: "The model's own answer." });
      for (const [question, params] of [
        ["How many sign-ins failed?", { resource: "signIns", where: { "status.errorCode": 0 } }],
        ["How many sign-ins look suspicious?", { resource: "signIns" }],
        ["How many sign-ins do we have? How many failed?", { resource: "signIns" }],
        ["Hány bejelentkezés volt sikertelen?", { resource: "signIns", where: { "status.errorCode": { neq: 0 } } }],
      ] as Array<[string, Record<string, unknown>]>) {
        const llm = scripted([call(params), final]);
        const result = await ask(store, llm, question);
        assert.equal(result.ok && result.answer, "The model's own answer.", question);
      }
    });
  });

  it("never writes the answer for a hosted provider", async () => {
    await withStore(async (store) => {
      cache(store, "signIns", "AuditLog.Read.All", signIns());
      const llm = scripted([call({ resource: "signIns", where: { "status.errorCode": { neq: 0 } } }), JSON.stringify({ final: true, answer: "15 sign-ins failed." })]);
      const result = await ask(store, llm, "How many sign-ins failed?", false);
      assert.equal(result.ok && result.answer, "15 sign-ins failed.");
    });
  });
});
