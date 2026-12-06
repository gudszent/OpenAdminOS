import { isIPv4, isIPv6 } from "node:net";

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
   * Every distinct value except object IDs, when there are at most
   * MAX_VALUES and the field identifies nothing (see listableValues). List
   * fields hold their items' values.
   */
  values?: Array<string | number | boolean>;
  /** Rows (or list items) holding each value, in the order of values. */
  counts?: number[];
  /** Object IDs were among the listed values; they are left out of values. */
  hasObjectIds?: true;
}

export type CacheSchemaType = "text" | "number" | "boolean" | "datetime" | "object" | "list";

export interface CacheSchema {
  rows: number;
  fields: CacheSchemaField[];
}

const MAX_VALUES = 10;
const MAX_DEPTH = 3;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * Fields that would count as identifying by name (a Name or DisplayName
 * ending, or a tenant label key) but hold categories: an app, an API, an
 * audit operation, a device category, a department or an office. Local
 * models need their values to write filters. companyName stays identifying.
 * The MCP egress index (tenant-values.ts) still treats department and
 * officeLocation as labels; that is a separate rule.
 */
const CATEGORY_KEYS = new Set([
  "appDisplayName", "applicationDisplayName", "resourceDisplayName", "activityDisplayName",
  "componentName", "deviceCategoryDisplayName", "servicePlanName", "department", "officeLocation",
]);

/**
 * Key endings of identifying fields the tenant value index does not name:
 * names (surname, servicePrincipalName, enrollmentProfileName), e-mail,
 * addresses (ipAddress, wiFiMacAddress, streetAddress), hardware ids
 * (serialNumber, imei), security identifiers (sid, onPremisesSid), phone
 * and fax numbers, people a record points to (owner, manager), a dynamic
 * group rule (it can name a UPN) and a location's coordinates.
 */
const IDENTIFYING_KEY = /(?:names?|mails?|address(?:es)?|serialnumbers?|imei|meid|udid|iccid|phones?|phonenumbers?|faxnumbers?|guids?|identifiers?|sids?|owners?|managers?|membershiprule|latitude|longitude|altitude)$/i;
/** IPs (ip, clientIP, ipv6) and MACs (mac, wifiMac). Case-sensitive, so ownership, membership and stomach do not match. */
const ADDRESS_KEY = /(?:^ip|[a-z0-9](?:Ip|IP)|^ipv6|[a-z0-9]Ipv6|^mac|[a-z0-9](?:Mac|MAC))s?$/;
/** A four-part version (1.409.123.0) reads like an IPv4 address. */
const VERSION_KEY = /version$/i;

const EMAIL_VALUE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAC_VALUE = /^[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}$/i;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a field identifies a person, device, group or object (names,
 * UPNs, e-mail, ids, IPs, device names, hardware ids). Its values are
 * never listed in the schema, which goes into the prompt; its path and
 * type still are. Category fields (OS, compliance state, error codes,
 * app names) keep their values.
 */
export function isIdentifyingField(path: string): boolean {
  const key = path.slice(path.lastIndexOf(".") + 1);
  if (CATEGORY_KEYS.has(key)) return false;
  return tenantValueKindForKey(key) !== undefined || IDENTIFYING_KEY.test(key) || ADDRESS_KEY.test(key);
}

/**
 * The values of a field that may be listed, with their counts: none for an
 * identifying field or one holding an e-mail, IP or MAC address, whatever
 * its name. Object IDs (the users and groups a policy names) are left out
 * of any field; values such as "All" next to them stay.
 */
function listableValues(path: string, values: ReadonlyArray<string | number | boolean>, counts: readonly number[]): Pick<CacheSchemaField, "values" | "counts" | "hasObjectIds"> {
  if (isIdentifyingField(path)) return {};
  const versionKey = VERSION_KEY.test(path.slice(path.lastIndexOf(".") + 1));
  const address = (value: string) => EMAIL_VALUE.test(value) || isIPv6(value) || MAC_VALUE.test(value) || (!versionKey && isIPv4(value));
  if (values.some(value => typeof value === "string" && address(value))) return {};
  const kept = values.flatMap((value, index) => (typeof value === "string" && GUID.test(value) ? [] : [index]));
  return {
    ...(kept.length ? { values: kept.map(index => values[index]!), counts: kept.map(index => counts[index]!) } : {}),
    ...(kept.length < values.length ? { hasObjectIds: true as const } : {}),
  };
}

