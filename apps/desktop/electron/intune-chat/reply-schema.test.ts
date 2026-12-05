import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildCacheSchema } from "./cache-schema.js";
import { buildReplySchema } from "./reply-schema.js";

type Schema = Record<string, any>;

describe("reply schema", () => {
  const schema = buildCacheSchema([
    { id: "1", userPrincipalName: "a@contoso.example", riskLevelAggregated: null, status: { errorCode: 0 }, deviceDetail: { isManaged: true } },
  ]);
  const reply = buildReplySchema({ resources: [{ resource: "signIns", schema }], otherResources: ["users"], otherTools: ["graph_get"] }) as Schema;
  const envelope = (tool: string, resource: string) =>
    (reply.anyOf as Schema[]).find(entry => entry.properties.tool?.const === tool && entry.properties.params.properties.resource.const === resource)!;

  it("types cache queries by the cached schema", () => {
    const where = envelope("count_cached", "signIns").properties.params.properties.where;
    // The same typed fields in both orders: llama.cpp's grammar fixes the order of declared properties.
    const [forward, reverse] = where.anyOf as Schema[];
    assert.deepEqual(Object.keys(forward!.properties).sort(), ["deviceDetail.isManaged", "id", "status.errorCode", "userPrincipalName"]);
    assert.deepEqual(Object.keys(reverse!.properties), Object.keys(forward!.properties).reverse());
    assert.equal(forward!.additionalProperties, false);
    assert.deepEqual(forward!.properties["status.errorCode"].anyOf[0], { type: "number" });
    assert.deepEqual(forward!.properties["deviceDetail.isManaged"].anyOf[0], { type: "boolean" });
    // Values are typed, never limited to the observed ones.
    assert.equal((forward!.properties["status.errorCode"].anyOf[0] as Schema).enum, undefined);
    assert.deepEqual(envelope("count_cached", "signIns").properties.params.properties.groupBy.items.enum.sort(), ["deviceDetail.isManaged", "id", "status.errorCode", "userPrincipalName"]);
  });

  it("never offers a timestamp for groupBy", () => {
    const dated = buildReplySchema({ resources: [{ resource: "users", schema: buildCacheSchema([{ id: "1", userType: "Guest", createdDateTime: "2026-01-01T00:00:00Z" }]) }], otherResources: [], otherTools: [] }) as Schema;
    const count = (dated.anyOf as Schema[]).find(entry => entry.properties.tool?.const === "count_cached")!;
    assert.ok(!count.properties.params.properties.groupBy.items.enum.includes("createdDateTime"));
    assert.ok(count.properties.params.properties.groupBy.items.enum.includes("userType"));
  });

  it("leaves a resource cached with no rows untyped, never with an empty enum", () => {
    const empty = buildReplySchema({ resources: [{ resource: "securityIncidents", schema: buildCacheSchema([]) }], otherResources: [], otherTools: [] }) as Schema;
    const count = (empty.anyOf as Schema[]).find(entry => entry.properties.tool?.const === "count_cached")!;
    assert.deepEqual(count.properties.params.properties.where, { type: "object" });
    assert.deepEqual(count.properties.params.properties.groupBy.items, { type: "string" });
  });

  it("keeps uncached resources, other tools and the final answer reachable", () => {
    assert.deepEqual(envelope("query_cache", "users").properties.params.properties.where, { type: "object" });
    assert.ok((reply.anyOf as Schema[]).some(entry => entry.properties.tool?.enum?.includes("graph_get")));
    assert.ok((reply.anyOf as Schema[]).some(entry => entry.properties.final?.const === true && entry.required.includes("answer")));
  });

  it("offers only count_cached for a count question and requires the filters its terms name", () => {
    const shaped = buildReplySchema({ resources: [{ resource: "signIns", schema }], otherResources: ["users"], otherTools: [], countOnly: true, requiredFilters: { signIns: ["status.errorCode", "notCached"], users: ["userType"] } }) as Schema;
    const tools = (shaped.anyOf as Schema[]).flatMap(entry => entry.properties.tool?.const ?? []);
    assert.deepEqual([...new Set(tools)], ["count_cached"]);
    const params = (shaped.anyOf as Schema[]).find(entry => entry.properties.params?.properties.resource.const === "signIns")!.properties.params;
    assert.deepEqual(params.required, ["resource", "where"]);
    // Both field orders require it; a field the cache does not hold is never required.
    for (const order of params.properties.where.anyOf as Schema[]) assert.deepEqual(order.required, ["status.errorCode"]);
    // An untyped resource has no fields to require, and nothing is required without the option.
    assert.deepEqual((shaped.anyOf as Schema[]).find(entry => entry.properties.params?.properties.resource.const === "users")!.properties.params.required, ["resource"]);
    assert.deepEqual(envelope("count_cached", "signIns").properties.params.required, ["resource"]);
    assert.equal(envelope("count_cached", "signIns").properties.params.properties.where.anyOf[0].required, undefined);
  });

  it("requires groupBy on count_cached for a question about the largest group or a split", () => {
    const grouped = buildReplySchema({ resources: [{ resource: "signIns", schema }], otherResources: ["users"], otherTools: [], countOnly: true, requireGroupBy: true }) as Schema;
    for (const entry of (grouped.anyOf as Schema[]).filter(item => item.properties.tool?.const === "count_cached")) assert.ok(entry.properties.params.required.includes("groupBy"));
    assert.equal(envelope("count_cached", "signIns").properties.params.required.includes("groupBy"), false);
  });

  it("closes the values of a Graph enumeration field to its members and anything else the cache holds", () => {
    const alerts = buildCacheSchema([{ id: "1", severity: "low", status: "new", title: "Malware detected" }, { id: "2", severity: "critical", status: "resolved", title: "Phishing" }]);
    const closed = buildReplySchema({ resources: [{ resource: "securityAlerts", schema: alerts }], otherResources: [], otherTools: [] }) as Schema;
    const where = (closed.anyOf as Schema[]).find(entry => entry.properties.tool?.const === "count_cached")!.properties.params.properties.where.anyOf[0] as Schema;
    // Every member, cached or not (an honest zero for "high"), plus a cached value the list does not know.
    assert.deepEqual(where.properties.severity.anyOf[0].enum, ["informational", "low", "medium", "high", "critical"]);
    assert.deepEqual(where.properties.severity.anyOf[2].properties.in.items.enum, ["informational", "low", "medium", "high", "critical"]);
    // Text matching and open fields stay free.
    assert.deepEqual(where.properties.severity.anyOf[2].properties.contains, { type: "string" });
    assert.deepEqual(where.properties.title.anyOf[0], { type: "string" });
  });

  it("offers only the sorted read on a resource whose answer is the top of a sort", () => {
    const scores = buildCacheSchema([{ id: "1", createdDateTime: "2026-12-05T00:00:00Z", currentScore: 400 }]);
    const sorted = buildReplySchema({ resources: [{ resource: "secureScores", schema: scores }, { resource: "signIns", schema }], otherResources: [], otherTools: [], sortedReads: { secureScores: { field: "createdDateTime", direction: "desc", limit: 1 } } }) as Schema;
    const onScores = (sorted.anyOf as Schema[]).filter(entry => entry.properties.params?.properties.resource.const === "secureScores");
    assert.equal(onScores.length, 1);
    assert.equal(onScores[0]!.properties.tool.const, "query_cache");
    assert.deepEqual(onScores[0]!.properties.params.required, ["resource", "sort", "limit"]);
    assert.equal(onScores[0]!.properties.params.properties.where, undefined);
    assert.deepEqual(onScores[0]!.properties.params.properties.sort.properties.field, { const: "createdDateTime" });
    // Other resources keep their queries.
    assert.equal((sorted.anyOf as Schema[]).filter(entry => entry.properties.params?.properties.resource.const === "signIns").length, 2);
  });

  it("requires kind and sources on every envelope only while the question is being classified", () => {
    for (const entry of reply.anyOf as Schema[]) assert.equal(entry.required.includes("kind"), false);
    const classifying = buildReplySchema({ resources: [{ resource: "signIns", schema }], otherResources: ["users"], otherTools: ["graph_get"], requireKind: true }) as Schema;
    for (const entry of classifying.anyOf as Schema[]) {
      assert.ok(entry.required.includes("kind") && entry.required.includes("sources"), JSON.stringify(entry.required));
      // An empty source list stays valid.
      assert.equal(entry.properties.sources.minItems, undefined);
    }
  });
});
