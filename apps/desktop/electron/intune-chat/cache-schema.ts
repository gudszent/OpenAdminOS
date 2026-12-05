import { tenantValueKindForKey } from "./tenant-values.js";

/**
 * The queryable shape of one cached Graph resource, read from the cached
 * rows when they are written. It is what the model is told before it
 * writes a filter, and what the tools validate against: field paths
 * (nested objects as dotted paths), JSON types, how many rows carry a
 * value, and the values of categorical fields.
 */
export interface CacheSchemaField {
  /** Dotted path, for example deviceDetail.isManaged. */
  path: string;
  /** Observed kinds: text, number, boolean, datetime, object, list. */
  types: CacheSchemaType[];
  /** Rows with a non-null value. */
  filled: number;
  /**
   * Every distinct value, when there are at most MAX_VALUES and the field
   * does not identify a person, device or group. List fields hold their
   * items' values.
   */
  values?: Array<string | number | boolean>;
  /** Rows (or list items) holding each value, in the order of values. */
  counts?: number[];
}

export type CacheSchemaType = "text" | "number" | "boolean" | "datetime" | "object" | "list";

export interface CacheSchema {
  rows: number;
  fields: CacheSchemaField[];
}

const MAX_VALUES = 10;
const MAX_DEPTH = 3;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

interface Accumulator {
  types: Set<CacheSchemaType>;
  filled: number;
  values: Map<string, string | number | boolean>;
  counts: Map<string, number>;
  overflow: boolean;
}

/** Builds the schema of one resource from its cached Graph rows. */
export function buildCacheSchema(rows: readonly unknown[]): CacheSchema {
  const fields = new Map<string, Accumulator>();
  const field = (path: string) => {
    let entry = fields.get(path);
    if (!entry) fields.set(path, (entry = { types: new Set(), filled: 0, values: new Map(), counts: new Map(), overflow: false }));
    return entry;
  };
  const addValue = (entry: Accumulator, value: string | number | boolean) => {
    if (entry.overflow) return;
    const key = `${typeof value}:${String(value)}`;
    entry.values.set(key, value);
    entry.counts.set(key, (entry.counts.get(key) ?? 0) + 1);
    if (entry.values.size > MAX_VALUES) entry.overflow = true;
  };
  const visit = (record: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [key, value] of Object.entries(record)) {
      if (key.startsWith("@") && key !== "@odata.type") continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (value === null || value === undefined || value === "") {
        field(path);
        continue;
      }
      const entry = field(path);
      entry.filled += 1;
      if (Array.isArray(value)) {
        entry.types.add("list");
        for (const item of value) {
          if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") addValue(entry, item);
          else entry.overflow = true;
        }
      } else if (typeof value === "object") {
        entry.types.add("object");
        if (depth < MAX_DEPTH) visit(value as Record<string, unknown>, path, depth + 1);
      } else if (typeof value === "string" && ISO_DATETIME.test(value)) {
        entry.types.add("datetime");
        entry.overflow = true;
      } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        entry.types.add(typeof value === "string" ? "text" : typeof value === "number" ? "number" : "boolean");
        addValue(entry, value);
      }
    }
  };
  for (const row of rows) {
    if (row && typeof row === "object" && !Array.isArray(row)) visit(row as Record<string, unknown>, "", 1);
  }
  return {
    rows: rows.length,
    fields: [...fields.entries()].map(([path, entry]) => {
      const key = path.slice(path.lastIndexOf(".") + 1);
      // Names and identifiers are never listed: the schema goes into the
      // prompt, and a value list there would spread them.
      const listValues = !entry.overflow && entry.values.size > 0 && tenantValueKindForKey(key) === undefined;
      return {
        path,
        types: [...entry.types].sort(),
        filled: entry.filled,
        ...(listValues ? (() => {
          const keys = [...entry.values.keys()].sort((a, b) => String(entry.values.get(a)).localeCompare(String(entry.values.get(b))));
          return { values: keys.map(k => entry.values.get(k)!), counts: keys.map(k => entry.counts.get(k)!) };
        })() : {}),
      };
    }),
  };
}

/** Field paths a filter can name: every leaf and list, not the objects that hold them. */
export function filterableSchemaPaths(schema: CacheSchema): string[] {
  return schema.fields.filter(field => field.filled > 0 && !(field.types.length === 1 && field.types[0] === "object")).map(field => field.path);
}

/**
 * What a listed value means in admin words, next to the value itself: a
 * small model filtered "Microsoft 365 groups" on nothing and "wrong
 * password" on the locked-account code, although hints elsewhere in the
 * prompt said otherwise. The value line is where it looks.
 */
const DEFENDER_SERVICES: Record<string, string> = {
  microsoftDefenderForEndpoint: "Defender for Endpoint",
  microsoftDefenderForOffice365: "Defender for Office 365",
  microsoftDefenderForIdentity: "Defender for Identity",
  microsoftDefenderForCloudApps: "Defender for Cloud Apps",
  microsoftDefenderForCloud: "Defender for Cloud",
};

