import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { trimObservation } from "./agentic-loop.js";

/** A sign-in record as the cache holds it: about 2,300 characters, most of it nested detail. */
const signIn = (index: number) => ({
  id: `sign-in-${index}`,
  createdDateTime: "2026-12-04T10:00:00Z",
  userPrincipalName: `user${index}@contoso.example`,
  userDisplayName: `User ${index}`,
  appDisplayName: "Office 365 Exchange Online",
  clientAppUsed: "Browser",
  conditionalAccessStatus: "failure",
  ipAddress: "203.0.113.10",
  status: { errorCode: 53003, failureReason: "Access has been blocked by Conditional Access policies.", additionalDetails: "x".repeat(300) },
  location: { city: "Budapest", state: "Budapest", countryOrRegion: "HU", geoCoordinates: { latitude: 47.4979, longitude: 19.0402 } },
  deviceDetail: { deviceId: "", displayName: "", operatingSystem: "Windows 10", browser: "Edge 131.0.0", isCompliant: false, isManaged: false, trustType: "" },
  appliedConditionalAccessPolicies: Array.from({ length: 6 }, (_, policy) => ({ id: `policy-${policy}`, displayName: `Require compliant device ${policy}`, result: "failure", enforcedGrantControls: ["Block"], enforcedSessionControls: [], note: "y".repeat(150) })),
});

const observation = (rows: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({
  tool: "query_cache",
  params: { resource: "signIns" },
  result: { resource: "signIns", scope: `${rows.length} cached signIns`, totalCount: rows.length, returnedRows: rows.length, hasMore: true, nextOffset: rows.length, ...extra, rows },
});

describe("trimObservation", () => {
  it("returns a result that fits unchanged", () => {
    const value = observation([signIn(0)]);
    assert.equal(trimObservation(value, 36_000), value);
  });

  it("keeps rows, with all their fields, when a page of wide records is over the limit", () => {
    const value = observation(Array.from({ length: 25 }, (_, index) => signIn(index)));
    assert.ok(value.length > 36_000, String(value.length));
    const trimmed = trimObservation(value, 36_000);
    assert.ok(trimmed.length <= 36_000, String(trimmed.length));
    const parsed = JSON.parse(trimmed) as { listsCut: Record<string, string>; observation: { result: { returnedRows: number; rows: Array<Record<string, unknown>> } } };
    const rows = parsed.observation.result.rows;
    // The counts still say 25 were returned, so the rows that carry the answer must be there with them.
    assert.equal(parsed.observation.result.returnedRows, 25);
    assert.ok(rows.length >= 5, `${rows.length} rows kept`);
    assert.equal(parsed.listsCut["result.rows"], `${rows.length} of 25 shown`);
    for (const row of rows) assert.deepEqual(Object.keys(row), Object.keys(signIn(0)));
    assert.equal(rows[0]!.userPrincipalName, "user0@contoso.example");
  });

  it("keeps rows under a voice-sized byte limit and says how many of the list are shown", () => {
    const users = Array.from({ length: 50 }, (_, index) => ({ id: `user-${index}`, displayName: `Felhasználó ${index}`, userPrincipalName: `user${index}@contoso.example`, accountEnabled: true, userType: "Member", department: "Értékesítés" }));
    const value = JSON.stringify({ tool: "count_cached", params: { resource: "users", list: true }, result: { resource: "users", totalCount: 500, returnedRows: 50, note: "500 cached rows match. Report the count.", rows: users } });
    const trimmed = trimObservation(value, 3_000, "evidence truncated by voice budget", true);
    assert.ok(Buffer.byteLength(trimmed) <= 3_000, String(Buffer.byteLength(trimmed)));
    const parsed = JSON.parse(trimmed) as { listsCut: Record<string, string>; observation: { result: { totalCount: number; rows: Array<{ displayName: string }> } } };
    assert.equal(parsed.observation.result.totalCount, 500);
    assert.ok(parsed.observation.result.rows.length >= 5, `${parsed.observation.result.rows.length} rows kept`);
    assert.equal(parsed.observation.result.rows[0]!.displayName, "Felhasználó 0");
    assert.match(parsed.listsCut["result.rows"]!, / of 50 shown$/);
  });

  it("drops keys only when lists and text have nothing left to give, and never exceeds the limit", () => {
    const value = observation(Array.from({ length: 25 }, (_, index) => signIn(index)), { note: "n".repeat(4000) });
    for (const limit of [36_000, 6_000, 1_500, 400, 120, 60, 10]) {
      const trimmed = trimObservation(value, limit);
      assert.ok(trimmed.length <= limit || trimmed === JSON.stringify({ _hostNotice: "observation truncated by host; omitted records are not absent, do not infer totals from excerpts" }), `${limit}: ${trimmed.length}`);
      JSON.parse(trimmed);
    }
    // At 6,000 characters whole records still fit beside the counts, each with every field.
    const small = JSON.parse(trimObservation(value, 6_000)) as { observation: { result: { rows: Array<Record<string, unknown>>; totalCount: number } } };
    assert.equal(small.observation.result.totalCount, 25);
    assert.ok(small.observation.result.rows.length >= 1);
    assert.deepEqual(Object.keys(small.observation.result.rows[0]!), Object.keys(signIn(0)));
  });

  it("keeps the largest groups of a breakdown with many values, and their field", () => {
    // "Which users had failed sign-ins" groups by the identifier: one bucket per user, largest first.
    const buckets = Object.fromEntries(Array.from({ length: 1500 }, (_, index) => [`user${index}@contoso.example`, 1500 - index]));
    const value = JSON.stringify({ tool: "count_cached", params: { resource: "signIns", groupBy: ["userPrincipalName"] }, result: { resource: "signIns", totalCount: 4000, groups: { userPrincipalName: buckets } } });
    for (const [limit, bytes] of [[36_000, false], [6_000, true]] as const) {
      const trimmed = trimObservation(value, limit, undefined, bytes);
      assert.ok((bytes ? Buffer.byteLength(trimmed) : trimmed.length) <= limit);
      const parsed = JSON.parse(trimmed) as { listsCut: Record<string, string>; observation: { result: { totalCount: number; groups: { userPrincipalName: Record<string, number> } } } };
      const kept = parsed.observation.result.groups.userPrincipalName;
      assert.equal(parsed.observation.result.totalCount, 4000);
      assert.ok(Object.keys(kept).length >= 10, `${limit}: ${Object.keys(kept).length} groups kept`);
      assert.equal(kept["user0@contoso.example"], 1500);
      assert.equal(parsed.listsCut["result.groups.userPrincipalName"], `${Object.keys(kept).length} of 1500 shown`);
    }
  });

  it("says when a list inside each row was cut", () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({ id: `row-${index}`, policies: Array.from({ length: 40 }, (_, policy) => ({ id: `p${policy}`, note: "n".repeat(40) })) }));
    const parsed = JSON.parse(trimObservation(JSON.stringify({ result: { rows } }), 20_000)) as { listsCut: Record<string, string>; observation: { result: { rows: Array<{ policies: unknown[] }> } } };
    const shown = parsed.observation.result.rows[0]!.policies.length;
    assert.ok(shown < 40);
    assert.equal(parsed.listsCut["result.rows.policies"], `first ${shown} of each shown`);
    assert.match(parsed.listsCut["result.rows"]!, / of 30 shown$/);
  });

  it("shortens text that is not JSON", () => {
    const trimmed = trimObservation("z".repeat(5000), 500);
    assert.ok(trimmed.length <= 500);
    assert.match(JSON.parse(trimmed).observation, /\[truncated\]$/);
  });
});
