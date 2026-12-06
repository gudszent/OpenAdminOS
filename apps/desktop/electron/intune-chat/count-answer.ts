import { withValueMeaning } from "./cache-schema.js";
import type { GraphCacheQueryPredicate } from "./sqlite-store.js";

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
  const conditions = describeWhere(params.where, { one: total === 1 });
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
      ? `None ${of} ${conditions || "match this query"}.`
      : conditions ? `${total.toLocaleString("en-US")} ${of} ${conditions}.` : `${total.toLocaleString("en-US")} ${of} are still cached.`);
  } else if (total === 0) {
    lines.push(`${conditions ? `None of the cached ${label} ${conditions}.` : `No ${label} match this query.`}${cached !== undefined ? ` The cache holds ${cached.toLocaleString("en-US")} rows.` : ""}`);
  } else if (!conditions) {
    lines.push(`${total.toLocaleString("en-US")} ${label} are cached.`);
  } else {
    lines.push(`${total.toLocaleString("en-US")}${cached !== undefined ? ` of ${cached.toLocaleString("en-US")}` : ""} ${label} ${conditions}.`);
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
      const without = unvalued > 0 ? `${unvalued.toLocaleString("en-US")} ${unvalued === 1 ? "has" : "have"} no ${fieldWords(field)} value.` : undefined;
      if (!entries.length) {
        lines.push(`None of them has ${article(fieldWords(field))} ${fieldWords(field)} value, so there are no groups to compare.`);
        continue;
      }
      // One row per value: the field identifies rows, and a ranking of such groups says nothing. The model reads the result.
      if (input.rank && entries.length > 1 && entries.every(([, rows]) => rows === 1)) return undefined;
      // Many values that all have the same count are one sentence, not a list of names.
      if (entries.length > TIE_CAP && entries.every(([, rows]) => rows === entries[0]![1])) {
        lines.push(`Each of the ${entries.length.toLocaleString("en-US")} ${fieldWords(field)} values has ${entries[0]![1].toLocaleString("en-US")}; none stands out.`);
        if (without) lines.push(without);
        continue;
      }
      const lead = input.rank ? extreme(input.rank, field, entries) : undefined;
      if (lead) lines.push(lead);
      const shown = entries.slice(0, GROUP_VALUE_CAP);
      const rest = entries.slice(GROUP_VALUE_CAP);
      lines.push(`By ${fieldWords(field)}: ${shown.map(([value, rows]) => `${meaning(field, value)} ${rows.toLocaleString("en-US")}`).join(", ")}${rest.length ? `, and ${rest.length} more values with ${rest.reduce((sum, [, rows]) => sum + rows, 0).toLocaleString("en-US")} in total` : ""}.`);
      if (without) lines.push(without);
    }
  }
  lines.push(...missingValueLines(result));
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

/**
 * One line per field whose rows with no value a comparison left out
 * (count_cached missingValues): "4 more have no lastSyncDateTime value and
 * are not counted: ...". Without names when they must not be written.
 */
