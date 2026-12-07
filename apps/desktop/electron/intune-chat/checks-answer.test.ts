import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { providerCatalog, type AgentTemplate, type IntuneChatMessage, type ProviderId, type RunContext, type TenantRecord } from "@openadminos/agent-sdk";
import { runChecks, type AggregateRow, type CheckResult } from "@openadminos/checks";
import { parseAgentTemplate, runAgentTemplate } from "@openadminos/runtime";

import { deviceFixture } from "@openadminos/checks/fixtures/devices";
import { CAPPED_ASKED_WINDOW, LARGE_ROWS, bucketEdgeSignIns, cappedSignIns, largeSignIns, missingKeySignIns, normalSignIns, sharedIpSignIns } from "@openadminos/checks/fixtures/signins";
import { AppStateStore } from "../state.js";
import { answerWithChecks, CHECKS_TRIGGER_PHRASES, CHECKS_UNSUPPORTED_RESOURCE, checksRequests, isChecksQuestion } from "./checks-answer.js";
import { GRAPH_CACHE_RESOURCES } from "./planner.js";
import { IntelligenceSqliteStore, type ChatAnswerCollectionRecord } from "./sqlite-store.js";

const tenant: TenantRecord = { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: "2026-06-01T10:00:00.000Z", entraTier: "p1" };
/** The cache refresh the fixtures are read at: their window (7 days before it) holds every fixture row. */
const REFRESHED_AT = "2026-12-02T00:00:00.000Z";
const SIGN_IN_CHECKS = ["signins.failures-per-user-15m", "signins.failing-users-per-ip-15m"];
const SENTINEL = /SENTINEL-B6|198\.51\.100\.10|203\.0\.113\.20|amy@contoso|staff\d@contoso|amy-\d\d|ip-\d-/i;

function signInRows(): Array<Record<string, unknown>> {
  return [...normalSignIns(), ...sharedIpSignIns()] as unknown as Array<Record<string, unknown>>;
}

function scopesOf(resource: string): string[] {
  return [...GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === resource)!.scopes];
}

interface App {
  store: AppStateStore;
  cache: IntelligenceSqliteStore;
  prompts: string[];
  script: (replies: unknown[]) => void;
}

