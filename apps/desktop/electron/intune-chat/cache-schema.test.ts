import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { buildCacheSchema, filterableSchemaPaths, formatCacheSchema } from "./cache-schema.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";

// Shapes follow the Graph signIn resource: status is signInStatus, deviceDetail is deviceDetail.
const signIn = (id: string, upn: string, errorCode: number, isManaged: boolean) => ({
  id,
  userPrincipalName: upn,
  userDisplayName: upn.split("@")[0],
  createdDateTime: "2026-12-01T10:00:00Z",
  riskLevelAggregated: null,
  status: { errorCode, failureReason: errorCode ? "Invalid password." : "Other." },
  deviceDetail: { isManaged, operatingSystem: isManaged ? "Windows 10" : "Ios 17" },
  groupTypes: ["Unified"],
});

describe("cache schema", () => {
  it("lists nested paths, types, fill and categorical values, never identities", () => {
    const schema = buildCacheSchema([
      signIn("1", "anna@contoso.example", 0, true),
      signIn("2", "bela@contoso.example", 50126, false),
    ]);
    const byPath = new Map(schema.fields.map(field => [field.path, field]));
    assert.deepEqual(byPath.get("status.errorCode")?.values, [0, 50126]);
    assert.deepEqual(byPath.get("status.errorCode")?.types, ["number"]);
    assert.deepEqual(byPath.get("deviceDetail.isManaged")?.values, [false, true]);
    assert.deepEqual(byPath.get("createdDateTime")?.types, ["datetime"]);
    assert.equal(byPath.get("createdDateTime")?.values, undefined);
    assert.deepEqual(byPath.get("groupTypes")?.values, ["Unified"]);
    assert.equal(byPath.get("riskLevelAggregated")?.filled, 0);
    // Identity fields keep their type but never their values.
    assert.equal(byPath.get("userPrincipalName")?.values, undefined);
    assert.equal(byPath.get("userDisplayName")?.values, undefined);
    assert.equal(byPath.get("id")?.values, undefined);

    assert.ok(filterableSchemaPaths(schema).includes("deviceDetail.isManaged"));
    assert.ok(!filterableSchemaPaths(schema).includes("deviceDetail"));
    assert.ok(!filterableSchemaPaths(schema).includes("riskLevelAggregated"));

    const card = formatCacheSchema("signIns", schema);
    assert.match(card, /  status\.errorCode: number, values 0 \(success\) \| 50126 \(invalid username or password\)/);
    assert.match(card, /  deviceDetail\.operatingSystem: text, values "Ios 17" \| "Windows 10"/);
    assert.match(card, /no value in any row \(do not filter on these\): riskLevelAggregated/);
    assert.doesNotMatch(card, /anna@contoso\.example/);
  });

  it("puts value meanings next to listed values and leaves objects out", () => {
    const card = formatCacheSchema("groups", buildCacheSchema([{ id: "1", securityEnabled: true, groupTypes: ["Unified"] }]));
    assert.match(card, /groupTypes: list, values "Unified" \(Microsoft 365 group\)$/m);
    // Objects are not listed: their fields are, by dotted path.
    const signIns = formatCacheSchema("signIns", buildCacheSchema([signIn("1", "anna@contoso.example", 0, true)]));
    assert.doesNotMatch(signIns, /^  status: /m);
    assert.match(signIns, /^  status\.errorCode: number, values 0 \(success\)\. The sign-in result: 0 succeeded, any other code failed\. Filter on it only when the admin asks about failed or successful sign-ins$/m);
  });

  it("stops listing values past ten distinct ones", () => {
    const schema = buildCacheSchema(Array.from({ length: 12 }, (_, i) => ({ id: String(i), osVersion: `10.0.${i}` })));
    assert.equal(schema.fields.find(field => field.path === "osVersion")?.values, undefined);
  });

  it("is stored with each refresh and cleared with the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-cache-schema-"));
    const store = new IntelligenceSqliteStore(join(dir, "db"));
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "signIns", label: "Sign-in logs", scopeSet: ["AuditLog.Read.All"],
        refreshedAt: "2026-12-01T10:00:00.000Z", rows: [signIn("1", "anna@contoso.example", 0, true)],
      });
      assert.deepEqual(store.graphCacheSchema("tenant-1", "signIns")?.fields.find(field => field.path === "status.errorCode")?.values, [0]);
      store.clearGraphCache("tenant-1");
      assert.equal(store.graphCacheSchema("tenant-1", "signIns"), undefined);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
