import { ACTIONS } from "../../../../agents/intune-rbac-auditor/access.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_GRAPH_READ_SCOPE_NAMES,
  GraphAccessDeniedError,
  type GraphCacheResourceKind,
  type RunGraphApi,
} from "@openadminos/agent-sdk";

import { executeIntuneChatTool, type IntuneChatToolContext } from "./tools.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";
import { collectTenantValues, TenantValueIndex } from "./tenant-values.js";

describe("resolve_intune_access", () => {
  it("uses the current tenant role cache and returns a deterministic action result with optional coverage gaps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-rbac-tool-"));
    const store = seededStore(dir, 0);
    try {
      const refreshedAt = new Date().toISOString();
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "intuneRoleDefinitions", label: "Roles",
        scopeSet: ["DeviceManagementRBAC.Read.All"], refreshedAt,
        rows: [{ id: "contoso-role", displayName: "Contoso Help Desk", permissions: [{ allowedResourceActions: [ACTIONS.wipe] }] }],
      });
      const calls: string[] = [];
      const ctx = toolContext(store, {
        graphForScopes: async () => ({
          async listManagedDevices() { return []; },
          async retireManagedDevice() { throw new Error("write should not run"); },
          async request(request) {
            calls.push(request.path);
            if (request.path === "/deviceManagement/managedDevices") return { value: [
              { id: "contoso-server", deviceName: "SRV-SQL01", operatingSystem: "Windows Server", roleScopeTagIds: [] },
            ] };
            if (request.path === "/deviceManagement/roleAssignments") return { value: [
              { id: "contoso-assignment", roleDefinition: null, scopeType: "allDevices", members: ["contoso-group"] },
            ] };
            if (request.path === "/deviceManagement/roleAssignments/contoso-assignment") {
              assert.equal(request.query?.$expand, "roleDefinition");
              return { id: "contoso-assignment", roleDefinition: { id: "contoso-role", displayName: "Contoso Help Desk",
                rolePermissions: [{ resourceActions: [{ allowedResourceActions: [ACTIONS.wipe] }] }] } };
            }
            if (request.path === "/deviceManagement/managedDevices/contoso-server") {
              return { id: "contoso-server", roleScopeTagIds: ["0"] };
            }
            if (request.path === "/groups/contoso-group") return { id: "contoso-group", displayName: "Contoso operators", isAssignableToRole: true };
            if (request.path.endsWith("/transitiveMembers")) return { value: [{ id: "contoso-operator", displayName: "Contoso operator" }] };
            return { value: [] };
          },
        }),
      });
      const outcome = await executeIntuneChatTool(ctx, "resolve_intune_access", { target: "any-server", action: "wipe" });
      assert.equal(outcome.trace.error, undefined);
      const result = outcome.result as {
        paths: { principal: { id: string }; bucket: string }[];
        coverageGaps: { source: string }[];
      };
      assert.equal(result.paths[0]?.principal.id, "contoso-operator");
      assert.equal(result.paths[0]?.bucket, "direct-intune");
      assert(result.coverageGaps.some(gap => gap.source === "PIM eligibility"));
      assert(!calls.includes("/deviceManagement/roleDefinitions"));
      assert(!calls.includes("/roleManagement/directory/roleEligibilitySchedules"));
      const missing = await executeIntuneChatTool({ ...ctx, tenantId: "" }, "resolve_intune_access", { target: "any-server", action: "wipe" });
      assert.match(missing.trace.error ?? "", /active organization/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Intune Chat read-only tools", () => {
  it("lists cache inventory and query_cache enforces row caps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 75);
    try {
      const ctx = toolContext(store);

      const inventory = await executeIntuneChatTool(ctx, "list_cached_resources", {});
      assert.equal(inventory.trace.tool, "list_cached_resources");
      assert.match(inventory.trace.resultSummary, /cache resources listed/);
      assert.equal(inventory.trace.error, undefined);

      const query = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "managedDevices",
        filters: [{ field: "operatingSystem", op: "eq", value: "Windows" }],
        sort: { field: "displayName", direction: "asc" },
        limit: 500,
      });
      const result = query.result as {
        totalCount: number;
        returnedRows: number;
        limit: number;
        rows: unknown[];
      };
      assert.equal(result.totalCount, 75);
      assert.equal(result.returnedRows, 50);
      assert.equal(result.limit, 50);
      assert.equal(result.rows.length, 50);
      const count = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'managedDevices', select: ['id'], limit: 1 });
      const projected = count.result as { totalCount: number; rows: Array<{ row: Record<string, unknown> }> };
      assert.equal(projected.totalCount, 75);
      assert.deepEqual(Object.keys(projected.rows[0]!.row), ['id']);

      assert.match(query.trace.resultSummary, /50 of 75 cached rows returned/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("log resources carry their 7-day window at the front of cache tool results", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-log-"));
    const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "signIns",
        label: "Sign-in logs",
        scopeSet: ["AuditLog.Read.All"],
        refreshedAt: new Date().toISOString(),
        pageLimitReached: true,
        rows: [{ id: "sign-in-1", userPrincipalName: "a@example.invalid", createdDateTime: new Date().toISOString() }],
      });
      const ctx = toolContext(store);
      const query = await executeIntuneChatTool(ctx, "query_cache", { resource: "signIns", limit: 5 });
      const result = query.result as Record<string, unknown>;
      // Observation compaction keeps leading keys, so the window comes first.
      assert.deepEqual(Object.keys(result).slice(0, 2), ["resource", "coverage"]);
      assert.match(String(result.coverage), /^Newest 1 entries from the 7 days/);
      const inventory = await executeIntuneChatTool(ctx, "list_cached_resources", {});
      const entry = (inventory.result as { resources: Array<Record<string, unknown>> }).resources.find((r) => r.resource === "signIns")!;
      assert.match(String(entry.coverage), /7 days/);
      const managed = (inventory.result as { resources: Array<Record<string, unknown>> }).resources.find((r) => r.resource === "managedDevices")!;
      assert.equal(managed.coverage, undefined);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("query_cache can count Intune apps by @odata.type for platform questions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 0);
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "mobileApps",
        label: "Intune apps",
        scopeSet: ["DeviceManagementApps.Read.All"],
        refreshedAt: "2026-06-01T10:00:00.000Z",
        rows: [
          { id: "mac-pkg", displayName: "Mac PKG", "@odata.type": "#microsoft.graph.macOSPkgApp" },
          { id: "mac-dmg", displayName: "Mac DMG", "@odata.type": "#microsoft.graph.macOSDmgApp" },
          { id: "win", displayName: "Win32", "@odata.type": "#microsoft.graph.win32LobApp" },
        ],
      });

      const count = await executeIntuneChatTool(toolContext(store), "query_cache", {
        resource: "mobileApps",
        filters: [{ field: "@odata.type", op: "contains", value: "macOS" }],
        select: ["id", "@odata.type"],
        limit: 1,
      });

      assert.equal(count.trace.error, undefined);
      const result = count.result as {
        totalCount: number;
        rows: Array<{ row: Record<string, unknown> }>;
      };
      assert.equal(result.totalCount, 2);
      assert.match(String(result.rows[0]!.row["@odata.type"]), /macOS/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("query_cache accepts operator objects in where for comparison filters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 0);
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "managedDevices",
        label: "Intune managed devices",
        scopeSet: ["DeviceManagementManagedDevices.Read.All"],
        refreshedAt: "2026-06-01T10:00:00.000Z",
        rows: [
          { id: "stale-1", deviceName: "STALE-1", operatingSystem: "Windows", lastSyncDateTime: "2026-05-10T09:00:00.000Z" },
          { id: "fresh-1", deviceName: "FRESH-1", operatingSystem: "Windows", lastSyncDateTime: "2026-05-30T09:00:00.000Z" },
          { id: "fresh-2", deviceName: "FRESH-2", operatingSystem: "macOS", lastSyncDateTime: "2026-05-31T09:00:00.000Z" },
        ],
      });
      const ctx = toolContext(store);
      // The shape models reach for when a comparison does not fit the
      // scalar where map: an operator object per field.
      const stale = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "managedDevices",
        where: { lastSyncDateTime: { lt: "2026-05-20" } },
        limit: 25,
      });
      assert.equal(stale.trace.error, undefined);
      assert.equal((stale.result as { totalCount: number }).totalCount, 1);

      const wrongOp = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "managedDevices",
        where: { lastSyncDateTime: { approx: "2026-05-20" } },
      });
      assert.match(wrongOp.trace.error ?? "", /Unsupported query_cache operator: approx/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("query_cache reads nested where objects as paths and drops alias projections", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 0);
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "signIns", label: "Sign-in logs",
        scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(),
        rows: [
          { id: "s1", userPrincipalName: "a@example.invalid", createdDateTime: new Date().toISOString(), deviceDetail: { isManaged: true } },
          { id: "s2", userPrincipalName: "b@example.invalid", createdDateTime: new Date().toISOString(), deviceDetail: { isManaged: false } },
        ],
      });
      const ctx = toolContext(store);

      const nested = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "signIns", where: { deviceDetail: { isManaged: true } },
      });
      assert.equal(nested.trace.error, undefined);
      assert.equal((nested.result as { totalCount: number }).totalCount, 1);

      const wrongKey = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "signIns", where: { deviceDetail: { deviceManaged: true } },
      });
      assert.match(wrongKey.trace.error ?? "", /deviceDetail\.deviceManaged\. deviceDetail has: isManaged/);

      const aliasSelect = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "signIns", select: ["graphId", "searchText", "userPrincipalName"],
      });
      assert.equal(aliasSelect.trace.error, undefined);
      const row = (aliasSelect.result as { rows: Array<{ row: Record<string, unknown> }> }).rows[0]!.row;
      assert.ok("userPrincipalName" in row);
      assert.ok(!("searchText" in row));
      assert.ok(!("id" in row));

      const onlyAliases = await executeIntuneChatTool(ctx, "query_cache", { resource: "signIns", select: ["graphId"] });
      assert.match(onlyAliases.trace.error ?? "", /select named only filter aliases, which cannot be projected\. Projectable fields: .*userPrincipalName/);

      // A typo is reported, never silently dropped, and no id is added unasked.
      const typo = await executeIntuneChatTool(ctx, "query_cache", { resource: "signIns", select: ["userPrincipalName", "userPrincipalNmae"] });
      assert.match(typo.trace.error ?? "", /select names unknown fields: userPrincipalNmae/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("cache filters reject comparisons that can only match nothing, with a fix in the error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 0);
    try {
      // Shapes follow the Graph signIn resource: status is signInStatus, deviceDetail is deviceDetail.
      const signIn = (id: string, upn: string, errorCode: number, os: string, riskState: string) => ({
        id, userPrincipalName: upn, createdDateTime: new Date().toISOString(), riskState,
        status: { errorCode, failureReason: errorCode ? "Invalid username or password." : "Other." },
        deviceDetail: { operatingSystem: os, isManaged: os === "Windows 10" },
      });
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "signIns", label: "Sign-in logs",
        scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(),
        rows: [
          signIn("s1", "anna@contoso.example", 0, "Windows 10", "none"),
          signIn("s2", "bela@contoso.example", 50126, "Ios 17", "atRisk"),
        ],
      });
      const ctx = toolContext(store);
      const error = async (params: Record<string, unknown>, tool: "query_cache" | "count_cached" = "count_cached") =>
        (await executeIntuneChatTool(ctx, tool, { resource: "signIns", ...params })).trace.error ?? "";

      assert.match(await error({ where: { status: "success" } }), /status is an object, not a single value\. Filter one of its fields instead: status\.errorCode, status\.failureReason/);
      assert.match(await error({ where: { userPrincipalName: "*" } }), /userPrincipalName: \* is not a wildcard here/);
      assert.match(await error({ where: { status: { errorCode: "AccessDenied" } } }), /status\.errorCode is a number field/);
      // A numeric string would be compared as text by SQLite ("0" never equals 0).
      assert.match(await error({ where: { status: { errorCode: "0" } } }), /status\.errorCode is a number field/);
      assert.match(await error({ where: { status: { errorCode: { lt: "0" } } } }), /status\.errorCode is a number field/);
      assert.match(await error({ groupBy: ["operatingSystem"] }), /It exists nested as deviceDetail\.operatingSystem/);
      assert.match(await error({ where: { riskLevelAggregated: "high" } }), /No cached signIns row has a value for riskLevelAggregated/);
      // A tool parameter written inside where is an error that says where it goes, never a silent rewrite.
      assert.match(await error({ where: { riskState: "none", groupBy: ["riskState"] } }), /groupBy is a tool parameter, not a signIns field\. Put it next to where/);
      // Text equality is exact apart from case: a value that misses by its trailing period matches nothing, and the
      // result carries the count for the text as part of the cached value.
      const period = (await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { "status.failureReason": "Invalid username or password" } })).result as { totalCount: number; correctedCount?: number };
      assert.equal(period.totalCount, 0);
      assert.equal(period.correctedCount, 1);
      // Text equality ignores case.
      assert.equal(((await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskState: "ATRISK" } })).result as { totalCount: number }).totalCount, 1);
      // A field both filtered to one value and grouped gives one group: the count over every value of it comes along.
      const pinned = (await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskState: "none" }, groupBy: ["riskState"] })).result as { totalCount: number; groups: unknown; comparison?: unknown; comparisonNote?: string };
      assert.equal(pinned.totalCount, 1);
      assert.deepEqual(pinned.groups, { riskState: { none: 1 } });
      assert.deepEqual(pinned.comparison, { riskState: { atRisk: 1, none: 1 } });
      assert.match(pinned.comparisonNote ?? "", /riskState is filtered to one value/);
      assert.equal(((await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskState: { neq: "none" } }, groupBy: ["riskState"] })).result as { comparison?: unknown }).comparison, undefined);
      // A row-list parameter on count_cached is refused with the supported ones, never ignored.
      assert.match(await error({ where: { riskState: "none" }, select: ["id"] }), /Unsupported count_cached parameters: select/);

      const inList = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { status: { errorCode: [50126, 50053] } } });
      assert.equal(inList.trace.error, undefined);
      assert.equal((inList.result as { totalCount: number }).totalCount, 1);

      const wrongEnum = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskState: "compliant" } });
      const enumResult = wrongEnum.result as { note: string; cachedValues: unknown };
      // Values stay structured, keyed by the field name, for tenant-value indexing; never in the note text.
      assert.deepEqual(enumResult.cachedValues, [{ field: "riskState", riskState: ["atRisk", "none"] }]);
      assert.match(enumResult.note, /riskState matched nothing; its cached values are listed in cachedValues\./);
      assert.doesNotMatch(enumResult.note, /atRisk/);

      // Part of a cached value ("ios" in "Ios 17"): the contains variant is counted in the same result.
      const partOf = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { "deviceDetail.operatingSystem": "ios" } });
      assert.match((partOf.result as { note: string }).note, /Some contain that text: with \{"contains":"ios"\} instead, 1 cached row matches\./);

      // An exact text that matches some rows while more rows contain it: both counts come with the result.
      const exact = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { "status.failureReason": "Other" } });
      assert.equal((exact.result as { widerMatches?: unknown }).widerMatches, undefined);
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "detectedApps", label: "Detected apps", scopeSet: ["DeviceManagementManagedDevices.Read.All"], refreshedAt: new Date().toISOString(),
        rows: Array.from({ length: 14 }, (_, index) => ({ id: `a${index}`, displayName: `App ${index}`, deviceCount: index, publisher: index === 0 ? "Microsoft" : index < 4 ? "Microsoft Corporation" : `Vendor ${index}` })),
      });
      const wider = (await executeIntuneChatTool(ctx, "count_cached", { resource: "detectedApps", where: { publisher: "Microsoft" } })).result as { totalCount: number; widerMatches?: unknown; widerMatchesNote?: string; extremes?: Record<string, { highest: { value: number; rows: string[] } }> };
      assert.equal(wider.totalCount, 1);
      assert.deepEqual(wider.widerMatches, [{ field: "publisher", equal: 1, containing: 4 }]);
      assert.match(wider.widerMatchesNote ?? "", /4 rows contain that text in publisher, 1 equal it exactly/);
      // The rows with the highest and the lowest value of a numeric field, over all matching rows.
      const all = (await executeIntuneChatTool(ctx, "count_cached", { resource: "detectedApps" })).result as { extremes?: Record<string, { highest: { value: number; rows: string[] }; lowest: { value: number; rows: string[] } }> };
      assert.deepEqual(all.extremes?.deviceCount, { highest: { value: 13, rows: ["App 13"] }, lowest: { value: 0, rows: ["App 0"] } });

      // A miss caused by another filter gives no value advice for a field that does match.
      const otherMiss = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskState: "none", userPrincipalName: "nobody@contoso.example" } });
      assert.deepEqual((otherMiss.result as { cachedValues?: Array<{ field: string }> }).cachedValues?.map(entry => entry.field), ["userPrincipalName"]);

      // A value asked of the wrong field: the field that holds it is named and the same query counted there, without the value in the note.
      const wrongField = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskState: "windows 10", "status.errorCode": 0 } });
      const wrongFieldNote = (wrongField.result as { note: string }).note;
      assert.match(wrongFieldNote, /riskState matched nothing, but deviceDetail\.operatingSystem holds that value: with the filter on deviceDetail\.operatingSystem instead, 1 cached row matches\./);
      assert.doesNotMatch(wrongFieldNote, /windows 10/i);

      // contains keeps * as a literal character.
      assert.equal(await error({ where: { userPrincipalName: { contains: "*" } } }), "");

      const missingNull = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { riskLevelAggregated: null } });
      assert.equal((missingNull.result as { totalCount: number }).totalCount, 2);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("cached values in a miss hint are indexed as tenant values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 3);
    try {
      const result = await executeIntuneChatTool(toolContext(store), "query_cache", { resource: "managedDevices", where: { displayName: "Nope" } });
      const index = new TenantValueIndex();
      collectTenantValues(result.result, index);
      assert.equal(index.matches("look up WIN-01 online"), true);
      assert.doesNotMatch((result.result as { note: string }).note, /WIN-01/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a field that is an object only in some rows still matches its scalar rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 0);
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "signIns", label: "Sign-in logs",
        scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(),
        rows: [
          { id: "s1", userPrincipalName: "a@example.invalid", createdDateTime: new Date().toISOString(), status: "success" },
          { id: "s2", userPrincipalName: "b@example.invalid", createdDateTime: new Date().toISOString(), status: { errorCode: 0 } },
        ],
      });
      const result = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "signIns", where: { status: "success" } });
      assert.equal(result.trace.error, undefined);
      assert.equal((result.result as { totalCount: number }).totalCount, 1);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves day windows from the host clock and reads comparisons written into a value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 0);
    try {
      const day = 86_400_000;
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "managedDevices", label: "Intune managed devices", scopeSet: ["DeviceManagementManagedDevices.Read.All"],
        refreshedAt: new Date().toISOString(),
        rows: [3, 20, 45, 90].map((days, i) => ({ id: `d${i}`, deviceName: `D-${i}`, lastSyncDateTime: new Date(Date.now() - days * day).toISOString() })),
      });
      const ctx = toolContext(store);
      const total = async (where: Record<string, unknown>) => {
        const result = await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", where });
        assert.equal(result.trace.error, undefined, JSON.stringify(where));
        return (result.result as { totalCount: number }).totalCount;
      };
      assert.equal(await total({ lastSyncDateTime: { olderThanDays: 30 } }), 2);
      assert.equal(await total({ lastSyncDateTime: { withinLastDays: 30 } }), 2);
      assert.equal(await total({ lastSyncDateTime: `>=${new Date(Date.now() - 50 * day).toISOString()}` }), 3);
      const bad = await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", where: { lastSyncDateTime: { olderThanDays: "a month" } } });
      assert.match(bad.trace.error ?? "", /olderThanDays needs a number of days/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an exact text filter that misses says when contains would match", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 12);
    try {
      const result = await executeIntuneChatTool(toolContext(store), "query_cache", { resource: "managedDevices", where: { deviceName: "WIN-0" } });
      assert.match((result.result as { note: string }).note, /No deviceName equals that text, but 10 cached rows contain it; eq matches whole values only\. With \{"contains":"[^"]+"\} instead, 10 cached rows match\./);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("query_cache points users sign-in fields at signInActivity, not the 7-day sign-in log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const result = await executeIntuneChatTool(toolContext(store), "query_cache", {
        resource: "users", where: { lastSignInDateTime: { lt: "2026-01-01" } },
      });
      assert.match(result.trace.error ?? "", /Unsupported users field: lastSignInDateTime\. Last sign-in times are under signInActivity, for example signInActivity\.lastSuccessfulSignInDateTime\. The signIns resource holds only the last 7 days/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("list_cached_resources staleness follows per-resource host TTLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "signIns", label: "Sign-in logs",
        scopeSet: ["AuditLog.Read.All"], refreshedAt: anHourAgo,
        rows: [{ id: "sign-in-1" }],
      });
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "deviceConfigurations", label: "Device configurations",
        scopeSet: ["DeviceManagementConfiguration.Read.All"], refreshedAt: twelveHoursAgo,
        rows: [{ id: "profile-1" }],
      });
      const inventory = await executeIntuneChatTool(toolContext(store), "list_cached_resources", {});
      const resources = (inventory.result as { resources: Array<{ resource: string; stale: boolean }> }).resources;
      assert.equal(resources.find((entry) => entry.resource === "signIns")?.stale, true);
      assert.equal(resources.find((entry) => entry.resource === "deviceConfigurations")?.stale, false);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get rejects writes and unknown paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store);

      const write = await executeIntuneChatTool(ctx, "graph_get", {
        method: "POST",
        path: "/users",
      });
      assert.equal(write.trace.error, "graph_get is read-only. Only GET is accepted.");

      const unknown = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/openAdminOS/not-real",
      });
      assert.match(unknown.trace.error ?? "", /Unknown Microsoft Graph GET path/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get validates allowed read scopes, caps $top, and records trace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const graphRequests: Array<{ scopes: string[]; path: string; top?: string }> = [];
      const graph: RunGraphApi = {
        async listManagedDevices() {
          return [];
        },
        async retireManagedDevice() {
          throw new Error("write should not run");
        },
        async request(input) {
          graphRequests.push({
            scopes: currentScopes,
            path: input.path,
            top: input.query?.$top,
          });
          return {
            value: Array.from({ length: 60 }, (_, index) => ({
              id: `user-${index}`,
              displayName: `User ${index}`,
            })),
            "@odata.nextLink": "https://graph.microsoft.com/beta/users?$skiptoken=next",
          };
        },
      };
      let currentScopes: string[] = [];
      const ctx = toolContext(store, {
        graphForScopes: async (scopes) => {
          currentScopes = scopes;
          return graph;
        },
      });

      const execution = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/users",
        query: { $top: "500", $select: "id,displayName" },
      });
      const result = execution.result as {
        returnedRows: number;
        rowCountInPage: number;
        truncated: boolean;
      };
      assert.equal(graphRequests[0]?.path, "/users");
      assert.equal(graphRequests[0]?.top, "50");
      assert.ok(graphRequests[0]?.scopes.includes("User.Read.All"));
      assert.equal(result.returnedRows, 50);
      assert.equal(result.rowCountInPage, 60);
      assert.equal(result.truncated, true);
      assert.equal(execution.trace.tool, "graph_get");
      assert.match(execution.trace.resultSummary, /live rows returned/i);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get omits $top on endpoints that reject it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      // Verified against live Graph via Lokka: the managedDeviceOverview
      // and authenticationMethodsPolicy singletons and the fixed-page-size
      // directoryRoles collection answer 400 to any $top, so the host must
      // not inject its default page size there.
      const noTopPaths = new Map<string, unknown>([
        ["/deviceManagement/managedDeviceOverview", { "@odata.type": "#microsoft.graph.managedDeviceOverview", enrolledDeviceCount: 3 }],
        ["/policies/authenticationMethodsPolicy", { id: "authenticationMethodsPolicy", displayName: "Authentication Methods Policy" }],
        ["/directoryRoles", { value: [{ id: "role-1", displayName: "Global Administrator", roleTemplateId: "template-1" }] }],
      ]);
      const graphRequests: Array<{ path: string; top?: string }> = [];
      const graph: RunGraphApi = {
        async listManagedDevices() {
          return [];
        },
        async retireManagedDevice() {
          throw new Error("write should not run");
        },
        async request(input) {
          graphRequests.push({ path: input.path, top: input.query?.$top });
          if (input.query?.$top !== undefined) {
            throw new Error(`HTTP 400: $top is not valid for ${input.path}`);
          }
          return noTopPaths.get(input.path) ?? { value: [] };
        },
      };
      const ctx = toolContext(store, { graphForScopes: async () => graph });

      for (const path of noTopPaths.keys()) {
        const execution = await executeIntuneChatTool(ctx, "graph_get", { path });
        assert.equal(execution.trace.error, undefined, `${path} should not error`);
      }
      assert.deepEqual(
        graphRequests.map((request) => [request.path, request.top]),
        [...noTopPaths.keys()].map((path) => [path, undefined]),
      );
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get allows planner paths whose declared scope is broader than the catalog minimum", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      // The bundled catalog lists least-privileged scopes only, so
      // /groups (GroupMember.Read.All declared) and the authentication
      // methods policy (Policy.Read.All declared, documented as a
      // higher-privileged permission) read as unconsented there. Both
      // are planner cache paths refreshed with those scopes, so
      // graph_get must reach Graph instead of refusing up front.
      const scopedRequests: Array<{ scopes: string[]; path: string }> = [];
      let currentScopes: string[] = [];
      const graph: RunGraphApi = {
        async listManagedDevices() {
          return [];
        },
        async retireManagedDevice() {
          throw new Error("write should not run");
        },
        async request(input) {
          scopedRequests.push({ scopes: currentScopes, path: input.path });
          return { value: [{ id: "row-1" }] };
        },
      };
      const ctx = toolContext(store, {
        graphForScopes: async (scopes) => {
          currentScopes = scopes;
          return graph;
        },
      });

      const groups = await executeIntuneChatTool(ctx, "graph_get", { path: "/groups" });
      assert.equal(groups.trace.error, undefined);
      const authn = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/policies/authenticationMethodsPolicy",
      });
      assert.equal(authn.trace.error, undefined);
      assert.ok(scopedRequests[0]?.scopes.includes("GroupMember.Read.All"));
      assert.ok(scopedRequests[1]?.scopes.includes("Policy.Read.All"));
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get refuses deeper descendants of planner paths that need other scopes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      // The planner exemption covers the declared collection and its
      // by-id children. Deeper descendants such as group drives need
      // Files.Read, which Chat never requests, so they must be refused
      // before any Graph call even though /groups itself is exempt.
      let requests = 0;
      const graph: RunGraphApi = {
        async listManagedDevices() {
          return [];
        },
        async retireManagedDevice() {
          throw new Error("write should not run");
        },
        async request() {
          requests += 1;
          return { value: [{ id: "drive-1" }] };
        },
      };
      const ctx = toolContext(store, { graphForScopes: async () => graph });
      const execution = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/groups/11111111-2222-3333-4444-555555555555/drives",
      });
      assert.match(execution.trace.error ?? "", /was not granted/);
      assert.equal(requests, 0);

      // The by-id child of the same collection stays allowed with the
      // declared scope.
      let byIdScopes: string[] = [];
      const byIdCtx = toolContext(store, {
        graphForScopes: async (scopes) => {
          byIdScopes = scopes;
          return graph;
        },
      });
      const byId = await executeIntuneChatTool(byIdCtx, "graph_get", {
        path: "/groups/11111111-2222-3333-4444-555555555555",
      });
      assert.equal(byId.trace.error, undefined);
      assert.ok(byIdScopes.includes("GroupMember.Read.All"));
      assert.equal(requests, 1);

      // Mixed-case paths still attribute the declared scope.
      const upper = await executeIntuneChatTool(byIdCtx, "graph_get", {
        path: "/GROUPS/11111111-2222-3333-4444-555555555555",
      });
      assert.equal(upper.trace.error, undefined);
      assert.ok(byIdScopes.includes("GroupMember.Read.All"));
      assert.equal(requests, 2);

      // A function segment is not a by-id child: this one needs the
      // ReadWrite scope Chat never requests. The parenthesized catalog
      // spelling carries no permissions of its own and must inherit
      // the plain form's instead of reading as permission-free.
      for (const fnPath of [
        "/deviceManagement/deviceCompliancePolicies/getDevicesScheduledToRetire",
        "/deviceManagement/deviceCompliancePolicies/getDevicesScheduledToRetire()",
      ]) {
        const fn = await executeIntuneChatTool(ctx, "graph_get", { path: fnPath });
        assert.match(fn.trace.error ?? "", /was not granted/, fnPath);
        assert.equal(requests, 2, fnPath);
      }

      // A type-cast segment is not a by-id child either.
      const cast = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/applications/microsoft.graph.agentIdentityBlueprint",
      });
      assert.match(cast.trace.error ?? "", /was not granted/);
      assert.equal(requests, 2);

      // Verified deeper reads: another user's memberships are covered
      // by the already-consented User.Read.All even though the catalog
      // lists only the self-only User.Read least-privileged scope.
      let memberScopes: string[] = [];
      const memberCtx = toolContext(store, {
        graphForScopes: async (scopes) => {
          memberScopes = scopes;
          return graph;
        },
      });
      const memberOf = await executeIntuneChatTool(memberCtx, "graph_get", {
        path: "/users/11111111-2222-3333-4444-555555555555/memberOf",
      });
      assert.equal(memberOf.trace.error, undefined);
      assert.ok(memberScopes.includes("User.Read.All"));
      const transitive = await executeIntuneChatTool(memberCtx, "graph_get", {
        path: "/users/11111111-2222-3333-4444-555555555555/transitiveMemberOf",
      });
      assert.equal(transitive.trace.error, undefined);
      assert.equal(requests, 4);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get pages directoryRoles without a client page size", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const requests: Array<{ path: string; query?: Record<string, string> }> = [];
      const graph: RunGraphApi = {
        async listManagedDevices() { return []; },
        async retireManagedDevice() { throw new Error("write should not run"); },
        async request(input) {
          requests.push({ path: input.path, query: input.query as Record<string, string> | undefined });
          if (!input.query?.$skiptoken) {
            return {
              value: [{ id: "role-1" }, { id: "role-2" }],
              "@odata.nextLink": "https://graph.microsoft.com/beta/directoryRoles?$skiptoken=page-2",
            };
          }
          return { value: [{ id: "role-3" }] };
        },
      };
      const ctx = toolContext(store, { graphForScopes: async () => graph });
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/directoryRoles" });
      const result = execution.result as { returnedRows: number; truncated: boolean };
      assert.equal(execution.trace.error, undefined);
      assert.equal(requests.length, 2);
      assert.equal(requests[0]?.query?.$top, undefined);
      assert.equal(requests[1]?.query?.$skiptoken, "page-2");
      assert.equal(result.returnedRows, 3);
      assert.equal(result.truncated, false);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get leaves a 403 without token evidence unverified", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store, {
        graphForScopes: async () => ({
          async listManagedDevices() { return []; },
          async retireManagedDevice() { throw new Error("write should not run"); },
          async request() {
            throw new GraphAccessDeniedError({ errorCode: "Authorization_RequestDenied" });
          },
        }),
      });
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/users" });
      assert.ok(execution.trace.error, "expected a traced error");
      assert.match(execution.trace.error, /denied access to GET \/users/);
      assert.match(execution.trace.error, /cannot determine the cause/);
      assert.doesNotMatch(execution.trace.error, /reconnect/i);
      assert.match(execution.trace.error, /HTTP 403/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("traces a failed refresh_resource as an error, not as evidence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store, {
        refreshResource: async (resource) => ({
          resource,
          label: resource,
          rows: 0,
          refreshedAt: "2026-06-01T10:01:00.000Z",
          ok: false,
          error: "Microsoft Graph denied read access (HTTP 403).",
        }),
      });
      const execution = await executeIntuneChatTool(ctx, "refresh_resource", {
        resource: "managedDevices",
      });
      assert.match(execution.trace.error ?? "", /HTTP 403/);
      assert.match(execution.trace.resultSummary, /Refresh failed/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get follows a $skip continuation with its full query", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const requests: Array<{ path: string; query?: Record<string, string> }> = [];
      const graph: RunGraphApi = {
        async listManagedDevices() { return []; },
        async retireManagedDevice() { throw new Error("write should not run"); },
        async request(input) {
          requests.push({ path: input.path, query: input.query as Record<string, string> | undefined });
          if (!input.query?.["$skip"]) {
            return {
              value: Array.from({ length: 10 }, (_, index) => ({ id: `user-${index}` })),
              "@odata.nextLink": "https://graph.microsoft.com/beta/users?$skip=10&$select=id,displayName",
            };
          }
          return { value: [{ id: "user-10" }, { id: "user-11" }] };
        },
      };
      const ctx = toolContext(store, { graphForScopes: async () => graph });
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/users" });
      const result = execution.result as { returnedRows: number; rows: Array<{ id: string }> };
      assert.equal(requests.length, 2);
      assert.equal(requests[1]?.query?.["$skip"], "10");
      assert.equal(requests[1]?.query?.["$select"], "id,displayName");
      assert.equal(result.returnedRows, 12);
      assert.equal(result.rows.at(-1)?.id, "user-11");
      const graphSource = (execution.trace as { graphSource?: { rows: number; pagesFetched?: number } }).graphSource;
      assert.equal(graphSource?.rows, 12);
      assert.equal(graphSource?.pagesFetched, 2);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get follows nextLink pages within the row cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const seenSkiptokens: Array<string | undefined> = [];
      const graph: RunGraphApi = {
        async listManagedDevices() { return []; },
        async retireManagedDevice() { throw new Error("write should not run"); },
        async request(input) {
          const token = input.query?.$skiptoken;
          seenSkiptokens.push(token);
          const page = token === "page2" ? 2 : 1;
          return {
            value: Array.from({ length: 30 }, (_, index) => ({
              id: `user-p${page}-${index}`,
              displayName: `User P${page} ${index}`,
            })),
            "@odata.count": 75,
            "@odata.nextLink": `https://graph.microsoft.com/beta/users?$skiptoken=page${page + 1}`,
          };
        },
      };
      const ctx = toolContext(store, { graphForScopes: async () => graph });
      const execution = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/users",
        query: { $select: "id,displayName", $count: "true" },
      });
      const result = execution.result as {
        returnedRows: number;
        truncated: boolean;
        totalCount?: number;
        pagesFetched?: number;
        rows: Array<{ id: string }>;
      };
      assert.deepEqual(seenSkiptokens, [undefined, "page2"]);
      assert.equal(result.returnedRows, 50);
      assert.equal(result.truncated, true);
      assert.equal(result.totalCount, 75);
      assert.equal(result.pagesFetched, 2);
      assert.equal(result.rows.length, 50);
      assert.equal(result.rows[0]?.id, "user-p1-0");
      assert.equal(result.rows[30]?.id, "user-p2-0");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("graph_get accepts Entra and Defender read paths with their scopes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const graphRequests: Array<{ scopes: string[]; path: string }> = [];
      let currentScopes: string[] = [];
      const graph: RunGraphApi = {
        async listManagedDevices() {
          return [];
        },
        async retireManagedDevice() {
          throw new Error("write should not run");
        },
        async request(input) {
          graphRequests.push({ scopes: currentScopes, path: input.path });
          return { value: [] };
        },
      };
      const ctx = toolContext(store, {
        graphForScopes: async (scopes) => {
          currentScopes = scopes;
          return graph;
        },
      });

      const cases: Array<{ path: string; scope: string }> = [
        { path: "/identity/conditionalAccess/namedLocations", scope: "Policy.Read.All" },
        { path: "/directoryRoles", scope: "RoleManagement.Read.Directory" },
        { path: "/security/alerts_v2", scope: "SecurityAlert.Read.All" },
        { path: "/security/incidents", scope: "SecurityIncident.Read.All" },
        { path: "/security/secureScores", scope: "SecurityEvents.Read.All" },
      ];
      for (const [index, entry] of cases.entries()) {
        const execution = await executeIntuneChatTool(ctx, "graph_get", {
          path: entry.path,
        });
        assert.equal(execution.trace.error, undefined, `${entry.path} should be allowed`);
        assert.equal(graphRequests[index]?.path, entry.path);
        assert.ok(
          graphRequests[index]?.scopes.includes(entry.scope),
          `${entry.path} should request ${entry.scope}, got ${graphRequests[index]?.scopes.join(", ")}`,
        );
      }
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refresh_resource triggers the provided refresh callback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const refreshed: GraphCacheResourceKind[] = [];
      const ctx = toolContext(store, {
        refreshResource: async (resource) => {
          refreshed.push(resource);
          return {
            resource,
            label: "Intune managed devices",
            rows: 3,
            refreshedAt: "2026-06-01T10:02:00.000Z",
            ok: true,
          };
        },
      });

      const execution = await executeIntuneChatTool(ctx, "refresh_resource", {
        resource: "managedDevices",
      });
      assert.deepEqual(refreshed, ["managedDevices"]);
      assert.equal(execution.trace.tool, "refresh_resource");
      assert.match(execution.trace.resultSummary, /3 rows refreshed/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("query_drift reads local drift timeline rows, clamps top, and records trace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-tools-"));
    const store = seededStore(dir, 1);
    try {
      const timelineCalls: unknown[] = [];
      const ctx = toolContext(store, {
        getDriftTimeline: async (input) => {
          timelineCalls.push(input);
          return {
            tenantId: "tenant-1",
            limit: 500,
            hasMore: true,
            entries: Array.from({ length: 60 }, (_, index) => ({
              id: `entry-${index}`,
              snapshotId: `snapshot-${index}`,
              capturedAt: `2026-07-05T10:${String(index).padStart(2, "0")}:00.000Z`,
              resource: "configurationPolicies" as const,
              resourceLabel: "Settings catalog policies",
              changeKind: "modified" as const,
              fieldChangeCount: index + 1,
              timestampOnly: false,
              graphId: `policy-${index}`,
              displayName: `Policy ${index}`,
              attribution: {
                status: "matched" as const,
                actor: { userPrincipalName: "admin@contoso.example" },
              },
            })),
          };
        },
      });

      const execution = await executeIntuneChatTool(ctx, "query_drift", {
        resource: "configurationPolicies",
        from: "2026-07-05T00:00:00.000Z",
        to: "2026-07-06T00:00:00.000Z",
        changeKind: "modified",
        top: 500,
      });

      const result = execution.result as {
        returnedRows: number;
        top: number;
        note?: string;
        rows: Array<{ actor: string; kind: string; fieldsChanged: number }>;
      };
      assert.equal(result.top, 50);
      assert.equal(result.returnedRows, 50);
      assert.match(result.note ?? "", /capped at 50 rows/i);
      assert.equal(result.rows[0]?.actor, "admin@contoso.example");
      assert.equal(result.rows[0]?.kind, "modified");
      assert.equal(result.rows[0]?.fieldsChanged, 1);
      assert.equal(execution.trace.tool, "query_drift");
      assert.match(execution.trace.resultSummary, /50 drift changes returned/);
      assert.deepEqual(timelineCalls[0], {
        tenantId: "tenant-1",
        resources: ["configurationPolicies"],
        from: "2026-07-05T00:00:00.000Z",
        to: "2026-07-06T00:00:00.000Z",
        limit: 500,
      });

      const invalid = await executeIntuneChatTool(ctx, "query_drift", {
        resource: "managedDevices",
      });
      assert.match(invalid.trace.error ?? "", /managedDevices has no change history; query_drift covers configuration resources only, so changes to managedDevices over time cannot be shown\. For managedDevices created in a period, use count_cached on managedDevices with \{"enrolledDateTime"/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function seededStore(dir: string, deviceCount: number): IntelligenceSqliteStore {
  const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
  store.replaceGraphResources({
    tenantId: "tenant-1",
    resource: "managedDevices",
    label: "Intune managed devices",
    scopeSet: ["DeviceManagementManagedDevices.Read.All"],
    refreshedAt: "2026-06-01T10:00:00.000Z",
    rows: Array.from({ length: deviceCount }, (_, index) => ({
      id: `device-${index}`,
      deviceName: `WIN-${String(index).padStart(2, "0")}`,
      displayName: `WIN-${String(index).padStart(2, "0")}`,
      operatingSystem: "Windows",
      complianceState: index % 2 === 0 ? "compliant" : "noncompliant",
      lastSyncDateTime: "2026-06-01T09:00:00.000Z",
    })),
  });
  return store;
}

function toolContext(
  store: IntelligenceSqliteStore,
  overrides: Partial<{
    graphForScopes: Parameters<typeof executeIntuneChatTool>[0]["graphForScopes"];
    refreshResource: Parameters<typeof executeIntuneChatTool>[0]["refreshResource"];
    getDriftTimeline: Parameters<typeof executeIntuneChatTool>[0]["getDriftTimeline"];
  }> = {},
): Parameters<typeof executeIntuneChatTool>[0] {
  return {
    tenantId: "tenant-1",
    store,
    grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES),
    graphForScopes:
      overrides.graphForScopes ??
      (async () => ({
        async listManagedDevices() {
          return [];
        },
        async retireManagedDevice() {
          throw new Error("write should not run");
        },
        async request() {
          return { value: [] };
        },
      })),
    refreshResource:
      overrides.refreshResource ??
      (async (resource) => ({
        resource,
        label: resource,
        rows: 0,
        refreshedAt: "2026-06-01T10:01:00.000Z",
        ok: true,
      })),
    getDriftTimeline:
      overrides.getDriftTimeline ??
      (async () => ({
        tenantId: "tenant-1",
        entries: [],
        hasMore: false,
        limit: 500,
      })),
  };
}

describe("Graph endpoint discovery and reachability", () => {
  it("ranks license inventory for seat questions and returns no unrelated endpoints for unmatched words", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-license-search-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store);
      const result = await executeIntuneChatTool(ctx, "find_graph_endpoint", { query: "licenses available seats" });
      assert.equal((result.result as { candidates: Array<{ path: string }> }).candidates[0]?.path, "/subscribedSkus");
      const absent = await executeIntuneChatTool(ctx, "find_graph_endpoint", { query: "unmatchablezzzzzz" });
      assert.deepEqual((absent.result as { candidates: unknown[] }).candidates, []);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it("reads subscribed SKUs without injecting unsupported paging and rejects unsupported filtering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-license-query-"));
    const store = seededStore(dir, 1);
    let requests = 0;
    try {
      const ctx = toolContext(store, { graphForScopes: async () => ({
        async request(input) { requests++; assert.deepEqual(input.query, { $select: "skuPartNumber,prepaidUnits,consumedUnits" }); return { value: [{ skuPartNumber: "TEST", prepaidUnits: { enabled: 10 }, consumedUnits: 4 }] }; },
      }) as RunGraphApi });
      const ok = await executeIntuneChatTool(ctx, "graph_get", { path: "/subscribedSkus", query: { $select: "skuPartNumber,prepaidUnits,consumedUnits" } });
      assert.equal(ok.trace.error, undefined);
      const blocked = await executeIntuneChatTool(ctx, "graph_get", { path: "/subscribedSkus", query: { $filter: "consumedUnits eq 0" } });
      assert.match(blocked.trace.error!, /supports only \$select/);
      assert.equal(requests, 1);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it("finds candidate endpoints from plain words so a path need not be recalled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-find-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store);
      const found = await executeIntuneChatTool(ctx, "find_graph_endpoint", {
        query: "conditional access named locations",
      });
      const result = found.result as {
        candidates: Array<{ path: string; usable: boolean }>;
      };
      assert.equal(found.trace.error, undefined);
      assert.ok(result.candidates.length > 0, "expected candidate endpoints");
      assert.ok(
        result.candidates.some((entry) => entry.path.includes("namedLocations")),
        `expected a namedLocations path, got ${result.candidates.map((c) => c.path).join(", ")}`,
      );
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks planner paths usable when their declared scope covers the catalog minimum", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-find-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store);
      // /groups and the authentication methods policy are usable through
      // graph_get with planner-declared scopes, so discovery must not
      // steer the model away from them as unconsented.
      const groups = await executeIntuneChatTool(ctx, "find_graph_endpoint", {
        query: "groups",
      });
      const groupCandidates = (
        groups.result as { candidates: Array<{ path: string; usable: boolean }> }
      ).candidates;
      const groupsEntry = groupCandidates.find((entry) => entry.path === "/groups");
      assert.ok(groupsEntry, `expected /groups, got ${groupCandidates.map((c) => c.path).join(", ")}`);
      assert.equal(groupsEntry.usable, true);

      const authn = await executeIntuneChatTool(ctx, "find_graph_endpoint", {
        query: "authentication methods policy",
      });
      const authnCandidates = (
        authn.result as { candidates: Array<{ path: string; usable: boolean }> }
      ).candidates;
      const authnEntry = authnCandidates.find(
        (entry) => entry.path === "/policies/authenticationMethodsPolicy",
      );
      assert.ok(authnEntry, `expected the policy path, got ${authnCandidates.map((c) => c.path).join(", ")}`);
      assert.equal(authnEntry.usable, true);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("caps how many candidates are returned", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-find-cap-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store);
      const found = await executeIntuneChatTool(ctx, "find_graph_endpoint", {
        query: "user",
        limit: 500,
      });
      const result = found.result as { candidates: unknown[] };
      assert.ok(result.candidates.length <= 15);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("attempts a read endpoint whose permissions the catalog does not document", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-unknown-"));
    const store = seededStore(dir, 1);
    try {
      let requested: string | undefined;
      const ctx = toolContext(store, {
        graphForScopes: async () => ({
          async listManagedDevices() {
            return [];
          },
          async retireManagedDevice() {
            throw new Error("write should not run");
          },
          async request(input) {
            requested = input.path;
            return { value: [{ id: "a" }] };
          },
        }),
      });

      // A real catalog path the bundled docs carry no permissions for.
      // Previously rejected as "outside Chat's read-only scope
      // allowlist" purely because of that missing metadata.
      const result = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/admin/edge/internetExplorerMode",
      });

      assert.equal(result.trace.error, undefined, `unexpected error: ${result.trace.error}`);
      assert.equal(requested, "/admin/edge/internetExplorerMode");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses an endpoint needing a permission this app never requests, without calling Graph", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-refuse-"));
    const store = seededStore(dir, 1);
    try {
      let called = false;
      const ctx = toolContext(store, {
        graphForScopes: async () => ({
          async listManagedDevices() {
            return [];
          },
          async retireManagedDevice() {
            throw new Error("write should not run");
          },
          async request() {
            called = true;
            return { value: [] };
          },
        }),
      });

      const result = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/me/messages",
      });

      assert.ok(result.trace.error, "reading mail must be refused");
      assert.match(result.trace.error ?? "", /was not granted/);
      assert.equal(called, false, "no Graph call may be made for a refused endpoint");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still rejects a path that does not exist in the catalog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-bogus-"));
    const store = seededStore(dir, 1);
    try {
      const ctx = toolContext(store);
      const result = await executeIntuneChatTool(ctx, "graph_get", {
        path: "/totallyMadeUpThing",
      });
      assert.match(result.trace.error ?? "", /Unknown Microsoft Graph GET path/);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("an empty query result is not evidence of an empty tenant", () => {
  it("reports the unfiltered row count when a filter matches nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-empty-"));
    const store = seededStore(dir, 9);
    try {
      const ctx = toolContext(store);
      const result = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "managedDevices",
        where: { operatingSystem: "SolarisNotAThing" },
      });
      const record = result.result as {
        returnedRows: number;
        cachedRowsForResource: number;
        availableFields?: string[];
        note: string;
      };
      assert.equal(record.returnedRows, 0);
      assert.equal(
        record.cachedRowsForResource,
        9,
        "the model must be told the resource is populated, or it reports the tenant as empty",
      );
      assert.match(record.note, /not an empty tenant/i);
      assert.match(
        result.trace.resultSummary,
        /9 rows are cached/,
        "the summary must not read as an empty cache when only the filter missed",
      );
      assert.ok(record.availableFields?.includes("operatingSystem"));
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes an uncached resource from an empty one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-uncached-"));
    const store = seededStore(dir, 9);
    try {
      const ctx = toolContext(store);
      const result = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "users",
      });
      const record = result.result as { cachedRowsForResource: number; note: string };
      assert.equal(record.cachedRowsForResource, 0);
      assert.match(record.note, /Nothing is cached/i);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("cached rows advertise the fields available to filter on", () => {
  it("lists field names on a successful query, not only after one fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-fields-"));
    const store = seededStore(dir, 5);
    try {
      const ctx = toolContext(store);
      const result = await executeIntuneChatTool(ctx, "query_cache", {
        resource: "managedDevices",
        limit: 3,
      });
      const record = result.result as {
        returnedRows: number;
        availableFields?: string[];
      };
      assert.ok(record.returnedRows > 0);
      assert.ok(
        record.availableFields?.includes("complianceState"),
        `fields must be advertised on a successful read; got ${JSON.stringify(record.availableFields)}`,
      );
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the cache inventory lean, since it covers every resource at once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-fields-inv-"));
    const store = seededStore(dir, 5);
    try {
      const ctx = toolContext(store);
      const result = await executeIntuneChatTool(ctx, "list_cached_resources", {});
      const record = result.result as {
        resources: Array<{ resource: string; availableFields?: string[] }>;
      };
      assert.ok(record.resources.length > 10);
      assert.ok(
        record.resources.every((entry) => entry.availableFields === undefined),
        "field lists across every resource make this observation too expensive",
      );
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it('rejects invented or malformed filters, preserves optional fields, and handles null as unknown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cache-filter-guards-'));
  const store = seededStore(dir, 2);
  try {
    const ctx = toolContext(store);
    for (const params of [
      { where: { deviceEncryptionState: 'unencrypted', platform: 'Windows' } },
      { where: { isEncrypted: 'false' } },
      { filters: ['isEncrypted=false'] },
      { filters: { isEncrypted: false } },
      { where: { isEncrypted: {} } },
      { filters: Array.from({ length: 9 }, () => ({ field: 'id', op: 'eq', value: 'device-1' })) },
      { sort: { field: 'platform' } },
      { filter: { isEncrypted: false } },
      { where: { isEncrypted: false }, select: ['platform'] },
    ]) {
      const result = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'managedDevices', ...params });
      assert.equal((result.result as { code: string }).code, 'invalid-cache-query', JSON.stringify(params));
      assert.ok(result.trace.error);
      assert.equal((result.result as { totalCount?: number }).totalCount, undefined);
    }
    // isEncrypted is a supported selected field even when every record omits it.
    const unknown = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'managedDevices', where: { isEncrypted: null } });
    assert.equal(unknown.trace.error, undefined);
    assert.equal((unknown.result as { totalCount: number }).totalCount, 2);
    const known = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'managedDevices', filters: [{ field: 'isEncrypted', op: 'neq', value: null }] });
    assert.equal((known.result as { totalCount: number }).totalCount, 0);
    assert.doesNotMatch((known.result as { note: string }).note, /field or value that does not exist/);
    assert.ok((known.result as { snapshot: unknown }).snapshot);
    store.replaceGraphResources({ tenantId: 'tenant-1', resource: 'managedDevices', label: 'Devices', scopeSet: [], refreshedAt: new Date().toISOString(), rows: [{ id: 'first' }, { id: 'second', optionalField: 'present' }] });
    const optional = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'managedDevices', where: { optionalField: 'present' } });
    assert.equal(optional.trace.error, undefined);
    assert.equal((optional.result as { totalCount: number }).totalCount, 1);
    store.replaceGraphResources({ tenantId: 'tenant-1', resource: 'users', label: 'Users', scopeSet: [], refreshedAt: new Date().toISOString(), rows: [{ id: 'user-1', accountEnabled: false }] });
    const invalidBoolean = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'users', where: { accountEnabled: 'false' } });
    assert.match(invalidBoolean.trace.error!, /boolean field/);
    const validBoolean = await executeIntuneChatTool(ctx, 'query_cache', { resource: 'users', where: { accountEnabled: false } });
    assert.equal((validBoolean.result as { totalCount: number }).totalCount, 1);

  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

