import type { GraphCacheResourceKind } from "@openadminos/agent-sdk";
import { filterableSchemaPaths, type CacheSchema, type CacheSchemaField } from "./cache-schema.js";
import { QUERY_CACHE_ROW_CAP } from "./tools.js";

/**
 * JSON Schema for one model reply in the tool loop, built from the cached
 * schemas. A local model decodes against it, so a cache query can only
 * name fields the cache holds, with values of the right JSON type, in the
 * envelope the loop parses. Values are typed but not limited to the
 * observed ones: an admin may ask about a value no cached row has, and
 * the honest answer to that is a zero count.
 */
export interface ReplySchemaInput {
  /** Resources whose cache queries are typed: the planned ones with a schema. */
  resources: ReadonlyArray<{ resource: GraphCacheResourceKind; schema: CacheSchema }>;
  /** Every other cache resource name a query may still name, untyped. */
  otherResources: readonly string[];
  /** Tools other than query_cache and count_cached offered this turn. */
  otherTools: readonly string[];
  /**
   * The reply must classify the question: every envelope then requires
   * "kind" and "sources" (an empty list is allowed), so a constrained
   * decoder cannot omit them and no repair turn is spent asking again.
   */
  requireKind?: boolean;
  /**
   * A "how many" question: only count_cached reads the cache. A small model
   * otherwise paged rows with query_cache and counted them by eye.
   */
  countOnly?: boolean;
  /**
   * A question about the largest group or a split ("which app had the most
   * sign-ins", "per city"): count_cached must carry groupBy. Without it a
   * small model listed every row and named the wrong winner.
   */
  requireGroupBy?: boolean;
  /**
   * Whether count_cached may group at all. False for a question that asks for
   * no split, so its condition has to be written as a filter. Defaults to true.
   */
  allowGroupBy?: boolean;
  /**
   * The question compares a number ("on more than 10 devices"): a cache query
   * must carry a filter. Qwen4 listed every row unfiltered and counted 8 apps
   * "on at least 10 devices" where 6 were.
   */
  requireFilter?: boolean;
  /**
   * Filter fields the question's terms name, per resource ("locked out" is
   * signIns status.errorCode). A cache query on that resource must filter
   * on them; the value stays the model's. A small model read the note that
   * names the filter and still left the condition out.
   */
  requiredFilters?: Readonly<Record<string, readonly string[]>>;
  /**
   * Resources whose answer is the top of a sort (the newest Secure Score,
   * the action worth the most): the only cache query offered on them is
   * that sorted read. A small model otherwise invented a tenant id filter
   * or read one row unsorted. With `filter`, the read may still narrow by
   * a field with listed values ("the Identity action worth the most" is a
   * category filter under the same sort); identifiers stay out.
   */
  sortedReads?: Readonly<Record<string, { field: string; direction: "asc" | "desc"; limit: number; filter?: boolean }>>;
  /**
   * No final answer in this reply: a tenant question with nothing read yet.
   * The loop rejects an answer without evidence, so offering it only costs
   * the call a small model spends stating a number it has not looked up.
   */
  noFinal?: boolean;
}

type Schema = Record<string, unknown>;

const OPERATORS = ["eq", "neq", "contains", "startsWith", "in", "gt", "gte", "lt", "lte"] as const;

/**
 * Fields whose values are a closed Graph enumeration, with every member,
 * so a filter on them can only name a value Graph can return. Members with
 * no cached row stay allowed: "high severity alerts" when none is cached
 * is an honest zero, which a list of observed values alone would turn into
 * the count of some other severity. Open fields (names, platforms,
 * publishers) are never closed.
 */
