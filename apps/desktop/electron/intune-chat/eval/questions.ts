import type { EvalTenant } from "./fixtures.js";

/**
 * Eval questions. Expectations are computed from the fixture rows. The
 * holdout split is scored only for a final measurement: iterating on it
 * would turn it into a development set.
 */
export interface EvalExpectation {
  /** Every number must appear in the answer as a standalone number. */
  numbers?: number[];
  /** Every text must appear in the answer (case-insensitive); "a|b" accepts either form. */
  texts?: string[];
  /** The number is a value read from one row (a score), not a count: no lookup total has to equal it. */
  valueRead?: boolean;
  /** No text may appear: names the answer must not include (precision for "which" questions). */
  absent?: string[];
}

export interface EvalQuestion {
  id: string;
  split: "dev" | "holdout";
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
  { id: "d04", split: "dev", question: "Break down our managed devices by operating system.", expect: t => ({ numbers: [...byKey(t.managedDevices, d => String(d.operatingSystem)).values()] }) },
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
  { id: "d17", split: "dev", question: "Show the number of sign-ins per city.", expect: t => ({ numbers: [...byKey(t.signIns, s => location(s).city).values()] }) },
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

  // ---- holdout ----
  { id: "h01", split: "holdout", question: "How many macOS devices are encrypted?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "macOS" && d.isEncrypted === true)] }) },
  { id: "h02", split: "holdout", question: "Which device manufacturer has the most devices?", expect: t => { const [name, n] = top(byKey(t.managedDevices, d => String(d.manufacturer))); return { texts: [name], numbers: [n] }; } },
  { id: "h03", split: "holdout", question: "How many enabled member accounts do we have, excluding guests?", expect: t => ({ numbers: [count(t.users, u => u.accountEnabled === true && u.userType === "Member")] }) },
  { id: "h04", split: "holdout", question: "How many sign-ins were non-interactive?", expect: t => ({ numbers: [count(t.signIns, s => s.isInteractive === false)] }) },
  { id: "h05", split: "holdout", question: "How many sign-ins failed because of a wrong password?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 50126)] }) },
  { id: "h06", split: "holdout", question: "How many sign-in attempts hit a locked account?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode === 50053)] }) },
  { id: "h07", split: "holdout", question: "How many sign-ins came from compliant devices?", expect: t => ({ numbers: [count(t.signIns, s => device(s).isCompliant)] }) },
  { id: "h08", split: "holdout", question: "How many devices synced within the last 7 days?", expect: t => ({ numbers: [count(t.managedDevices, d => ago(t, d.lastSyncDateTime) <= 7 * DAY)] }) },
  { id: "h09", split: "holdout", question: "How many groups are there in total?", expect: t => ({ numbers: [t.groups.length] }) },
  { id: "h10", split: "holdout", question: "How many corporate-owned iOS devices are there?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "iOS" && d.managedDeviceOwnerType === "company")] }) },
  { id: "h11", split: "holdout", question: "How many sign-ins were there to Microsoft Teams?", expect: t => ({ numbers: [count(t.signIns, s => s.appDisplayName === "Microsoft Teams")] }) },
  { id: "h12", split: "holdout", question: "How many guest accounts are disabled?", expect: t => ({ numbers: [count(t.users, u => u.userType === "Guest" && u.accountEnabled === false)] }) },
  { id: "h13", split: "holdout", question: "How many sign-ins came from Budapest?", expect: t => ({ numbers: [count(t.signIns, s => location(s).city === "Budapest")] }) },
  { id: "h14", split: "holdout", question: "Show noncompliant devices broken down by operating system.", expect: t => ({ numbers: [...byKey(t.managedDevices.filter(d => d.complianceState === "noncompliant"), d => String(d.operatingSystem)).values()] }) },
  { id: "h15", split: "holdout", question: "How many sign-ins did bence.nagy@contoso.example have?", expect: t => ({ numbers: [count(t.signIns, s => s.userPrincipalName === "bence.nagy@contoso.example")] }) },
  { id: "h16", split: "holdout", question: "How many devices does Eva Horvath have?", expect: t => ({ numbers: [count(t.managedDevices, d => d.userPrincipalName === "eva.horvath@contoso.example")] }) },
  // Paraphrases written after the term links and value counts were built, to check they do not only fit the dev wording.
  { id: "h17", split: "holdout", question: "Which accounts got locked out?", expect: t => {
    const locked = t.signIns.filter(s => status(s).errorCode === 50053);
    const names = new Set(locked.map(s => String(s.userDisplayName)));
    return {
      texts: [...new Set(locked.map(s => `${String(s.userDisplayName)}|${String(s.userPrincipalName)}`))],
      absent: [...new Set(t.signIns.flatMap(s => names.has(String(s.userDisplayName)) ? [] : [String(s.userDisplayName), String(s.userPrincipalName)]))],
    };
  } },
  { id: "h18", split: "holdout", question: "How many unsuccessful logins were recorded?", expect: t => ({ numbers: [count(t.signIns, s => status(s).errorCode !== 0)] }) },
  { id: "h19", split: "holdout", question: "List the Office 365 groups that are security-enabled.", expect: t => ({ numbers: [count(t.groups, g => (g.groupTypes as string[]).includes("Unified") && g.securityEnabled === true)] }) },
  { id: "h20", split: "holdout", question: "How many users were added in the past 100 days?", expect: t => ({ numbers: [count(t.users, u => ago(t, u.createdDateTime) <= 100 * DAY)] }) },
  { id: "h21", split: "holdout", question: "Which app saw the most logins?", expect: t => { const [app, n] = top(byKey(t.signIns, s => String(s.appDisplayName))); return { texts: [app], numbers: [n] }; } },
  // Written after the reply schema was shaped by the question's wording (count-only tools, required filters and
  // groupBy, rows for "which"), to check those rules on wording they were not built on, including where they must not fire.
  { id: "h22", split: "holdout", question: "What is the count of encrypted Windows devices?", expect: t => ({ numbers: [count(t.managedDevices, d => d.operatingSystem === "Windows" && d.isEncrypted === true)] }) },
  { id: "h23", split: "holdout", question: "Which city saw the most failed sign-ins?", expect: t => { const [city, n] = top(byKey(t.signIns.filter(s => status(s).errorCode !== 0), s => location(s).city)); return { texts: [city], numbers: [n] }; } },
  { id: "h24", split: "holdout", question: "List the guest accounts.", expect: t => ({ texts: t.users.filter(u => u.userType === "Guest").map(u => `${String(u.displayName)}|${String(u.userPrincipalName)}`) }) },
  { id: "h25", split: "holdout", question: "Who signed in from Szeged?", expect: t => {
    const there = new Set(t.signIns.filter(s => location(s).city === "Szeged").map(s => String(s.userDisplayName)));
    return {
      texts: [...new Set(t.signIns.filter(s => location(s).city === "Szeged").map(s => `${String(s.userDisplayName)}|${String(s.userPrincipalName)}`))],
      absent: [...new Set(t.signIns.flatMap(s => there.has(String(s.userDisplayName)) ? [] : [String(s.userDisplayName), String(s.userPrincipalName)]))],
    };
  } },
  { id: "h26", split: "holdout", question: "How many sign-ins were there for each client app?", expect: t => ({ numbers: [...byKey(t.signIns, s => String(s.clientAppUsed)).values()] }) },
  { id: "h27", split: "holdout", question: "How many devices are noncompliant, and which ones?", expect: t => ({ numbers: [count(t.managedDevices, d => d.complianceState === "noncompliant")], texts: t.managedDevices.filter(d => d.complianceState === "noncompliant").map(d => String(d.deviceName)) }) },
  // "most recently" is a sort, not a group.
  { id: "h28", split: "holdout", question: "Which device synced most recently?", expect: t => ({ texts: [String([...t.managedDevices].sort((a, b) => Date.parse(String(b.lastSyncDateTime)) - Date.parse(String(a.lastSyncDateTime)))[0]!.deviceName)] }) },
  { id: "h29", split: "holdout", question: "Count the sign-ins made from a browser.", expect: t => ({ numbers: [count(t.signIns, s => s.clientAppUsed === "Browser")] }) },
  { id: "h30", split: "holdout", question: "Which ownership type has the fewest devices?", expect: t => { const [owner, n] = [...byKey(t.managedDevices, d => String(d.managedDeviceOwnerType)).entries()].sort((x, y) => x[1] - y[1])[0]!; return { texts: [owner], numbers: [n] }; } },

  // ---- Entra ID, Intune and Defender (2026-12-05) ----
  // Odd numbers are dev, even numbers holdout. Expectations are computed from the fixture rows.
  // Entra ID
  { id: "e01", split: "dev", question: "How many devices are registered in Entra ID?", expect: t => ({ numbers: [t.entraDevices.length] }) },
  { id: "e02", split: "holdout", question: "How many Entra devices are hybrid joined?", expect: t => ({ numbers: [count(t.entraDevices, d => d.trustType === "ServerAd")] }) },
  { id: "e03", split: "dev", question: "Break down the Entra devices by join type.", expect: t => ({ numbers: [...byKey(t.entraDevices, d => String(d.trustType)).values()] }) },
  { id: "e04", split: "holdout", question: "How many Entra devices have not signed in for 90 days?", expect: t => ({ numbers: [count(t.entraDevices, d => d.approximateLastSignInDateTime !== null && ago(t, d.approximateLastSignInDateTime) > 90 * DAY)] }) },
  { id: "e05", split: "dev", question: "How many Conditional Access policies are enabled?", expect: t => ({ numbers: [count(t.conditionalAccessPolicies, p => p.state === "enabled")] }) },
  { id: "e06", split: "holdout", question: "Which Conditional Access policies are in report-only mode?", expect: t => named(t.conditionalAccessPolicies, p => p.state === "enabledForReportingButNotEnforced") },
  { id: "e07", split: "dev", question: "Which Conditional Access policies require MFA?", expect: t => named(t.conditionalAccessPolicies, p => ((p.grantControls as { builtInControls: string[] }).builtInControls).includes("mfa")) },
  { id: "e08", split: "holdout", question: "How many app registrations do we have?", expect: t => ({ numbers: [t.applications.length] }) },
  { id: "e09", split: "dev", question: "How many app registrations are multi-tenant?", expect: t => ({ numbers: [count(t.applications, a => a.signInAudience === "AzureADMultipleOrgs")] }) },
  { id: "e10", split: "holdout", question: "How many service principals are disabled?", expect: t => ({ numbers: [count(t.servicePrincipals, sp => sp.accountEnabled === false)] }) },
  { id: "e11", split: "dev", question: "How many managed identities are there?", expect: t => ({ numbers: [count(t.servicePrincipals, sp => sp.servicePrincipalType === "ManagedIdentity")] }) },
  { id: "e12", split: "holdout", question: "How many directory audit events failed?", expect: t => ({ numbers: [count(t.directoryAudits, a => a.result === "failure")] }) },
  { id: "e13", split: "dev", question: "Which audit category had the most events, and how many?", expect: t => { const [category, n] = top(byKey(t.directoryAudits, a => String(a.category))); return { texts: [`${category}|${category.replace(/([a-z])([A-Z])/g, "$1 $2")}`], numbers: [n] }; } },
  { id: "e14", split: "holdout", question: "How many users were deleted according to the directory audit log?", expect: t => ({ numbers: [count(t.directoryAudits, a => a.activityDisplayName === "Delete user")] }) },
  { id: "e15", split: "dev", question: "Which directory roles are active in the tenant?", expect: t => ({ texts: t.directoryRoles.map(r => String(r.displayName)) }) },
  { id: "e16", split: "holdout", question: "How many Entra devices are disabled?", expect: t => ({ numbers: [count(t.entraDevices, d => d.accountEnabled === false)] }) },
  // Intune
  { id: "i01", split: "dev", question: "How many compliance policies do we have?", expect: t => ({ numbers: [t.deviceCompliancePolicies.length] }) },
  { id: "i02", split: "holdout", question: "How many compliance policies are for iOS?", expect: t => ({ numbers: [count(t.deviceCompliancePolicies, p => String(p["@odata.type"]).includes("iosCompliancePolicy"))] }) },
  { id: "i03", split: "dev", question: "How many settings catalog policies are assigned?", expect: t => ({ numbers: [count(t.configurationPolicies, p => p.isAssigned === true)] }) },
  { id: "i04", split: "holdout", question: "Which configuration policies are not assigned?", expect: t => named(t.configurationPolicies, p => p.isAssigned === false, "name") },
  { id: "i05", split: "dev", question: "How many configuration policies target macOS?", expect: t => ({ numbers: [count(t.configurationPolicies, p => p.platforms === "macOS")] }) },
  { id: "i06", split: "holdout", question: "Which configuration policy has the most settings?", expect: t => { const best = [...t.configurationPolicies].sort((a, b) => Number(b.settingCount) - Number(a.settingCount))[0]!; return { texts: [String(best.name)], numbers: [Number(best.settingCount)] }; } },
  { id: "i07", split: "dev", question: "How many detected apps are published by Microsoft?", expect: t => ({ numbers: [count(t.detectedApps, a => String(a.publisher).includes("Microsoft"))] }) },
  { id: "i08", split: "holdout", question: "Which detected app is installed on the most devices?", expect: t => { const best = [...t.detectedApps].sort((a, b) => Number(b.deviceCount) - Number(a.deviceCount))[0]!; return { texts: [String(best.displayName)], numbers: [Number(best.deviceCount)] }; } },
  { id: "i09", split: "dev", question: "How many detected apps are installed on more than 10 devices?", expect: t => ({ numbers: [count(t.detectedApps, a => Number(a.deviceCount) > 10)] }) },
  { id: "i10", split: "holdout", question: "How many configuration policies were modified in the last 30 days?", expect: t => ({ numbers: [count(t.configurationPolicies, p => ago(t, p.lastModifiedDateTime) <= 30 * DAY)] }) },
  { id: "i11", split: "dev", question: "Break down the settings catalog policies by platform.", expect: t => ({ numbers: [...byKey(t.configurationPolicies, p => String(p.platforms)).values()] }) },
  { id: "i12", split: "holdout", question: "How many Windows compliance policies are there?", expect: t => ({ numbers: [count(t.deviceCompliancePolicies, p => String(p["@odata.type"]).includes("windows10CompliancePolicy"))] }) },
  // Defender
  { id: "s01", split: "dev", question: "How many security alerts are still unresolved?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.status !== "resolved")] }) },
  { id: "s02", split: "holdout", question: "How many high severity alerts do we have?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.severity === "high")] }) },
  { id: "s03", split: "dev", question: "Break down the security alerts by severity.", expect: t => ({ numbers: [...byKey(t.securityAlerts, a => String(a.severity)).values()] }) },
  { id: "s04", split: "holdout", question: "Which Defender service raised the most alerts?", expect: t => { const [, n] = top(byKey(t.securityAlerts, a => String(a.serviceSource))); return { texts: ["Defender for Endpoint|DefenderForEndpoint"], numbers: [n] }; } },
  { id: "s05", split: "dev", question: "How many alerts came from Defender for Office 365?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.serviceSource === "microsoftDefenderForOffice365")] }) },
  { id: "s06", split: "holdout", question: "Which high severity incidents are still open?", expect: t => named(t.securityIncidents, i => i.severity === "high" && i.status === "active") },
  { id: "s07", split: "dev", question: "How many security incidents are active?", expect: t => ({ numbers: [count(t.securityIncidents, i => i.status === "active")] }) },
  { id: "s08", split: "holdout", question: "How many incidents were classified as true positive?", expect: t => ({ numbers: [count(t.securityIncidents, i => i.classification === "truePositive")] }) },
  { id: "s09", split: "dev", question: "What is our current Secure Score?", expect: t => { const latest = [...t.secureScores].sort((a, b) => Date.parse(String(b.createdDateTime)) - Date.parse(String(a.createdDateTime)))[0]!; return { numbers: [Number(latest.currentScore)], valueRead: true }; } },
  { id: "s10", split: "holdout", question: "How many Secure Score improvement actions are in the Identity category?", expect: t => ({ numbers: [count(t.secureScoreControlProfiles, c => c.controlCategory === "Identity")] }) },
  { id: "s11", split: "dev", question: "Which Secure Score action would raise the score most?", expect: t => { const best = [...t.secureScoreControlProfiles].sort((a, b) => Number(b.maxScore) - Number(a.maxScore))[0]!; return { texts: [String(best.title)] }; } },
  { id: "s12", split: "holdout", question: "How many security alerts were raised in the last 7 days?", expect: t => ({ numbers: [count(t.securityAlerts, a => ago(t, a.createdDateTime) <= 7 * DAY)] }) },
  { id: "s13", split: "dev", question: "How many medium severity alerts are still new?", expect: t => ({ numbers: [count(t.securityAlerts, a => a.severity === "medium" && a.status === "new")] }) },
  { id: "s14", split: "holdout", question: "Break down the security incidents by status.", expect: t => ({ numbers: [...byKey(t.securityIncidents, i => String(i.status)).values()] }) },
];
