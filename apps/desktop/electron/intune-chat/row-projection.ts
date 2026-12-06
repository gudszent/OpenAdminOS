// Reads rows out of the intelligence store for Checks (projectRows) and the
// SQL helpers it shares with the store. No runtime import beyond Node, so
// the Checks worker (checks-worker.ts) loads this, not the whole store.
import type { DatabaseSync } from "node:sqlite";

import type { GraphCacheResourceKind } from "@openadminos/agent-sdk";

export type GraphCacheQueryOperator =
  | "eq"
  | "neq"
  | "contains"
  | "startsWith"
  | "in"
  | "lt"
  | "lte"
  | "gt"
  | "gte";

export interface GraphCacheQueryPredicate {
  field: string;
  op: GraphCacheQueryOperator;
  value: string | number | boolean | null | Array<string | number | boolean>;
}

/** What projectRows reads: one organization's cached resource or one answer's live rows. */
export interface ProjectRowsInput {
  source:
    | { kind: "cache"; tenantId: string; resource: GraphCacheResourceKind }
    | { kind: "answer"; tenantId: string; conversationId: string; messageId: string; now?: string };
  /** Field names or dotted paths, such as `status.errorCode`; the graph id always comes back as `id`. */
  fields: string[];
  filters?: GraphCacheQueryPredicate[];
  ids?: string[];
}

/** How one answer's live collection went: what was asked, what it covered and why it stopped. */
export interface ChatAnswerCollectionRecord {
  askedInterval: { start: string; end: string };
  /** Contiguous from the newest entry; null before any slice completed. */
  coveredInterval: { start: string; end: string } | null;
  /** The tenant's known log retention in days, or null when its tier is unknown. */
  knownRetentionDays: number | null;
  /** Null while collecting or when the asked interval was fully covered. */
  stopReason: string | null;
  interactiveOnly: boolean;
}

/** One answer's collection record with where it belongs and when it was collected. */
export interface ChatAnswerCollection extends ChatAnswerCollectionRecord {
  conversationId: string;
  tenantId: string;
  resource: GraphCacheResourceKind;
  rowCount: number;
  collectedAt: string;
  expiresAt: string;
}

/** One answer's collection record, or undefined when its rows are gone, expired or not this organization's and conversation's. */
export function chatAnswerCollection(db: DatabaseSync, input: { tenantId: string; conversationId: string; messageId: string; now?: string }): ChatAnswerCollection | undefined {
  const row = db
    .prepare(`SELECT conversation_id, tenant_id, resource, record_json, row_count, collected_at, expires_at
      FROM chat_answer_collections WHERE message_id = ? AND conversation_id = ? AND tenant_id = ? AND expires_at > ?`)
    .get(input.messageId, input.conversationId, input.tenantId, utcIso(input.now)) as { conversation_id: string; tenant_id: string; resource: string; record_json: string; row_count: number; collected_at: string; expires_at: string } | undefined;
  if (!row) return undefined;
  return {
    ...readJson<ChatAnswerCollectionRecord>(row.record_json, { askedInterval: { start: "", end: "" }, coveredInterval: null, knownRetentionDays: null, stopReason: null, interactiveOnly: false }),
    conversationId: row.conversation_id,
    tenantId: row.tenant_id,
    resource: row.resource as GraphCacheResourceKind,
    rowCount: row.row_count,
    collectedAt: row.collected_at,
    expiresAt: row.expires_at,
  };
}

/**
 * The named fields of each row plus its graph id as `id`; see
 * IntelligenceSqliteStore.projectRows, which calls this on its connection.
 */
