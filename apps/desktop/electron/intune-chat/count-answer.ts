import { withValueMeaning } from "./cache-schema.js";

/**
 * The answer to a count or a breakdown, written by code from a
 * count_cached result. A small local model got the query right and then
 * misstated its result ("8 users" for 8 sign-ins, a per-user count read by
 * eye), so for these shapes the model only fills in the query. Returns
 * undefined whenever the result needs judgement: a zero the tool diagnosed,
 * a wider text match, a pinned group, or anything that is not a plain count
 * or the grouped count the question asked for.
 */
export interface CountAnswerInput {
  question: string;
  /** The resource's label, such as "Entra devices". */
  label: string;
  /** The call's params as the model wrote them. */
  params: unknown;
  /** The count_cached result. */
  result: unknown;
  /** The question asks for the largest group or a split, and the call must then carry groupBy. */
  grouped: boolean;
}

const GROUP_VALUE_CAP = 15;
const TIE_CAP = 5;

export function countAnswer(input: CountAnswerInput): string | undefined {
  if (!isRecord(input.params) || !isRecord(input.result)) return undefined;
  // "How many users and groups do we have?" needs more than this one count: a question with several parts stays with the model.
  if (/\b(and|or|versus|vs|compared?)\b|[,;]/i.test(input.question)) return undefined;
  const { params, result } = input;
  const total = result.totalCount;
  if (typeof total !== "number" || result.cached === false || result.exact !== true) return undefined;
  // Results that need judgement stay with the model: the tool found another reading of the query.
  if (result.correctedCount !== undefined || result.cachedValues || result.resolvedNames || result.widerMatches || result.comparison) return undefined;
  if (params.filters !== undefined) return undefined;
  // "The most" on a resource with a numeric measure (deviceCount, settingCount) may mean the largest value, not the
  // largest group: the result's extremes answer that, and the model reads them.
  if (result.extremes && /\b(most|highest|largest|biggest|top|fewest|least|lowest|smallest)\b/i.test(input.question)) return undefined;
  const groupBy = Array.isArray(params.groupBy) ? params.groupBy.filter((field): field is string => typeof field === "string") : [];
  if (input.grouped !== groupBy.length > 0) return undefined;
  const conditions = describeWhere(params.where);
  if (conditions === undefined) return undefined;
  const cached = isRecord(result.snapshot) && typeof result.snapshot.rows === "number" ? result.snapshot.rows : undefined;
  const label = input.label;
  const lines: string[] = [];
  if (total === 0) {
    lines.push(`No ${label} match ${conditions || "this query"}.${cached !== undefined ? ` The cache holds ${cached.toLocaleString("en-US")} rows.` : ""}`);
  } else if (!conditions) {
    lines.push(`${total.toLocaleString("en-US")} ${label} are cached.`);
  } else {
    lines.push(`${total.toLocaleString("en-US")}${cached !== undefined ? ` of ${cached.toLocaleString("en-US")}` : ""} ${label} match ${conditions}.`);
  }
  if (groupBy.length && total > 0) {
    if (!isRecord(result.groups)) return undefined;
    for (const field of groupBy) {
      const buckets = result.groups[field];
      if (!isRecord(buckets)) return undefined;
      const entries = Object.entries(buckets).filter((entry): entry is [string, number] => typeof entry[1] === "number").sort((a, b) => b[1] - a[1]);
      if (!entries.length) return undefined;
      // Many values that all have the same count (130 apps on one device each) are one sentence, not a list of names.
      if (entries.length > TIE_CAP && entries.every(([, rows]) => rows === entries[0]![1])) {
        lines.push(`Each of the ${entries.length.toLocaleString("en-US")} ${field} values has ${entries[0]![1].toLocaleString("en-US")}; none stands out.`);
        continue;
      }
      const lead = extreme(input.question, field, entries);
      if (lead) lines.push(lead);
      const shown = entries.slice(0, GROUP_VALUE_CAP);
      const rest = entries.slice(GROUP_VALUE_CAP);
      lines.push(`By ${field}: ${shown.map(([value, rows]) => `${meaning(field, value)} ${rows.toLocaleString("en-US")}`).join(", ")}${rest.length ? `, and ${rest.length} more values with ${rest.reduce((sum, [, rows]) => sum + rows, 0).toLocaleString("en-US")} in total` : ""}.`);
    }
  }
  const missing = Array.isArray(result.missingValues) ? result.missingValues.filter(isRecord) : [];
  for (const entry of missing) {
    if (typeof entry.field !== "string" || typeof entry.rows !== "number") continue;
    const names = Array.isArray(entry.names) ? entry.names.filter((name): name is string => typeof name === "string") : [];
    lines.push(`${entry.rows.toLocaleString("en-US")} more ${entry.rows === 1 ? "has" : "have"} no ${entry.field} value and ${entry.rows === 1 ? "is" : "are"} not counted${names.length ? `: ${names.slice(0, 20).join(", ")}` : ""}.`);
  }
  if (typeof result.coverage === "string" && result.coverage) lines.push(result.coverage.replace(/\brefreshedAt\b/g, "the last refresh"));
  return lines.join("\n\n");
}