const CLOSED_VALUES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  securityAlerts: {
    status: ["new", "inProgress", "resolved"],
    severity: ["informational", "low", "medium", "high"],
    serviceSource: ["microsoftDefenderForEndpoint", "microsoftDefenderForIdentity", "microsoftDefenderForCloudApps", "microsoftDefenderForOffice365", "microsoft365Defender", "azureAdIdentityProtection", "microsoftAppGovernance", "dataLossPrevention", "microsoftDefenderForCloud", "microsoftSentinel", "microsoftInsiderRiskManagement"],
  },
  securityIncidents: {
    status: ["active", "resolved", "redirected", "inProgress", "awaitingAction"],
    severity: ["informational", "low", "medium", "high"],
    classification: ["unknown", "falsePositive", "truePositive", "informationalExpectedActivity"],
  },
  entraDevices: { trustType: ["AzureAd", "ServerAd", "Workplace"] },
  managedDevices: {
    complianceState: ["unknown", "compliant", "noncompliant", "conflict", "error", "inGracePeriod", "configManager"],
    managedDeviceOwnerType: ["unknown", "company", "personal"],
  },
  users: { userType: ["Member", "Guest"] },
  conditionalAccessPolicies: { state: ["enabled", "disabled", "enabledForReportingButNotEnforced"] },
  signIns: {
    conditionalAccessStatus: ["success", "failure", "notApplied"],
    riskState: ["none", "confirmedSafe", "remediated", "dismissed", "atRisk", "confirmedCompromised"],
    riskLevelDuringSignIn: ["none", "low", "medium", "high", "hidden"],
    riskLevelAggregated: ["none", "low", "medium", "high", "hidden"],
  },
  directoryAudits: { result: ["success", "failure", "timeout"] },
  applications: { signInAudience: ["AzureADMyOrg", "AzureADMultipleOrgs", "AzureADandPersonalMicrosoftAccount", "PersonalMicrosoftAccount"] },
  servicePrincipals: { servicePrincipalType: ["Application", "ManagedIdentity", "Legacy", "SocialIdp", "ServiceIdentity"] },
  secureScoreControlProfiles: { controlCategory: ["Identity", "Data", "Device", "Apps", "Infrastructure"] },
};

/** The enumeration's members and any other value the cache holds for the field (a member Graph added since). */
function closedValues(resource: string, field: CacheSchemaField): string[] | undefined {
  const members = CLOSED_VALUES[resource]?.[field.path];
  if (!members || !field.types.every(type => type === "text")) return undefined;
  return [...new Set([...members, ...(field.values ?? []).filter((value): value is string => typeof value === "string")])];
}

function scalarSchema(field: CacheSchemaField): Schema {
  const types = new Set(field.types.map(type => (type === "number" ? "number" : type === "boolean" ? "boolean" : "string")));
  return types.size === 1 ? { type: [...types][0] } : { type: [...types] };
}

function valueSchema(field: CacheSchemaField, resource: string): Schema {
  const closed = closedValues(resource, field);
  const scalar = closed ? { enum: closed } : scalarSchema(field);
  // Lower bounds come before upper bounds, the order a range is usually written in.
  const operators: Schema = {
    type: "object",
    properties: {
      ...Object.fromEntries(OPERATORS.map(op => [op,
        op === "in" ? { type: "array", items: scalar, minItems: 1, maxItems: 20 }
          : op === "contains" || op === "startsWith" ? { type: "string" }
            : scalar])),
      // Day windows the host resolves from its clock, for datetime fields.
      ...(field.types.includes("datetime") ? { withinLastDays: { type: "integer", minimum: 0 }, olderThanDays: { type: "integer", minimum: 0 } } : {}),
    },
    additionalProperties: false,
    minProperties: 1,
  };
  return { anyOf: [scalar, { type: "null" }, operators] };
}

/**
 * The `where` map, typed per field. llama.cpp's schema grammar emits an
 * object's properties only in their declared order, so with one order a
 * model that wrote {"userType":"Guest", then accountEnabled} (declared
 * before userType) was forced into an unrelated later field and the query
 * changed silently. Offering the fields in both orders lets any two filters
 * be written either way while every value stays typed. (An open map was
 * tried: it let the model put a number on a text field and tool parameters
 * inside where, and the eval got worse.)
 */
