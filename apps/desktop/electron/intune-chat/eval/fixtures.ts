/**
 * Synthetic tenant for the chat cache eval. Shapes follow the Microsoft
 * Graph v1.0 resources (managedDevice, user, group, signIn with
 * signInStatus, deviceDetail and signInLocation), restricted to the
 * properties the cache selects. Every expected answer in the eval is
 * computed from these rows, never written by hand.
 */

const DAY = 86_400_000;

export interface EvalTenant {
  now: number;
  managedDevices: Array<Record<string, unknown>>;
  users: Array<Record<string, unknown>>;
  groups: Array<Record<string, unknown>>;
  signIns: Array<Record<string, unknown>>;
  // Entra ID
  entraDevices: Row[];
  conditionalAccessPolicies: Row[];
  applications: Row[];
  servicePrincipals: Row[];
  directoryRoles: Row[];
  directoryAudits: Row[];
  // Intune
  deviceCompliancePolicies: Row[];
  configurationPolicies: Row[];
  detectedApps: Row[];
  // Defender
  securityAlerts: Row[];
  securityIncidents: Row[];
  secureScores: Row[];
  secureScoreControlProfiles: Row[];
}

type Row = Record<string, unknown>;

const PEOPLE = [
  "Anna Kovacs", "Bence Nagy", "Csilla Toth", "David Szabo", "Eva Horvath",
  "Ferenc Varga", "Gabor Kiss", "Hanna Molnar", "Istvan Nemeth", "Judit Farkas",
  "Kristof Balogh", "Lilla Papp", "Mate Takacs", "Nora Juhasz", "Oliver Lakatos",
  "Petra Meszaros", "Robert Olah", "Sara Simon", "Tamas Racz", "Zsofia Fekete",
];

/** Departments of the list-size split and their head counts (A2 result-size threshold). */
export const LIST_SIZE_DEPARTMENTS: ReadonlyArray<readonly [string, number]> = [
  ["Legal", 10], ["Procurement", 25], ["Logistics", 50], ["Support", 100], ["Field Service", 200],
];