/** "The most: X (12)." when the question asks for the largest or the smallest group; ties are all named. */
function extreme(question: string, field: string, entries: ReadonlyArray<[string, number]>): string | undefined {
  const most = /\b(most|highest|largest|biggest|top)\b/i.test(question);
  const fewest = /\b(fewest|least|lowest|smallest)\b/i.test(question);
  if (most === fewest) return undefined;
  const target = most ? entries[0]![1] : entries[entries.length - 1]![1];
  const tied = entries.filter(([, rows]) => rows === target).map(([value]) => meaning(field, value));
  if (tied.length > TIE_CAP) return `The ${most ? "most" : "fewest"}: ${tied.length} values tie at ${target.toLocaleString("en-US")}.`;
  return `The ${most ? "most" : "fewest"}: ${tied.join(" and ")} (${target.toLocaleString("en-US")}${tied.length > 1 ? " each" : ""}).`;
}

function meaning(field: string, value: string): string {
  // Rows with no value in the grouped field are their own bucket.
  if (!value.trim() || value === "null") return "(no value)";
  const number = /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
  const text = withValueMeaning(field, value === "true" ? true : value === "false" ? false : number ?? value);
  return text.replace(/^"(.*)"( \(.*\))?$/, "$1$2");
}

const OPERATORS: Record<string, string> = { eq: "is", neq: "is not", contains: "contains", startsWith: "starts with", gt: "is over", gte: "is at least", lt: "is under", lte: "is at most" };

/** The where map in words, "" for no condition, undefined for a form this writer does not cover. */
function describeWhere(where: unknown): string | undefined {
  if (where === undefined || where === null) return "";
  if (!isRecord(where)) return undefined;
  const parts: string[] = [];
  for (const [field, value] of Object.entries(where)) {
    if (value === null) { parts.push(`${field} has no value`); continue; }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") { parts.push(`${field} is ${withValueMeaning(field, value)}`); continue; }
    if (!isRecord(value)) return undefined;
    for (const [op, operand] of Object.entries(value)) {
      if (op === "withinLastDays" && typeof operand === "number") parts.push(`${field} within the last ${operand} days`);
      else if (op === "olderThanDays" && typeof operand === "number") parts.push(`${field} older than ${operand} days`);
      else if (op === "in" && Array.isArray(operand)) parts.push(`${field} is one of ${operand.map(item => withValueMeaning(field, item as string | number | boolean)).join(", ")}`);
      else if (OPERATORS[op] && (typeof operand === "string" || typeof operand === "number" || typeof operand === "boolean")) parts.push(`${field} ${OPERATORS[op]} ${withValueMeaning(field, operand)}`);
      else return undefined;
    }
  }
  return parts.join(" and ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