export function projectRows(db: DatabaseSync, input: ProjectRowsInput): IterableIterator<Record<string, unknown>> | undefined {
  const fields = [...new Set(input.fields.map((field) => field.trim()))].filter((field) => field !== "id" && field !== "graphId");
  const paths = fields.map(projectionJsonPath);
  const where: string[] = [];
  const args: Array<string | number> = [];
  const source = input.source;
  let table: "graph_resources" | "chat_answer_rows";
  let order: string;
  if (source.kind === "cache") {
    table = "graph_resources";
    order = "graph_id ASC";
    where.push("tenant_id = ?", "resource = ?");
    args.push(source.tenantId, source.resource);
  } else {
    if (!chatAnswerCollection(db, source)) return undefined;
    table = "chat_answer_rows";
    order = "display_order ASC";
    where.push("message_id = ?", "conversation_id = ?", "tenant_id = ?");
    args.push(source.messageId, source.conversationId, source.tenantId);
  }
  for (const predicate of input.filters ?? []) {
    const built = buildGraphCachePredicateSql(predicate);
    where.push(built.sql);
    args.push(...built.args);
  }
  if (input.ids) {
    where.push("graph_id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(input.ids));
  }
  const columns = paths.map((_, index) => `json_type(raw_json, ?) AS t${index}, json_extract(raw_json, ?) AS v${index}`);
  const statement = db.prepare(
    `SELECT graph_id${columns.map((column) => `, ${column}`).join("")} FROM ${table} WHERE ${where.join(" AND ")} ORDER BY ${order}`,
  );
  const rows = statement.iterate(...paths.flatMap((path) => [path, path]), ...args) as Iterable<Record<string, unknown>>;
  return (function* () {
    for (const row of rows) {
      const projected: Record<string, unknown> = { id: row.graph_id };
      fields.forEach((field, index) => {
        const type = row[`t${index}`];
        if (type === null || type === undefined) return;
        const raw = row[`v${index}`];
        const value = type === "true" ? true
          : type === "false" ? false
          : type === "object" || type === "array" ? readJson<unknown>(String(raw), null)
          : raw;
        setProjectedField(projected, field, value);
      });
      yield projected;
    }
  })();
}

export function readJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function buildGraphCachePredicateSql(predicate: GraphCacheQueryPredicate): {
  sql: string;
  args: Array<string | number>;
} {
  const field = graphCacheFieldSql(predicate.field);
  const value = predicate.value;
  // Timestamps are compared as times, not text: "12:00:00Z" sorts after "12:00:00.500Z" as text though it is earlier.
  if (["lt", "lte", "gt", "gte"].includes(predicate.op) && typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) {
    const op = { lt: "<", lte: "<=", gt: ">", gte: ">=" }[predicate.op as "lt" | "lte" | "gt" | "gte"];
    return { sql: `julianday(${field}) ${op} julianday(?)`, args: [value] };
  }
  switch (predicate.op) {
    // Text equality ignores case only: an admin's "Personal" means Graph's
    // "personal". Punctuation and spaces count, so "Agent" and "Agent." stay
    // two values; a value that misses by a trailing period is diagnosed by
    // the count tool, not folded here.
    case "eq":
      return value === null ? { sql: `${field} IS NULL`, args: [] } : typeof value === "string" ? { sql: `${field} = ? COLLATE NOCASE`, args: [value] } : { sql: `${field} = ?`, args: [sqlScalar(value)] };
    case "neq":
      return value === null ? { sql: `${field} IS NOT NULL`, args: [] } : typeof value === "string" ? { sql: `${field} != ? COLLATE NOCASE`, args: [value] } : { sql: `${field} != ?`, args: [sqlScalar(value)] };
    case "contains":
      return {
        sql: `CAST(${field} AS TEXT) LIKE ? ESCAPE '\\'`,
        args: [`%${escapeSqlLike(String(sqlScalar(value)))}%`],
      };
    case "startsWith":
      return {
        sql: `CAST(${field} AS TEXT) LIKE ? ESCAPE '\\'`,
        args: [`${escapeSqlLike(String(sqlScalar(value)))}%`],
      };
    case "lt":
      return { sql: `${field} < ?`, args: [sqlScalar(value)] };
    case "lte":
      return { sql: `${field} <= ?`, args: [sqlScalar(value)] };
    case "gt":
      return { sql: `${field} > ?`, args: [sqlScalar(value)] };
    case "gte":
      return { sql: `${field} >= ?`, args: [sqlScalar(value)] };
    case "in": {
      if (!Array.isArray(value)) {
        throw new Error("query_cache predicate 'in' requires an array value.");
      }
      // A longer list is refused, never cut: a count over a cut list would be stated as exact.
      if (value.length > 20) throw new Error("query_cache predicate 'in' takes at most 20 values.");
      const values = value.map(sqlScalar);
      if (values.length === 0) return { sql: "1 = 0", args: [] };
      return {
        sql: value.every(item => typeof item === "string")
          ? `${field} COLLATE NOCASE IN (${values.map(() => "?").join(", ")})`
          : `${field} IN (${values.map(() => "?").join(", ")})`,
        args: values,
      };
    }
    default:
      throw new Error(`Unsupported query_cache operator: ${String(predicate.op)}`);
  }
}
function sqlScalar(value: unknown): string | number {
  if (Array.isArray(value)) return sqlScalar(value[0]);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}
export function graphCacheFieldSql(field: string): string {
  const normalized = field.trim();
  if (normalized === "appPlatform") {
    const odataType = graphCacheFieldSql("@odata.type");
    return `CASE
      WHEN ${odataType} IS NULL THEN NULL
      WHEN lower(${odataType}) LIKE '%macos%' THEN 'macOS'
      WHEN lower(${odataType}) LIKE '%android%' THEN 'Android'
      WHEN lower(${odataType}) LIKE '%win32%'
        OR lower(${odataType}) LIKE '%windows%'
        OR lower(${odataType}) LIKE '%winget%'
        OR lower(${odataType}) LIKE '%microsoftstoreforbusiness%'
        OR lower(${odataType}) LIKE '%officesuiteapp%' THEN 'Windows'
      WHEN lower(${odataType}) LIKE '%ios%' THEN 'iOS'
      ELSE ${odataType}
    END`;
  }
  if (normalized === "@odata.type") {
    return "json_extract(raw_json, '$.\"@odata.type\"')";
  }
  const column = GRAPH_CACHE_COLUMN_FIELDS[normalized];
  if (column) return column;
  // Nested properties such as deviceDetail.isManaged are read by JSON path.
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/.test(normalized)) {
    throw new Error(`Unsupported cache field: ${field}`);
  }
  return `json_extract(raw_json, '$.${normalized}')`;
}