describe("count_cached", () => {
  it("counts every cached row under filters, with breakdowns and the matching rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-count-cached-"));
    const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "managedDevices", label: "Managed devices", scopeSet: [], refreshedAt: "2026-11-19T10:00:00.000Z",
        rows: Array.from({ length: 60 }, (_, i) => ({ id: `d-${i}`, deviceName: `DEV-${String(i).padStart(2, "0")}`, operatingSystem: i % 3 ? "Windows" : "macOS", complianceState: i < 6 ? "noncompliant" : "compliant", isEncrypted: i % 2 === 0 })),
      });
      const ctx = { tenantId: "tenant-1", store, grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES) } as unknown as IntuneChatToolContext;
      const all = await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", groupBy: ["operatingSystem", "isEncrypted"] });
      const counted = all.result as { totalCount: number; groups: Record<string, Record<string, number>>; returnedRows: number };
      assert.equal(counted.totalCount, 60);
      assert.deepEqual(counted.groups.operatingSystem, { Windows: 40, macOS: 20 });
      assert.deepEqual(counted.groups.isEncrypted, { false: 30, true: 30 });
      assert.equal(counted.returnedRows, 0);
      assert.match(all.trace.resultSummary, /^60 matching cached rows counted · by operatingSystem, isEncrypted$/);

      const listed = (await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", where: { complianceState: "noncompliant" }, list: true })).result as { totalCount: number; rows: Array<Record<string, unknown>> };
      assert.equal(listed.totalCount, 6);
      assert.deepEqual(listed.rows.map((row) => row.deviceName), ["DEV-00", "DEV-01", "DEV-02", "DEV-03", "DEV-04", "DEV-05"]);
      assert.deepEqual(Object.keys(listed.rows[0]!).sort(), ["complianceState", "deviceName", "id", "isEncrypted", "operatingSystem"]);

      // Without a chat attachment collector, page through larger lists.
      const many = (await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", list: true })).result as { totalCount: number; returnedRows: number; note: string };
      assert.equal(many.totalCount, 60);
      assert.equal(many.returnedRows, 50);
      assert.match(many.note, /60 cached rows match.*nextOffset/);

      const invalid = await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", groupBy: ["noSuchField"] });
      assert.match(invalid.trace.error ?? "", /Unsupported managedDevices field: noSuchField/);
      // An in list longer than 20 values is refused, not cut and then counted as exact.
      const long = await executeIntuneChatTool(ctx, "count_cached", { resource: "managedDevices", filters: [{ field: "deviceName", op: "in", value: Array.from({ length: 21 }, (_, index) => `D-${index}`) }] });
      assert.match(long.trace.error ?? "", /at most 20 values for in/);
      assert.equal((long.result as { totalCount?: number } | undefined)?.totalCount, undefined);

      // Times compare as times: a sync half a second before the cutoff is before it, whatever the text sorts.
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "entraDevices", label: "Entra devices", scopeSet: [], refreshedAt: "2026-11-19T10:00:00.000Z",
        rows: [{ id: "e-1", displayName: "E-1", lastSyncDateTime: "2026-11-12T12:00:00Z" }, { id: "e-2", displayName: "E-2", lastSyncDateTime: "2026-11-12T12:00:01.2345678Z" }],
      });
      const after = (await executeIntuneChatTool(ctx, "count_cached", { resource: "entraDevices", filters: [{ field: "lastSyncDateTime", op: "gte", value: "2026-11-12T12:00:00.500Z" }], list: true })).result as { totalCount: number; rows: Array<Record<string, unknown>> };
      assert.equal(after.totalCount, 1);
      assert.equal(after.rows[0]?.displayName, "E-2");

      // Never refreshed: no count, not a zero that reads as an empty tenant.
      const uncached = await executeIntuneChatTool(ctx, "count_cached", { resource: "users" });
      assert.equal((uncached.result as { cached?: boolean }).cached, false);
      assert.equal((uncached.result as { totalCount?: number }).totalCount, undefined);
      assert.equal(uncached.trace.resultSummary, "nothing is cached for this resource yet");
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe("guest sign-in activity", () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const users = (withActivity: boolean) => [
    { id: "g1", displayName: "Old Guest", userPrincipalName: "old_example.com#EXT#@contoso.example", userType: "Guest", ...(withActivity ? { signInActivity: { lastSuccessfulSignInDateTime: daysAgo(200), lastSignInDateTime: daysAgo(200) } } : {}) },
    { id: "g2", displayName: "Recent Guest", userPrincipalName: "new_example.com#EXT#@contoso.example", userType: "Guest", ...(withActivity ? { signInActivity: { lastSuccessfulSignInDateTime: daysAgo(3), lastSignInDateTime: daysAgo(3) } } : {}) },
    { id: "g3", displayName: "Never Guest", userPrincipalName: "never_example.com#EXT#@contoso.example", userType: "Guest", ...(withActivity ? { signInActivity: null } : {}) },
    { id: "m1", displayName: "Old Member", userPrincipalName: "member@contoso.example", userType: "Member", ...(withActivity ? { signInActivity: { lastSuccessfulSignInDateTime: daysAgo(300) } } : {}) },
  ];
  const cacheUsers = (store: IntelligenceSqliteStore, withActivity: boolean, refused = !withActivity) => store.replaceGraphResources({
    tenantId: "tenant-1", resource: "users", label: "Users", scopeSet: ["User.Read.All"], refreshedAt: new Date().toISOString(), rows: users(withActivity),
    optionalSelect: { requested: ["signInActivity"], refused: refused ? ["signInActivity"] : [] },
  });
  const inactiveGuests = { resource: "users", where: { userType: "Guest", "signInActivity.lastSuccessfulSignInDateTime": { olderThanDays: 90 } }, list: true };

  it("counts guests inactive for 90 days and reports guests with no sign-in date separately", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-guests-"));
    const store = seededStore(dir, 1);
    try {
      cacheUsers(store, true);
      const result = await executeIntuneChatTool(toolContext(store), "count_cached", inactiveGuests);
      assert.equal(result.trace.error, undefined);
      const counted = result.result as { totalCount: number; rows: Array<{ displayName?: string }>; missingValues: Array<{ field: string; rows: number }>; note: string };
      assert.equal(counted.totalCount, 1);
      assert.deepEqual(counted.rows.map(row => row.displayName), ["Old Guest"]);
      assert.deepEqual(counted.missingValues, [{ field: "signInActivity.lastSuccessfulSignInDateTime", rows: 1, names: ["Never Guest"] }]);
      assert.match(counted.note, /1 row matching the other filters has no signInActivity\.lastSuccessfulSignInDateTime value and is not in totalCount \(no recorded sign-in/);
      const never = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "users", where: { userType: "Guest", "signInActivity.lastSuccessfulSignInDateTime": null }, list: true });
      assert.deepEqual((never.result as { rows: Array<{ displayName?: string }> }).rows.map(row => row.displayName), ["Never Guest"]);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it("says what sign-in activity needs when Graph did not return it, and never points to the 7-day log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-guests-missing-"));
    const store = seededStore(dir, 1);
    try {
      cacheUsers(store, false);
      const result = await executeIntuneChatTool(toolContext(store), "count_cached", inactiveGuests);
      assert.match(result.trace.error ?? "", /signInActivity is not in the users cache: Graph refused it for this tenant\. It needs Microsoft Entra ID P1 or P2 and the AuditLog\.Read\.All permission/);
      const guessed = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "users", where: { lastSignIn: { olderThanDays: 90 } } });
      assert.match(guessed.trace.error ?? "", /signInActivity is not in the users cache|Last sign-in times are under signInActivity/);
      assert.doesNotMatch(guessed.trace.error ?? "", /query the signIns resource/);
      // A snapshot that was never asked for the property says nothing about a refusal.
      cacheUsers(store, false, false);
      const unasked = await executeIntuneChatTool(toolContext(store), "count_cached", inactiveGuests);
      assert.doesNotMatch(unasked.trace.error ?? "", /refused/);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it("reports missing dates only for upper bounds, and keeps them for a range on the same field", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-guests-range-"));
    const store = seededStore(dir, 1);
    try {
      cacheUsers(store, true);
      const field = "signInActivity.lastSuccessfulSignInDateTime";
      const recent = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "users", where: { userType: "Guest", [field]: { withinLastDays: 30 } } });
      assert.equal((recent.result as { missingValues?: unknown }).missingValues, undefined);
      const range = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "users", where: { userType: "Guest" }, filters: [{ field, op: "gte", value: "2000-01-01" }, { field, op: "lt", value: new Date(Date.now() - 90 * 86_400_000).toISOString() }] });
      assert.deepEqual((range.result as { missingValues?: unknown }).missingValues, [{ field, rows: 1, names: ["Never Guest"] }]);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe("display name in a user principal name filter", () => {
  it("returns the users' principal names as structured data, never in the note", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-resolve-"));
    const store = seededStore(dir, 1);
    try {
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "users", label: "Users", scopeSet: ["User.Read.All"], refreshedAt: new Date().toISOString(),
        rows: [{ id: "u1", displayName: "Eva Horvath", userPrincipalName: "eva.horvath@contoso.example", userType: "Member" }],
      });
      const result = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "managedDevices", where: { userPrincipalName: { contains: "Eva Horvath" } } });
      const counted = result.result as { totalCount: number; resolvedNames?: unknown; note: string };
      assert.equal(counted.totalCount, 0);
      assert.deepEqual(counted.resolvedNames, [{ displayName: "Eva Horvath", userPrincipalNames: ["eva.horvath@contoso.example"] }]);
      assert.doesNotMatch(counted.note, /eva\.horvath@contoso\.example/);
      // The count under the resolved names is in the same result (no seeded device belongs to her).
      assert.match(counted.note, /With their principal names in userPrincipalName instead, 0 cached rows match\./);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe("value counts in cache results", () => {
  it("counts the values of a non-equality filter field and a selected field over all matches, with meanings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-value-counts-"));
    const store = seededStore(dir, 1);
    try {
      const rows = Array.from({ length: 70 }, (_, i) => ({
        id: `s${i}`, userPrincipalName: `user${i}@contoso.example`, appDisplayName: i % 3 === 0 ? "Teams" : "Outlook",
        status: { errorCode: i % 5 === 0 ? 50053 : i % 7 === 0 ? 50126 : 0 },
      }));
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(), rows });
      const failed = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "signIns", where: { "status.errorCode": { neq: 0 } }, list: true });
      const counted = failed.result as { totalCount: number; valueCounts?: Record<string, Record<string, number>> };
      assert.deepEqual(counted.valueCounts, { "status.errorCode": { "50053 (account locked)": 14, "50126 (invalid username or password)": 8 } });
      // A page shows 25 rows, the counts cover all 70.
      const apps = await executeIntuneChatTool(toolContext(store), "query_cache", { resource: "signIns", select: ["appDisplayName", "id"], limit: 25 });
      assert.deepEqual((apps.result as { valueCounts?: unknown }).valueCounts, { appDisplayName: { Outlook: 46, Teams: 24 } });
      // An unfiltered read that pages gets an overview of the main dimensions.
      const paged = await executeIntuneChatTool(toolContext(store), "query_cache", { resource: "signIns", limit: 25 });
      assert.deepEqual((paged.result as { valueCounts?: Record<string, unknown> }).valueCounts?.appDisplayName, { Outlook: 46, Teams: 24 });
      // A field with more than ten values keeps the most frequent ones and says how many more there are.
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(),
        rows: Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, appDisplayName: i < 9 ? "Top app" : `App ${i}` })) });
      const many = await executeIntuneChatTool(toolContext(store), "query_cache", { resource: "signIns", select: ["appDisplayName"], limit: 1 });
      const manyCounts = (many.result as { valueCounts: Record<string, Record<string, number>> }).valueCounts.appDisplayName!;
      assert.equal(manyCounts["Top app"], 9);
      assert.equal(manyCounts["(12 other values)"], 12);
      // A kept value that reads exactly like the rest's label keeps its count; the label changes (Astra A2 round 4).
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(),
        rows: Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, appDisplayName: i < 9 ? "(12 other values)" : `App ${i}` })) });
      const clash = await executeIntuneChatTool(toolContext(store), "query_cache", { resource: "signIns", select: ["appDisplayName"], limit: 1 });
      const clashCounts = (clash.result as { valueCounts: Record<string, Record<string, number>> }).valueCounts.appDisplayName!;
      assert.equal(clashCounts["(12 other values)"], 9);
      assert.equal(clashCounts["(12 other values, 2)"], 12);
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: new Date().toISOString(), rows });
      // Equality filters, identities and explicit groupBy get no extra counts.
      const plain = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "signIns", where: { appDisplayName: "Teams" }, groupBy: ["status.errorCode"] });
      assert.equal((plain.result as { valueCounts?: unknown }).valueCounts, undefined);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });
});

