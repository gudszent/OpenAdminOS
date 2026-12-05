import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_GRAPH_READ_SCOPE_NAMES, type GraphCacheResourceKind } from "@openadminos/agent-sdk";

import { buildReplySchema } from "./reply-schema.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";
import { executeIntuneChatTool, QUERY_CACHE_ROW_CAP, type IntuneChatToolContext } from "./tools.js";

type Schema = Record<string, any>;

/**
 * What the local grammar lets a model write in a query_cache call has to be
 * what the handler accepts and does: a name the grammar offers that the
 * handler rejects costs a turn, and a value it silently changes alters the
 * answer.
 */
describe("query_cache grammar and handler agree", () => {
  const RESOURCE: GraphCacheResourceKind = "deviceCompliancePolicies";

  async function withStore(rowCount: number, run: (store: IntelligenceSqliteStore, ctx: IntuneChatToolContext) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-reply-contract-"));
    const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: RESOURCE,
        label: "Compliance policies",
        scopeSet: ["DeviceManagementConfiguration.Read.All"],
        refreshedAt: new Date().toISOString(),
        rows: Array.from({ length: rowCount }, (_, index) => ({
          "@odata.type": index % 2 ? "#microsoft.graph.iosCompliancePolicy" : "#microsoft.graph.windows10CompliancePolicy",
          id: `policy-${index}`,
          displayName: `Policy ${index}`,
          scheduledActions: { gracePeriodHours: index },
        })),
      });
      const ctx = {
        tenantId: "tenant-1",
        store,
        grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES),
        graphForScopes: async () => { throw new Error("no live Graph call expected"); },
        refreshResource: async () => { throw new Error("no refresh expected"); },
        getDriftTimeline: async () => { throw new Error("no drift read expected"); },
      } as unknown as IntuneChatToolContext;
      await run(store, ctx);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  function queryCacheParams(store: IntelligenceSqliteStore): Schema {
    const schema = store.graphCacheSchema("tenant-1", RESOURCE);
    assert.ok(schema, "the resource has a cached schema");
    const reply = buildReplySchema({ resources: [{ resource: RESOURCE, schema }], otherResources: [], otherTools: [] }) as Schema;
    const envelope = (reply.anyOf as Schema[]).find(entry => entry.properties.tool?.const === "query_cache");
    assert.ok(envelope, "the grammar offers query_cache");
    return envelope.properties.params.properties;
  }

  it("offers in select only names the handler projects, including @odata.type", async () => {
    await withStore(4, async (store, ctx) => {
      const offered = queryCacheParams(store).select.items.enum as string[];
      assert.ok(offered.includes("@odata.type"), `select offers the platform field by its real name: ${offered.join(", ")}`);
      assert.ok(!offered.includes("@odata"), "select does not offer a name cut at the dot");
      assert.ok(offered.includes("scheduledActions"), "a nested field is selected through its top-level property");
      for (const field of offered) {
        const execution = await executeIntuneChatTool(ctx, "query_cache", { resource: RESOURCE, select: [field], limit: 1 });
        assert.equal(execution.trace.error, undefined, `select:["${field}"] is accepted`);
      }
      const typed = await executeIntuneChatTool(ctx, "query_cache", { resource: RESOURCE, select: ["@odata.type"], limit: 1 });
      const rows = (typed.result as { rows: Array<{ row: Record<string, unknown> }> }).rows;
      assert.deepEqual(Object.keys(rows[0]!.row), ["@odata.type"]);
    });
  });

  it("allows a limit no larger than the rows the handler returns", async () => {
    await withStore(QUERY_CACHE_ROW_CAP + 10, async (store, ctx) => {
      const limit = queryCacheParams(store).limit as Schema;
      assert.equal(limit.maximum, QUERY_CACHE_ROW_CAP);
      // The largest limit the grammar allows is returned in full.
      const execution = await executeIntuneChatTool(ctx, "query_cache", { resource: RESOURCE, limit: limit.maximum });
      assert.equal(execution.trace.error, undefined);
      assert.equal((execution.result as { returnedRows: number }).returnedRows, limit.maximum);
    });
  });
});