async function withApp(
  options: { provider?: { id: ProviderId; model: string; local: boolean }; tenant?: TenantRecord; mode?: "auto" | "always-agentic"; seed?: (cache: IntelligenceSqliteStore) => void; graphRows?: () => Record<string, unknown[]> },
  run: (app: App) => Promise<void>,
) {
  const provider = options.provider ?? { id: "ollama" as const, model: "qwen3.5:4b", local: true };
  const record = options.tenant ?? tenant;
  const dir = await mkdtemp(join(tmpdir(), "openadminos-checks-answer-"));
  const statePath = join(dir, "state.json");
  await writeFile(statePath, JSON.stringify({
    activeProviderId: provider.id, providerChosenByUser: true, activeModelByProviderId: { [provider.id]: provider.model },
    installedAgents: [], runs: [], tenants: [record], activeTenantId: record.id,
  }));
  const originalOllamaUrl = process.env.OPENAGENTS_OLLAMA_URL;
  process.env.OPENAGENTS_OLLAMA_URL = "http://127.0.0.1:9";
  const prompts: string[] = [];
  let replies: string[] = ["Model answer."];
  let reply = 0;
  const store = new AppStateStore({
    filePath: statePath, userDataPath: dir, statsApiUrl: "",
    tokenStore: { read: async () => "", write: async () => undefined },
    mcpCatalog: [],
    ...(provider.local ? {} : { providerListFactory: () => providerCatalog.map((entry) => (entry.id === provider.id ? { ...entry, status: "available" as const, models: [provider.model] } : entry)) }),
    graphFactory: () => ({
      listManagedDevices: async () => (options.graphRows?.()["/deviceManagement/managedDevices"] ?? []) as never,
      retireManagedDevice: async () => { throw new Error("no writes"); },
      // Only a cache refresh reads Graph; a Checks answer itself reads none.
      request: async (request: { path: string }) => {
        const rows = options.graphRows?.()[request.path.replace(/^\/(?:beta|v1\.0)/, "")];
        if (!rows) throw new Error(`No Graph data scripted for ${request.path}.`);
        return { value: rows };
      },
    }),
    llmFactory: () => ({
      available: true, defaultModel: provider.model,
      ...(provider.local ? { contextWindow: async () => 65_536 } : {}),
      async complete(request) {
        prompts.push(`${request.system ?? ""}\n${request.prompt}`);
        return { text: replies[Math.min(reply++, replies.length - 1)]!, model: provider.model };
      },
      async *stream(request) {
        prompts.push(`${request.system ?? ""}\n${request.prompt}`);
        const text = replies[Math.min(reply++, replies.length - 1)]!;
        yield { delta: text, accumulated: text, done: false, model: provider.model };
        yield { delta: "", accumulated: text, done: true, model: provider.model };
      },
    }),
  });
  try {
    await store.setChatInvestigationMode(options.mode ?? "always-agentic");
    const cache = (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore();
    options.seed?.(cache);
    await run({ store, cache, prompts, script(next) { replies = next.map((item) => (typeof item === "string" ? item : JSON.stringify(item))); reply = 0; } });
  } finally {
    store.close();
    if (originalOllamaUrl === undefined) delete process.env.OPENAGENTS_OLLAMA_URL;
    else process.env.OPENAGENTS_OLLAMA_URL = originalOllamaUrl;
    await rm(dir, { recursive: true, force: true });
  }
}

function seedSignIns(rows = signInRows(), extra: { pageLimitReached?: boolean; refreshedAt?: string } = {}) {
  return (cache: IntelligenceSqliteStore) => cache.replaceGraphResources({ tenantId: tenant.id, resource: "signIns", label: "Sign-in logs", scopeSet: scopesOf("signIns"), refreshedAt: REFRESHED_AT, rows, ...extra });
}

function seedDevices(cache: IntelligenceSqliteStore) {
  cache.replaceGraphResources({ tenantId: tenant.id, resource: "managedDevices", label: "Intune managed devices", scopeSet: scopesOf("managedDevices"), refreshedAt: REFRESHED_AT, rows: deviceFixture() });
}

/** The same rows through the runtime's run-checks step (B4), as an agent would run them. */
async function runtimeChecks(input: { path: string; scopes: string[]; services: string[]; tier: string; checks: string[]; rows: unknown[] }): Promise<CheckResult[]> {
  const template: AgentTemplate = parseAgentTemplate(JSON.stringify({
    descriptor: { id: "parity", name: "Parity", description: "Parity", version: "1.0.0", category: "policies", mode: "read", requiresEntraTier: input.tier, services: input.services },
    skills: [
      { id: "load", format: "graph", label: "Read", settings: { method: "GET", path: input.path, scopes: input.scopes } },
      { id: "checks", format: "transform", label: "Run checks", settings: { kind: "run-checks", source: "{{ load.output }}", checks: input.checks } },
    ],
    definition: { triggers: [{ id: "manual", kind: "manual" }], result: { summary: "Done", data: { checks: "{{ checks.output }}" } } },
  }));
  const context = {
    agent: { id: "parity" }, runId: "run-1", tenantId: tenant.id, providerId: "ollama", realWrites: false,
    graph: { request: async () => ({ value: input.rows }), listManagedDevices: async () => input.rows },
    llm: { available: false },
    log: () => {}, step: async (_label: string, _detail: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as RunContext;
  const result = await runAgentTemplate(template, context);
  return (result.result as { checks: { results: CheckResult[] } }).checks.results;
}

/** What parity compares: the state, the findings and the rows set apart; coverage differs by source. */
function verdicts(results: readonly CheckResult[]) {
  return results.map((result) => ({
    id: result.check.id,
    state: result.state,
    findings: result.state === "findings" ? result.findings : [],
    setApart: result.state === "not-evaluated" ? [] : result.setApart,
  }));
}

describe("Checks trigger (closed English phrase list)", () => {
  for (const phrase of CHECKS_TRIGGER_PHRASES) {
    it(`"${phrase}" triggers on a resource with checks`, () => {
      const question = `${phrase[0]!.toUpperCase()}${phrase.slice(1)} in the sign-ins?`;
      assert.equal(isChecksQuestion(question), true);
      assert.deepEqual(checksRequests({ question, generatedAt: REFRESHED_AT, earlierShowedRows: false }), [{ resource: "signIns", source: { kind: "cache" } }]);
    });
  }

  for (const nearMiss of [
    "What stood out in the sign-ins?", "Anything strange in the sign-ins?", "Run a check on the sign-ins", "Is anything usual in the devices?", "Which checks are running on devices?", "Show unusual sign-ins",
    // Not a request to run them now (Astra B6-3).
    "How do I run checks on the sign-ins?", "How can I see what stands out in the devices?", "Don't run checks on the devices", "Do not run checks on the sign-ins yet",
    "What does 'run checks' mean for sign-ins?", "Should we run checks on the devices every week?", "Explain what stands out in the sign-ins report",
  ]) {
    it(`near miss "${nearMiss}" does not trigger`, () => {
      assert.equal(isChecksQuestion(nearMiss), false);
      assert.equal(checksRequests({ question: nearMiss, generatedAt: REFRESHED_AT, earlierShowedRows: false }), undefined);
    });
  }

  // A question about another resource, which has no checks (Fable): the phrase alone does not make it a Checks question.
  for (const other of ["What stands out in the compliance policies?", "Anything unusual in the configuration profiles?", "Anything suspicious in the conditional access policies?", "Anything unusual when users log in to the portal?", "Anything unusual in app installs on these devices?"]) {
    it(`"${other}" is not a Checks question`, () => {
      assert.equal(checksRequests({ question: other, generatedAt: REFRESHED_AT, earlierShowedRows: false }), undefined);
    });
  }

  const deviceContext = { version: 2 as const, tenantId: tenant.id, question: "Show me all devices", resource: "managedDevices" as const, filters: [], label: "devices", total: 2, ids: ["a", "b"], computedAt: REFRESHED_AT };
  const deviceAnswer = { id: "m1", conversationId: "c1", role: "assistant", content: "2 devices", status: "completed", createdAt: REFRESHED_AT, dataTables: [{ resource: "managedDevices" }] } as unknown as IntuneChatMessage;
  const afterDevices = (question: string) => checksRequests({ question, generatedAt: REFRESHED_AT, context: deviceContext, previousQuestion: deviceContext.question, earlierShowedRows: true, lastAnswer: deviceAnswer });

  // An explicit run request on a resource without checks runs nothing and never falls back to the earlier result (B6-5).
  for (const question of ["Run checks on users", "Run checks on the user amy", "Run checks on the apps", "Run checks on groups", "Run checks on the compliance policies"]) {
    it(`"${question}" runs no check, also after a device list`, () => {
      assert.deepEqual(checksRequests({ question, generatedAt: REFRESHED_AT, earlierShowedRows: false }), []);
      assert.deepEqual(afterDevices(question), []);
    });
  }

  it("after a device list, a question about another resource still goes to the model, and an implicit one takes the devices", () => {
    assert.equal(afterDevices("Anything unusual in the groups?"), undefined);
    assert.equal(afterDevices("What stands out in the compliance policies?"), undefined);
    assert.deepEqual(afterDevices("Run checks"), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    // "These" that does not modify the requested subject leaves the named subject in charge (Astra B6-5 round 2).
    assert.deepEqual(afterDevices("Run checks on users assigned to these devices"), []);
    assert.deepEqual(afterDevices("Run checks on those users"), [{ resource: "managedDevices", source: { kind: "pinned", context: deviceContext, ids: ["a", "b"] } }]);
  });

  it("a user or guest word directly before sign-ins or devices only modifies them (Fable B6-5 round 2)", () => {
    const run = (question: string) => checksRequests({ question, generatedAt: REFRESHED_AT, earlierShowedRows: false });
    assert.deepEqual(run("Run checks on user sign-ins"), [{ resource: "signIns", source: { kind: "cache" } }]);
    assert.deepEqual(run("Anything unusual in user sign-ins?"), [{ resource: "signIns", source: { kind: "cache" } }]);
    assert.deepEqual(run("Anything suspicious in guest sign-ins?"), [{ resource: "signIns", source: { kind: "cache" } }]);
    assert.deepEqual(run("Run checks on users' devices"), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    assert.deepEqual(run("Run checks on user devices"), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    // Users as the head of the subject, with the devices in a clause after it.
    assert.deepEqual(afterDevices("Run checks on users assigned to these devices"), []);
  });

  it("\"run checks on these users\" after a sign-in list runs on the pinned sign-ins", () => {
    const context = { version: 2 as const, tenantId: tenant.id, question: "Which sign-ins failed?", resource: "signIns" as const, filters: [], label: "sign-ins", total: 2, ids: ["s1", "s2"], computedAt: REFRESHED_AT };
    assert.deepEqual(checksRequests({ question: "Run checks on these users", generatedAt: REFRESHED_AT, context, previousQuestion: context.question, earlierShowedRows: true }), [{ resource: "signIns", source: { kind: "pinned", context, ids: ["s1", "s2"] } }]);
    // A later clause naming devices does not change the subject "these users" points at (Astra B6-5 round 4).
    assert.deepEqual(checksRequests({ question: "Run checks on these users assigned to devices", generatedAt: REFRESHED_AT, context, previousQuestion: context.question, earlierShowedRows: true }), [{ resource: "signIns", source: { kind: "pinned", context, ids: ["s1", "s2"] } }]);
    // With no earlier result that has checks, "these" has nothing to point at.
    assert.deepEqual(checksRequests({ question: "Run checks on these users", generatedAt: REFRESHED_AT, earlierShowedRows: false }), []);
  });

  it("answers a request with no resource that has checks in code, running nothing", async () => {
    await withApp({ seed: seedDevices }, async ({ cache }) => {
      const answer = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: {}, requests: [] });
      assert.equal(answer.content, CHECKS_UNSUPPORTED_RESOURCE);
      assert.deepEqual([answer.tables, answer.trace, answer.results], [[], [], []]);
    });
  });

  it("needs a resource that has checks, named or from the current result", () => {
    assert.equal(checksRequests({ question: "What stands out?", generatedAt: REFRESHED_AT, earlierShowedRows: false }), undefined);
    assert.deepEqual(checksRequests({ question: "Run checks on devices", generatedAt: REFRESHED_AT, earlierShowedRows: false }), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    assert.deepEqual(checksRequests({ question: "Can you run checks on the failed logins?", generatedAt: REFRESHED_AT, earlierShowedRows: false }), [{ resource: "signIns", source: { kind: "cache" } }]);
    assert.deepEqual(checksRequests({ question: "Is there anything unusual in the sign-ins of these users?", generatedAt: REFRESHED_AT, earlierShowedRows: false }), [{ resource: "signIns", source: { kind: "cache" } }]);
    // A request asked as a question (Opus nit), and devices named after the subject.
    assert.deepEqual(checksRequests({ question: "Can we run checks on these devices?", generatedAt: REFRESHED_AT, earlierShowedRows: false }), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    assert.deepEqual(checksRequests({ question: "Run checks on the devices pending updates", generatedAt: REFRESHED_AT, earlierShowedRows: false }), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    const context = { version: 2 as const, tenantId: tenant.id, question: "Which devices are not compliant?", resource: "managedDevices" as const, filters: [], label: "devices", total: 2, ids: ["a", "b"], computedAt: REFRESHED_AT };
    assert.deepEqual(checksRequests({ question: "What stands out?", generatedAt: REFRESHED_AT, context, previousQuestion: context.question, earlierShowedRows: true }), [{ resource: "managedDevices", source: { kind: "cache" } }]);
    assert.deepEqual(checksRequests({ question: "Anything unusual in these?", generatedAt: REFRESHED_AT, context, previousQuestion: context.question, earlierShowedRows: true }), [{ resource: "managedDevices", source: { kind: "pinned", context, ids: ["a", "b"] } }]);
  });
});

describe("Checks parity: Chat and the run-checks step give the same findings on the same rows", () => {
  it("sign-in fixture", async () => {
    await withApp({ seed: seedSignIns() }, async ({ cache }) => {
      const chat = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: { grantedScopes: tenant.grantedScopes, entraTier: "p1" }, requests: [{ resource: "signIns", source: { kind: "cache" } }] });
      const agent = await runtimeChecks({ path: "/auditLogs/signIns", scopes: ["AuditLog.Read.All"], services: ["entra"], tier: "p1", checks: SIGN_IN_CHECKS, rows: signInRows() });
      assert.deepEqual(verdicts(chat.results), verdicts(agent));
      assert.deepEqual(chat.results.map((result) => result.state), ["findings", "findings"]);
    });
  });

  it("device fixture (the Chat side of compliance overview's parity)", async () => {
    await withApp({ seed: seedDevices }, async ({ cache }) => {
      const chat = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: {}, requests: [{ resource: "managedDevices", source: { kind: "cache" } }] });
      const agent = await runtimeChecks({ path: "/deviceManagement/managedDevices", scopes: ["DeviceManagementManagedDevices.Read.All"], services: ["intune"], tier: "free", checks: ["devices.noncompliant-by-os-version"], rows: deviceFixture() });
      assert.deepEqual(verdicts(chat.results), verdicts(agent));
      const result = chat.results[0]!;
      assert.equal(result.state, "findings");
      assert.deepEqual(result.state === "findings" ? result.findings.map((finding) => finding.title) : [], [
        "14 non-compliant devices on Windows 10.0.19045 (threshold: 1)",
        "3 non-compliant devices on iOS 17.5.1 (threshold: 1)",
        "3 non-compliant devices on macOS 14.6 (threshold: 1)",
        "1 non-compliant device on Windows 10.0.22631 (threshold: 1)",
      ]);
    });
  });
});

/**
 * B7: the same fixture through the package (runChecks), the runtime's
 * run-checks step and Chat's cache answer (store projection in SQL). Chat and
 * the package get the same coverage input, so their results are equal in
 * full; the runtime reads one complete, uncapped read whose window is its
 * rows' own times, so it is compared on states, findings, rows set apart and
 * counts.
 */
describe("Checks parity (B7): package, run-checks step and Chat on the same fixtures", () => {
  const signIns: [string, () => AggregateRow[]][] = [
    ["normal", normalSignIns],
    ["shared IP", sharedIpSignIns],
    ["missing keys", missingKeySignIns],
    ["no ipAddress field", () => normalSignIns().map(({ ipAddress: _ip, ...rest }) => rest)],
    ["more than 10,000 rows", largeSignIns],
    ["bucket edges and time zones", bucketEdgeSignIns],
  ];
  const access = { grantedScopes: tenant.grantedScopes, entraTier: "p1" as const };
  const chatOn = async (cache: IntelligenceSqliteStore) =>
    answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access, requests: [{ resource: "signIns", source: { kind: "cache" } }], timestampLocale: { locale: "en-GB", timeZone: "Asia/Kathmandu" } });
  const packageOn = (rows: AggregateRow[], chat: readonly CheckResult[], capped = false) =>
    runChecks(SIGN_IN_CHECKS, { rows, coverage: { organization: tenant.id, revision: chat[0]!.coverage.revision, window: chat[0]!.coverage.askedWindow!, capped }, access });
  const counts = (results: readonly CheckResult[]) => results.map((result) => [result.coverage.rows, result.coverage.rowsRead]);

  for (const [label, fixture] of signIns) {
    it(`sign-ins: ${label}`, async () => {
      const rows = fixture();
      await withApp({ seed: seedSignIns(rows as Array<Record<string, unknown>>) }, async ({ cache }) => {
        const chat = await chatOn(cache);
        const agent = await runtimeChecks({ path: "/auditLogs/signIns", scopes: ["AuditLog.Read.All"], services: ["entra"], tier: "p1", checks: SIGN_IN_CHECKS, rows });
        assert.deepEqual(chat.results, packageOn(rows, chat.results));
        assert.deepEqual(verdicts(chat.results), verdicts(agent));
        assert.deepEqual(counts(chat.results), counts(agent));
        assert.deepEqual(counts(agent), agent.map(() => [rows.length, rows.length]));
      });
    });
  }

  it("states and counts per fixture are the decided ones", () => {
    const expected: Record<string, unknown> = {
      normal: [["findings", 1, []], ["none", 0, []]],
      "shared IP": [["none", 0, []], ["findings", 1, []]],
      "missing keys": [["findings", 1, [{ field: "userPrincipalName", rows: 12 }]], ["none", 0, [{ field: "ipAddress", rows: 3 }, { field: "userPrincipalName", rows: 12 }]]],
      "no ipAddress field": [["findings", 1, []], ["not-evaluated", 0, []]],
      "more than 10,000 rows": [["findings", 1, [{ field: "userPrincipalName", rows: 5 }]], ["findings", 1, [{ field: "ipAddress", rows: 4 }, { field: "userPrincipalName", rows: 5 }]]],
      "bucket edges and time zones": [["findings", 1, []], ["none", 0, []]],
    };
    for (const [label, fixture] of signIns) {
      const results = runChecks(SIGN_IN_CHECKS, { rows: fixture(), coverage: { organization: tenant.id, revision: "r", capped: false }, access: {} });
      assert.deepEqual(verdicts(results).map((entry) => [entry.state, entry.findings.length, entry.setApart]), expected[label], label);
    }
    assert.equal(largeSignIns().length, LARGE_ROWS);
  });

  it("shared-IP false positive: factual title and the error-code split, in every consumer, no attack wording", async () => {
    const rows = sharedIpSignIns();
    await withApp({ seed: seedSignIns(rows as Array<Record<string, unknown>>) }, async ({ cache }) => {
      const chat = await chatOn(cache);
      const agent = await runtimeChecks({ path: "/auditLogs/signIns", scopes: ["AuditLog.Read.All"], services: ["entra"], tier: "p1", checks: SIGN_IN_CHECKS, rows });
      const title = "Failed sign-ins for 9 users from one IP in 15 minutes (threshold: 8)";
      for (const results of [chat.results, agent, packageOn(rows, chat.results)]) {
        const perIp = results[1]!;
        assert.equal(perIp.state, "findings");
        if (perIp.state !== "findings") continue;
        assert.deepEqual(perIp.findings.map((finding) => finding.title), [title]);
        assert.deepEqual(perIp.findings[0]!.evidence.split, { field: "status.errorCode", values: [{ value: 50074, rows: 9 }, { value: 50076, rows: 4 }] });
      }
      assert.match(chat.content, new RegExp(`: 1 finding\\. ${title.replace(/[()]/g, "\\$&")}\\.`));
      assert.match(JSON.stringify(chat.tables.find((table) => table.id === "checks-signins.failing-users-per-ip-15m")!.rows[0]), /9 users from one IP.*error code 50074 \(9\), 50076 \(4\)/);
      assert.doesNotMatch(`${chat.content}\n${JSON.stringify(chat.tables)}`, /spray|attack|suspicious/i);
    });
  });

  it("cap-truncated window: Chat equals the package on the capped read and says none for the covered window only", async () => {
    const rows = cappedSignIns();
    await withApp({ seed: seedSignIns(rows as Array<Record<string, unknown>>, { pageLimitReached: true, refreshedAt: CAPPED_ASKED_WINDOW.to }) }, async ({ cache }) => {
      const chat = await chatOn(cache);
      assert.deepEqual(chat.results[0]!.coverage.askedWindow, CAPPED_ASKED_WINDOW);
      assert.deepEqual(chat.results, packageOn(rows, chat.results, true));
      for (const result of chat.results) {
        assert.equal(result.state, "none");
        assert.deepEqual(result.coverage.window, { from: "2026-11-24T01:30:00.000Z", to: CAPPED_ASKED_WINDOW.to });
        assert.deepEqual([result.coverage.rows, result.coverage.rowsRead, result.coverage.capped], [9_990, 10_000, true]);
        assert.match(result.state === "none" ? result.message : "", /^None in the covered window \(2026-11-24T01:30:00\.000Z to 2026-12-01T00:00:00\.000Z\)\. The read was capped at 10000 rows/);
      }
      assert.match(chat.content, /per user in 15 minutes \(threshold: 10\): none in the covered window\./);
      assert.match(chat.content, /Covered window: 24 Nov 2026, 07:15 to 1 Dec 2026, 05:45, 9,990 sign-ins checked, interactive sign-ins only\. The read stopped at 10,000 rows, so the asked window \(24 Nov 2026, 05:45 to 1 Dec 2026, 05:45\) is covered only from 24 Nov 2026, 07:15; nothing before that was checked\./);
      // A run-checks read is never capped (it pages fully or fails), so the runtime checks all 10,000 rows: same states, findings and rows set apart.
      const agent = await runtimeChecks({ path: "/auditLogs/signIns", scopes: ["AuditLog.Read.All"], services: ["entra"], tier: "p1", checks: SIGN_IN_CHECKS, rows });
      assert.deepEqual(verdicts(chat.results), verdicts(agent));
      assert.deepEqual(agent.map((result) => [result.coverage.rows, result.coverage.capped]), [[10_000, false], [10_000, false]]);
    });
  });

  it("bucket edges: UTC buckets in the results, shown in the device time zone in Chat", async () => {
    await withApp({ seed: seedSignIns(bucketEdgeSignIns() as Array<Record<string, unknown>>) }, async ({ cache }) => {
      const chat = await chatOn(cache);
      const finding = chat.results[0]!.state === "findings" ? chat.results[0]!.findings[0]! : undefined;
      assert.deepEqual(finding?.bucket, { from: "2026-12-01T10:15:00.000Z", to: "2026-12-01T10:30:00.000Z" });
      assert.equal(chat.tables.find((table) => table.id === "checks-signins.failures-per-user-15m")!.rows[0]![2], "1 Dec 2026, 16:00 to 1 Dec 2026, 16:15");
    });
  });

  it("devices: same findings and rows set apart in all three", async () => {
    await withApp({ seed: seedDevices }, async ({ cache }) => {
      const chat = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: {}, requests: [{ resource: "managedDevices", source: { kind: "cache" } }] });
      const agent = await runtimeChecks({ path: "/deviceManagement/managedDevices", scopes: ["DeviceManagementManagedDevices.Read.All"], services: ["intune"], tier: "free", checks: ["devices.noncompliant-by-os-version"], rows: deviceFixture() });
      const direct = runChecks(["devices.noncompliant-by-os-version"], { rows: deviceFixture(), coverage: { organization: tenant.id, revision: chat.results[0]!.coverage.revision, capped: false }, access: {} });
      assert.deepEqual(chat.results, direct);
      assert.deepEqual(verdicts(chat.results), verdicts(agent));
      assert.deepEqual(counts(chat.results), counts(agent));
      assert.deepEqual(verdicts(direct)[0]!.setApart, [{ field: "osVersion", rows: 2 }]);
    });
  });
});

