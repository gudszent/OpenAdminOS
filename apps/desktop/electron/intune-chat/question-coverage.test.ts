import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { knownTerms, questionWindow } from "./agentic-loop.js";
import type { CacheSchema } from "./cache-schema.js";
import { questionCoverage } from "./question-coverage.js";

type Params = { where?: Record<string, unknown>; groupBy?: string[] };

const SCHEMAS: Record<string, CacheSchema> = {
  signIns: { rows: 40, fields: [
    { path: "appDisplayName", types: ["text"], filled: 40, values: ["Azure Portal", "Microsoft Teams", "Office 365 Exchange Online"] },
    { path: "resourceDisplayName", types: ["text"], filled: 40, values: ["Microsoft Graph", "Office 365 Exchange Online"] },
    { path: "location.city", types: ["text"], filled: 40, values: ["Budapest", "Vienna"] },
    { path: "status.errorCode", types: ["number"], filled: 40, values: [0, 50126] },
  ] },
  detectedApps: { rows: 18, fields: [{ path: "displayName", types: ["text"], filled: 18 }, { path: "deviceCount", types: ["number"], filled: 18 }, { path: "publisher", types: ["text"], filled: 18 }] },
  configurationPolicies: { rows: 9, fields: [{ path: "name", types: ["text"], filled: 9 }, { path: "settingCount", types: ["number"], filled: 9, values: [4, 12, 30] }, { path: "platforms", types: ["text"], filled: 9, values: ["macOS", "windows10"] }] },
};

/** The check as the loop runs it: the question's known terms and day window, and the call the model wrote. */
function cover(question: string, resource: string, params: Params = {}) {
  const window = questionWindow(question, resource as never);
  return questionCoverage({ question, resource, where: params.where, groupBy: params.groupBy ?? [], terms: knownTerms(question), ...(SCHEMAS[resource] ? { schema: SCHEMAS[resource] } : {}), ...(window ? { window } : {}) });
}