const VALUE_MEANINGS: Record<string, Record<string, string>> = {
  groupTypes: { Unified: "Microsoft 365 group", DynamicMembership: "dynamic membership" },
  "status.errorCode": { "0": "success", "50126": "invalid username or password", "50053": "account locked", "50074": "MFA required", "50076": "MFA required", "53003": "blocked by Conditional Access" },
  conditionalAccessStatus: { failure: "blocked by Conditional Access", notApplied: "no policy applied" },
  // Entra ID
  trustType: { AzureAd: "Microsoft Entra joined", ServerAd: "Microsoft Entra hybrid joined", Workplace: "Microsoft Entra registered" },
  state: { enabledForReportingButNotEnforced: "report-only" },
  "grantControls.builtInControls": { mfa: "require multifactor authentication", block: "block access", compliantDevice: "require a compliant device", domainJoinedDevice: "require a hybrid joined device" },
  signInAudience: { AzureADMyOrg: "single tenant", AzureADMultipleOrgs: "multi-tenant", AzureADandPersonalMicrosoftAccount: "multi-tenant and personal accounts" },
  servicePrincipalType: { ManagedIdentity: "managed identity", Application: "enterprise application" },
  // Intune
  "@odata.type": {
    "#microsoft.graph.windows10CompliancePolicy": "Windows 10 and later",
    "#microsoft.graph.iosCompliancePolicy": "iOS and iPadOS",
    "#microsoft.graph.macOSCompliancePolicy": "macOS",
    "#microsoft.graph.androidCompliancePolicy": "Android device administrator",
    "#microsoft.graph.androidWorkProfileCompliancePolicy": "Android Enterprise work profile",
    "#microsoft.graph.androidDeviceOwnerCompliancePolicy": "Android Enterprise fully managed",
  },
  // Defender
  status: { new: "open, not triaged", inProgress: "open", active: "open" },
  serviceSource: DEFENDER_SERVICES,
  detectionSource: DEFENDER_SERVICES,
};

/**
 * What a field means when its name invites a wrong reading: "failure" in
 * conditionalAccessStatus read as a failed sign-in, while a failed sign-in
 * is any nonzero error code (a Conditional Access block is 53003).
 */
const FIELD_MEANINGS: Record<string, string> = {
  "status.errorCode": "The sign-in result: 0 succeeded, any other code failed. Filter on it only when the admin asks about failed or successful sign-ins",
  conditionalAccessStatus: "The Conditional Access outcome, not the sign-in result",
  trustType: "How the device is joined",
  activityDisplayName: 'The operation in words, such as "Delete user"; filter it for one kind of change',
  currentScore: "The Secure Score of that day; the newest row is the current score",
  // The path is not unique to sign-ins, so the wording holds wherever a resource is named next to an app.
  resourceDisplayName: "The API that was accessed, not the app signed in to",
};

/** What a value of a field means in admin words ("ServerAd": Microsoft Entra hybrid joined), when the schema says. */
export function valueMeaning(path: string, value: string | number | boolean): string | undefined {
  return VALUE_MEANINGS[path]?.[String(value)];
}

export function withValueMeaning(path: string, value: string | number | boolean): string {
  const text = typeof value === "string" ? JSON.stringify(value) : String(value);
  const meaning = valueMeaning(path, value);
  return meaning ? `${text} (${meaning})` : text;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The schema as one compact line per field, for the prompt:
 *     status.errorCode: number, values 0 (success) | 50126 (invalid username or password)
 * Objects are left out (their fields are listed by dotted path), and
 * fields no row carries are named once at the end so the model does not
 * filter on them. Graph property descriptions were tried and left out: the
 * 9B eval did not change without them, and they cost prompt bytes.
 */
export function formatCacheSchema(resource: string, schema: CacheSchema): string {
  const lines: string[] = [];
  const empty: string[] = [];
  for (const field of schema.fields) {
    if (field.filled === 0) {
      empty.push(field.path);
      continue;
    }
    // An object is not filtered itself; its fields follow as dotted paths.
    if (field.types.length === 1 && field.types[0] === "object") continue;
    // OData annotations such as authenticationStrength@odata.context are response metadata, not tenant state.
    if (/@odata\.(?!type$)/.test(field.path)) continue;
    const type = field.types.join(" or ");
    // Object IDs (users, groups, apps a policy names) are not values a question filters by name; they are left out.
    const listed = field.values?.filter(value => typeof value !== "string" || !GUID.test(value)) ?? [];
    const ids = (field.values?.length ?? 0) > listed.length ? (listed.length ? " and object IDs" : ", values are object IDs") : "";
    const values = field.values?.length
      // Counts stay out of the prompt: a number there could be stated without a lookup.
      ? `${listed.length ? `, values ${listed.map(value => withValueMeaning(field.path, value)).join(" | ")}` : ""}${ids}`
      : "";
    lines.push(`  ${field.path}: ${type}${values}${FIELD_MEANINGS[field.path] ? `. ${FIELD_MEANINGS[field.path]}` : ""}`);
  }
  return [
    `${resource} (${schema.rows} cached rows) fields:`,
    ...lines,
    ...(empty.length ? [`  no value in any row (do not filter on these): ${empty.join(", ")}`] : []),
  ].join("\n");
}