it("adds isMicrosoft365Group to cached groups so the condition is one filter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-m365-"));
  const store = seededStore(dir, 1);
  try {
    store.replaceGraphResources({
      tenantId: "tenant-1", resource: "groups", label: "Groups", scopeSet: ["GroupMember.Read.All"], refreshedAt: new Date().toISOString(),
      rows: [
        { id: "g1", displayName: "Team", groupTypes: ["Unified"], securityEnabled: false },
        { id: "g2", displayName: "Admins", groupTypes: [], securityEnabled: true },
        { id: "g3", displayName: "Dynamic team", groupTypes: ["Unified", "DynamicMembership"], securityEnabled: true },
      ],
    });
    const both = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "groups", where: { isMicrosoft365Group: true, securityEnabled: true } });
    assert.equal((both.result as { totalCount: number }).totalCount, 1);
    // Groups cached before the field existed get it when the store opens, without a refresh.
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("UPDATE graph_resources SET raw_json = json_remove(raw_json, '$.isMicrosoft365Group'); DELETE FROM graph_cache_schemas;");
    store.close();
    const reopened = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    try {
      const again = await executeIntuneChatTool(toolContext(reopened), "count_cached", { resource: "groups", where: { isMicrosoft365Group: true } });
      assert.equal((again.result as { totalCount: number }).totalCount, 2);
      assert.ok(reopened.graphCacheSchema("tenant-1", "groups")?.fields.some(field => field.path === "isMicrosoft365Group"));
    } finally { reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("refuses grouping by a timestamp and points at a day-window filter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-group-date-"));
  const store = seededStore(dir, 3);
  try {
    const result = await executeIntuneChatTool(toolContext(store), "count_cached", { resource: "managedDevices", groupBy: ["lastSyncDateTime"] });
    assert.match(result.trace.error ?? "", /groupBy lastSyncDateTime counts each timestamp separately\. For a period, filter it instead/);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
