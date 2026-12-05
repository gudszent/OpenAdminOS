import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { countAnswer } from "./count-answer.js";

describe("code-written count answers", () => {
  const snapshot = { rows: 32 };
  const base = { question: "How many Entra devices are hybrid joined?", label: "Entra devices", grouped: false };

  it("states a filtered count with the cache size and the value's meaning", () => {
    assert.equal(
      countAnswer({ ...base, params: { resource: "entraDevices", where: { trustType: "ServerAd" } }, result: { totalCount: 6, exact: true, snapshot } }),
      '6 of 32 Entra devices match trustType is "ServerAd" (Microsoft Entra hybrid joined).',
    );
    assert.equal(countAnswer({ ...base, params: { resource: "entraDevices" }, result: { totalCount: 32, exact: true, snapshot } }), "32 Entra devices are cached.");
  });

  it("says no rows match, with the cache size, and words day windows", () => {
    assert.equal(
      countAnswer({ ...base, params: { resource: "entraDevices", where: { approximateLastSignInDateTime: { olderThanDays: 90 }, accountEnabled: false } }, result: { totalCount: 0, exact: true, snapshot } }),
      "No Entra devices match approximateLastSignInDateTime older than 90 days and accountEnabled is false. The cache holds 32 rows.",
    );
  });

  it("writes a grouped count with the largest group first, all ties named, and rows with no value", () => {
    const answer = countAnswer({
      question: "Which application had the most sign-ins?", label: "Sign-in logs", grouped: true,
      params: { resource: "signIns", groupBy: ["appDisplayName"] },
      result: { totalCount: 74, exact: true, snapshot: { rows: 74 }, groups: { appDisplayName: { "Azure Portal": 7, OpenAdminOS: 12, "Office365 Shell WCSS-Client": 12 } }, coverage: "All entries from the 7 days before refreshedAt.", missingValues: [{ field: "appDisplayName", rows: 2 }] },
    });
    assert.equal(answer, [
      "74 Sign-in logs are cached.",
      "The most: OpenAdminOS and Office365 Shell WCSS-Client (12 each).",
      "By appDisplayName: OpenAdminOS 12, Office365 Shell WCSS-Client 12, Azure Portal 7.",
      "2 more have no appDisplayName value and are not counted.",
      "All entries from the 7 days before the last refresh.",
    ].join("\n\n"));
  });

  it("names a bucket with no value and compacts many equal groups", () => {
    const cities = countAnswer({ question: "Show the number of sign-ins per city.", label: "Sign-in logs", grouped: true, params: { resource: "signIns", groupBy: ["location.city"] }, result: { totalCount: 5, exact: true, snapshot: { rows: 5 }, groups: { "location.city": { Fot: 3, "": 2 } } } });
    assert.match(cities ?? "", /By location\.city: Fot 3, \(no value\) 2\./);
    const apps = countAnswer({ question: "Which detected app is installed on the most devices?", label: "Detected apps", grouped: true, params: { resource: "detectedApps", groupBy: ["displayName"] }, result: { totalCount: 7, exact: true, snapshot: { rows: 7 }, groups: { displayName: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 } } } });
    assert.equal(apps, "7 Detected apps are cached.\n\nEach of the 7 displayName values has 1; none stands out.");
  });

  it("leaves a result that needs judgement to the model", () => {
    const params = { resource: "detectedApps", where: { publisher: "Microsoft" } };
    // A diagnosed zero, a wider text match and a pinned group each offer another reading of the query.
    assert.equal(countAnswer({ ...base, params, result: { totalCount: 0, exact: true, correctedCount: 5 } }), undefined);
    assert.equal(countAnswer({ ...base, params, result: { totalCount: 2, exact: true, widerMatches: [{ field: "publisher", equal: 2, containing: 103 }] } }), undefined);
    assert.equal(countAnswer({ ...base, params, result: { totalCount: 2, exact: true, comparison: {} } }), undefined);
    // A grouped call on a plain count question, and a plain count on a grouped question, are not what was asked.
    assert.equal(countAnswer({ ...base, params: { resource: "signIns", groupBy: ["location.city"] }, result: { totalCount: 7, exact: true, groups: { "location.city": { Budapest: 7 } } } }), undefined);
    assert.equal(countAnswer({ ...base, grouped: true, params: { resource: "signIns" }, result: { totalCount: 7, exact: true } }), undefined);
    // "The most" where the rows carry a numeric measure may be about that measure, not about group sizes.
    assert.equal(countAnswer({ question: "Which detected app is installed on the most devices?", label: "Detected apps", grouped: true, params: { resource: "detectedApps", groupBy: ["displayName"] }, result: { totalCount: 2, exact: true, groups: { displayName: { Edge: 1, Teams: 1 } }, extremes: { deviceCount: {} } } }), undefined);
    // A question with several parts needs more than one count.
    assert.equal(countAnswer({ ...base, question: "How many users and groups do we have?", params: { resource: "users" }, result: { totalCount: 33, exact: true, snapshot } }), undefined);
    // Nothing cached is not a count.
    assert.equal(countAnswer({ ...base, params, result: { cached: false } }), undefined);
  });
});
