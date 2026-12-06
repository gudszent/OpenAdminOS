import { withValueMeaning } from "./cache-schema.js";

/**
 * The answer to a count or a breakdown, written by code from a
 * count_cached result. A small local model got the query right and then
 * misstated its result ("8 users" for 8 sign-ins, a per-user count read by
 * eye), so for these shapes the model only fills in the query. Returns
 * undefined whenever the result needs judgement: a zero the tool diagnosed,
 * a wider text match, a pinned group, or anything that is not a plain count
 * or one grouped count.
 *
 * This only words a result. Whether the call answers the question is
 * decided before it, by questionCoverage: the caller passes a call that
 * covers the whole question, and the ranking that check read from it.
 */
export interface CountAnswerInput {
  /** The resource's label, such as "Entra devices". */
  label: string;
  /** The call's params as the model wrote them. */
  params: unknown;
  /** The count_cached result. */
  result: unknown;
  /** The question asks for the largest or the smallest group. */
  rank?: "most" | "fewest";
  /** The question asks for no split: a groupBy the model added is left out, and the total is the answer. */
  plain?: boolean;
}

const GROUP_VALUE_CAP = 15;
const TIE_CAP = 5;

export function countAnswer(input: CountAnswerInput): string | undefined {
  if (!isRecord(input.params) || !isRecord(input.result)) return undefined;
  const { params, result } = input;
  const total = result.totalCount;
  if (typeof total !== "number" || result.cached === false || result.exact !== true) return undefined;
  // Results that need judgement stay with the model: the tool found another reading of the query.
  // (A pinned group's comparison belongs to a split the question did not ask for when the count is plain.)
  if (result.correctedCount !== undefined || result.cachedValues || result.resolvedNames || result.widerMatches || (result.comparison && !input.plain)) return undefined;
  if (params.filters !== undefined) return undefined;
  const groupBy = input.plain ? [] : typeof params.groupBy === "string" ? [params.groupBy] : Array.isArray(params.groupBy) ? params.groupBy.filter((field): field is string => typeof field === "string") : [];
  // Several fields are counted one by one, not in combination: which of the two the question meant is not decided here.
  if (groupBy.length > 1 || (input.rank && !groupBy.length)) return undefined;
  const conditions = describeWhere(params.where);
  if (conditions === undefined) return undefined;
  // A zero for a person's name in a principal name field is a miss, not an answer: the name could not be resolved.
  if (total === 0 && isRecord(params.where) && Object.entries(params.where).some(([field, value]) => /userPrincipalName$/i.test(field) && typeof value === "string" && !value.includes("@"))) return undefined;
  // A follow-up on an earlier answer's list is counted within that list (tools.ts withPinnedRows).
  const pinned = typeof result.pinnedRows === "number" ? result.pinnedRows : undefined;
  const cached = isRecord(result.snapshot) && typeof result.snapshot.rows === "number" ? result.snapshot.rows : undefined;
  const label = input.label;
  const lines: string[] = [];
  if (pinned !== undefined) {
    const of = `of the ${pinned.toLocaleString("en-US")} ${label} in the earlier list`;
    lines.push(total === 0
      ? `None ${of} match ${conditions || "this query"}.`
      : conditions ? `${total.toLocaleString("en-US")} ${of} match ${conditions}.` : `${total.toLocaleString("en-US")} ${of} are still cached.`);
  } else if (total === 0) {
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
      // Rows with no value are not a group: SQL puts them in the "not reported" bucket, which a real value of that
      // text shares, and the result counts them apart. An empty text is no value either.
      const none = isRecord(result.missingGroups) && typeof result.missingGroups[field] === "number" ? result.missingGroups[field] : 0;
      const counted = Object.entries(buckets).filter((entry): entry is [string, number] => typeof entry[1] === "number")
        .map(([value, rows]): [string, number] => (value === NO_VALUE_BUCKET ? [value, rows - none] : [value, rows]));
      const entries = counted.filter(([value, rows]) => rows > 0 && value.trim() !== "").sort((a, b) => b[1] - a[1]);
      const unvalued = none + counted.filter(([value]) => value.trim() === "").reduce((sum, [, rows]) => sum + rows, 0);
      const without = unvalued > 0 ? `${unvalued.toLocaleString("en-US")} ${unvalued === 1 ? "has" : "have"} no ${field} value.` : undefined;
      if (!entries.length) {
        lines.push(`None of them has a ${field} value, so there are no groups to compare.`);
        continue;
      }
      // One row per value: the field identifies rows, and a ranking of such groups says nothing. The model reads the result.
      if (input.rank && entries.length > 1 && entries.every(([, rows]) => rows === 1)) return undefined;
      // Many values that all have the same count are one sentence, not a list of names.
      if (entries.length > TIE_CAP && entries.every(([, rows]) => rows === entries[0]![1])) {
        lines.push(`Each of the ${entries.length.toLocaleString("en-US")} ${field} values has ${entries[0]![1].toLocaleString("en-US")}; none stands out.`);
        if (without) lines.push(without);
        continue;
      }
      const lead = input.rank ? extreme(input.rank, field, entries) : undefined;
      if (lead) lines.push(lead);
      const shown = entries.slice(0, GROUP_VALUE_CAP);
      const rest = entries.slice(GROUP_VALUE_CAP);
      lines.push(`By ${field}: ${shown.map(([value, rows]) => `${meaning(field, value)} ${rows.toLocaleString("en-US")}`).join(", ")}${rest.length ? `, and ${rest.length} more values with ${rest.reduce((sum, [, rows]) => sum + rows, 0).toLocaleString("en-US")} in total` : ""}.`);
      if (without) lines.push(without);
    }
  }
  const missing = Array.isArray(result.missingValues) ? result.missingValues.filter(isRecord) : [];
  for (const entry of missing) {
    if (typeof entry.field !== "string" || typeof entry.rows !== "number") continue;
    const names = Array.isArray(entry.names) ? entry.names.filter((name): name is string => typeof name === "string") : [];
    lines.push(`${entry.rows.toLocaleString("en-US")} more ${entry.rows === 1 ? "has" : "have"} no ${entry.field} value and ${entry.rows === 1 ? "is" : "are"} not counted${names.length ? `: ${names.slice(0, 20).join(", ")}` : ""}.`);
  }
  // A grant control that is only one option in some of the counted policies (operator OR) is not required there.
  if (isRecord(result.grantAlternatives)) {
    const { rows, names } = result.grantAlternatives;
    if (typeof rows !== "number") return undefined;
    const listed = Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
    lines.push(`In ${rows.toLocaleString("en-US")} of them the grant operator is OR with other controls, so that control is one option there, not a requirement${listed.length ? `: ${listed.join(", ")}` : ""}.`);
  }
  if (typeof result.coverage === "string" && result.coverage) lines.push(result.coverage.replace(/\brefreshedAt\b/g, "the last refresh"));
  return lines.join("\n\n");
}