export function missingValueLines(result: unknown, options: { names?: boolean } = {}): string[] {
  const missing = isRecord(result) && Array.isArray(result.missingValues) ? result.missingValues.filter(isRecord) : [];
  return missing.flatMap((entry) => {
    if (typeof entry.field !== "string" || typeof entry.rows !== "number") return [];
    const names = options.names !== false && Array.isArray(entry.names) ? entry.names.filter((name): name is string => typeof name === "string") : [];
    return [`${entry.rows.toLocaleString("en-US")} more ${entry.rows === 1 ? "has" : "have"} no ${fieldWords(entry.field)} value and ${entry.rows === 1 ? "is" : "are"} not counted${names.length ? `: ${names.slice(0, 20).join(", ")}` : ""}.`];
  });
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

/**
 * The where map as a verb phrase on the rows, worded like conditionPhrase ("have trust type \"ServerAd\" (hybrid
 * joined)", "failed"), "" for no condition, undefined for a form this writer does not cover.
 */
function describeWhere(where: unknown, options: { one?: boolean } = {}): string | undefined {
  if (where === undefined || where === null) return "";
  if (!isRecord(where)) return undefined;
  const predicates: GraphCacheQueryPredicate[] = [];
  const windows: string[] = [];
  const have = options.one ? "has" : "have";
  for (const [field, value] of Object.entries(where)) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") { predicates.push({ field, op: "eq", value }); continue; }
    if (!isRecord(value)) return undefined;
    for (const [op, operand] of Object.entries(value)) {
      const words = fieldWords(field);
      if (op === "withinLastDays" && typeof operand === "number") windows.push(`${have} ${article(words)} ${words} in the last ${operand} days`);
      else if (op === "olderThanDays" && typeof operand === "number") windows.push(`${have} ${article(words)} ${words} more than ${operand} days ago`);
      else if (op === "in" && Array.isArray(operand) && operand.every((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")) predicates.push({ field, op: "in", value: operand as Array<string | number | boolean> });
      else if (["eq", "neq", "contains", "startsWith", "gt", "gte", "lt", "lte"].includes(op) && (typeof operand === "string" || typeof operand === "number" || typeof operand === "boolean")) predicates.push({ field, op: op as GraphCacheQueryPredicate["op"], value: operand });
      else return undefined;
    }
  }
  return [conditionPhrase(predicates, options), ...windows].filter(Boolean).join(" and ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The line a follow-up answer leads with when the planner re-read the
 * current data instead of the earlier list (SPEC "Follow-ups on pinned ids").
 */
export function reReadLine(reason: "over-cap" | "not-kept" | "expired"): string {
  // TODO(ugur): the not-kept copy is the plan's proposal (tasks/chat-large-results-checks-plan.md, open question 3).
  if (reason === "expired") return "The sign-ins collected for the earlier list have expired, so this re-read the current data.";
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

/** "18 Nov" for a collection boundary, in UTC. */
export function liveDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

/** "6 Dec 12:00 UTC": the cutoff a read that runs until now was counted up to. */
export function liveTime(iso: string): string {
  return `${liveDay(iso)} ${new Date(iso).toISOString().slice(11, 16)} UTC`;
}

/** A live sign-in collection as the answer words it (log-collection.ts). */
export interface LiveCollectionSummary {
  record: {
    askedInterval: { start: string; end: string };
    coveredInterval: { start: string; end: string } | null;
    knownRetentionDays: number | null;
    stopReason: string | null;
  };
  rowCount: number;
  oldestEntry?: string;
  stopDetail?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What a live collection covered, in one or two sentences, for the read
 * the answer is about. `exact` says the read's own interval lies within
 * what was collected, so no stop reason applies to it. Retention is stated
 * only as a verified tier's (P1, P2) and only when the asked whole days
 * exceed it; otherwise only what Graph returned is worded.
 */
export function liveCoverageText(collection: LiveCollectionSummary, read: { exact: boolean; missing?: LiveReadGap }): string {
  const { record } = collection;
  const coveredInterval = record.coveredInterval;
  const covered = coveredInterval && Date.parse(coveredInterval.start) < Date.parse(coveredInterval.end)
    ? `Interactive sign-ins collected live from ${liveDay(coveredInterval.start)} to ${liveDay(coveredInterval.end)}`
    : "No interactive sign-ins were collected";
  // Observed, never assumed: entries that end well inside the collected window.
  const observed = coveredInterval && collection.oldestEntry && Date.parse(collection.oldestEntry) - Date.parse(coveredInterval.start) > DAY_MS
    ? ` Graph returned no entries older than ${liveDay(collection.oldestEntry)}.`
    : "";
  const askedDays = Math.floor((Date.parse(record.askedInterval.end) - Date.parse(record.askedInterval.start)) / DAY_MS);
  switch (record.stopReason) {
    case "retention":
      // Nothing covered: the asked period ended before the retention, so no request was made.
      if (!coveredInterval) {
        return record.knownRetentionDays !== null
          ? `${covered}. This organization's Microsoft Entra ID P1 or P2 licence keeps sign-in logs for ${record.knownRetentionDays} days; the asked period ended before that.`
          : `${covered}. Microsoft Entra keeps sign-in logs for 30 days at most; the asked period ended before that.`;
      }
      return record.knownRetentionDays !== null
        ? `${covered}. This organization's Microsoft Entra ID P1 or P2 licence keeps sign-in logs for ${record.knownRetentionDays} days; covered ${record.knownRetentionDays} of the ${askedDays} days asked.${observed}`
        : `${covered}. Microsoft Entra keeps sign-in logs for 30 days at most, so 30 of the ${askedDays} days asked were read.${observed}`;
    case "licence":
    case "error":
      return `${covered}. ${collection.stopDetail ?? ""} Earlier entries were not collected.`.replace(/\s+/g, " ");
    default:
      break;
  }
  if (read.exact) return `${covered}.${observed}`;
  // A reused collection that does not reach the read's newer end: only the one collection explains that gap.
  if (read.missing === "newer" || read.missing === "both") return onceLine(covered, read.missing);
  switch (record.stopReason) {
    case "row-budget":
      return `${covered}. Collection stopped at the 100,000-entry budget; earlier entries were not collected.`;
    case "time-budget":
      return `${covered}. Collection stopped at the 5-minute limit; earlier entries were not collected.`;
    case "stopped":
      return `${covered}. Collection was stopped; earlier entries were not collected.`;
    default:
      // The answer collected once, for a shorter period than this read asks about.
      return onceLine(covered, read.missing ?? "earlier");
  }
}

/** Which end of a read the answer's one collection does not reach. */
export type LiveReadGap = "earlier" | "newer" | "both";

function onceLine(covered: string, missing: LiveReadGap): string {
  const which = missing === "both" ? "earlier and newer" : missing;
  return `${covered}. Sign-ins are collected once per answer; ${which} entries were not collected for this one. Ask again to cover the longer period.`;
}

/**
 * The answer to a count or list over live sign-ins, written by code for
 * every provider (a live result is large whatever its size). It holds no
 * row value: group values and rows are in the tables. `span` is the read's
 * own interval within what was collected, the window the count is over; a
 * count that is not exact is "at least" over that span, never the asked
 * period's total.
 */
export function liveCountAnswer(input: {
  collection: LiveCollectionSummary;
  /** The read's filters without the time window, worded by conditionPhrase. */
  filters?: readonly GraphCacheQueryPredicate[];
  total: number;
  span: { start: string; end: string } | null;
  exact: boolean;
  /** The read runs until now: its span ends at a fixed cutoff, the collection's covered end, said as a time. */
  cutoff?: boolean;
  /** Which end of the read the collection does not reach, when it is not exact. */
  missing?: LiveReadGap;
  /** "The table lists them.", "The breakdown by status.errorCode is in the table.", or why no table was attached. */
  tableLine?: string;
  /** A grouped read: how many different values each grouped field has among the counted rows. */
  distinct?: Readonly<Record<string, number>>;
}): string {
  const { collection, total, span, exact } = input;
  const conditions = conditionPhrase(input.filters, { one: total === 1 });
  const failed = collection.record.stopReason === "licence" || collection.record.stopReason === "error";
  // Refused or failed before any entry: the reason is the answer.
  if (collection.rowCount === 0 && failed) {
    return `The sign-ins for this question could not be collected.${collection.stopDetail ? ` ${collection.stopDetail}` : ""}`;
  }
  // Nothing of the read's own interval was collected (a Stop or the time limit first, or a read wholly before the
  // collected part): the reason is said with it.
  if (!span) return `The sign-ins for this question were not collected. ${liveCoverageText(collection, { exact: false })}`;
  // A read that runs until now states the cutoff time; an explicit end within a day states its time too.
  const midnight = span.end.slice(11, 23) === "00:00:00.000";
  const window = input.cutoff ? ` from ${liveDay(span.start)} up to ${liveTime(span.end)}` : ` from ${liveDay(span.start)} to ${midnight ? liveDay(span.end) : liveTime(span.end)}`;
  const count = total.toLocaleString("en-US");
  const noun = total === 1 ? "interactive sign-in" : "interactive sign-ins";
  const lead = total === 0
    ? exact
      ? conditions ? `None of the interactive sign-ins${window} ${conditions}.` : `No interactive sign-ins were recorded${window}.`
      : conditions ? `None of the interactive sign-ins collected${window} ${conditions}.` : `No interactive sign-ins were collected${window}.`
    : `${exact ? "" : "At least "}${count} ${noun}${window}${conditions ? ` ${conditions}` : ""}.`;
  const lines = [lead];
  // The rows are events: "which users failed" is answered by the number of different users, said in its own unit.
  if (total > 0) for (const [field, values] of Object.entries(input.distinct ?? {})) lines.push(distinctLine(field, values, exact));
  lines.push(liveCoverageText(collection, { exact, ...(input.missing ? { missing: input.missing } : {}) }));
  if (input.tableLine) lines.push(input.tableLine);
  if (total > 0) lines.push("These rows were not sent to the model. To have them analysed, ask for that separately.");
  return lines.join("\n\n");
}

/** What a grouped field's different values are, for the fields a question names by a noun ("which users"). */
const DISTINCT_NOUNS: Readonly<Record<string, [string, string]>> = {
  userPrincipalName: ["user", "users"], userId: ["user", "users"], userDisplayName: ["user", "users"],
  appDisplayName: ["app", "apps"], appId: ["app", "apps"], ipAddress: ["IP address", "IP addresses"],
};

/** "They come from 2 users." for a grouped read's different values; "at least" when the rows are not all collected. */
function distinctLine(field: string, values: number, exact: boolean): string {
  const nouns = DISTINCT_NOUNS[field];
  // Rows whose field is empty for every one of them name no one: not "0 users".
  if (values === 0) return nouns ? `No ${nouns[0]} is recorded for them.` : `None of them has a recorded ${fieldWords(field)}.`;
  const count = `${exact ? "" : "at least "}${values.toLocaleString("en-US")}`;
  return nouns
    ? `They come from ${count} ${values === 1 ? nouns[0] : nouns[1]}.`
    : `They have ${count} different ${values === 1 ? `${fieldWords(field)} value` : `${fieldWords(field)} values`}.`;
}

/**
 * How many different values each grouped field has, from a grouped count's
 * buckets: rows with no value and empty text are no value. The no-value
 * bucket counts as a value only for the rows that hold that text.
 */
export function distinctValueCounts(counted: { groups: Record<string, Record<string, number>>; missing?: Record<string, number> } | undefined, fields: readonly string[]): Record<string, number> | undefined {
  if (!counted || !fields.length) return undefined;
  return Object.fromEntries(fields.map((field) => {
    const none = counted.missing?.[field] ?? 0;
    const values = Object.entries(counted.groups[field] ?? {})
      .filter(([value, rows]) => value.trim() !== "" && (value === NO_VALUE_BUCKET ? rows - none : rows) > 0).length;
    return [field, values];
  }));
}

/** Fields by the word an admin uses for them; any other field is its last path segment in words. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  "status.errorCode": "error code", "location.city": "city", "location.state": "state", "location.countryOrRegion": "country or region",
  appDisplayName: "app", resourceDisplayName: "resource", userPrincipalName: "user principal name", userDisplayName: "user name",
  ipAddress: "IP address", clientAppUsed: "client app", conditionalAccessStatus: "Conditional Access result",
  "deviceDetail.operatingSystem": "device OS", "deviceDetail.isManaged": "managed device", "deviceDetail.isCompliant": "compliant device",
  createdDateTime: "time", activityDateTime: "time", lastSyncDateTime: "last sync", enrolledDateTime: "enrollment date",
  operatingSystem: "OS", complianceState: "compliance state", isEncrypted: "encryption", managedDeviceOwnerType: "ownership",
  approximateLastSignInDateTime: "last sign-in", "signInActivity.lastSuccessfulSignInDateTime": "last successful sign-in",
  "signInActivity.lastSignInDateTime": "last sign-in", "grantControls.builtInControls": "grant control", displayName: "name",
};

/** A field as the copy names it ("by user principal name"): never its path. */
export function fieldWords(field: string): string {
  return FIELD_WORDS[field] ?? field.slice(field.lastIndexOf(".") + 1).replace(/^is(?=[A-Z])/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

/** A value as the copy says it: a date as a day ("6 Nov 2026", with the time when it has one), else with its meaning. */
function valueWords(field: string, value: string | number | boolean): string {
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && Number.isFinite(Date.parse(value))) {
    const date = new Date(value);
    const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    return date.toISOString().slice(11, 23) === "00:00:00.000" ? day : `${day} ${date.toISOString().slice(11, 16)} UTC`;
  }
  return withValueMeaning(field, value);
}

const DATE_OPERATORS: Readonly<Record<string, string>> = { gt: "after", gte: "on or after", lt: "before", lte: "on or before" };
const VALUE_OPERATORS: Readonly<Record<string, string>> = { gt: "over", gte: "at least", lt: "under", lte: "at most", contains: "containing", startsWith: "starting with" };

/**
 * A read's filters as the code-written copy says them: a verb phrase on the
 * rows, in plain words, with no field path, operator or ISO date ("failed",
 * "failed and have city \"Budapest\""). `one` agrees the verb with a single
 * row. "" for no filter.
 */
export function conditionPhrase(filters: readonly GraphCacheQueryPredicate[] = [], options: { one?: boolean } = {}): string {
  const have = options.one ? "has" : "have";
  const dont = options.one ? "does not have" : "do not have";
  // Two bounds on one date are one range: "have a time from 29 Nov to 6 Dec" when both ends count, else
  // "have a time after 29 Nov and before 6 Dec".
  const isDate = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value);
  const ranges: string[] = [];
  const rest = filters.filter(({ field, op, value }) => {
    if (!isDate(value) || (op !== "gte" && op !== "gt")) return true;
    const upper = filters.find((other) => other.field === field && (other.op === "lte" || other.op === "lt") && isDate(other.value));
    if (!upper) return true;
    // "from … to …" only when both endpoints count; an excluded endpoint keeps "after"/"before".
    const bounds = op === "gte" && upper.op === "lte"
      ? `from ${valueWords(field, value as string)} to ${valueWords(field, upper.value as string)}`
      : `${DATE_OPERATORS[op]} ${valueWords(field, value as string)} and ${DATE_OPERATORS[upper.op]} ${valueWords(field, upper.value as string)}`;
    ranges.push(`${have} ${article(fieldWords(field))} ${fieldWords(field)} ${bounds}`);
    return false;
  }).filter(({ field, op, value }) => !((op === "lte" || op === "lt") && isDate(value) && filters.some((other) => other.field === field && (other.op === "gte" || other.op === "gt") && isDate(other.value))));
  const parts = [...rest.map(({ field, op, value }) => {
    // The outcome of a sign-in, as an admin says it.
    if (field === "status.errorCode" && value === 0 && (op === "neq" || op === "eq")) return op === "neq" ? "failed" : "succeeded";
    const words = fieldWords(field);
    if (value === null) return op === "neq" ? `${have} ${article(words)} ${words} value` : `${have} no ${words} value`;
    if (Array.isArray(value)) return `${op === "neq" ? dont : have} ${words} ${value.map((item) => valueWords(field, item)).join(", ").replace(/, ([^,]*)$/, " or $1")}`;
    if (typeof value === "boolean" && (op === "eq" || op === "neq")) return `${have} ${words} set to ${(op === "eq") === value ? "yes" : "no"}`;
    if (op === "eq") return `${have} ${words} ${valueWords(field, value)}`;
    if (op === "neq") return `${dont} ${words} ${valueWords(field, value)}`;
    if (op === "in") return `${have} ${words} ${valueWords(field, value)}`;
    const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value);
    const comparison = (date ? DATE_OPERATORS[op] : undefined) ?? VALUE_OPERATORS[op] ?? op;
    return `${have} ${article(words)} ${words} ${comparison} ${valueWords(field, value)}`;
  }), ...ranges];
  // The outcome reads first: "failed and have app \"Teams\"".
  return parts.sort((a, b) => Number(/^(failed|succeeded)$/.test(b)) - Number(/^(failed|succeeded)$/.test(a))).join(" and ");
}

/** "a" or "an" before a word as it is said: "an app", "an IP address", "a user". */
function article(words: string): string {
  return /^(?:[aeioAEIO]|un|IP\b)/.test(words) ? "an" : "a";
}