function whereSchema(paths: readonly string[], fields: ReadonlyMap<string, CacheSchemaField>, mustFilter: readonly string[], resource: string, atLeastOne = false): Schema {
  const typed = (order: readonly string[]): Schema => ({
    type: "object",
    properties: Object.fromEntries(order.map(path => [path, valueSchema(fields.get(path)!, resource)])),
    additionalProperties: false,
    ...(mustFilter.length ? { required: [...mustFilter] } : {}),
    ...(atLeastOne ? { minProperties: 1 } : {}),
  });
  const ordered = naturalFilterOrder(paths, fields);
  return ordered.length > 1 ? { anyOf: [typed(ordered), typed([...ordered].reverse())] } : typed(ordered);
}

/**
 * The order questions name filters in: the kind of thing first ("guest
 * accounts", "Windows devices": categorical fields with listed values),
 * then a state ("enabled": booleans), then numbers and free text, and a
 * time window last ("in 90 days": datetimes). With three filters, an order
 * outside the declared one and its reverse cannot be written at all (the
 * eval's d26 failed every run), so the declared order follows this one.
 * Fields of the same kind keep the cached order.
 */
function naturalFilterOrder(paths: readonly string[], fields: ReadonlyMap<string, CacheSchemaField>): string[] {
  const rank = (path: string) => {
    const field = fields.get(path)!;
    if (field.types.includes("datetime")) return 4;
    if (field.types.length === 1 && field.types[0] === "boolean") return 1;
    // Categorical: listed values on a text or list field ("Unified" in groupTypes is a kind of group).
    if (field.values?.length && field.types.every(type => type === "text" || type === "list")) return 0;
    if (field.types.includes("number")) return 2;
    return 3;
  };
  return paths.map((path, index) => ({ path, index, rank: rank(path) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.path);
}

/**
 * The row property a field path belongs to, as query_cache's select names
 * it. A property's own name can hold a dot ("@odata.type"), so the path is
 * not split: the schema lists every property before the fields inside it,
 * and the shortest listed path the field starts with is the property.
 */
function topLevelProperty(schema: CacheSchema, path: string): string {
  let top = path;
  for (const field of schema.fields) {
    if (field.path.length < top.length && path.startsWith(`${field.path}.`)) top = field.path;
  }
  return top;
}

const kindProperties: Schema = {
  kind: { enum: ["docs", "tenant", "mixed"] },
  sources: { type: "array", items: { type: "string" } },
};

function cacheQuery(tool: "query_cache" | "count_cached", resource: string, schema: CacheSchema | undefined, required: readonly string[], requiredFilters: readonly string[] = [], requireGroupBy = false, allowGroupBy = true, requireFilter = false): Schema {
  const paths = schema ? filterableSchemaPaths(schema) : [];
  // A resource cached with no rows has no fields to name; an empty enum is not a valid schema.
  if (schema && paths.length === 0) return cacheQuery(tool, resource, undefined, required, [], requireGroupBy, allowGroupBy, false);
  const fields = new Map(schema?.fields.map(field => [field.path, field]) ?? []);
  // Only fields this cache holds can be required.
  const mustFilter = requiredFilters.filter(path => paths.includes(path));
  const needsFilter = Boolean(schema) && requireFilter;
  const where: Schema = schema ? whereSchema(paths, fields, mustFilter, resource, needsFilter) : { type: "object" };
  const requiredParams = mustFilter.length || needsFilter ? ["resource", "where"] : ["resource"];
  const fieldName: Schema = schema ? { enum: paths } : { type: "string" };
  // Grouping by a timestamp counts each instant on its own; a period is a day-window filter instead.
  const groupable = paths.filter(path => !fields.get(path)?.types.includes("datetime"));
  const groupField: Schema | undefined = !allowGroupBy ? undefined : schema ? (groupable.length ? { enum: groupable } : undefined) : { type: "string" };
  // Projection names top-level properties; nested objects come back whole.
  const projectable: Schema = schema ? { enum: [...new Set(paths.map(path => topLevelProperty(schema, path)))] } : { type: "string" };
  const params: Schema = tool === "count_cached"
    ? {
      type: "object",
      properties: {
        resource: { const: resource },
        where,
        // No groupBy at all when every cached field is a timestamp.
        ...(groupField ? { groupBy: { type: "array", items: groupField, minItems: 1, maxItems: 3 } } : {}),
        list: { type: "boolean" },
      },
      required: requireGroupBy && groupField ? [...requiredParams, "groupBy"] : requiredParams,
      additionalProperties: false,
    }
    : {
      type: "object",
      properties: {
        resource: { const: resource },
        where,
        select: { type: "array", items: projectable, minItems: 1, maxItems: 20 },
        sort: { type: "object", properties: { field: fieldName, direction: { enum: ["asc", "desc"] } }, required: ["field"], additionalProperties: false },
        // The handler returns at most this many rows; a larger limit would be cut without notice.
        limit: { type: "integer", minimum: 1, maximum: QUERY_CACHE_ROW_CAP },
        offset: { type: "integer", minimum: 0 },
      },
      required: requiredParams,
      additionalProperties: false,
    };
  return {
    type: "object",
    properties: { ...kindProperties, tool: { const: tool }, params },
    required: ["tool", "params", ...required],
    additionalProperties: false,
  };
}

export function buildReplySchema(input: ReplySchemaInput): Schema {
  const envelopes: Schema[] = [];
  const required = input.requireKind ? ["kind", "sources"] : [];
  const tools = input.countOnly ? ["count_cached"] as const : ["count_cached", "query_cache"] as const;
  for (const { resource, schema } of input.resources) {
    const sorted = input.sortedReads?.[resource];
    if (sorted && schema.fields.some(field => field.path === sorted.field)) {
      // Categories only: text fields whose values the schema lists.
      const categories = sorted.filter ? filterableSchemaPaths(schema).filter(path => { const field = schema.fields.find(entry => entry.path === path)!; return Boolean(field.values?.length) && field.types.every(type => type === "text"); }) : [];
      envelopes.push({
        type: "object",
        properties: {
          ...kindProperties,
          tool: { const: "query_cache" },
          params: {
            type: "object",
            properties: {
              resource: { const: resource },
              ...(categories.length ? { where: whereSchema(categories, new Map(schema.fields.map(field => [field.path, field])), [], resource) } : {}),
              sort: { type: "object", properties: { field: { const: sorted.field }, direction: { const: sorted.direction } }, required: ["field", "direction"], additionalProperties: false },
              limit: { const: sorted.limit },
            },
            required: ["resource", "sort", "limit"],
            additionalProperties: false,
          },
        },
        required: ["tool", "params", ...required],
        additionalProperties: false,
      });
      continue;
    }
    for (const tool of tools) envelopes.push(cacheQuery(tool, resource, schema, required, input.requiredFilters?.[resource], input.requireGroupBy, input.allowGroupBy ?? true, input.requireFilter ?? false));
  }
  for (const resource of input.otherResources) {
    for (const tool of tools) envelopes.push(cacheQuery(tool, resource, undefined, required, [], input.requireGroupBy, input.allowGroupBy ?? true));
  }
  if (input.otherTools.length) {
    envelopes.push({
      type: "object",
      properties: { ...kindProperties, tool: { enum: [...input.otherTools] }, params: { type: "object" } },
      required: ["tool", "params", ...required],
      additionalProperties: false,
    });
  }
  if (!input.noFinal) envelopes.push({
    type: "object",
    properties: {
      ...kindProperties,
      final: { const: true },
      answer: { type: "string" },
      next: { type: "array", items: { type: "string" }, maxItems: 2 },
      title: { type: "string" },
    },
    required: ["final", "answer", ...required],
    additionalProperties: false,
  });
  return { anyOf: envelopes };
}
