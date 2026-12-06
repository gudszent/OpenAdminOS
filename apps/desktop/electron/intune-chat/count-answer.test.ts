import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cacheTableCaption } from "./cache-table.js";
import { conditionPhrase, countAnswer } from "./count-answer.js";

describe("code-written count answers", () => {
  const snapshot = { rows: 32 };
  const base = { label: "Entra devices" };

  it("states a filtered count with the cache size and the value's meaning", () => {
    assert.equal(
      countAnswer({ ...base, params: { resource: "entraDevices", where: { trustType: "ServerAd" } }, result: { totalCount: 6, exact: true, snapshot } }),
      '6 of 32 Entra devices have trust type "ServerAd" (Microsoft Entra hybrid joined).',
    );
    // The writer only words a result: whether an unfiltered count answers the question is the coverage check's call.
    assert.equal(countAnswer({ ...base, params: { resource: "entraDevices" }, result: { totalCount: 32, exact: true, snapshot } }), "32 Entra devices are cached.");
  });

  it("says no rows match, with the cache size, and words day windows", () => {
    assert.equal(
      countAnswer({ ...base, params: { resource: "entraDevices", where: { approximateLastSignInDateTime: { olderThanDays: 90 }, accountEnabled: false } }, result: { totalCount: 0, exact: true, snapshot } }),
      "None of the cached Entra devices have account enabled set to no and have a last sign-in more than 90 days ago. The cache holds 32 rows.",
    );
  });

  it("writes a grouped count with the largest group first, all ties named, and rows with no value", () => {
    const result = { totalCount: 74, exact: true, snapshot: { rows: 74 }, groups: { appDisplayName: { "Azure Portal": 7, OpenAdminOS: 12, "Office365 Shell WCSS-Client": 12 } }, coverage: "All entries from the 7 days before refreshedAt.", missingValues: [{ field: "appDisplayName", rows: 2 }] };
    const params = { resource: "signIns", groupBy: ["appDisplayName"] };
    assert.equal(countAnswer({ label: "Sign-in logs", rank: "most", params, result }), [
      "74 Sign-in logs are cached.",
      "The most: OpenAdminOS and Office365 Shell WCSS-Client (12 each).",
      "By app: OpenAdminOS 12, Office365 Shell WCSS-Client 12, Azure Portal 7.",
      "2 more have no app value and are not counted.",
      "All entries from the 7 days before the last refresh.",
    ].join("\n\n"));
    // The ranking comes from the coverage check, never from rereading the question: a split names no winner.
    assert.doesNotMatch(countAnswer({ label: "Sign-in logs", params, result }) ?? "", /The most|The fewest/);
    assert.match(countAnswer({ label: "Sign-in logs", rank: "fewest", params, result }) ?? "", /The fewest: Azure Portal \(7\)\./);
  });

  it("keeps rows with no value out of the groups, and never ranks them", () => {
    // SQL puts rows with no value into "not reported"; the result counts them apart. Ten of them are not the winner.
    const missing = countAnswer({ label: "Sign-in logs", rank: "most", params: { resource: "signIns", groupBy: ["location.city"] }, result: { totalCount: 16, exact: true, snapshot: { rows: 16 }, groups: { "location.city": { "not reported": 10, Budapest: 6 } }, missingGroups: { "location.city": 10 } } });
    assert.equal(missing, "16 Sign-in logs are cached.\n\nThe most: Budapest (6).\n\nBy city: Budapest 6.\n\n10 have no city value.");
    // A real value with that text keeps its own rows: 3 of the 5 in the bucket are rows with no value.
    const literal = countAnswer({ label: "Sign-in logs", params: { resource: "signIns", groupBy: ["location.city"] }, result: { totalCount: 9, exact: true, snapshot: { rows: 9 }, groups: { "location.city": { "not reported": 5, Fot: 4 } }, missingGroups: { "location.city": 3 } } });
    assert.match(literal ?? "", /By city: Fot 4, not reported 2\.\n\n3 have no city value\./);
    // An empty text is no value either.
    const empty = countAnswer({ label: "Sign-in logs", params: { resource: "signIns", groupBy: ["location.city"] }, result: { totalCount: 5, exact: true, snapshot: { rows: 5 }, groups: { "location.city": { Fot: 3, "": 2 } } } });
    assert.match(empty ?? "", /By city: Fot 3\.\n\n2 have no city value\./);
    const none = countAnswer({ label: "Sign-in logs", rank: "most", params: { resource: "signIns", groupBy: ["location.city"] }, result: { totalCount: 4, exact: true, snapshot: { rows: 4 }, groups: { "location.city": { "not reported": 4 } }, missingGroups: { "location.city": 4 } } });
    assert.match(none ?? "", /None of them has a city value, so there are no groups to compare\./);
  });

  it("compacts many equal groups in a split, and leaves a ranking of one-row groups to the model", () => {
    const groups = { displayName: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 } };
    const params = { resource: "detectedApps", groupBy: ["displayName"] };
    assert.equal(countAnswer({ label: "Detected apps", params, result: { totalCount: 7, exact: true, snapshot: { rows: 7 }, groups } }), "7 Detected apps are cached.\n\nEach of the 7 name values has 1; none stands out.");
    // "Installed on the most devices" grouped by name gives one row per app: that says nothing about device counts.
    assert.equal(countAnswer({ label: "Detected apps", rank: "most", params, result: { totalCount: 7, exact: true, snapshot: { rows: 7 }, groups } }), undefined);
  });

  it("leaves out groups the question did not ask for", () => {
    const result = { totalCount: 4, exact: true, snapshot: { rows: 30 }, groups: { operatingSystem: { Android: 4 } }, comparison: { operatingSystem: { Android: 4, Windows: 20 } } };
    const params = { resource: "managedDevices", where: { operatingSystem: "Android", complianceState: "compliant" }, groupBy: ["operatingSystem"] };
    assert.equal(countAnswer({ label: "Intune managed devices", plain: true, params, result }), '4 of 30 Intune managed devices have OS "Android" and have compliance state "compliant".');
    // Asked for as a split, the pinned group needs the comparison read: the model's.
    assert.equal(countAnswer({ label: "Intune managed devices", params, result }), undefined);
  });

  it("keeps a label that only looks like a number as it is written", () => {
    const answer = countAnswer({ label: "Users", params: { resource: "users", groupBy: ["department"] }, result: { totalCount: 3, exact: true, snapshot: { rows: 3 }, groups: { department: { "1": 2, "01": 1 } } } });
    assert.match(answer ?? "", /By department: 1 2, 01 1\./);
  });

  it("says where a counted grant control is only one option", () => {
    const answer = countAnswer({ label: "Conditional Access policies", params: { resource: "conditionalAccessPolicies", where: { "grantControls.builtInControls": { contains: "mfa" } } }, result: { totalCount: 4, exact: true, snapshot: { rows: 8 }, grantAlternatives: { rows: 1, names: ["Require MFA or compliant device"], note: "host note" } } });
    assert.match(answer ?? "", /^4 of 8 Conditional Access policies have a grant control containing "mfa" \(require multifactor authentication\)\.\n\nIn 1 of them the grant operator is OR with other controls, so that control is one option there, not a requirement: Require MFA or compliant device\.$/);
    // Not checked for every policy: no sentence can be written, the model reads the note.
    assert.equal(countAnswer({ label: "Conditional Access policies", params: { resource: "conditionalAccessPolicies", where: { "grantControls.builtInControls": { contains: "mfa" } } }, result: { totalCount: 400, exact: true, grantAlternatives: { note: "not checked" } } }), undefined);
  });

  it("leaves a result that needs judgement to the model", () => {
    const params = { resource: "detectedApps", where: { publisher: "Microsoft" } };
    // A diagnosed zero, a wider text match and a pinned group each offer another reading of the query.
    assert.equal(countAnswer({ ...base, params, result: { totalCount: 0, exact: true, correctedCount: 5 } }), undefined);
    assert.equal(countAnswer({ ...base, params, result: { totalCount: 2, exact: true, widerMatches: [{ field: "publisher", equal: 2, containing: 103 }] } }), undefined);
    assert.equal(countAnswer({ ...base, params, result: { totalCount: 2, exact: true, comparison: {} } }), undefined);
    // A ranking needs a grouped count; two grouped fields are two separate splits, not their combinations.
    assert.equal(countAnswer({ ...base, rank: "most", params: { resource: "signIns" }, result: { totalCount: 7, exact: true } }), undefined);
    assert.equal(countAnswer({ ...base, params: { resource: "signIns", groupBy: ["location.city", "appDisplayName"] }, result: { totalCount: 7, exact: true, groups: { "location.city": { Budapest: 7 }, appDisplayName: { Teams: 7 } } } }), undefined);
    // A zero for a display name in a principal name field: the name was not resolved, so it is no answer.
    assert.equal(countAnswer({ label: "Sign-in logs", params: { resource: "signIns", where: { userPrincipalName: "Alex Kim" } }, result: { totalCount: 0, exact: true, snapshot } }), undefined);
    // Nothing cached is not a count.
    assert.equal(countAnswer({ ...base, params, result: { cached: false } }), undefined);
  });
});

