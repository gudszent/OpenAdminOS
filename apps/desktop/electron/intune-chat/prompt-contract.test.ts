import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_GRAPH_READ_SCOPE_NAMES, type RunLlmApi, type TenantRecord } from "@openadminos/agent-sdk";

import { runAgenticChat } from "./agentic-loop.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";
import type { IntuneChatToolContext } from "./tools.js";

/**
 * What a request tells the model, checked against what that request can do:
 * an example of a call the turn cannot make teaches a small model to make it.
 */
const tenant: TenantRecord = { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home", addedAt: "2026-06-01T10:00:00.000Z" };

async function withStore<T>(run: (store: IntelligenceSqliteStore) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "openadminos-prompt-contract-"));
  const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
  store.replaceGraphResources({
    tenantId: tenant.id, resource: "managedDevices", label: "Intune managed devices", scopeSet: ["DeviceManagementManagedDevices.Read.All"], refreshedAt: "2026-06-01T10:00:00.000Z",
    rows: [{ id: "device-1", deviceName: "WIN-01", operatingSystem: "Windows", complianceState: "compliant", lastSyncDateTime: "2026-06-01T09:00:00.000Z" }],
  });
  try { return await run(store); } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

function tools(store: IntelligenceSqliteStore): IntuneChatToolContext {
  return {
    tenantId: tenant.id, store, grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES),
    graphForScopes: async () => ({ async listManagedDevices() { return []; }, async retireManagedDevice() { throw new Error("no writes"); }, async request() { return { value: [] }; } }),
    refreshResource: async (resource) => ({ resource, label: resource, rows: 1, refreshedAt: "2026-06-01T10:01:00.000Z", ok: true }),
    getDriftTimeline: async () => ({ tenantId: tenant.id, entries: [], hasMore: false, limit: 500 }),
  };
}

/** Runs the loop with scripted replies and returns every request the model received. */
async function requests(store: IntelligenceSqliteStore, replies: string[], extra: Record<string, unknown> = {}): Promise<Array<{ system: string; prompt: string }>> {
  const seen: Array<{ system: string; prompt: string }> = [];
  const llm: RunLlmApi = {
    available: true,
    async complete(options) { seen.push({ system: options.system ?? "", prompt: options.prompt }); return { text: replies[seen.length - 1] ?? replies.at(-1)!, model: "m" }; },
    async *stream() {},
  };
  await runAgenticChat({ question: "How many Windows devices are noncompliant?", tenant, providerId: "ollama", providerIsLocal: true, model: "qwen3.5:4b", llm, tools: tools(store),
    plannedResources: ["managedDevices"], agentSuggestions: [], generatedAt: "2026-06-01T10:00:00.000Z", maxTokens: 900, ...extra } as Parameters<typeof runAgenticChat>[0]);
  return seen;
}

const FINAL = '{"final":true,"answer":"Done."}';
/** An object the model never closed: prose without a brace would be read as the answer. */
const MALFORMED = '{"tool":"find_graph_endpoint","params":{"query":';
describe("host text follows the contract of the turn it is sent in", () => {
  it("repairs a malformed reply with calls this turn can make", async () => {
    await withStore(async (store) => {
      // A documentation question has no cache tool to show.
      const docs = await requests(store, [MALFORMED, FINAL], { questionKind: "docs" });
      assert.match(docs[1]!.prompt, /That was not valid tool JSON/);
      assert.doesNotMatch(docs[1]!.prompt, /query_cache|count_cached|To read cached rows/);
      // A count question on a local model can only count: the example is the call its reply schema offers.
      const count = await requests(store, [MALFORMED, FINAL], { questionKind: "tenant" });
      assert.match(count[1]!.prompt, /To read cached rows:\n```json\n\{"tool":"count_cached","params":\{"resource":"managedDevices"\}\}/);
      // A hosted model has no reply schema and may read rows.
      const hosted = await requests(store, [MALFORMED, FINAL], { questionKind: "tenant", providerIsLocal: false, providerId: "claude-code", question: "Which devices are noncompliant?" });
      assert.match(hosted[1]!.prompt, /\{"tool":"query_cache","params":\{"resource":"managedDevices","limit":25\}\}/);
    });
  });
});