export function buildEvalTenant(now = Date.now()): EvalTenant {
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const guests = new Set([15, 16, 18, 19]);
  const disabled = new Set([3, 11, 17]);
  // Days since each user's last successful sign-in; guests 15 and 19 are inactive for over 90 days, 18 never signed in.
  const lastSignInDays: Array<number | null> = [1, 2, 1, 150, 3, 5, 1, 40, 2, 95, 7, 200, 1, 4, 6, 200, 10, 300, null, 120];
  const users = PEOPLE.map((name, i) => {
    const [first, last] = name.toLowerCase().split(" ");
    const upn = guests.has(i) ? `${first}.${last}_partner.example#EXT#@contoso.onmicrosoft.com` : `${first}.${last}@contoso.example`;
    return {
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      displayName: name,
      userPrincipalName: upn,
      mail: guests.has(i) ? `${first}.${last}@partner.example` : `${first}.${last}@contoso.example`,
      accountEnabled: !disabled.has(i),
      userType: guests.has(i) ? "Guest" : "Member",
      createdDateTime: iso((i * 20 + 5) * DAY),
      // Last sign-in as Graph reports it in signInActivity; one guest never signed in.
      signInActivity: lastSignInDays[i] === null ? null : { lastSignInDateTime: iso(lastSignInDays[i]! * DAY), lastSuccessfulSignInDateTime: iso(lastSignInDays[i]! * DAY) },
    };
  });

  const osFor = (i: number) => (i < 14 ? "Windows" : i < 20 ? "iOS" : i < 25 ? "Android" : "macOS");
  const osVersion: Record<string, string> = { Windows: "10.0.22631.4460", iOS: "17.6.1", Android: "14", macOS: "14.6.1" };
  const vendor: Record<string, [string, string]> = { Windows: ["Dell Inc.", "Latitude 7440"], iOS: ["Apple", "iPhone 15"], Android: ["samsung", "SM-S921B"], macOS: ["Apple", "MacBookPro18,3"] };
  const managedDevices = Array.from({ length: 30 }, (_, i) => {
    const os = osFor(i);
    const [manufacturer, model] = vendor[os]!;
    return {
      id: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      deviceName: `${os === "Windows" ? "WIN" : os === "iOS" ? "IPH" : os === "Android" ? "AND" : "MAC"}-${String(i).padStart(3, "0")}`,
      userPrincipalName: users[i % 15]!.userPrincipalName,
      operatingSystem: os,
      osVersion: osVersion[os],
      isEncrypted: os === "Windows" ? i % 3 !== 0 : i !== 27,
      lastSyncDateTime: iso(((i * 7) % 61) * DAY + 3_600_000),
      enrolledDateTime: iso((i * 13 + 10) * DAY),
      complianceState: i % 4 === 1 ? "noncompliant" : "compliant",
      azureADDeviceId: `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      managementState: "managed",
      managedDeviceOwnerType: i % 5 === 0 ? "personal" : "company",
      deviceEnrollmentType: os === "Windows" ? "windowsAzureADJoin" : os === "iOS" ? "appleBulkWithUser" : "userEnrollment",
      manufacturer,
      model,
    };
  });

  const groupDefs: Array<[string, boolean, string[]]> = [
    ["All Staff", false, ["Unified"]], ["Finance", true, []], ["Intune Pilot Devices", true, ["DynamicMembership"]],
    ["Marketing Team", false, ["Unified"]], ["Helpdesk Admins", true, []], ["Project Apollo", false, ["Unified"]],
    ["Windows Autopilot", true, ["DynamicMembership"]], ["VPN Users", true, []],
  ];
  const groups = groupDefs.map(([displayName, securityEnabled, groupTypes], i) => ({
    id: `30000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    displayName,
    mail: groupTypes.includes("Unified") ? `${displayName.toLowerCase().replace(/\s+/g, ".")}@contoso.example` : null,
    securityEnabled,
    groupTypes,
    createdDateTime: iso((i * 40 + 30) * DAY),
  }));

  const apps = ["Office 365 Exchange Online", "Microsoft Teams", "Office 365 SharePoint Online", "Azure Portal"];
  const cities = ["Budapest", "Debrecen", "Szeged", "Vienna"];
  // Uneven city totals (16, 12, 8, 4), so a per-city answer is checked number by number.
  const cityFor = (i: number) => cities[i % 10 < 4 ? 0 : i % 10 < 7 ? 1 : i % 10 < 9 ? 2 : 3]!;
  const resources = ["Microsoft Graph", "Office 365 Exchange Online", "Windows Azure Service Management API"];
  const signInOs = ["Windows 10", "Ios 17.6", "Android 14", "MacOs 14.6"];
  const signIns = Array.from({ length: 40 }, (_, i) => {
    const user = users[(i * 7) % 15]!;
    // A sign-in Conditional Access blocks fails with 53003, as in Graph: "failed" includes it.
    const baseCode = i % 6 === 2 ? 50126 : i % 10 === 7 ? 50053 : 0;
    const caBlocked = baseCode === 0 && i % 8 === 3;
    const errorCode = caBlocked ? 53003 : baseCode;
    const managed = i % 3 === 0;
    const caStatus = caBlocked ? "failure" : errorCode !== 0 ? "notApplied" : "success";
    return {
      id: `40000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      createdDateTime: iso(i * 4 * 3_600_000 + 600_000),
      userDisplayName: user.displayName,
      userPrincipalName: user.userPrincipalName,
      // Uneven on purpose, so "the most sign-ins" has one answer.
      appDisplayName: apps[i % 7 < 3 ? 0 : i % 7 < 5 ? 1 : i % 7 === 5 ? 2 : 3],
      ipAddress: `203.0.113.${10 + (i % 20)}`,
      clientAppUsed: i % 2 === 0 ? "Browser" : "Mobile Apps and Desktop clients",
      conditionalAccessStatus: caStatus,
      isInteractive: i % 5 !== 4,
      riskDetail: "none",
      riskLevelAggregated: "none",
      riskLevelDuringSignIn: i % 13 === 5 ? "medium" : "none",
      riskState: i % 13 === 5 ? "atRisk" : "none",
      // Not the app: a per-application question must group by appDisplayName to get the right numbers.
      resourceDisplayName: resources[i % resources.length],
      status: {
        errorCode,
        failureReason: errorCode === 50126 ? "Error validating credentials due to invalid username or password." : errorCode === 50053 ? "The account is locked." : errorCode === 53003 ? "Access has been blocked by Conditional Access policies." : "Other.",
        additionalDetails: null,
      },
      deviceDetail: {
        deviceId: managed ? managedDevices[i % 30]!.azureADDeviceId : "",
        displayName: managed ? managedDevices[i % 30]!.deviceName : "",
        operatingSystem: signInOs[i % signInOs.length],
        browser: i % 2 === 0 ? "Edge 131.0.0" : "Rich Client 5.2.0",
        isCompliant: managed && i % 9 !== 0,
        isManaged: managed,
        trustType: managed ? "Azure AD joined" : "",
      },
      location: { city: cityFor(i), state: "", countryOrRegion: cityFor(i) === "Vienna" ? "AT" : "HU" },
      appliedConditionalAccessPolicies: [],
    };
  });

  // The list-size split: enabled member accounts in five departments of 10, 25, 50, 100 and 200 people, so a
  // "which users" question has a result of that size. Created long ago and signed in yesterday, so they change no
  // date window, guest or disabled answer of the other questions. Domain rows are built from the first 20 users only.
  const staff = LIST_SIZE_DEPARTMENTS.flatMap(([department, size], d) => Array.from({ length: size }, (_, i) => {
    const n = LIST_SIZE_DEPARTMENTS.slice(0, d).reduce((sum, [, rows]) => sum + rows, 0) + i + 1;
    const number = String(n).padStart(4, "0");
    return {
      id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
      displayName: `Staff ${number}`,
      userPrincipalName: `staff${number}@contoso.example`,
      mail: `staff${number}@contoso.example`,
      accountEnabled: true,
      userType: "Member",
      department,
      createdDateTime: iso(500 * DAY),
      signInActivity: { lastSignInDateTime: iso(DAY), lastSuccessfulSignInDateTime: iso(DAY) },
    };
  }));
  return { now, managedDevices, users: [...users, ...staff], groups, signIns, ...buildDomainRows(now, users) };
}

/**
 * Entra ID, Intune and Defender rows in the shape the cache selects from
 * Graph (device, conditionalAccessPolicy, application, servicePrincipal,
 * directoryRole, directoryAudit, deviceCompliancePolicy,
 * deviceManagementConfigurationPolicy, detectedApp, alert_v2, incident,
 * secureScore, secureScoreControlProfile). Counts are uneven on purpose, so
 * a largest group or a split has one answer.
 */
function buildDomainRows(now: number, users: Row[]): Omit<EvalTenant, "now" | "managedDevices" | "users" | "groups" | "signIns"> {
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const id = (prefix: number, i: number) => `${prefix}0000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

  // 24 devices: 13 Entra joined, 7 hybrid joined, 4 registered; five have not signed in for over 90 days, one never.
  const entraDevices = Array.from({ length: 24 }, (_, i) => {
    const trustType = i < 13 ? "AzureAd" : i < 20 ? "ServerAd" : "Workplace";
    const operatingSystem = trustType === "Workplace" ? (i % 2 ? "iOS" : "Android") : i === 19 ? "Windows Server" : i === 12 ? "MacMDM" : "Windows";
    const idleDays = [1, 2, 3, 120, 5, 8, 1, 200, 2, 4, 6, 95, 1, 3, 150, 7, 2, 30, 45, 400, 10, null, 20, 60][i]!;
    return {
      id: id(5, i),
      deviceId: id(6, i),
      displayName: `${operatingSystem === "Windows Server" ? "SRV" : trustType === "Workplace" ? "BYOD" : "PC"}-${String(i).padStart(3, "0")}`,
      accountEnabled: i !== 7 && i !== 19,
      approximateLastSignInDateTime: idleDays === null ? null : iso(idleDays * DAY),
      operatingSystem,
      trustType,
      isManaged: trustType === "Workplace" ? false : i % 6 !== 5,
    };
  });

  const caDefs: Array<[string, string, string[]]> = [
    ["Require MFA for admins", "enabled", ["mfa"]],
    ["Block legacy authentication", "enabled", ["block"]],
    ["Require compliant device for Office 365", "enabled", ["compliantDevice"]],
    ["Require MFA for guests", "enabledForReportingButNotEnforced", ["mfa"]],
    ["Block sign-ins from outside Europe", "enabledForReportingButNotEnforced", ["block"]],
    ["Require MFA for Azure management", "disabled", ["mfa"]],
    ["Require compliant or hybrid joined device", "enabled", ["compliantDevice", "domainJoinedDevice"]],
    // Operator OR with two controls: MFA is one way to satisfy it, not a requirement.
    ["Allow with MFA or a compliant device", "enabled", ["mfa", "compliantDevice"]],
  ];
  const conditionalAccessPolicies = caDefs.map(([displayName, state, builtInControls], i) => ({
    id: id(7, i),
    templateId: null,
    displayName,
    createdDateTime: iso((i * 60 + 20) * DAY),
    modifiedDateTime: i % 2 ? iso((i * 9 + 2) * DAY) : null,
    state,
    conditions: {
      clientAppTypes: i === 1 ? ["exchangeActiveSync", "other"] : ["all"],
      applications: { includeApplications: i === 2 ? ["Office365"] : ["All"], excludeApplications: [] },
      users: { includeUsers: i === 3 ? ["GuestsOrExternalUsers"] : ["All"], excludeUsers: [] },
      locations: i === 4 ? { includeLocations: ["All"], excludeLocations: [id(8, 0)] } : null,
    },
    grantControls: { operator: "OR", builtInControls },
    sessionControls: null,
  }));

  // 14 app registrations: three multi-tenant; four have a client secret that expires within 30 days, two already expired.
  const applications = Array.from({ length: 14 }, (_, i) => ({
    id: id(9, i),
    appId: id(1, 100 + i),
    displayName: ["HR Portal", "Intune Reporting", "Backup Connector", "Helpdesk Bot", "Finance API", "Partner Gateway", "Device Inventory Sync", "Signature Manager", "Timesheet App", "Travel Booking", "Print Service", "Legacy CRM", "Scan to Mail", "Docs Archive"][i],
    createdDateTime: iso((i * 35 + 12) * DAY),
    signInAudience: i === 5 || i === 9 || i === 11 ? "AzureADMultipleOrgs" : "AzureADMyOrg",
    passwordCredentials: i % 3 === 2 ? [] : [{ keyId: id(2, 200 + i), displayName: "secret", endDateTime: new Date(now + ([20, 300, -1, 10, 400, -1, 25, -40, -1, 5, 200, -1, -15, 90][i]!) * DAY).toISOString() }],
    keyCredentials: [],
  }));

  // 22 service principals: 15 applications, 5 managed identities, 2 legacy; three disabled.
  const servicePrincipals = Array.from({ length: 22 }, (_, i) => ({
    id: id(3, 300 + i),
    appId: id(1, 300 + i),
    displayName: i < 14 ? applications[i]!.displayName : i < 19 ? `mi-automation-${i - 13}` : i < 21 ? `Legacy Service ${i - 18}` : "Microsoft Graph Command Line Tools",
    accountEnabled: i !== 4 && i !== 11 && i !== 20,
    servicePrincipalType: i >= 14 && i < 19 ? "ManagedIdentity" : i === 19 || i === 20 ? "Legacy" : "Application",
    appOwnerOrganizationId: i === 21 ? id(4, 999) : id(4, 1),
  }));

  const directoryRoles = [
    ["Global Administrator", "62e90394-69f5-4237-9190-012177145e10"],
    ["Intune Administrator", "3a2c62db-5318-420d-8d74-23affee5d9d5"],
    ["Security Administrator", "194ae4cb-b126-40b2-bd5b-6091b380977d"],
    ["User Administrator", "fe930be7-5e62-47db-91af-98c3a49a38b1"],
    ["Helpdesk Administrator", "729827e3-9c14-49f7-bb1b-9608f156bbb8"],
    ["Global Reader", "f2ef992c-3afb-46b9-b7cf-a126ee74c451"],
  ].map(([displayName, roleTemplateId], i) => ({ id: id(4, 400 + i), displayName, description: `Members of this role have the ${displayName} permissions.`, roleTemplateId }));

  // 36 audit events over the last 7 days: UserManagement 15, GroupManagement 11, ApplicationManagement 7, Device 3; seven failed.
  const activities: Array<[string, string, string]> = [
    ["UserManagement", "Update user", "Update"], ["GroupManagement", "Add member to group", "Assign"], ["UserManagement", "Add user", "Add"],
    ["ApplicationManagement", "Update application", "Update"], ["UserManagement", "Delete user", "Delete"], ["GroupManagement", "Remove member from group", "Unassign"],
    ["UserManagement", "Reset user password", "Update"], ["GroupManagement", "Update group", "Update"], ["UserManagement", "Update user", "Update"],
    ["ApplicationManagement", "Add service principal", "Add"], ["Device", "Delete device", "Delete"], ["GroupManagement", "Add group", "Add"],
  ];
  const directoryAudits = Array.from({ length: 36 }, (_, i) => {
    const [category, activityDisplayName, operationType] = activities[i % 12 === 10 && i > 30 ? 0 : i % 12]!;
    const failed = i % 5 === 3;
    const actor = users[(i * 3) % 5]!;
    return {
      id: `Directory_${id(5, 500 + i)}`,
      category,
      result: failed ? "failure" : "success",
      resultReason: failed ? "Insufficient privileges to complete the operation." : "",
      activityDisplayName,
      activityDateTime: iso(i * 4 * 3_600_000 + 900_000),
      loggedByService: category === "Device" ? "Device Registration Service" : "Core Directory",
      operationType,
      initiatedBy: { user: { id: actor.id, displayName: actor.displayName, userPrincipalName: actor.userPrincipalName }, app: null },
      targetResources: [{ id: id(6, 600 + i), displayName: category === "GroupManagement" ? "Finance" : `target-${i}`, type: category === "GroupManagement" ? "Group" : category === "Device" ? "Device" : category === "ApplicationManagement" ? "Application" : "User" }],
      additionalDetails: [],
    };
  });

  const complianceDefs: Array<[string, string]> = [
    ["Windows 11 baseline", "windows10CompliancePolicy"], ["Windows 10 kiosk", "windows10CompliancePolicy"], ["Windows BitLocker required", "windows10CompliancePolicy"],
    ["iOS corporate", "iosCompliancePolicy"], ["iOS BYOD", "iosCompliancePolicy"], ["Android Enterprise work profile", "androidWorkProfileCompliancePolicy"], ["macOS FileVault required", "macOSCompliancePolicy"],
  ];
  const deviceCompliancePolicies = complianceDefs.map(([displayName, type], i) => ({
    "@odata.type": `#microsoft.graph.${type}`,
    id: id(7, 700 + i),
    displayName,
    description: i % 2 ? null : `Compliance rules for ${displayName}.`,
    createdDateTime: iso((i * 50 + 40) * DAY),
    lastModifiedDateTime: iso((i * 11 + 3) * DAY),
  }));

  // Nine settings catalog policies: six Windows, two macOS, one iOS; three are not assigned.
  const configDefs: Array<[string, string, string, number, boolean]> = [
    ["Windows Defender Antivirus baseline", "windows10", "mdm,microsoftSense", 42, true],
    ["BitLocker silent encryption", "windows10", "mdm", 18, true],
    ["Edge security settings", "windows10", "mdm", 27, true],
    ["OneDrive Known Folder Move", "windows10", "mdm", 9, false],
    ["Attack surface reduction rules", "windows10", "mdm,microsoftSense", 16, true],
    ["Windows Hello for Business", "windows10", "mdm", 12, false],
    ["macOS FileVault", "macOS", "mdm,appleRemoteManagement", 14, true],
    ["macOS Gatekeeper", "macOS", "mdm,appleRemoteManagement", 6, false],
    ["iOS device restrictions", "iOS", "mdm,appleRemoteManagement", 31, true],
  ];
  const configurationPolicies = configDefs.map(([name, platforms, technologies, settingCount, isAssigned], i) => ({
    id: id(8, 800 + i),
    name,
    description: `Settings catalog policy: ${name}.`,
    platforms,
    technologies,
    createdDateTime: iso((i * 45 + 25) * DAY),
    lastModifiedDateTime: iso(([2, 40, 12, 75, 5, 120, 28, 200, 33][i]!) * DAY),
    settingCount,
    isAssigned,
  }));

  const appDefs: Array<[string, string, string, number]> = [
    ["Microsoft Edge", "Microsoft Corporation", "131.0.2903.86", 14], ["Microsoft Teams", "Microsoft Corporation", "24295.605.3225.8804", 13],
    ["Microsoft 365 Apps for enterprise", "Microsoft Corporation", "16.0.18129.20158", 12], ["Google Chrome", "Google LLC", "131.0.6778.86", 11],
    ["7-Zip 24.08", "Igor Pavlov", "24.08", 9], ["Adobe Acrobat Reader", "Adobe Inc.", "24.004.20272", 8], ["Zoom Workplace", "Zoom Video Communications, Inc.", "6.2.7", 7],
    ["Notepad++", "Notepad++ Team", "8.7.1", 5], ["Visual Studio Code", "Microsoft", "1.95.3", 4], ["Mozilla Firefox", "Mozilla", "132.0.2", 4],
    ["TeamViewer", "TeamViewer", "15.59.3", 3], ["VLC media player", "VideoLAN", "3.0.21", 3], ["Git", "The Git Development Community", "2.47.0", 2],
    ["PuTTY", "Simon Tatham", "0.81", 2], ["WinSCP", "Martin Prikryl", "6.3.5", 1], ["Microsoft OneDrive", "Microsoft Corporation", "24.211.1020.0001", 14 - 1],
    ["Slack", "Slack Technologies, LLC", "4.41.97", 6], ["Dell Command Update", "Dell Inc.", "5.4.0", 10],
  ];
  const detectedApps = appDefs.map(([displayName, publisher, version, deviceCount], i) => ({
    id: id(9, 900 + i).replace(/-/g, ""),
    displayName,
    version,
    sizeInByte: 0,
    deviceCount,
    publisher,
    platform: "windows",
  }));

  // 22 alerts: severity high 3, medium 6, low 9, informational 4; status new 10, inProgress 4, resolved 8.
  const severities = ["low", "medium", "low", "high", "informational", "low", "medium", "low", "medium", "low", "informational"];
  const alertTitles = ["Suspicious PowerShell command line", "Malware detected", "Unusual sign-in activity", "Phishing email delivered", "Ransomware behavior blocked", "Suspicious inbox rule", "Credential access attempt"];
  const securityAlerts = Array.from({ length: 22 }, (_, i) => {
    const serviceSource = i % 7 === 3 || i % 7 === 5 ? "microsoftDefenderForOffice365" : i % 11 === 2 ? "microsoftDefenderForIdentity" : "microsoftDefenderForEndpoint";
    return {
      id: `da${String(638000000000000000 + i)}_${i}`,
      status: i % 11 < 5 ? "new" : i % 11 < 7 ? "inProgress" : "resolved",
      severity: severities[i % 11],
      serviceSource,
      detectionSource: serviceSource === "microsoftDefenderForEndpoint" ? (i % 4 === 1 ? "antivirus" : "microsoftDefenderForEndpoint") : serviceSource,
      title: alertTitles[i % alertTitles.length],
      // Half a day off the day boundary, so a "last 7 days" window does not depend on the second the eval runs.
      createdDateTime: iso((i * 2 + 0.5) * DAY),
      lastUpdateDateTime: iso(i * 2 * DAY + 3_600_000),
    };
  });

  // Ten incidents: four active (two of them high), five resolved, one redirected.
  const incidentDefs: Array<[string, string, string, string]> = [
    ["Multi-stage incident involving Initial access and Execution on one endpoint", "active", "high", "unknown"],
    ["Ransomware activity on multiple endpoints", "active", "high", "unknown"],
    ["Suspicious inbox manipulation rule", "active", "medium", "unknown"],
    ["Malware detected on one endpoint", "active", "low", "unknown"],
    ["Phishing campaign reported by users", "resolved", "high", "truePositive"],
    ["Unusual sign-in from anonymous IP address", "resolved", "medium", "falsePositive"],
    ["Password spray attempt", "resolved", "medium", "truePositive"],
    ["Potentially unwanted application detected", "resolved", "low", "informationalExpectedActivity"],
    ["Suspicious PowerShell on one endpoint", "resolved", "low", "truePositive"],
    ["Duplicate of ransomware incident", "redirected", "informational", "unknown"],
  ];
  const securityIncidents = incidentDefs.map(([displayName, status, severity, classification], i) => ({
    id: String(100 + i),
    status,
    displayName,
    createdDateTime: iso((i * 5 + 2) * DAY),
    lastUpdateDateTime: iso((i * 5 + 1) * DAY),
    assignedTo: i % 3 === 0 ? users[1]!.userPrincipalName : null,
    classification,
    determination: classification === "truePositive" ? (i === 6 ? "compromisedAccount" : "malware") : classification === "falsePositive" ? "notMalicious" : "unknown",
    severity,
  }));

  // One Secure Score per day for 14 days, rising to today's 412.5 of 870.
  const secureScores = Array.from({ length: 14 }, (_, i) => ({
    id: `${id(4, 1)}_${new Date(now - i * DAY).toISOString().slice(0, 10)}`,
    azureTenantId: id(4, 1),
    activeUserCount: 20,
    createdDateTime: iso(i * DAY + 3_600_000),
    currentScore: 412.5 - i * 3.5,
    enabledServices: ["HasAADP1", "HasEXO", "HasIntune", "HasMDE"],
    licensedUserCount: 20,
    maxScore: 870,
    vendorInformation: { provider: "SecureScore", providerVersion: null, subProvider: null, vendor: "Microsoft" },
  }));

  // 28 improvement actions: Identity 11, Device 9, Apps 6, Data 2.
  const controlTitles = [
    "Require multifactor authentication for administrative roles", "Ensure all users can complete multifactor authentication", "Enable Conditional Access policies to block legacy authentication",
    "Turn on Microsoft Defender Antivirus real-time protection", "Encrypt all BitLocker-supported drives", "Block executable content from email client and webmail",
    "Create Safe Links policies for email messages", "Enable self-service password reset", "Turn on sign-in risk policy", "Turn on user risk policy",
    "Use least privileged administrative roles", "Do not allow users to grant consent to unreliable applications", "Turn on Firewall in macOS", "Block Office applications from creating executable content",
    "Ensure additional storage providers are restricted in Outlook on the web", "Create an OAuth app policy to notify you about new OAuth applications", "Enable Microsoft Defender for Cloud Apps",
    "Ensure the customer lockbox feature is enabled", "Apply Data Loss Prevention policies", "Set the account lockout threshold", "Fix Microsoft Defender for Endpoint sensor data collection",
    "Update Microsoft Defender Antivirus definitions", "Turn on PUA protection in block mode", "Designate more than one global admin", "Enable password hash sync if hybrid",
    "Restrict anonymous users from joining meetings", "Block credential stealing from the Windows local security authority subsystem", "Ensure Safe Attachments policy is enabled",
  ];
  const secureScoreControlProfiles = controlTitles.map((title, i) => {
    const controlCategory = [0, 1, 2, 7, 8, 9, 10, 11, 19, 23, 24].includes(i) ? "Identity" : [3, 4, 5, 12, 13, 20, 21, 22, 26].includes(i) ? "Device" : [17, 18].includes(i) ? "Data" : "Apps";
    return {
      id: `control_${i}`,
      azureTenantId: id(4, 1),
      actionType: i === 10 || i === 23 ? "Behavior" : "Config",
      controlCategory,
      title,
      deprecated: false,
      implementationCost: i % 4 === 0 ? "Moderate" : i % 4 === 1 ? "Low" : i % 4 === 2 ? "High" : "Low",
      maxScore: [10, 9, 8, 9.5, 9, 7, 6, 1, 7.5, 7, 1, 4, 3, 5, 2, 3, 4, 3, 5, 2, 6, 4, 3, 1, 5, 2, 8.5, 6][i],
      rank: i + 1,
      remediation: `Follow the steps for: ${title}.`,
      service: controlCategory === "Identity" ? "AzureAD" : controlCategory === "Device" ? "MDE" : controlCategory === "Data" ? "MIP" : i % 2 ? "EXO" : "MDO",
      tier: i % 9 === 8 ? "Advanced" : "Core",
      userImpact: i % 3 === 0 ? "Moderate" : "Low",
      vendorInformation: { provider: "SecureScore", providerVersion: null, subProvider: null, vendor: "Microsoft" },
    };
  });

  return { entraDevices, conditionalAccessPolicies, applications, servicePrincipals, directoryRoles, directoryAudits, deviceCompliancePolicies, configurationPolicies, detectedApps, securityAlerts, securityIncidents, secureScores, secureScoreControlProfiles };
}