describe("Checks in Chat", () => {
  const hosted = { id: "anthropic" as const, model: "claude-sonnet-5-5", local: false };
  const consent = { hostedProviderConsent: { tenantId: tenant.id, providerId: "anthropic" as const, model: hosted.model, acknowledgedAt: new Date().toISOString() } };

  it("runs the device checks from a fresh conversation before tool selection", async () => {
    await withApp({ seed: seedDevices }, async ({ store, prompts }) => {
      const input = { content: "Run the device checks", refreshIfStale: false };
      const sent = await store.sendIntuneChatMessage(input);
      const streamed = await store.streamIntuneChatMessage(input, () => {});
      assert.equal(prompts.length, 0);
      for (const { assistantMessage } of [sent, streamed]) {
        assert.ok(assistantMessage.steps?.some((step) => step.title === "Running checks"));
        assert.match(assistantMessage.content, /non-compliant devices/i);
      }
    });
  });

  it("is written by code with no model call, the same for a local and a mocked hosted provider, on both send paths", async () => {
    const answers: string[] = [];
    for (const provider of [undefined, hosted]) {
      await withApp({ ...(provider ? { provider } : {}), seed: seedSignIns() }, async ({ store, prompts }) => {
        const extra = provider ? consent : {};
        const sent = (await store.sendIntuneChatMessage({ content: "What stands out in the sign-ins?", refreshIfStale: false, ...extra })).assistantMessage;
        const streamed = (await store.streamIntuneChatMessage({ content: "Anything suspicious in the sign-ins?", refreshIfStale: false, ...extra }, () => {})).assistantMessage;
        assert.equal(prompts.length, 0, "no model request");
        for (const message of [sent, streamed]) {
          assert.equal(message.status, "completed", message.content);
          assert.equal(message.model, undefined);
          assert.deepEqual(message.dataTables?.map((table) => table.title), [
            "Failed sign-ins per user in 15 minutes · 1 finding",
            "Failed sign-ins for distinct users from one IP in 15 minutes · 1 finding",
            "Evidence · 33 sign-ins",
          ]);
          assert.ok(message.steps?.some((step) => step.title === "Running checks"));
        }
        assert.equal(sent.content, streamed.content);
        answers.push(sent.content);
      });
    }
    assert.equal(answers[0], answers[1]);
    const text = answers[0]!;
    assert.match(text, /^Checks ran on 130 sign-ins in the cache\./);
    assert.match(text, /Failed sign-ins per user in 15 minutes \(threshold: 10\): 1 finding\. 37 failed sign-ins for one user in 15 minutes \(threshold: 10\)\./);
    assert.match(text, /Failed sign-ins for distinct users from one IP in 15 minutes \(threshold: 8\): 1 finding\. Failed sign-ins for 9 users from one IP/);
    assert.match(text, /Covered window: .+, 130 sign-ins checked, interactive sign-ins only\./);
    assert.doesNotMatch(text, SENTINEL);
    assert.doesNotMatch(text, /spray|attack|suspicious/i);
  });

  it("sends no row value to any model request of the Checks turn or its follow-up (sentinel)", async () => {
    const rows = signInRows().map((row, index) => ({ ...row, userDisplayName: `SENTINEL-B6-${index}`, appDisplayName: `SENTINEL-B6-APP-${index}` }));
    for (const provider of [undefined, hosted]) {
      await withApp({ ...(provider ? { provider } : {}), seed: seedSignIns(rows) }, async ({ store, prompts, script }) => {
        const extra = provider ? consent : {};
        const first = await store.sendIntuneChatMessage({ content: "Run checks on the sign-ins", refreshIfStale: false, ...extra });
        assert.equal(prompts.length, 0);
        assert.match(JSON.stringify(first.assistantMessage.dataTables), /amy@contoso\.com/, "the table holds the rows' keys");
        assert.doesNotMatch(first.assistantMessage.content, SENTINEL);
        // A local model must read tenant data before it answers a tenant question, so its follow-up counts first.
        script([
          ...(provider ? [] : [{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns" } }]),
          { kind: "tenant", sources: [], final: true, answer: "The checks found two groups." },
        ]);
        const second = await store.streamIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id, refreshIfStale: false, ...extra }, () => {});
        assert.equal(second.assistantMessage.status, "completed", second.assistantMessage.content);
        assert.ok(prompts.length > 0, "the follow-up made a model request");
        assert.ok(prompts.some((prompt) => prompt.includes("37 failed sign-ins for one user")), "the follow-up carried the Checks answer");
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      });
    }
  });

  it("'these' after a device list runs the device check on the pinned rows", async () => {
    await withApp({ mode: "auto", seed: seedDevices }, async ({ store, prompts }) => {
      const first = await store.sendIntuneChatMessage({ content: "Which Windows devices are not compliant?", refreshIfStale: false });
      assert.equal(first.assistantMessage.status, "completed", first.assistantMessage.content);
      const second = (await store.sendIntuneChatMessage({ content: "Anything unusual in these?", conversationId: first.conversation.id, refreshIfStale: false })).assistantMessage;
      assert.equal(prompts.length, 0);
      assert.match(second.content, /^Checks ran on the 16 devices of the earlier list that are still cached\./);
      const table = second.dataTables?.find((entry) => entry.filters.startsWith("Checks: "));
      assert.deepEqual(table?.rows.map((row) => row[0]), [
        "14 non-compliant devices on Windows 10.0.19045 (threshold: 1)",
        "1 non-compliant device on Windows 10.0.22631 (threshold: 1)",
      ]);
    });
  });

  it("'run checks on users' after a device list runs no device check and asks no model (B6-5)", async () => {
    await withApp({ mode: "auto", seed: seedDevices }, async ({ store, prompts }) => {
      const first = await store.sendIntuneChatMessage({ content: "Which Windows devices are not compliant?", refreshIfStale: false });
      assert.equal(first.assistantMessage.status, "completed", first.assistantMessage.content);
      const second = (await store.sendIntuneChatMessage({ content: "Run checks on users", conversationId: first.conversation.id, refreshIfStale: false })).assistantMessage;
      assert.equal(prompts.length, 0);
      assert.equal(second.status, "completed");
      assert.equal(second.content, CHECKS_UNSUPPORTED_RESOURCE);
      assert.equal(second.dataTables?.some((entry) => entry.filters.startsWith("Checks: ")) ?? false, false);
    });
  });

  /** A conversation whose last answer showed a live list: its pinned ids, its collection and its stored context (A7 live part). */
  function seedLiveAnswer(cache: IntelligenceSqliteStore, id: string, options: { ids?: string[]; rows?: Array<Record<string, unknown>>; record?: Partial<ChatAnswerCollectionRecord>; collect?: boolean } = {}) {
    const at = "2026-12-06T09:00:00.000Z";
    const rows = options.rows ?? signInRows();
    cache.createConversation({ id, title: "Live", tenantId: tenant.id, now: at });
    cache.insertMessage({ id: `${id}-q`, conversationId: id, role: "user", content: "Which sign-ins failed in the last 30 days?", status: "completed", createdAt: at });
    cache.insertMessage({
      id: `${id}-a`, conversationId: id, role: "assistant", content: "Collected.", status: "completed", createdAt: at,
      dataTables: [{ resource: "signIns", filters: "Interactive sign-ins", totalCount: 1, columns: ["id"], rows: [["x"]], refreshedAt: at, liveCoverage: "Collected 30 days." }],
      cacheRows: { shown: true, withheld: ["signIns"], resources: ["signIns"] },
    } as IntuneChatMessage);
    const asked = { start: "2026-11-06T09:00:00.000Z", end: at };
    if (options.collect !== false) {
      cache.appendChatAnswerRows({
        conversationId: id, messageId: `${id}-a`, tenantId: tenant.id, resource: "signIns", rows, collectedAt: at,
        record: { askedInterval: asked, coveredInterval: asked, knownRetentionDays: 30, stopReason: null, interactiveOnly: true, ...options.record },
      });
    }
    const ids = options.ids ?? rows.map((row) => String(row.id));
    cache.setChatResultContext(id, {
      version: 2, tenantId: tenant.id, question: "Which sign-ins failed in the last 30 days?", resource: "signIns", filters: [], label: "sign-ins",
      total: ids.length, ids, revision: {}, live: { conversationId: id, messageId: `${id}-a`, collectedAt: at, coverage: "The earlier list, collected live for that answer.", exact: options.record?.stopReason === undefined || options.record.stopReason === null }, computedAt: at,
    }, at);
  }

  it("'these' after a filtered live list runs on the rows it showed, not the whole collection (Astra B6-1)", async () => {
    await withApp({}, async ({ store, cache, prompts }) => {
      // The list showed amy's 37 failures only; the collection also holds the shared-IP burst.
      const amy = signInRows().filter((row) => row.userPrincipalName === "amy@contoso.com").map((row) => String(row.id));
      seedLiveAnswer(cache, "chat_live", { ids: amy });
      const live = (await store.sendIntuneChatMessage({ content: "Run checks on these", conversationId: "chat_live", refreshIfStale: false })).assistantMessage;
      assert.equal(prompts.length, 0);
      assert.match(live.content, /^Checks ran on the 37 sign-ins of the earlier list, collected for that answer\./);
      assert.match(live.content, /per user in 15 minutes \(threshold: 10\): 1 finding\. 37 failed sign-ins/);
      assert.match(live.content, /from one IP in 15 minutes \(threshold: 8\): none in the covered window\./);
      assert.ok(live.dataTables?.every((table) => table.liveCoverage));
      assert.match(live.content, /Open the collected results below/);
    });
  });

  it("a stopped live collection is checked over its exact covered interval and says how it stopped, also with no finding (Astra B6-2)", async () => {
    await withApp({}, async ({ store, cache }) => {
      // Successful sign-ins only, from the last 10 of the 30 asked days: the admin stopped the collection there.
      const rows = Array.from({ length: 20 }, (_, i) => ({ id: `ok-${i}`, userPrincipalName: `user${i}@contoso.com`, ipAddress: "203.0.113.30", createdDateTime: new Date(Date.parse("2026-12-06T08:00:00.000Z") - i * 3_600_000).toISOString(), status: { errorCode: 0 } }));
      seedLiveAnswer(cache, "chat_stopped", { rows, record: { coveredInterval: { start: "2026-11-26T09:00:00.000Z", end: "2026-12-06T09:00:00.000Z" }, stopReason: "stopped" } });
      const message = (await store.sendIntuneChatMessage({ content: "What stands out in these?", conversationId: "chat_stopped", refreshIfStale: false })).assistantMessage;
      assert.match(message.content, /per user in 15 minutes \(threshold: 10\): none in the covered window\./);
      assert.match(message.content, /Covered window: .+ to .+, 20 sign-ins checked, interactive sign-ins only\./);
      assert.match(message.content, /Interactive sign-ins collected live from 26 Nov to 6 Dec\. Collection was stopped; earlier entries were not collected\./);
      assert.doesNotMatch(message.content, /read stopped at|covered only from/);
      assert.equal(message.dataTables, undefined);
    });
  });

  it("a complete collection whose covered start is milliseconds after the asked start has no stop line and checks every row (Fable B6R2-1)", async () => {
    await withApp({}, async ({ store, cache }) => {
      seedLiveAnswer(cache, "chat_complete", { record: { coveredInterval: { start: "2026-11-06T09:00:00.004Z", end: "2026-12-06T09:00:00.000Z" }, stopReason: null } });
      const message = (await store.sendIntuneChatMessage({ content: "Run checks on these", conversationId: "chat_complete", refreshIfStale: false })).assistantMessage;
      assert.match(message.content, /, 130 sign-ins checked, interactive sign-ins only\./);
      assert.doesNotMatch(message.content, /Collection|not collected|read stopped|covered only/);
    });
  });

  it("a burst 5 days old inside a stopped collection's 10 covered days is found (Fable B6R2-2)", async () => {
    await withApp({}, async ({ store, cache }) => {
      const burst = Array.from({ length: 12 }, (_, i) => ({ id: `burst-${String(i).padStart(2, "0")}`, userPrincipalName: "dan@contoso.com", ipAddress: "203.0.113.50", createdDateTime: new Date(Date.parse("2026-12-01T09:00:00.000Z") + i * 30_000).toISOString(), status: { errorCode: 50126 } }));
      seedLiveAnswer(cache, "chat_burst", { rows: burst, record: { coveredInterval: { start: "2026-11-26T09:00:00.000Z", end: "2026-12-06T09:00:00.000Z" }, stopReason: "stopped" } });
      const message = (await store.sendIntuneChatMessage({ content: "Anything unusual in these?", conversationId: "chat_burst", refreshIfStale: false })).assistantMessage;
      assert.match(message.content, /per user in 15 minutes \(threshold: 10\): 1 finding\. 12 failed sign-ins for one user in 15 minutes/);
      assert.match(message.content, /Collection was stopped; earlier entries were not collected\./);
    });
  });

  it("an expired live result is not evaluated, and says how to get it back", async () => {
    await withApp({}, async ({ store, cache, prompts }) => {
      seedLiveAnswer(cache, "chat_gone", { collect: false });
      const expired = (await store.sendIntuneChatMessage({ content: "What stands out in these?", conversationId: "chat_gone", refreshIfStale: false })).assistantMessage;
      assert.equal(expired.dataTables, undefined);
      assert.doesNotMatch(expired.content, /Checks ran on/);
      assert.match(expired.content, /^- Failed sign-ins per user in 15 minutes \(threshold: 10\): not evaluated\. The sign-ins collected for the earlier answer are kept for 24 hours and have expired\. Ask the earlier question again/);
      assert.equal(prompts.length, 0);
    });
  });

  it("pinned rows on a capped cache are checked over their own times: a burst at the oldest bucket is found (Fable R2)", async () => {
    // The cache stopped at its cap; the 12 oldest rows it holds are one user's burst.
    const burst = Array.from({ length: 12 }, (_, i) => ({ id: `burst-${String(i).padStart(2, "0")}`, userPrincipalName: "dan@contoso.com", ipAddress: "203.0.113.50", createdDateTime: new Date(Date.parse("2026-11-25T00:00:00.000Z") + i * 30_000).toISOString(), status: { errorCode: 50126 } }));
    const newer = Array.from({ length: 30 }, (_, i) => ({ id: `new-${i}`, userPrincipalName: `user${i}@contoso.com`, ipAddress: "203.0.113.60", createdDateTime: new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 60_000).toISOString(), status: { errorCode: 0 } }));
    await withApp({ seed: seedSignIns([...burst, ...newer], { pageLimitReached: true }) }, async ({ cache }) => {
      const ids = burst.map((row) => row.id);
      const context = { version: 2 as const, tenantId: tenant.id, question: "Which sign-ins failed?", resource: "signIns" as const, filters: [], label: "sign-ins", total: 12, ids, computedAt: REFRESHED_AT };
      const pinned = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: {}, requests: [{ resource: "signIns", source: { kind: "pinned", context, ids } }] });
      assert.equal(pinned.results[0]!.state, "findings");
      assert.match(pinned.content, /12 failed sign-ins for one user in 15 minutes/);
      // The same rows as the capped cache window lose that oldest bucket, and say so.
      const window = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: {}, requests: [{ resource: "signIns", source: { kind: "cache" } }] });
      assert.equal(window.results[0]!.state, "none");
      assert.match(window.content, /is covered only from/);
    });
  });

  it("links each finding to its rows in the evidence table", async () => {
    await withApp({ seed: seedSignIns() }, async ({ cache }) => {
      const answer = await answerWithChecks({ store: cache, tenantId: tenant.id, conversationId: "none", access: {}, requests: [{ resource: "signIns", source: { kind: "cache" } }] });
      const evidence = answer.tables.find((table) => table.id === "checks-evidence-signIns")!;
      const idColumn = evidence.columns.indexOf("id");
      const evidenceIds = new Set(evidence.rows.map((row) => row[idColumn]));
      const checks = answer.tables.filter((table) => table.rowLinks);
      assert.equal(checks.length, 2);
      for (const table of checks) {
        for (const link of table.rowLinks!) {
          assert.equal(link?.table, "checks-evidence-signIns");
          assert.ok(link!.ids.length > 0 && link!.ids.every((id) => evidenceIds.has(id)), JSON.stringify(link));
        }
      }
      assert.deepEqual(checks[0]!.rowLinks![0]!.ids.slice(0, 2), ["amy-00", "amy-01"]);
      assert.doesNotMatch(answer.content, SENTINEL);
    });
  });

  it("says why a capped device cache was not checked, in Chat's words, with the last refresh error", async () => {
    const seed = (cache: IntelligenceSqliteStore) => {
      cache.replaceGraphResources({ tenantId: tenant.id, resource: "managedDevices", label: "Intune managed devices", scopeSet: scopesOf("managedDevices"), refreshedAt: REFRESHED_AT, rows: deviceFixture(), pageLimitReached: true });
      cache.recordGraphResourceError({ tenantId: tenant.id, resource: "managedDevices", label: "Intune managed devices", scopeSet: scopesOf("managedDevices"), error: "Microsoft Graph returned 503.", now: "2026-12-03T00:00:00.000Z" });
    };
    await withApp({ seed }, async ({ store }) => {
      const message = (await store.sendIntuneChatMessage({ content: "Run checks on the devices", refreshIfStale: false })).assistantMessage;
      assert.doesNotMatch(message.content, /Checks ran on/);
      assert.doesNotMatch(message.content, /managedDevices|Cache page/);
      assert.match(message.content, /not evaluated\. The cache holds 44 of the organization's devices .*not all of them, so counts per group would be too low\. Refresh Intune managed devices in Settings, Data until it holds every device, then ask again\./);
      assert.match(message.content, /The last refresh of Intune managed devices failed: .*Microsoft Graph returned 503\. The checks ran on the rows cached /);
      assert.equal(message.dataTables, undefined);
    });
  });

  it("refreshes a stale cache before the checks, and says a device was added since the pinned list", async () => {
    const extra = { id: "w19-new", deviceName: "PC-new", operatingSystem: "Windows", osVersion: "10.0.19045", complianceState: "noncompliant" };
    let devices: unknown[] = deviceFixture();
    await withApp({ mode: "auto", seed: seedDevices, graphRows: () => ({ "/deviceManagement/managedDevices": devices }) }, async ({ store, prompts }) => {
      const first = await store.sendIntuneChatMessage({ content: "Which Windows devices are not compliant?", refreshIfStale: false });
      devices = [...deviceFixture(), extra];
      const second = (await store.sendIntuneChatMessage({ content: "Anything unusual in these?", conversationId: first.conversation.id })).assistantMessage;
      assert.equal(prompts.length, 0);
      assert.ok(second.steps?.some((step) => /Refresh/i.test(step.title)), JSON.stringify(second.steps?.map((step) => step.title)));
      assert.match(second.content, /^Checks ran on the 16 devices of the earlier list that are still cached\.\n1 device was added since that list; it is not included\./);
    });
  });

  it("states a table the answer's table limit left out", async () => {
    await withApp({ seed: (cache) => { seedSignIns()(cache); seedDevices(cache); } }, async ({ store }) => {
      const message = (await store.sendIntuneChatMessage({ content: "Run checks on the sign-ins and devices", refreshIfStale: false })).assistantMessage;
      assert.equal(message.dataTables?.length, 3);
      assert.match(message.content, /Chat attaches at most 3 tables to one answer, so these were not attached: Non-compliant devices per OS and version · 4 findings; Evidence · 21 devices\./);
    });
  });

  it("gates on the recorded grants and the licence: not evaluated with the part named, and nothing read", async () => {
    const noSignIns: TenantRecord = { ...tenant, grantedScopes: ["graph:DeviceManagementManagedDevices.Read.All"] };
    await withApp({ tenant: noSignIns, seed: seedSignIns() }, async ({ store, prompts }) => {
      const message = (await store.sendIntuneChatMessage({ content: "What stands out in the sign-ins?", refreshIfStale: false })).assistantMessage;
      assert.equal(prompts.length, 0);
      assert.equal(message.dataTables, undefined);
      assert.match(message.content, /not evaluated\. .*\(entra\.signins\).* in Connections, then run the checks again\./);
      assert.doesNotMatch(message.content, /Checks ran on/);
    });
    // A detected Free tier does not block: it is read as unknown, and with rows present the checks run (owner decision).
    await withApp({ tenant: { ...tenant, entraTier: "free" }, seed: seedSignIns() }, async ({ store }) => {
      const message = (await store.sendIntuneChatMessage({ content: "What stands out in the sign-ins?", refreshIfStale: false })).assistantMessage;
      assert.doesNotMatch(message.content, /not evaluated/);
      assert.match(message.content, /^Checks ran on 130 sign-ins in the cache\./);
      assert.ok(message.dataTables?.length);
    });
  });
});