/** The bucket SQL gives rows with no value in a grouped field. */
const NO_VALUE_BUCKET = "not reported";

/** "The most: X (12)." for the largest or the smallest group; ties are all named. */
function extreme(rank: "most" | "fewest", field: string, entries: ReadonlyArray<[string, number]>): string {
  const most = rank === "most";
  const target = most ? entries[0]![1] : entries[entries.length - 1]![1];
  const tied = entries.filter(([, rows]) => rows === target).map(([value]) => meaning(field, value));
  if (tied.length > TIE_CAP) return `The ${most ? "most" : "fewest"}: ${tied.length} values tie at ${target.toLocaleString("en-US")}.`;
  return `The ${most ? "most" : "fewest"}: ${tied.join(" and ")} (${target.toLocaleString("en-US")}${tied.length > 1 ? " each" : ""}).`;
}

function meaning(field: string, value: string): string {
  // Only a label that reads back the same: "01" is not the number 1.
  const number = /^-?\d+(\.\d+)?$/.test(value) && String(Number(value)) === value ? Number(value) : undefined;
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

/**
 * The line a follow-up answer leads with when the planner re-read the
 * current data instead of the earlier list (SPEC "Follow-ups on pinned ids").
 */
export function reReadLine(reason: "over-cap" | "not-kept"): string {
  // TODO(ugur): the not-kept copy is the plan's proposal (tasks/chat-large-results-checks-plan.md, open question 3).
  return reason === "over-cap"
    ? "The earlier list had more than 500 rows, so this re-read the current data."
    : "The earlier list was not kept, so this re-read the current data.";
}

const PIN_NOUNS: Partial<Record<string, [string, string]>> = {
  managedDevices: ["device", "devices"], entraDevices: ["device", "devices"], windowsAutopilotDevices: ["device", "devices"],
  users: ["user", "users"], groups: ["group", "groups"], signIns: ["sign-in", "sign-ins"], mobileApps: ["app", "apps"],
};

/**
 * The line a follow-up answered on an earlier list leads with when the cache
 * changed since: "1 device was added since that list; it is not included."
 * Undefined when nothing the answer depends on changed.
 */
export function pinnedChangeLine(input: { resource: string; added: number; gone: number; pinned: number }): string | undefined {
  const [one, many] = PIN_NOUNS[input.resource] ?? ["row", "rows"];
  const parts: string[] = [];
  if (input.added > 0) {
    parts.push(`${input.added.toLocaleString("en-US")} ${input.added === 1 ? `${one} was` : `${many} were`} added since that list; ${input.added === 1 ? "it is" : "they are"} not included.`);
  }
  if (input.gone > 0) {
    parts.push(`${input.gone.toLocaleString("en-US")} of the ${input.pinned.toLocaleString("en-US")} ${input.gone === 1 ? "is" : "are"} no longer in the cache.`);
  }
  return parts.length ? parts.join(" ") : undefined;
}
