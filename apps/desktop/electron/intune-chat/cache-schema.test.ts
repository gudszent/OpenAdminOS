import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { buildCacheSchema, filterableSchemaPaths, formatCacheSchema, forwardableGroups, HOST_BUCKETS } from "./cache-schema.js";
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

  it("never lists values of identifying fields, and keeps category values", () => {
    const row = (n: number) => ({
      deviceName: `LAPTOP-${n}`, givenName: `Anna${n}`, surname: `Kovacs${n}`, ipAddress: `10.0.0.${n}`,
      wiFiMacAddress: `00:11:22:33:44:5${n}`, serialNumber: `SN${n}`, imei: `35${n}`, azureADDeviceId: `dev-${n}`,
      enrollmentProfileName: `Profile ${n}`, contact: `user${n}@contoso.example`, origin: `192.168.1.${n}`,
      initiatedBy: { user: { userPrincipalName: `u${n}@contoso.example`, clientIP: `10.1.1.${n}` }, app: { servicePrincipalName: `App ${n}` } },
      operatingSystem: n ? "Windows" : "iOS", complianceState: "compliant", ownership: "corporate",
      appDisplayName: "Microsoft Teams", activityDisplayName: "Delete user", status: { errorCode: 50126 },
    });
    const schema = buildCacheSchema([row(0), row(1)]);
    const byPath = new Map(schema.fields.map(field => [field.path, field]));
    for (const path of ["deviceName", "givenName", "surname", "ipAddress", "wiFiMacAddress", "serialNumber", "imei", "azureADDeviceId",
      "enrollmentProfileName", "contact", "origin", "initiatedBy.user.userPrincipalName", "initiatedBy.user.clientIP", "initiatedBy.app.servicePrincipalName"]) {
      assert.equal(byPath.get(path)?.values, undefined, path);
      assert.deepEqual(byPath.get(path)?.types, ["text"], path);
    }
    assert.deepEqual(byPath.get("operatingSystem")?.values, ["iOS", "Windows"]);
    assert.deepEqual(byPath.get("complianceState")?.values, ["compliant"]);
    assert.deepEqual(byPath.get("ownership")?.values, ["corporate"]);
    assert.deepEqual(byPath.get("appDisplayName")?.values, ["Microsoft Teams"]);
    assert.deepEqual(byPath.get("activityDisplayName")?.values, ["Delete user"]);
    assert.deepEqual(byPath.get("status.errorCode")?.values, [50126]);
  });

  it("keeps IPv6, MAC, people references, coordinates and object IDs out of value lists", () => {
    const guid = (n: number) => `0000000${n}-1111-2222-3333-444444444444`;
    const row = (n: number) => ({
      ipAddressFromResourceProvider: `2001:db8::${n}`, origin: `fe80::1:${n}`, source: `1:2:3:4:5:6:7:${n}`,
      hardwareInformation: { wifiMac: `00:1a:2b:3c:4d:5${n}`, port: `AA-BB-CC-DD-EE-0${n}` },
      owner: `Owner ${n}`, manager: { displayName: `Boss ${n}` }, deviceOwner: `Person ${n}`, onPremisesSid: `S-1-5-21-${n}`,
      membershipRule: `(user.userPrincipalName -eq "u${n}@contoso.example")`, faxNumber: `+36 1 ${n}`,
      location: { geoCoordinates: { latitude: 47.5 + n, longitude: 19 + n, altitude: n } },
      conditions: { users: { includeUsers: n ? [guid(n), "All"] : [guid(n)], excludeUsers: [guid(n)] } },
      agentVersion: `1.409.12${n}.0`, startTime: `10:3${n}:00`,
    });
    const byPath = new Map(buildCacheSchema([row(0), row(1)]).fields.map(field => [field.path, field]));
    for (const path of ["ipAddressFromResourceProvider", "origin", "source", "hardwareInformation.wifiMac", "hardwareInformation.port", "owner", "deviceOwner",
      "onPremisesSid", "membershipRule", "faxNumber", "location.geoCoordinates.latitude", "location.geoCoordinates.longitude",
      "location.geoCoordinates.altitude", "conditions.users.excludeUsers"]) {
      assert.equal(byPath.get(path)?.values, undefined, path);
    }
    assert.equal(byPath.get("manager")?.types[0], "object");
    // "All" stays next to the object IDs, which are dropped; four-part versions and times are not addresses.
    assert.deepEqual(byPath.get("conditions.users.includeUsers")?.values, ["All"]);
    assert.deepEqual(byPath.get("conditions.users.includeUsers")?.counts, [1]);
    assert.equal(byPath.get("conditions.users.includeUsers")?.hasObjectIds, true);
    const card = formatCacheSchema("conditionalAccessPolicies", buildCacheSchema([row(0), row(1)]));
    assert.match(card, /^  conditions\.users\.includeUsers: list, values "All" and object IDs$/m);
    assert.match(card, /^  conditions\.users\.excludeUsers: list, values are object IDs$/m);
    assert.doesNotMatch(card, /0000000\d-1111/);
    assert.deepEqual(byPath.get("agentVersion")?.values, ["1.409.120.0", "1.409.121.0"]);
    assert.deepEqual(byPath.get("startTime")?.values, ["10:30:00", "10:31:00"]);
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

describe("forwardableGroups", () => {
  it("lists and forwards department and officeLocation, and withholds companyName", () => {
    const schema = buildCacheSchema([
      { department: "Legal", officeLocation: "Building 2", companyName: "Contoso Ltd" },
      { department: "Sales", officeLocation: "Building 3", companyName: "Fabrikam Inc" },
    ]);
    const byPath = new Map(schema.fields.map(field => [field.path, field]));
    assert.deepEqual(byPath.get("department")?.values, ["Legal", "Sales"]);
    assert.deepEqual(byPath.get("officeLocation")?.values, ["Building 2", "Building 3"]);
    assert.equal(byPath.get("companyName")?.values, undefined);
    assert.deepEqual(
      forwardableGroups(schema, { department: { Legal: 1, Sales: 1 }, officeLocation: { "Building 2": 1 }, companyName: { "Contoso Ltd": 1 } }),
      { groups: { department: { Legal: 1, Sales: 1 }, officeLocation: { "Building 2": 1 } }, withheld: { companyName: 1 } },
    );
  });

  it("passes listed values and the keys their builder marked, never a key judged by its text (Astra A2 round 3)", () => {
    const schema = buildCacheSchema([{ scope: "All" }, { scope: "5e171ae1-0000-4000-8000-00000000a2a1" }, { userPrincipalName: "a@contoso.example" }]);
    const marked = Object.defineProperty({ All: 3, "(2 other values)": 4 }, HOST_BUCKETS, { value: new Set(["(2 other values)"]) });
    assert.deepEqual(forwardableGroups(schema, { scope: marked }), { groups: { scope: { All: 3, "(2 other values)": 4 } }, withheld: {} });
    assert.deepEqual(forwardableGroups(schema, { scope: { All: 3, "(2 other values)": 4, "5e171ae1-0000-4000-8000-00000000a2a1": 1, "not reported": 2 } }), { groups: { scope: { All: 3 } }, withheld: { scope: 3 } });
    assert.deepEqual(forwardableGroups(schema, { userPrincipalName: Object.defineProperty({ "a@contoso.example": 1, "(1 other values)": 1 }, HOST_BUCKETS, { value: new Set(["(1 other values)"]) }) }), { groups: {}, withheld: { userPrincipalName: 2 } });
  });
});