/**
 * Marks the keys of a bucket object that the code building it wrote itself
 * and that hold no row value, such as the "(N other values)" rest of a long
 * breakdown. Only that code sets it; a key is never judged by its text, since
 * a row can hold any text. The marker is not serialized.
 */
export const HOST_BUCKETS: unique symbol = Symbol("host-written bucket keys");

/** A bucket object whose summary keys the code that built it marked. */
export type MarkedBuckets = Record<string, number> & { [HOST_BUCKETS]?: ReadonlySet<string> };

/**
 * The group keys of a resource whose rows are kept from the model (judged
 * large, or withheld from the answer pack) that may still reach it: a key
 * passes only when the field is not identifying and the stored schema lists
 * that exact value for it (a value the tool loop's system prompt lists in its
 * schema; the answer pack sends no schema, so there the key is new to the
 * model, but no more a row value than in the schema), or the bucket object
 * marks it as host-written (HOST_BUCKETS). Everything else, "not reported"
 * included, is withheld. The rule is per key, not per field: a field holding
 * "All" and object ids forwards "All" and withholds the ids. `withheld`
 * counts the values withheld per field. `keyOf` gives the key a listed value
 * is written as, when the breakdown writes values with their meaning.
 */
export function forwardableGroups(
  schema: CacheSchema | undefined,
  groups: Readonly<Record<string, Readonly<MarkedBuckets>>>,
  keyOf: (path: string, value: string | number | boolean) => string = (_path, value) => String(value),
): { groups: Record<string, Record<string, number>>; withheld: Record<string, number> } {
  const kept: Record<string, Record<string, number>> = {};
  const withheld: Record<string, number> = {};
  for (const [path, buckets] of Object.entries(groups)) {
    // SQL aggregates write a boolean as 1 or 0.
    const listed = isIdentifyingField(path) ? new Set<string>() : new Set((schema?.fields.find((field) => field.path === path)?.values ?? [])
      .flatMap((value) => [keyOf(path, value), ...(typeof value === "boolean" ? [value ? "1" : "0"] : [])]));
    const entries = Object.entries(buckets ?? {});
    const host = buckets?.[HOST_BUCKETS];
    const passed = entries.filter(([key]) => listed.has(key) || (!isIdentifyingField(path) && host?.has(key) === true));
    if (passed.length) kept[path] = Object.fromEntries(passed);
    if (passed.length < entries.length) withheld[path] = entries.length - passed.length;
  }
  return { groups: kept, withheld };
}

/**
 * The schema without values of identifying fields. A schema stored before
 * a field counted as identifying is read through this, so its values reach
 * neither the prompt nor the tools.
 */
export function withoutIdentifyingValues(schema: CacheSchema): CacheSchema {
  return {
    ...schema,
    fields: schema.fields.map(field => {
      if (!field.values?.length) return field;
      const { values: _values, counts: _counts, ...rest } = field;
      return { ...rest, ...listableValues(field.path, field.values, field.counts ?? []) };
    }),
  };
}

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
      // Names and identifiers are never listed: the schema goes into the
      // prompt, and a value list there would spread them.
      const keys = entry.overflow ? [] : [...entry.values.keys()].sort((a, b) => String(entry.values.get(a)).localeCompare(String(entry.values.get(b))));
      return {
        path,
        types: [...entry.types].sort(),
        filled: entry.filled,
        ...listableValues(path, keys.map(k => entry.values.get(k)!), keys.map(k => entry.counts.get(k)!)),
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
    // Counts stay out of the prompt: a number there could be stated without a lookup.
    const values = `${field.values?.length ? `, values ${field.values.map(value => withValueMeaning(field.path, value)).join(" | ")}` : ""}`
      // Object IDs (users, groups, apps a policy names) are not values a question filters by name; only their presence is told.
      + (field.hasObjectIds ? (field.values?.length ? " and object IDs" : ", values are object IDs") : "");
    lines.push(`  ${field.path}: ${type}${values}${FIELD_MEANINGS[field.path] ? `. ${FIELD_MEANINGS[field.path]}` : ""}`);
  }
  return [
    `${resource} (${schema.rows} cached rows) fields:`,
    ...lines,
    ...(empty.length ? [`  no value in any row (do not filter on these): ${empty.join(", ")}`] : []),
  ].join("\n");
}