describe("whether a count covers the question", () => {
  it("accepts a call whose filters are the question's conditions", () => {
    const covered: Array<[string, string, Params]> = [
      ["How many managed devices do we have?", "managedDevices", {}],
      ["How many Windows devices are noncompliant?", "managedDevices", { where: { operatingSystem: "Windows", complianceState: "noncompliant" } }],
      ["How many non-compliant devices are there?", "managedDevices", { where: { complianceState: "noncompliant" } }],
      ["How many devices are not encrypted?", "managedDevices", { where: { isEncrypted: false } }],
      ["How many of our Windows devices are unencrypted?", "managedDevices", { where: { operatingSystem: "Windows", isEncrypted: false } }],
      ["How many user accounts are disabled?", "users", { where: { accountEnabled: false } }],
      ["How many guest users are in the tenant?", "users", { where: { userType: "Guest" } }],
      ["How many Entra devices are hybrid joined?", "entraDevices", { where: { trustType: "ServerAd" } }],
      ["How many managed identities are there?", "servicePrincipals", { where: { servicePrincipalType: "ManagedIdentity" } }],
      ["How many sign-ins failed?", "signIns", { where: { "status.errorCode": { neq: 0 } } }],
      ["How many sign-ins succeeded?", "signIns", { where: { "status.errorCode": 0 } }],
      ["How many sign-ins did not come from Budapest?", "signIns", { where: { "location.city": { neq: "Budapest" } } }],
      ["How many sign-ins were there to Microsoft Teams?", "signIns", { where: { appDisplayName: "Microsoft Teams" } }],
      ["How many sign-ins came from unmanaged devices?", "signIns", { where: { "deviceDetail.isManaged": false } }],
      ["How many devices have not synced in the last 30 days?", "managedDevices", { where: { lastSyncDateTime: { olderThanDays: 30 } } }],
      ["How many devices have not synced for at least 30 days?", "managedDevices", { where: { lastSyncDateTime: { olderThanDays: 30 } } }],
      ["How many devices were enrolled in the last 90 days?", "managedDevices", { where: { enrolledDateTime: { withinLastDays: 90 } } }],
      ["How many Conditional Access policies are enabled?", "conditionalAccessPolicies", { where: { state: "enabled" } }],
      ["How many high severity alerts do we have?", "securityAlerts", { where: { severity: "high" } }],
      ["Break down our managed devices by operating system.", "managedDevices", { groupBy: ["operatingSystem"] }],
      ["Show the number of sign-ins per city.", "signIns", { groupBy: ["location.city"] }],
    ];
    for (const [question, resource, params] of covered) assert.deepEqual(cover(question, resource, params), { covered: true }, question);
  });

  it("covers 'which users failed to sign in' only with the count grouped by user (e2e D1)", () => {
    const question = "Which users failed to sign in in the last 14 days?";
    const where = { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 14 } };
    assert.deepEqual(cover(question, "signIns", { where, groupBy: ["userPrincipalName"] }), { covered: true });
    // The matching rows alone are sign-ins, not users.
    assert.equal(cover(question, "signIns", { where }).covered, false);
    // Not an idle period: users not signed in for 90 days are not sign-ins older than 90 days.
    assert.equal(cover("Which users have not signed in for 90 days?", "signIns", { where: { createdDateTime: { olderThanDays: 90 } }, groupBy: ["userPrincipalName"] }).covered, false);
  });

  it("takes a listing verb and 'all' at the start as asking for the rows (e2e D2)", () => {
    assert.deepEqual(cover("List all sign-ins in the last 30 days", "signIns", { where: { createdDateTime: { withinLastDays: 30 } } }), { covered: true });
    assert.deepEqual(cover("Show me all failed sign-ins", "signIns", { where: { "status.errorCode": { neq: 0 } } }), { covered: true });
    assert.deepEqual(cover("List the sign-ins that failed", "signIns", { where: { "status.errorCode": { neq: 0 } } }), { covered: true });
    // Elsewhere "all" is not a listing word, and a listing verb still needs every condition.
    assert.equal(cover("How many sign-ins came from all of Budapest?", "signIns", { where: { "location.city": "Budapest" } }).covered, false);
    assert.equal(cover("List all failed sign-ins", "signIns", {}).covered, false);
  });

  it("reads the ranking from the wording, for the field the question ranks", () => {
    assert.deepEqual(cover("Which city saw the most failed sign-ins?", "signIns", { where: { "status.errorCode": { neq: 0 } }, groupBy: ["location.city"] }), { covered: true, rank: "most" });
    assert.deepEqual(cover("Which application had the most sign-ins?", "signIns", { groupBy: ["appDisplayName"] }), { covered: true, rank: "most" });
    assert.deepEqual(cover("Which ownership type has the fewest devices?", "managedDevices", { groupBy: ["managedDeviceOwnerType"] }), { covered: true, rank: "fewest" });
    // "At least" compares a number: it ranks nothing.
    assert.deepEqual(cover("How many devices have not synced for at least 30 days?", "managedDevices", { where: { lastSyncDateTime: { olderThanDays: 30 } } }), { covered: true });
  });

  it("declines a call that leaves a condition of the question out", () => {
    const declined: Array<[string, string, Params]> = [
      // The reproduced failure: an exact count of all sign-ins is not the count of the successful ones.
      ["How many sign-ins succeeded?", "signIns", {}],
      ["How many Entra devices are hybrid joined?", "entraDevices", {}],
      ["How many Windows devices are noncompliant?", "managedDevices", { where: { operatingSystem: "Windows" } }],
      ["How many guests signed in during the last 7 days?", "users", { where: { userType: "Guest" } }],
      ["How many users do we have? How many groups?", "users", {}],
      ["How many users and groups do we have?", "users", {}],
      ["How many distinct users signed in?", "signIns", {}],
      // A later, unfiltered retry is checked like the first call.
      ["How many security alerts are still unresolved?", "securityAlerts", {}],
    ];
    for (const [question, resource, params] of declined) assert.equal(cover(question, resource, params).covered, false, question);
  });

  it("declines a filter that is not the one the wording means", () => {
    const declined: Array<[string, string, Params]> = [
      ["How many Entra devices are hybrid joined?", "entraDevices", { where: { trustType: "AzureAd" } }],
      ["How many sign-ins failed?", "signIns", { where: { "status.errorCode": 0 } }],
      ["How many sign-ins failed because of a wrong password?", "signIns", { where: { "status.errorCode": { neq: 0 } } }],
      ["How many devices are not encrypted?", "managedDevices", { where: { isEncrypted: true } }],
      ["How many devices are encrypted?", "managedDevices", { where: { isEncrypted: false } }],
      ["How many Windows devices are noncompliant?", "managedDevices", { where: { operatingSystem: "Windows", complianceState: "compliant" } }],
      ["How many sign-ins came from Budapest?", "signIns", { where: { "location.city": { neq: "Budapest" } } }],
      ["How many sign-ins did not come from Budapest?", "signIns", { where: { "location.city": "Budapest" } }],
      ["How many detected apps are installed on at least 10 devices?", "detectedApps", { where: { deviceCount: { gt: 10 } } }],
      ["How many devices have not synced for at least 30 days?", "managedDevices", { where: { lastSyncDateTime: { olderThanDays: 60 } } }],
      ["How many devices have not synced in the last 30 days?", "managedDevices", { where: { lastSyncDateTime: { withinLastDays: 30 } } }],
      ["How many devices have not synced in the last 30 days?", "managedDevices", { where: { enrolledDateTime: { olderThanDays: 30 } } }],
    ];
    for (const [question, resource, params] of declined) assert.equal(cover(question, resource, params).covered, false, `${question} ${JSON.stringify(params)}`);
  });

  it("declines a filter or grouping the question does not ask for", () => {
    const declined: Array<[string, string, Params]> = [
      ["How many Android phones are owned by the company?", "managedDevices", { where: { operatingSystem: "Android", managedDeviceOwnerType: "company" }, groupBy: ["operatingSystem"] }],
      ["Show the number of sign-ins per city.", "signIns", { groupBy: ["location.city", "appDisplayName"] }],
      ["Show the number of sign-ins per city.", "signIns", { groupBy: ["appDisplayName"] }],
    ];
    for (const [question, resource, params] of declined) assert.equal(cover(question, resource, params).covered, false, `${question} ${JSON.stringify(params)}`);
  });

  it("takes the total of a plain count whose call groups by a field nobody asked about", () => {
    // The 4B adds groupBy to plain counts; the total is the same count, and the groups are left out of the answer.
    assert.deepEqual(cover("How many managed devices do we have?", "managedDevices", { groupBy: ["operatingSystem"] }), { covered: true, plain: true });
    assert.deepEqual(cover("How many devices have not synced for at least 30 days?", "managedDevices", { where: { lastSyncDateTime: { olderThanDays: 30 } }, groupBy: ["deviceName"] }), { covered: true, plain: true });
    assert.deepEqual(cover("How many Android devices are compliant?", "managedDevices", { where: { operatingSystem: "Android", complianceState: "compliant" }, groupBy: ["operatingSystem"] }), { covered: true, plain: true });
    // A question that does ask for a split is not a plain count.
    assert.equal(cover("Show the number of sign-ins per city.", "signIns", { groupBy: ["appDisplayName"] }).covered, false);
  });

  it("names the filters the question has no words for, when it is covered without them", () => {
    // Seen in the app on the real tenant: the sign-ins outside Budapest, counted among the failed ones with a name only.
    assert.deepEqual(cover("How many sign-ins did not come from Budapest?", "signIns", { where: { "location.city": { neq: "Budapest" }, "status.errorCode": { neq: 0 }, userPrincipalName: { neq: "" } } }), { covered: true, drop: ["status.errorCode", "userPrincipalName"] });
    assert.deepEqual(cover("How many managed devices do we have?", "managedDevices", { where: { operatingSystem: "Windows" } }), { covered: true, drop: ["operatingSystem"] });
    assert.deepEqual(cover("How many guest users are in the tenant?", "users", { where: { userType: "Guest", accountEnabled: true } }), { covered: true, drop: ["accountEnabled"] });
    // Words of the question that only the extra filter could mean are not accounted for: the model keeps the answer.
    assert.equal(cover("How many personally owned devices are enrolled?", "managedDevices", { where: { managedDeviceOwnerType: "personal" } }).covered, false);
    assert.equal(cover("How many of the Conditional Access policies are turned off?", "conditionalAccessPolicies", { where: { state: "disabled" } }).covered, false);
    assert.equal(cover("How many directory audit events failed?", "directoryAudits", { where: { result: "failure" } }).covered, false);
    // A filter the wording contradicts is not an addition: it is a wrong filter.
    assert.equal(cover("How many devices are not encrypted?", "managedDevices", { where: { isEncrypted: true } }).covered, false);
    assert.equal(cover("How many sign-ins failed?", "signIns", { where: { "status.errorCode": 0 } }).covered, false);
  });

  it("takes a general word for the field to group by only when one field ends in it", () => {
    const users = { rows: 20, fields: [{ path: "userType", types: ["text" as const], filled: 20, values: ["Guest", "Member"] }, { path: "accountEnabled", types: ["boolean" as const], filled: 20, values: [false, true] }] };
    const ask = (schema: typeof users, resource: string, groupBy: string, where?: Record<string, unknown>) => questionCoverage({ question: `How many ${resource === "users" ? "users" : "devices"} of each type do we have?`, resource, where, groupBy: [groupBy], schema, terms: [] });
    assert.deepEqual(ask(users, "users", "userType"), { covered: true });
    // Seen on the fresh questions: the same split with an "active" filter nobody asked for.
    assert.deepEqual(ask(users, "users", "userType", { accountEnabled: { neq: false } }), { covered: true, drop: ["accountEnabled"] });
    // Two fields end in "type": which one the question means is not decided here.
    const devices = { rows: 30, fields: [{ path: "managedDeviceOwnerType", types: ["text" as const], filled: 30, values: ["company", "personal"] }, { path: "deviceEnrollmentType", types: ["text" as const], filled: 30, values: ["userEnrollment"] }] };
    assert.equal(ask(devices, "managedDevices", "deviceEnrollmentType").covered, false);
  });

  it("takes a place name in a city filter when the state of that name gives the same count", () => {
    const schema = { rows: 40, fields: [{ path: "location.city", types: ["text" as const], filled: 40, values: ["Budapest", "Fot"] }, { path: "location.state", types: ["text" as const], filled: 40, values: ["Budapest", "Pest"] }] };
    assert.deepEqual(questionCoverage({ question: "How many sign-ins came from Budapest?", resource: "signIns", where: { "location.city": "Budapest" }, groupBy: [], schema, terms: [] }), { covered: true, sameAs: [{ field: "location.city", other: "location.state", value: "Budapest" }] });
  });

  it("leaves a negated term to the model, and says nothing about it", () => {
    // "Non-guest" is not the guest filter; a note naming that filter talked the 4B out of the right count of members.
    const members = cover("How many non-guest user accounts exist?", "users", { where: { userType: "Member" } });
    assert.equal(members.covered, false);
    assert.equal((members as { note?: string }).note, undefined);
    // A term that is one value of one field has a complement the host knows: every other value.
    assert.deepEqual(cover("How many Entra devices are not hybrid joined?", "entraDevices", { where: { trustType: { neq: "ServerAd" } } }), { covered: true });
    assert.deepEqual(cover("How many non-guest user accounts exist?", "users", { where: { userType: { neq: "Guest" } } }), { covered: true });
    // Seen on the fresh questions: "not hybrid joined" counted as one of the other join types.
    assert.equal(cover("How many Entra devices are not hybrid joined?", "entraDevices", { where: { trustType: "AzureAd" } }).covered, false);
    assert.equal(cover("How many Entra devices are not hybrid joined?", "entraDevices", { where: { trustType: "ServerAd" } }).covered, false);
    // A term that is a "not equal" filter has its complement too: "not unresolved" is status resolved.
    assert.deepEqual(cover("How many alerts are not unresolved?", "securityAlerts", { where: { status: "resolved" } }), { covered: true });
    assert.equal(cover("How many alerts are not unresolved?", "securityAlerts", { where: { status: { neq: "resolved" } } }).covered, false);
    // A different filter on the term's field gets no note either: only a missing one does.
    assert.equal((cover("How many Entra devices are hybrid joined?", "entraDevices", { where: { trustType: "AzureAd" } }) as { note?: string }).note, undefined);
  });

  it("declines a ranking that is about a measure, not about group sizes", () => {
    assert.equal(cover("Which detected app is installed on the most devices?", "detectedApps", { groupBy: ["displayName"] }).covered, false);
    assert.equal(cover("Which configuration policy has the most settings?", "configurationPolicies", { groupBy: ["name"] }).covered, false);
    assert.equal(cover("Which configuration policy has the most settings?", "configurationPolicies", { groupBy: ["settingCount"] }).covered, false);
    assert.equal(cover("Which platform has the most settings?", "configurationPolicies", { groupBy: ["platforms"] }).covered, false);
    assert.equal(cover("Which device synced most recently?", "managedDevices", { groupBy: ["deviceName"] }).covered, false);
  });

  it("declines the cases the second review reproduced", () => {
    // "My" is a person, and "US" a country: neither is frame, so a filter for them is not an addition to drop.
    assert.equal(cover("How many of my sign-ins succeeded?", "signIns", { where: { "status.errorCode": 0, userPrincipalName: "admin@contoso.example" } }).covered, false);
    assert.equal(cover("How many sign-ins came from the US?", "signIns", {}).covered, false);
    assert.equal(cover("How many of them are Windows?", "managedDevices", { where: { operatingSystem: "Windows" } }).covered, false);
    // Two lockouts of one account are two events, not two accounts: a term for a property of rows does not name the rows.
    assert.equal(cover("How many locked accounts were there?", "signIns", { where: { "status.errorCode": 50053 } }).covered, false);
    // "Password" in an activity name is a search hint, not what a reset is.
    assert.equal(cover("How many password resets were there?", "directoryAudits", { where: { activityDisplayName: { contains: "password" } } }).covered, false);
    // A negated term accounts for its own words only: "high severity" still needs its filter.
    assert.equal(cover("How many incidents are high severity but not open?", "securityIncidents", { where: { status: { neq: "active" } } }).covered, false);
    assert.deepEqual(cover("How many incidents are not open?", "securityIncidents", { where: { status: { neq: "active" } } }), { covered: true });
    // "From York" is the value York; a part-of-text match also counts New York.
    assert.equal(cover("How many sign-ins came from York?", "signIns", { where: { "location.city": { contains: "York" } } }).covered, false);
    assert.deepEqual(cover("How many sign-ins came from York?", "signIns", { where: { "location.city": "York" } }), { covered: true });
    // A comparison written as a symbol is not read.
    assert.equal(cover("How many detected apps have device count > 10?", "detectedApps", { where: { deviceCount: 10 } }).covered, false);
    // "County" is not "country".
    assert.equal(cover("Which county has the most sign-ins?", "signIns", { groupBy: ["location.countryOrRegion"] }).covered, false);
  });

  it("asks for both counts when a value with no field name sits in a sibling field too", () => {
    const schema = { rows: 40, fields: [{ path: "location.state", types: ["text" as const], filled: 40, values: ["Georgia", "Texas"] }, { path: "location.countryOrRegion", types: ["text" as const], filled: 40, values: ["Georgia", "US"] }] };
    assert.deepEqual(questionCoverage({ question: "How many sign-ins came from Georgia?", resource: "signIns", where: { "location.state": "Georgia" }, groupBy: [], schema, terms: [] }), { covered: true, sameAs: [{ field: "location.state", other: "location.countryOrRegion", value: "Georgia" }] });
    // Named in the question, the field is decided.
    assert.deepEqual(questionCoverage({ question: "How many sign-ins came from the state of Georgia?", resource: "signIns", where: { "location.state": "Georgia" }, groupBy: [], schema, terms: [] }), { covered: true });
  });

  it("asks the caller to check every other field that may hold a value the question gives without a field", () => {
    // The app signed in to, or the API it called: both list the value, and the caller's counts decide.
    assert.deepEqual(cover("How many sign-ins were there to Office 365 Exchange Online?", "signIns", { where: { resourceDisplayName: "Office 365 Exchange Online" } }),
      { covered: true, sameAs: [{ field: "resourceDisplayName", other: "appDisplayName", value: "Office 365 Exchange Online" }] });
    // A field with too many values to list may hold it as well: unlisted is unknown, not absent.
    const schema = { rows: 81, fields: [{ path: "location.city", types: ["text" as const], filled: 81 }, { path: "location.state", types: ["text" as const], filled: 81 }, { path: "correlationId", types: ["text" as const], filled: 81 }, { path: "status.errorCode", types: ["number" as const], filled: 81 }] };
    assert.deepEqual(questionCoverage({ question: "How many sign-ins came from Georgia?", resource: "signIns", where: { "location.city": "Georgia" }, groupBy: [], schema, terms: [] }),
      { covered: true, sameAs: [{ field: "location.city", other: "location.state", value: "Georgia" }] });
  });

  it("declines the cases the third review reproduced", () => {
    // A country code in capitals is not the preposition.
    assert.equal(cover("How many sign-ins came from IN?", "signIns", {}).covered, false);
    assert.equal(cover("HOW MANY USERS ARE IN IN?", "users", {}).covered, false);
    // A literal has to stand in the question as the store will compare it.
    const apps = { rows: 3, fields: [{ path: "displayName", types: ["text" as const], filled: 3 }] };
    const named = (question: string, value: string) => questionCoverage({ question, resource: "applications", where: { displayName: value }, groupBy: [], schema: apps, terms: [] }).covered;
    assert.equal(named("How many app registrations have the name Agent?", "Agent."), false);
    assert.equal(named("How many app registrations have the name Agent?", "Agent"), true);
    assert.equal(named("How many app registrations have the name Paris?", "Pari"), false);
    assert.equal(named("How many app registrations have the name New York?", "New-York"), false);
    // "By tenant" asks for a split: the total alone is not the answer, with or without a groupBy.
    assert.equal(cover("How many sign-ins by tenant?", "signIns", {}).covered, false);
    assert.deepEqual(cover("How many sign-ins by tenant?", "signIns", { groupBy: ["resourceTenantId"] }), { covered: true });
    assert.deepEqual(cover("How many devices are owned by the company?", "managedDevices", { where: { managedDeviceOwnerType: "company" } }), { covered: true });
    // A sign is not dropped.
    assert.equal(cover("How many detected apps have device count -1?", "detectedApps", { where: { deviceCount: 1 } }).covered, false);
  });

  it("declines the cases the fourth review reproduced", () => {
    const users = { rows: 3, fields: [{ path: "department", types: ["text" as const], filled: 3, values: ["Sales", "There"] }, { path: "signInActivity.lastSuccessfulSignInDateTime", types: ["datetime" as const], filled: 3 }] };
    const sign = { rows: 3, fields: [{ path: "location.city", types: ["text" as const], filled: 3 }] };
    // The store folds ASCII case only: "évry" does not match the rows written "Évry".
    assert.equal(questionCoverage({ question: "How many sign-ins came from Évry?", resource: "signIns", where: { "location.city": "évry" }, groupBy: [], schema: sign, terms: [] }).covered, false);
    // The verb of the period is accounted for, not the same word as a condition elsewhere.
    assert.equal(cover("How many inactive users signed in within the last 7 days?", "users", { where: { "signInActivity.lastSuccessfulSignInDateTime": { withinLastDays: 7 } } }).covered, false);
    // Two splits, one grouped field.
    assert.equal(cover("How many sign-ins per app per tenant?", "signIns", { groupBy: ["appDisplayName"] }).covered, false);
    // The groups are what is counted, not the rows in them.
    assert.equal(cover("How many apps had sign-ins?", "signIns", { groupBy: ["appDisplayName"] }).covered, false);
    assert.equal(cover("How many cities had sign-ins?", "signIns", { groupBy: ["location.city"] }).covered, false);
    // The noun twice is two roles.
    assert.equal(cover("How many groups have groups?", "groups", {}).covered, false);
    // A frame word is not a value.
    assert.deepEqual(questionCoverage({ question: "How many users are there?", resource: "users", where: { department: "There" }, groupBy: [], schema: users, terms: [] }), { covered: true, drop: ["department"] });
  });

  it("declines the cases the fifth review reproduced", () => {
    // Who manages the device is a condition; "managed" next to the noun is only its name.
    assert.equal(cover("How many devices are managed by Intune?", "managedDevices", {}).covered, false);
    assert.deepEqual(cover("How many Intune managed devices do we have?", "managedDevices", {}), { covered: true });
    // A duration is not a recent period.
    assert.equal(cover("How many devices have been enrolled for the last 7 days?", "managedDevices", { where: { enrolledDateTime: { withinLastDays: 7 } } }).covered, false);
    // A negation belongs to the word it stands before.
    const users = { rows: 3, fields: [{ path: "department", types: ["text" as const], filled: 3, values: ["HR", "Sales"] }, { path: "accountEnabled", types: ["boolean" as const], filled: 3, values: [false, true] }] };
    const ask = (where: Record<string, unknown>) => questionCoverage({ question: "How many users not in Sales are enabled?", resource: "users", where, groupBy: [], schema: users, terms: [] }).covered;
    assert.equal(ask({ accountEnabled: false, department: "Sales" }), false);
    assert.equal(ask({ accountEnabled: true, department: { neq: "Sales" } }), true);
    // What the counted rows have is not the rows.
    assert.equal(cover("How many users have guests?", "users", { where: { userType: "Guest" } }).covered, false);
  });

  it("declines the cases the sixth review reproduced", () => {
    // A publisher's name as part of the text also matches "NotAcme"; 50053 is also a blocked IP address; a grant
    // control says nothing about the policy being enabled. These terms guide the model and never decide.
    assert.equal(cover("How many detected apps are published by Microsoft?", "detectedApps", { where: { publisher: { contains: "Microsoft" } } }).covered, false);
    assert.equal(cover("How many sign-ins had locked accounts?", "signIns", { where: { "status.errorCode": 50053 } }).covered, false);
    assert.equal(cover("How many Conditional Access policies block?", "conditionalAccessPolicies", { where: { "grantControls.builtInControls": { contains: "block" } } }).covered, false);
    assert.equal(cover("How many Conditional Access policies require MFA?", "conditionalAccessPolicies", { where: { "grantControls.builtInControls": { contains: "mfa" } } }).covered, false);
    // "From our tenant" is a condition; "in the tenant" is where everything is.
    assert.equal(cover("How many sign-ins came from our tenant?", "signIns", {}).covered, false);
    assert.deepEqual(cover("How many guest users are in the tenant?", "users", { where: { userType: "Guest" } }), { covered: true });
    // An ordinary word is a category only next to its field's name.
    const alerts = { rows: 2, fields: [{ path: "classification", types: ["text" as const], filled: 2, values: ["other", "unknown"] }] };
    assert.equal(questionCoverage({ question: "How many other alerts are there?", resource: "securityAlerts", where: { classification: "other" }, groupBy: [], schema: alerts, terms: [] }).covered, false);
    // What the rows belong to is not the rows.
    const users = { rows: 2, fields: [{ path: "department", types: ["text" as const], filled: 2, values: ["Groups", "Sales"] }] };
    assert.equal(questionCoverage({ question: "How many groups of users are there?", resource: "users", where: { department: "Groups" }, groupBy: [], schema: users, terms: [] }).covered, false);
  });

  it("declines wording it does not know, whatever the call", () => {
    // Another language, a qualifier with no filter, a bare noun that could be another resource.
    assert.equal(cover("Hány eszköz nincs titkosítva?", "managedDevices", { where: { isEncrypted: false } }).covered, false);
    assert.equal(cover("How many devices are quarantined?", "managedDevices", {}).covered, false);
    assert.equal(cover("How many devices are disabled?", "entraDevices", { where: { accountEnabled: false } }).covered, false);
    assert.equal(cover("How many compliance policies do we have?", "mobileApps", {}).covered, false);
  });

  it("names the filter the host knows when the call left it out", () => {
    const succeeded = cover("How many sign-ins succeeded?", "signIns", {});
    assert.equal(succeeded.covered, false);
    assert.match((succeeded as { note?: string }).note ?? "", /The question says "sign-ins succeeded"\. successful sign-in: signIns where \{"status\.errorCode":0\}\. This count has no filter for it\./);
    const hybrid = cover("How many Entra devices are hybrid joined?", "entraDevices", {});
    assert.match((hybrid as { note?: string }).note ?? "", /hybrid joined: entraDevices where \{"trustType":"ServerAd"\}\. This count has no filter for it\./);
  });
});