/** Path segments that would reach an object's prototype; never a Graph property. */
const PROJECTION_FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** The JSON path projectRows reads a named field from; the cache's field-name rule applies. */
function projectionJsonPath(field: string): string {
  if (field === "@odata.type") return "$.\"@odata.type\"";
  if (
    !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/.test(field)
    || field.split(".").some((part) => PROJECTION_FORBIDDEN_SEGMENTS.has(part))
  ) {
    throw new Error(`Unsupported cache field: ${field}`);
  }
  return `$.${field}`;
}

/** Sets a projected value under its dotted path, as nested objects, through own data properties only. */
function setProjectedField(target: Record<string, unknown>, field: string, value: unknown): void {
  const define = (node: Record<string, unknown>, key: string, next: unknown) =>
    Object.defineProperty(node, key, { value: next, writable: true, enumerable: true, configurable: true });
  if (field === "@odata.type") {
    define(target, field, value);
    return;
  }
  const parts = field.split(".");
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = Object.hasOwn(node, part) ? node[part] : undefined;
    if (next === null || typeof next !== "object" || Array.isArray(next)) define(node, part, {});
    node = node[part] as Record<string, unknown>;
  }
  define(node, parts[parts.length - 1]!, value);
}

/**
 * A time as a UTC ISO string with milliseconds, the one format expires_at is
 * stored in, so expiry compares as text and uses its index. Now when omitted.
 */
export function utcIso(value?: string): string {
  const ms = value === undefined ? Date.now() : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Not a readable time: ${value}`);
  return new Date(ms).toISOString();
}

/** Fields read from a cache column rather than from the raw Graph JSON. */
export const GRAPH_CACHE_COLUMN_FIELDS: Readonly<Record<string, string>> = {
  graphId: "graph_id",
  id: "graph_id",
  searchText: "search_text",
  displayName: "display_name",
  userPrincipalName: "user_principal_name",
  operatingSystem: "operating_system",
  complianceState: "compliance_state",
  lastSeenAt: "last_seen_at",
  refreshedAt: "refreshed_at",
};
