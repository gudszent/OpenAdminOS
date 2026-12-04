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
}

const PEOPLE = [
  "Anna Kovacs", "Bence Nagy", "Csilla Toth", "David Szabo", "Eva Horvath",
  "Ferenc Varga", "Gabor Kiss", "Hanna Molnar", "Istvan Nemeth", "Judit Farkas",
  "Kristof Balogh", "Lilla Papp", "Mate Takacs", "Nora Juhasz", "Oliver Lakatos",
  "Petra Meszaros", "Robert Olah", "Sara Simon", "Tamas Racz", "Zsofia Fekete",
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

  return { now, managedDevices, users, groups, signIns };
}