describe("conditions in code-written copy (e2e D4)", () => {
  it("words filters plainly: no field path, operator or ISO date", () => {
    assert.equal(conditionPhrase([{ field: "status.errorCode", op: "neq", value: 0 }]), "failed");
    assert.equal(conditionPhrase([{ field: "status.errorCode", op: "eq", value: 0 }]), "succeeded");
    assert.equal(conditionPhrase([{ field: "location.city", op: "eq", value: "Budapest" }, { field: "status.errorCode", op: "neq", value: 0 }]), 'failed and have city "Budapest"');
    assert.equal(conditionPhrase([{ field: "lastSyncDateTime", op: "lt", value: "2026-11-06T00:00:00.000Z" }], { one: true }), "has a last sync before 6 Nov 2026");
    assert.equal(conditionPhrase([
      { field: "createdDateTime", op: "gte", value: "2026-11-29T16:32:00.000Z" },
      { field: "createdDateTime", op: "lte", value: "2026-12-06T16:32:00.000Z" },
    ]), "have a time from 29 Nov 2026 16:32 UTC to 6 Dec 2026 16:32 UTC");
    // Excluded endpoints keep "after"/"before" (Astra D4).
    assert.equal(conditionPhrase([
      { field: "createdDateTime", op: "gt", value: "2026-11-29T00:00:00.000Z" },
      { field: "createdDateTime", op: "lt", value: "2026-12-06T00:00:00.000Z" },
    ]), "have a time after 29 Nov 2026 and before 6 Dec 2026");
    assert.equal(conditionPhrase([
      { field: "createdDateTime", op: "gte", value: "2026-11-29T00:00:00.000Z" },
      { field: "createdDateTime", op: "lt", value: "2026-12-06T00:00:00.000Z" },
    ]), "have a time on or after 29 Nov 2026 and before 6 Dec 2026");
    assert.equal(conditionPhrase([{ field: "deviceDetail.isManaged", op: "eq", value: false }]), "have managed device set to no");
    assert.equal(conditionPhrase([]), "");
    // The article follows the word as said (review D4).
    assert.equal(conditionPhrase([{ field: "appDisplayName", op: "contains", value: "Teams" }]), 'have an app containing "Teams"');
    assert.equal(conditionPhrase([{ field: "ipAddress", op: "startsWith", value: "10" }], { one: true }), 'has an IP address starting with "10"');
    // A cached table's caption is worded the same way; the app filters keep their own words.
    assert.equal(cacheTableCaption([{ field: "status.errorCode", op: "neq", value: 0 }, { field: "createdDateTime", op: "gte", value: "2026-11-29T00:00:00.000Z" }]), "Rows that failed and have a time on or after 29 Nov 2026");
    assert.equal(cacheTableCaption([{ field: "appPlatform", op: "eq", value: "Windows" }]), "Windows apps");
    assert.equal(cacheTableCaption(), "All cached rows");
    for (const phrase of [
      conditionPhrase([{ field: "riskLevelAggregated", op: "neq", value: "none" }, { field: "appDisplayName", op: "contains", value: "Teams" }]),
      conditionPhrase([{ field: "status.errorCode", op: "eq", value: 50126 }, { field: "userPrincipalName", op: "eq", value: null }]),
    ]) assert.doesNotMatch(phrase, /\.\w|\b(?:eq|neq|gte?|lte?|startsWith)\b|\d{4}-\d\d-\d\dT/, phrase);
  });
});
