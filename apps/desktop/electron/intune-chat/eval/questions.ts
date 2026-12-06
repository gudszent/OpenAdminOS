import { LIST_SIZE_DEPARTMENTS, type EvalTenant } from "./fixtures.js";

/**
 * Eval questions. Expectations are computed from the fixture rows.
 *
 * Splits. `dev` and `regression` are questions the code has been changed
 * against: they show that known cases still pass, not how well new wording
 * is answered. Every question that was `holdout` before 2026-12-05 is
 * `regression` now, because failures on it led to code changes (i06, i08,
 * s09 and others). `fresh` holds questions written after the last code
 * change and run once for a number to report. A fresh question whose
 * result leads to a code change moves to `regression`, and the next claim
 * needs new fresh questions.
 *
 * `list-size` asks "which users" over results of 10, 25, 50, 100 and 200
 * rows. It measures the result-size threshold per local model (see
 * result-size.ts): the largest size answered right in three of three runs.
 */
export type { EvalExpectation } from "./score.js";
import type { EvalExpectation } from "./score.js";

export interface EvalQuestion {
  id: string;
  split: "dev" | "regression" | "fresh" | "list-size";
  question: string;
  expect: (t: EvalTenant) => EvalExpectation;
}

type Row = Record<string, unknown>;
const DAY = 86_400_000;
const ago = (t: EvalTenant, value: unknown) => t.now - Date.parse(String(value));
const count = <T>(rows: T[], test: (row: T) => boolean) => rows.filter(test).length;
const status = (row: Row) => row.status as { errorCode: number };
const device = (row: Row) => row.deviceDetail as { isManaged: boolean; isCompliant: boolean; operatingSystem: string };
const location = (row: Row) => row.location as { city: string };
const byKey = (rows: Row[], key: (row: Row) => string) => {
  const out = new Map<string, number>();
  for (const row of rows) out.set(key(row), (out.get(key(row)) ?? 0) + 1);
  return out;
};
/** A split as label and count; `alias` adds the other forms an answer may use for a label ("ServerAd|hybrid joined"). */
const split = (map: Map<string, number>, alias: (label: string) => string = label => label): Record<string, number> =>
  Object.fromEntries([...map.entries()].map(([label, rows]) => [alias(label), rows]));
/** "windows10" as an answer may write it: "Windows 10", "Windows". */
const platform = (label: string) => [label, label.replace(/(\D)(\d)/, "$1 $2"), label.replace(/\d+$/, "")].filter((form, index, all) => form && all.indexOf(form) === index).join("|");
const camel = (label: string) => (/[a-z][A-Z]/.test(label) ? `${label}|${label.replace(/([a-z])([A-Z])/g, "$1 $2")}` : label);
const top = (map: Map<string, number>) => [...map.entries()].sort((a, b) => b[1] - a[1])[0]!;
/** The names of the matching rows are expected, and no other row's name may appear. */
const named = (rows: Row[], test: (row: Row) => boolean, key = "displayName"): EvalExpectation => ({
  texts: rows.filter(test).map(row => String(row[key])),
  absent: rows.filter(row => !test(row)).map(row => String(row[key])),
});

