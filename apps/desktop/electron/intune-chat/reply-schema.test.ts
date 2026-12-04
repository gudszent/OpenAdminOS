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