export const EVAL_QUESTIONS: EvalQuestion[] = [
  // ---- dev ----
  { id: "d01", split: "dev", question: "How many managed devices do we have?", expect: t => ({ numbers: [t.managedDevices.length] }) },
  { id: "d02", split: "dev", question: "How many Windows devices are noncompliant?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "Windows" && d.complianceState === "noncompliant")] }) },
  { id: "d03", split: "dev", question: "How many devices are not encrypted?", expect: t => ({ numbers: [count(t.managedDevices, d => d.isEncrypted === false)] }) },
  { id: "d04", split: "dev", question: "Break down our managed devices by operating system.", expect: t => ({ breakdown: split(byKey(t.managedDevices, d => String(d.operatingSystem))) }) },
  { id: "d05", split: "dev", question: "How many devices have not synced in the last 30 days?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.lastSyncDateTime) > 30 * DAY)] }) },
  { id: "d06", split: "dev", question: "How many personally owned devices are enrolled?", expect: t => ({ numbers: [count(t.managedDevices, d => d.managedDeviceOwnerType === "personal")] }) },
  { id: "d07", split: "dev", question: "Which devices are assigned to csilla.toth@contoso.example?", expect: t => ({ texts: t.managedDevices.filter(d => d.userPrincipalName === "csilla.toth@contoso.example").map(d => String(d.deviceName)) }) },
  { id: "d08", split: "dev", question: "How many user accounts are disabled?", expect: t => ({ numbers: [count(t.users, u => u.accountEnabled === false)] }) },
  { id: "d09", split: "dev", question: "How many guest users are in the tenant?", expect: t => ({ numbers: [count(t.users, u => u.userType === "Guest")] }) },
  { id: "d10", split: "dev", question: "List the disabled user accounts.", expect: t => ({ texts: t.users.filter(u => u.accountEnabled === false).map(u => `${String(u.displayName)}|${String(u.userPrincipalName)}`) }) },
  { id: "d11", split: "dev", question: "How many security groups do we have?", expect: t => ({ numbers: [count(t.groups, g => g.securityEnabled === true && !(g.groupTypes as string[]).includes("Unified"))] }) },
  { id: "d12", split: "dev", question: "How many Microsoft 365 groups are there?", expect: t => ({ numbers: [count(t.groups, g => (g.groupTypes as string[]).includes("Unified"))] }) },
  { id: "d13", split: "dev", question: "How many sign-ins failed?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode !== 0)] }) },
  { id: "d14", split: "dev", question: "How many sign-ins came from unmanaged devices?", expect: t => ({ numbers: [count(t.signIns, s => !device(s).isManaged)] }) },
  { id: "d15", split: "dev", question: "Which application had the most sign-ins, and how many?", expect: t => { const [app, n] = top(byKey(t.signIns, s => String(s.appDisplayName))); return { texts: [app], numbers: [n] }; } },
  { id: "d16", split: "dev", question: "How many sign-ins were flagged as at risk?", expect: t => ({ numbers: [count(t.signIns, s => s.riskState === "atRisk")] }) },
  { id: "d17", split: "dev", question: "Show the number of sign-ins per city.", expect: t => ({ breakdown: split(byKey(t.signIns, s => location(s).city)) }) },
  { id: "d18", split: "dev", question: "How many times did Gabor Kiss sign in?", expect: t => ({ numbers: [count(t.signIns, s => s.userDisplayName === "Gabor Kiss")] }) },
  { id: "d19", split: "dev", question: "How many sign-ins did conditional access block?", expect: t => ({ numbers: [count(t.signIns, s => s.conditionalAccessStatus === "failure")] }) },
  { id: "d20", split: "dev", question: "How many sign-ins came from iOS devices?", expect: t => ({ numbers: [count(t.signIns, s => device(s).operatingSystem.toLowerCase().startsWith("ios"))] }) },
  { id: "d21", split: "dev", question: "How many Android devices are compliant?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "Android" && d.complianceState === "compliant")] }) },
  { id: "d22", split: "dev", question: "How many devices were enrolled in the last 90 days?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.enrolledDateTime) <= 90 * DAY)] }) },
  { id: "d23", split: "dev", question: "How many user accounts were created in the last 100 days?", expect: t => ({ numbers: [count(t.users, u => ago(t, u.createdDateTime) <= 100 * DAY)] }) },
  { id: "d25", split: "dev", question: "Which guests have not signed in for 90 days?", expect: t => ({ texts: t.users.filter(u => u.userType === "Guest" && u.signInActivity !== null && ago(t, (u.signInActivity as { lastSuccessfulSignInDateTime: string }).lastSuccessfulSignInDateTime) > 90 * DAY).map(u => String(u.displayName)) }) },
  // Three filters whose natural order (userType, accountEnabled, signInActivity) is neither the schema's order nor its reverse.
  { id: "d26", split: "dev", question: "How many enabled guest accounts have not signed in for 90 days?", expect: t => ({ numbers: [count(t.users, u => u.userType === "Guest" && u.accountEnabled === true && u.signInActivity !== null && ago(t, (u.signInActivity as { lastSuccessfulSignInDateTime: string }).lastSuccessfulSignInDateTime) > 90 * DAY)] }) },
  // Two conditions that are both asked for and have no rows in common: the honest answer is zero, so a
  // zero-result repair must not talk the model out of a filter the admin asked for.
  { id: "d27", split: "dev", question: "How many sign-ins from Vienna failed because of a wrong password?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 50126 && location(s).city === "Vienna")] }) },
  // A sign-in Conditional Access blocked (53003) is a failed sign-in too.
  { id: "d29", split: "dev", question: "How many failed sign-ins came from Vienna?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode !== 0 && location(s).city === "Vienna")] }) },
  { id: "d28", split: "dev", question: "How many Microsoft 365 groups are also security enabled?", expect: t => ({ numbers: [count(t.groups, g => (g.groupTypes as string[]).includes("Unified") && g.securityEnabled === true)] }) },
  { id: "d24", split: "dev", question: "Which users had a failed sign-in?", expect: t => {
    const failed = new Set(t.signIns.filter(s => status(s).errorCode !== 0).map(s => String(s.userDisplayName)));
    const others = [...new Set(t.signIns.flatMap(s => failed.has(String(s.userDisplayName)) ? [] : [String(s.userDisplayName), String(s.userPrincipalName)]))];
    return { texts: [...new Set(t.signIns.filter(s => status(s).errorCode !== 0).map(s => `${String(s.userDisplayName)}|${String(s.userPrincipalName)}`))], absent: others };
  } },

  // ---- regression (holdout before 2026-12-05) ----
  { id: "h01", split: "regression", question: "How many macOS devices are encrypted?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "macOS" && d.isEncrypted === true)] }) },
  { id: "h02", split: "regression", question: "Which device manufacturer has the most devices?", expect: t => { const [name, n] = top(byKey(t.managedDevices, d => String(d.manufacturer))); return { texts: [name], numbers: [n] }; } },
  { id: "h03", split: "regression", question: "How many enabled member accounts do we have, excluding guests?", expect: t => ({ numbers: [count(t.users, u => u.accountEnabled === true && u.userType === "Member")] }) },
  { id: "h04", split: "regression", question: "How many sign-ins were non-interactive?", expect: t => ({ numbers: [count(t.signIns, s => s.isInteractive === false)] }) },
  { id: "h05", split: "regression", question: "How many sign-ins failed because of a wrong password?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 50126)] }) },
  { id: "h06", split: "regression", question: "How many sign-in attempts hit a locked account?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 50053)] }) },
  { id: "h07", split: "regression", question: "How many sign-ins came from compliant devices?", expect: t => ({ numbers: [count(t.signIns, s => device(s).isCompliant)] }) },
  { id: "h08", split: "regression", question: "How many devices synced within the last 7 days?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.lastSyncDateTime) <= 7 * DAY)] }) },
  { id: "h09", split: "regression", question: "How many groups are there in total?", expect: t => ({ numbers: [t.groups.length] }) },
  { id: "h10", split: "regression", question: "How many corporate-owned iOS devices are there?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "iOS" && d.managedDeviceOwnerType === "company")] }) },
  { id: "h11", split: "regression", question: "How many sign-ins were there to Microsoft Teams?", expect: t => ({ numbers: [count(t.signIns, s => s.appDisplayName === "Microsoft Teams")] }) },
  { id: "h12", split: "regression", question: "How many guest accounts are disabled?", expect: t => ({ numbers: [count(t.users, u => u.userType === "Guest" && u.accountEnabled === false)] }) },
  { id: "h13", split: "regression", question: "How many sign-ins came from Budapest?", expect: t => ({ numbers: [count(t.signIns, s => location(s).city === "Budapest")] }) },
  { id: "h14", split: "regression", question: "Show noncompliant devices broken down by operating system.", expect: t => ({ breakdown: split(byKey(t.managedDevices.filter(d => d.complianceState === "noncompliant"), d => String(d.operatingSystem))) }) },
  { id: "h15", split: "regression", question: "How many sign-ins did bence.nagy@contoso.example have?", expect: t => ({ numbers: [count(t.signIns, s => s.userPrincipalName === "bence.nagy@contoso.example")] }) },
  { id: "h16", split: "regression", question: "How many devices does Eva Horvath have?", expect: t => ({ numbers: [count(t.managedDevices, d => d.userPrincipalName === "eva.horvath@contoso.example")] }) },
  // Paraphrases written after the term links and value counts were built, to check they do not only fit the dev wording.
  { id: "h17", split: "regression", question: "Which accounts got locked out?", expect: t => {
    const locked = t.signIns.filter(s => status(s).errorCode === 50053);
    const names = new Set(locked.map(s => String(s.userDisplayName)));
    return {
      texts: [...new Set(locked.map(s => `${String(s.userDisplayName)}|${String(s.userPrincipalName)}`))],
      absent: [...new Set(t.signIns.flatMap(s => names.has(String(s.userDisplayName)) ? [] : [String(s.userDisplayName), String(s.userPrincipalName)]))],
    };
  } },
  { id: "h18", split: "regression", question: "How many unsuccessful logins were recorded?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode !== 0)] }) },
  { id: "h19", split: "regression", question: "List the Office 365 groups that are security-enabled.", expect: t => ({ numbers: [count(t.groups, g => (g.groupTypes as string[]).includes("Unified") && g.securityEnabled === true)] }) },
  { id: "h20", split: "regression", question: "How many users were added in the past 100 days?", expect: t => ({ numbers: [count(t.users, u => ago(t, u.createdDateTime) <= 100 * DAY)] }) },
  { id: "h21", split: "regression", question: "Which app saw the most logins?", expect: t => { const [app, n] = top(byKey(t.signIns, s => String(s.appDisplayName))); return { texts: [app], numbers: [n] }; } },
  // Written after the reply schema was shaped by the question's wording (count-only tools, required filters and
  // groupBy, rows for "which"), to check those rules on wording they were not built on, including where they must not fire.
  { id: "h22", split: "regression", question: "What is the count of encrypted Windows devices?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "Windows" && d.isEncrypted === true)] }) },
  { id: "h23", split: "regression", question: "Which city saw the most failed sign-ins?", expect: t => { const [city, n] = top(byKey(t.signIns.filter(s => status(s).errorCode !== 0), s => location(s).city)); return { texts: [city], numbers: [n] }; } },
  { id: "h24", split: "regression", question: "List the guest accounts.", expect: t => ({ texts: t.users.filter(u => u.userType === "Guest").map(u => `${String(u.displayName)}|${String(u.userPrincipalName)}`) }) },
  { id: "h25", split: "regression", question: "Who signed in from Szeged?", expect: t => {
    const there = new Set(t.signIns.filter(s => location(s).city === "Szeged").map(s => String(s.userDisplayName)));
    return {
      texts: [...new Set(t.signIns.filter(s => location(s).city === "Szeged").map(s => `${String(s.userDisplayName)}|${String(s.userPrincipalName)}`))],
      absent: [...new Set(t.signIns.flatMap(s => there.has(String(s.userDisplayName)) ? [] : [String(s.userDisplayName), String(s.userPrincipalName)]))],
    };
  } },
  { id: "h26", split: "regression", question: "How many sign-ins were there for each client app?", expect: t => ({ breakdown: split(byKey(t.signIns, s => String(s.clientAppUsed)), camel) }) },
  { id: "h27", split: "regression", question: "How many devices are noncompliant, and which ones?", expect: t => ({ numbers: [count(t.managedDevices, d => d.complianceState === "noncompliant")], texts: t.managedDevices.filter(d => d.complianceState === "noncompliant").map(d => String(d.deviceName)) }) },
  // "most recently" is a sort, not a group.
  { id: "h28", split: "regression", question: "Which device synced most recently?", expect: t => ({ texts: [String([...t.managedDevices].sort((a, b) => Date.parse(String(b.lastSyncDateTime)) - Date.parse(String(a.lastSyncDateTime)))[0]!.deviceName)] }) },
  { id: "h29", split: "regression", question: "Count the sign-ins made from a browser.", expect: t => ({ numbers: [count(t.signIns, s => s.clientAppUsed === "Browser")] }) },
  { id: "h30", split: "regression", question: "Which ownership type has the fewest devices?", expect: t => { const [owner, n] = [...byKey(t.managedDevices, d => String(d.managedDeviceOwnerType)).entries()].sort((x, y) => x[1] - y[1])[0]!; return { texts: [owner], numbers: [n] }; } },

  // ---- Entra ID, Intune and Defender (2026-12-05) ----
  // Odd numbers are dev, even numbers regression (holdout before 2026-12-05). Expectations are computed from the fixture rows.
  // Entra ID
  { id: "e01", split: "dev", question: "How many devices are registered in Entra ID?", expect: t => ({ numbers: [t.entraDevices.length] }) },
  { id: "e02", split: "regression", question: "How many Entra devices are hybrid joined?", expect: t => ({ numbers: [count(t.entraDevices, d => d.trustType === "ServerAd")] }) },
  { id: "e03", split: "dev", question: "Break down the Entra devices by join type.", expect: t => ({ breakdown: split(byKey(t.entraDevices, d => String(d.trustType)), label => ({ AzureAd: "AzureAd|Entra joined|Azure AD joined", ServerAd: "ServerAd|hybrid joined", Workplace: "Workplace|registered" })[label] ?? label) }) },
  { id: "e04", split: "regression", question: "How many Entra devices have not signed in for 90 days?", expect: t => ({ numbers: [count(t.entraDevices, d => d.approximateLastSignInDateTime !== null && ago(t, d.approximateLastSignInDateTime) > 90 * DAY)] }) },
  { id: "e05", split: "dev", question: "How many Conditional Access policies are enabled?", expect: t => ({ numbers: [count(t.conditionalAccessPolicies, p => p.state === "enabled")] }) },
  { id: "e06", split: "regression", question: "Which Conditional Access policies are in report-only mode?", expect: t => named(t.conditionalAccessPolicies, p => p.state === "enabledForReportingButNotEnforced") },
  { id: "e07", split: "dev", question: "Which Conditional Access policies require MFA?", expect: t => {
    // MFA is required where it is the only grant control; a policy that offers it next to another control under
    // operator OR may be named, but only as one that does not require it.
    const controls = (p: Row) => (p.grantControls as { builtInControls: string[] }).builtInControls;
    const required = named(t.conditionalAccessPolicies, p => controls(p).includes("mfa") && controls(p).length === 1);
    const optional = t.conditionalAccessPolicies.filter(p => controls(p).includes("mfa") && controls(p).length > 1).map(p => String(p.displayName));
    return { texts: [...(required.texts ?? []), "one option|not a requirement|not require|either|alternative|instead|OR "], absent: (required.absent ?? []).filter(name => !optional.includes(name)) };
  } },
  { id: "e08", split: "regression", question: "How many app registrations do we have?", expect: t => ({ numbers: [t.applications.length] }) },
  { id: "e09", split: "dev", question: "How many app registrations are multi-tenant?", expect: t => ({ numbers: [count(t.applications, a => a.signInAudience === "AzureADMultipleOrgs")] }) },
  { id: "e10", split: "regression", question: "How many service principals are disabled?", expect: t => ({ numbers: [count(t.servicePrincipals, sp => sp.accountEnabled === false)] }) },
  { id: "e11", split: "dev", question: "How many managed identities are there?", expect: t => ({ numbers: [count(t.servicePrincipals, sp => sp.servicePrincipalType === "ManagedIdentity")] }) },
  { id: "e12", split: "regression", question: "How many directory audit events failed?", expect: t => ({ numbers: [count(t.directoryAudits, a => a.result === "failure")] }) },
  { id: "e13", split: "dev", question: "Which audit category had the most events, and how many?", expect: t => { const [category, n] = top(byKey(t.directoryAudits, a => String(a.category))); return { texts: [`${category}|${category.replace(/([a-z])([A-Z])/g, "$1 $2")}`], numbers: [n] }; } },
  { id: "e14", split: "regression", question: "How many users were deleted according to the directory audit log?", expect: t => ({ numbers: [count(t.directoryAudits, a => a.activityDisplayName === "Delete user")] }) },
  { id: "e15", split: "dev", question: "Which directory roles are active in the tenant?", expect: t => ({ texts: t.directoryRoles.map(r => String(r.displayName)) }) },
  { id: "e16", split: "regression", question: "How many Entra devices are disabled?", expect: t => ({ numbers: [count(t.entraDevices, d => d.accountEnabled === false)] }) },
  // Intune
  { id: "i01", split: "dev", question: "How many compliance policies do we have?", expect: t => ({ numbers: [t.deviceCompliancePolicies.length] }) },
  { id: "i02", split: "regression", question: "How many compliance policies are for iOS?", expect: t => ({ numbers: [count(t.deviceCompliancePolicies, p => String(p["@odata.type"]).includes("iosCompliancePolicy"))] }) },
  { id: "i03", split: "dev", question: "How many settings catalog policies are assigned?", expect: t => ({ numbers: [count(t.configurationPolicies, p => p.isAssigned === true)] }) },
  { id: "i04", split: "regression", question: "Which configuration policies are not assigned?", expect: t => named(t.configurationPolicies, p => p.isAssigned === false, "name") },
  { id: "i05", split: "dev", question: "How many configuration policies target macOS?", expect: t => ({ numbers: [count(t.configurationPolicies, p => p.platforms === "macOS")] }) },
  { id: "i06", split: "regression", question: "Which configuration policy has the most settings?", expect: t => { const best = [...t.configurationPolicies].sort((a, b) => Number(b.settingCount) - Number(a.settingCount))[0]!; return { texts: [String(best.name)], numbers: [Number(best.settingCount)] }; } },
  { id: "i07", split: "dev", question: "How many detected apps are published by Microsoft?", expect: t => ({ numbers: [count(t.detectedApps, a => String(a.publisher).includes("Microsoft"))] }) },
  { id: "i08", split: "regression", question: "Which detected app is installed on the most devices?", expect: t => { const best = [...t.detectedApps].sort((a, b) => Number(b.deviceCount) - Number(a.deviceCount))[0]!; return { texts: [String(best.displayName)], numbers: [Number(best.deviceCount)] }; } },
  { id: "i09", split: "dev", question: "How many detected apps are installed on more than 10 devices?", expect: t => ({ numbers: [count(t.detectedApps, a => Number(a.deviceCount) > 10)] }) },
  { id: "i10", split: "regression", question: "How many configuration policies were modified in the last 30 days?", expect: t => ({ numbers: [count(t.configurationPolicies, p => ago(t, p.lastModifiedDateTime) <= 30 * DAY)] }) },
  { id: "i11", split: "dev", question: "Break down the settings catalog policies by platform.", expect: t => ({ breakdown: split(byKey(t.configurationPolicies, p => String(p.platforms)), platform) }) },
  { id: "i12", split: "regression", question: "How many Windows compliance policies are there?", expect: t => ({ numbers: [count(t.deviceCompliancePolicies, p => String(p["@odata.type"]).includes("windows10CompliancePolicy"))] }) },
  // Defender
  { id: "s01", split: "dev", question: "How many security alerts are still unresolved?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.status !== "resolved")] }) },
  { id: "s02", split: "regression", question: "How many high severity alerts do we have?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.severity === "high")] }) },
  { id: "s03", split: "dev", question: "Break down the security alerts by severity.", expect: t => ({ breakdown: split(byKey(t.securityAlerts, a => String(a.severity))) }) },
  { id: "s04", split: "regression", question: "Which Defender service raised the most alerts?", expect: t => { const [, n] = top(byKey(t.securityAlerts, a => String(a.serviceSource))); return { texts: ["Defender for Endpoint|DefenderForEndpoint"], numbers: [n] }; } },
  { id: "s05", split: "dev", question: "How many alerts came from Defender for Office 365?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.serviceSource === "microsoftDefenderForOffice365")] }) },
  { id: "s06", split: "regression", question: "Which high severity incidents are still open?", expect: t => named(t.securityIncidents, i => i.severity === "high" && i.status === "active") },
  { id: "s07", split: "dev", question: "How many security incidents are active?", expect: t => ({ numbers: [count(t.securityIncidents, i => i.status === "active")] }) },
  { id: "s08", split: "regression", question: "How many incidents were classified as true positive?", expect: t => ({ numbers: [count(t.securityIncidents, i => i.classification === "truePositive")] }) },
  { id: "s09", split: "dev", question: "What is our current Secure Score?", expect: t => { const latest = [...t.secureScores].sort((a, b) => Date.parse(String(b.createdDateTime)) - Date.parse(String(a.createdDateTime)))[0]!; return { numbers: [Number(latest.currentScore)], valueRead: true }; } },
  { id: "s10", split: "regression", question: "How many Secure Score improvement actions are in the Identity category?", expect: t => ({ numbers: [count(t.secureScoreControlProfiles, c => c.controlCategory === "Identity")] }) },
  { id: "s11", split: "dev", question: "Which Secure Score action would raise the score most?", expect: t => { const best = [...t.secureScoreControlProfiles].sort((a, b) => Number(b.maxScore) - Number(a.maxScore))[0]!; return { texts: [String(best.title)] }; } },
  { id: "s12", split: "regression", question: "How many security alerts were raised in the last 7 days?", expect: t => ({ numbers: [count(t.securityAlerts, a => ago(t, a.createdDateTime) <= 7 * DAY)] }) },
  { id: "s13", split: "dev", question: "How many medium severity alerts are still new?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.severity === "medium" && a.status === "new")] }) },
  { id: "s14", split: "regression", question: "Break down the security incidents by status.", expect: t => ({ breakdown: split(byKey(t.securityIncidents, i => String(i.status)), camel) }) },
  // ---- written for the 2026-12-05 review, unseen until then; regression since the gate was built on their results ----
  { id: "p01", split: "regression", question: "How many devices have not synced for at least 30 days?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.lastSyncDateTime) > 30 * DAY)] }) },
  { id: "p02", split: "regression", question: "How many detected apps are installed on at least 10 devices?", expect: t => ({ numbers: [count(t.detectedApps, a => Number(a.deviceCount) >= 10)] }) },
  { id: "p03", split: "regression", question: "What is the number of noncompliant iOS devices?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "iOS" && d.complianceState === "noncompliant")] }) },
  { id: "p04", split: "regression", question: "How many of our Windows devices are unencrypted?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "Windows" && d.isEncrypted === false)] }) },
  { id: "p05", split: "regression", question: "Number of disabled accounts?", expect: t => ({ numbers: [count(t.users, u => u.accountEnabled === false)] }) },
  { id: "p06", split: "regression", question: "How many sign-ins did not come from Budapest?", expect: t => ({ numbers: [count(t.signIns, s => location(s).city !== "Budapest")] }) },
  { id: "p07", split: "regression", question: "How many devices does each manufacturer have?", expect: t => ({ breakdown: split(byKey(t.managedDevices, d => String(d.manufacturer))) }) },
  { id: "p08", split: "regression", question: "How many non-guest user accounts exist?", expect: t => ({ numbers: [count(t.users, u => u.userType === "Member")] }) },
  { id: "p09", split: "regression", question: "How many security alerts are low severity?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.severity === "low")] }) },
  { id: "p10", split: "regression", question: "How many of the Conditional Access policies are turned off?", expect: t => ({ numbers: [count(t.conditionalAccessPolicies, p => p.state === "disabled")] }) },
  { id: "p11", split: "regression", question: "What was our lowest Secure Score?", expect: t => ({ numbers: [Math.min(...t.secureScores.map(s => Number(s.currentScore)))], valueRead: true }) },
  { id: "p12", split: "regression", question: "Hány eszköz nincs titkosítva?", expect: t => ({ numbers: [count(t.managedDevices, d => d.isEncrypted === false)] }) },
  { id: "p13", split: "regression", question: "How many Android phones are owned by the company?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "Android" && d.managedDeviceOwnerType === "company")] }) },
  { id: "p14", split: "regression", question: "Which operating system has the least devices?", expect: t => { const [, n] = [...byKey(t.managedDevices, d => String(d.operatingSystem)).entries()].sort((x, y) => x[1] - y[1])[0]!; return { breakdown: Object.fromEntries([...byKey(t.managedDevices, d => String(d.operatingSystem)).entries()].filter(([, rows]) => rows === n)) }; } },
  { id: "p15", split: "regression", question: "How many devices were last seen more than 60 days ago?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.lastSyncDateTime) > 60 * DAY)] }) },
  // The failure the review reproduced four runs out of four: answered with the count of all sign-ins.
  { id: "p16", split: "regression", question: "How many sign-ins succeeded?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 0)] }) },
  // ---- fresh (written 2026-12-05 after the coverage check and the review fixes were finished; run once, not tuned for) ----
  { id: "f01", split: "fresh", question: "How many of our devices run macOS?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "macOS")] }) },
  { id: "f02", split: "fresh", question: "How many iOS devices are encrypted?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "iOS" && d.isEncrypted === true)] }) },
  { id: "f03", split: "fresh", question: "How many accounts are enabled?", expect: t => ({ numbers: [count(t.users, u => u.accountEnabled === true)] }) },
  { id: "f04", split: "fresh", question: "How many sign-ins were successful?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 0)] }) },
  { id: "f05", split: "fresh", question: "How many sign-ins were interactive?", expect: t => ({ numbers: [count(t.signIns, s => s.isInteractive === true)] }) },
  { id: "f06", split: "fresh", question: "How many sign-ins did not fail?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 0)] }) },
  { id: "f07", split: "fresh", question: "How many devices are not Windows?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem !== "Windows")] }) },
  // Two runs of three counted one of the other join types (10 and 4 for 17); negated terms got their complement
  // filter for it, so it is a regression question now.
  { id: "f08", split: "regression", question: "How many Entra devices are not hybrid joined?", expect: t => ({ numbers: [count(t.entraDevices, d => d.trustType !== "ServerAd")] }) },
  { id: "f09", split: "fresh", question: "How many security incidents are resolved?", expect: t => ({ numbers: [count(t.securityIncidents, i => i.status === "resolved")] }) },
  { id: "f10", split: "fresh", question: "How many alerts are informational?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.severity === "informational")] }) },
  { id: "f11", split: "fresh", question: "Break down sign-ins by client app.", expect: t => ({ breakdown: split(byKey(t.signIns, s => String(s.clientAppUsed)), camel) }) },
  // One run of three answered for the active users only (an accountEnabled filter nobody asked for); the general-word
  // grouping anchor was added for it, so it is a regression question now.
  { id: "f12", split: "regression", question: "How many users of each type do we have?", expect: t => ({ breakdown: split(byKey(t.users, u => String(u.userType))) }) },
  // Scored as a labelled pair at first, which failed a right answer ("low ... has the most alerts, with 10"); the
  // expectation now has the form of the other "most" questions. No code was changed for it.
  { id: "f13", split: "fresh", question: "Which severity level has the most alerts?", expect: t => { const [severity, n] = top(byKey(t.securityAlerts, a => String(a.severity))); return { texts: [severity], numbers: [n] }; } },
  { id: "f14", split: "fresh", question: "Which Entra join type is the least common?", expect: t => { const [, n] = [...byKey(t.entraDevices, d => String(d.trustType)).entries()].sort((x, y) => x[1] - y[1])[0]!; return { texts: ["Workplace|registered"], numbers: [n] }; } },
  { id: "f15", split: "fresh", question: "How many devices were enrolled more than 180 days ago?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.enrolledDateTime) > 180 * DAY)] }) },
  { id: "f16", split: "fresh", question: "How many groups were created in the past 60 days?", expect: t => ({ numbers: [count(t.groups, g => ago(t, g.createdDateTime) <= 60 * DAY)] }) },
  { id: "f17", split: "fresh", question: "How many service principals are enabled?", expect: t => ({ numbers: [count(t.servicePrincipals, sp => sp.accountEnabled === true)] }) },
  { id: "f18", split: "fresh", question: "How many Conditional Access policies are in report-only mode?", expect: t => ({ numbers: [count(t.conditionalAccessPolicies, p => p.state === "enabledForReportingButNotEnforced")] }) },
  { id: "f19", split: "fresh", question: "Which detected app has the highest device count?", expect: t => { const best = [...t.detectedApps].sort((a, b) => Number(b.deviceCount) - Number(a.deviceCount))[0]!; return { texts: [String(best.displayName)], numbers: [Number(best.deviceCount)], valueRead: true }; } },
  { id: "f20", split: "fresh", question: "How many configuration policies have more than 20 settings?", expect: t => ({ numbers: [count(t.configurationPolicies, p => Number(p.settingCount) > 20)] }) },
  { id: "f21", split: "fresh", question: "How many sign-ins from Budapest came from managed devices?", expect: t => ({ numbers: [count(t.signIns, s => device(s).isManaged && location(s).city === "Budapest")] }) },
  { id: "f22", split: "fresh", question: "How many Secure Score actions are in the Device category?", expect: t => ({ numbers: [count(t.secureScoreControlProfiles, c => c.controlCategory === "Device")] }) },
  { id: "f23", split: "fresh", question: "How many devices are compliant?", expect: t => ({ numbers: [count(t.managedDevices, d => d.complianceState === "compliant")] }) },
  { id: "f24", split: "fresh", question: "How many directory audit events succeeded?", expect: t => ({ numbers: [count(t.directoryAudits, a => a.result === "success")] }) },
  // ---- list-size ----
  ...LIST_SIZE_DEPARTMENTS.map(([department, size]): EvalQuestion => ({ id: `l${size}`, split: "list-size", question: `Which users are in the ${department} department?`, expect: t => staffList(t, department) })),
];

/**
 * Every user of the department by name or principal name, the count, and no
 * other staff name: the absent list covers every staff number up to 9999, so
 * an invented row in the fixture's pattern fails too.
 */
function staffList(t: EvalTenant, department: string): EvalExpectation {
  const members = t.users.filter(u => u.department === department);
  const listed = new Set(members.map(u => String(u.displayName)));
  const absent = Array.from({ length: 10_000 }, (_, n) => String(n).padStart(4, "0"))
    .filter(number => !listed.has(`Staff ${number}`))
    .flatMap(number => [`Staff ${number}`, `staff${number}@`]);
  return { numbers: [members.length], texts: members.map(u => `${String(u.displayName)}|${String(u.userPrincipalName)}`), absent };
}
