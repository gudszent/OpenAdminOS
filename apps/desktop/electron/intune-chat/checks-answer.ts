import { randomUUID } from "node:crypto";

import { GRAPH_CACHE_LOG_WINDOW_DAYS, type ChatDataTable, type GraphCacheResourceKind, type IntuneChatMessage, type IntuneChatToolTraceEntry } from "@openadminos/agent-sdk";
import { checksForResource, gateCheck, runCheck, type CheckAccess, type CheckCoverageInput, type CheckDefinition, type CheckResult } from "@openadminos/checks";

import { formatChatDateTime, type ChatDateTimeLocale } from "../../src/shared/chat-date-time.js";
import { chatCacheTable } from "./cache-table.js";
import { inProcessChecks, type ChecksEvaluator, type ChecksJobResult } from "./checks-thread.js";
import { liveCoverageText, pinnedChangeLine, reReadLine } from "./count-answer.js";
import { definitionForResource } from "./planner.js";
import type { ChatAnswerRowsRef, IntelligenceSqliteStore, ProjectRowsInput } from "./sqlite-store.js";
import { followUpReference, pinnedRowChanges, type ChatResultContext } from "./structured-question.js";

/**
 * Chat's consumer of Checks (SPEC "Checks", decided 2026-12-06): a closed
 * English phrase list asks for the built-in checks of a resource, and code
 * writes the whole answer for every provider, with no model call. The
 * findings go to "Checks" tables in the message's data tables, each finding
 * linking to an evidence table of its rows; the text holds finding titles,
 * the coverage line and not-evaluated reasons, never a row value (no
 * principal, address or id).
 */

/** The Chat trigger, v1: a closed list, each phrase tested. Broader phrasing and a button are deferred. */
export const CHECKS_TRIGGER_PHRASES = ["what stands out", "anything unusual", "anything suspicious", "run checks"] as const;

const TRIGGER = new RegExp(`\\b(?:${CHECKS_TRIGGER_PHRASES.map((phrase) => phrase.replace(/ /g, "\\s+")).join("|")})\\b`);

/**
 * Wording that is not a request to run the checks now: how-to and advice
 * questions, a negation, a question about what the words mean, or the
 * phrase quoted.
 */
const NOT_A_REQUEST = [
  /\bhow (?:do|does|did|can|could|would|should|to)\b/,
  /\bshould (?:i|we)\b/,
  /\b(?:don't|do not|does not|doesn't|didn't|did not|never|no need to|stop|without|won't|will not|can't|cannot)\b(?:\s+\w+){0,2}\s+(?:run\s+checks|what\s+stands\s+out|anything\s+(?:unusual|suspicious))\b/,
  /\bmeans?\b|\bmeaning\b|\bexplain\b|\bdefin(?:e|ition)\b|\bdocumentation\b|\bdocs\b/,
  /["'“‘][^"'”’]*\b(?:what stands out|anything unusual|anything suspicious|run checks)\b[^"'”’]*["'”’]/,
];

/** Nouns that name a resource that has checks. */
const RESOURCE_WORDS: ReadonlyArray<readonly [GraphCacheResourceKind, RegExp]> = [
  ["signIns", /\b(?:sign[- ]?ins|sign[- ]?in (?:logs?|activity|attempts?|failures?|events?)|log[- ]?ins|logons|failed (?:sign[- ]?ins?|log[- ]?ins?|logons?))\b/],
  ["managedDevices", /\b(?:devices?|endpoints?|computers?|laptops?|phones?)\b/],
];

/**
 * Nouns of resources without checks ("compliance policies", "users"): named
 * before any resource that has checks, they are the subject. A question
 * about them is not a Checks question; an explicit "run checks" on them gets
 * the answer that Checks cover sign-ins and devices only.
 */
const OTHER_RESOURCE_WORDS = /\b(?:polic(?:y|ies)|profiles?|configurations?|apps?|applications?|groups?|scripts?|audits?|audit logs?|roles?|role assignments?|baselines?|autopilot|assignment filters?|updates?|conditional access|secure score|licen[cs]es?)\b/;

/**
 * Users and guests are a resource without checks when they are the head of
 * the subject ("run checks on users assigned to these devices"); directly
 * before a noun that has checks they only modify it ("user sign-ins",
 * "users' devices"), and that resource runs.
 */
const PERSON_WORDS = /\b(?:user accounts?|guest users?|users?|guests?)\b/g;
const BEFORE_CHECKED_NOUN = new RegExp(`^(?:'s|')?\\s+(?:${RESOURCE_WORDS.map(([, words]) => words.source).join("|")})`);

/** Where the first resource without checks is named, a user or guest word that only modifies a checked noun aside. */
function otherResourceIndex(text: string): number | undefined {
  const indexes = [OTHER_RESOURCE_WORDS.exec(text)?.index];
  for (const match of text.matchAll(PERSON_WORDS)) {
    if (!BEFORE_CHECKED_NOUN.test(text.slice(match.index + match[0].length))) {
      indexes.push(match.index);
      break;
    }
  }
  const found = indexes.filter((index): index is number => index !== undefined);
  return found.length ? Math.min(...found) : undefined;
}

const NOUNS: Partial<Record<GraphCacheResourceKind, string>> = { signIns: "sign-ins", managedDevices: "devices" };
const LABELS: Partial<Record<GraphCacheResourceKind, string>> = { signIns: "Sign-in logs", managedDevices: "Intune managed devices" };
const FIELD_LABELS: Record<string, string> = {
  "status.errorCode": "error code", userPrincipalName: "user", ipAddress: "IP address", createdDateTime: "time",
  complianceState: "compliance state", operatingSystem: "operating system", osVersion: "OS version",
};
const MEASURE_LABELS: Record<string, string> = { failedSignIns: "failed sign-ins", failingUsers: "failing users", noncompliantDevices: "non-compliant devices" };
/** Titles named inline per check; the table holds every finding. */
const INLINE_TITLES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECKS_TABLE_PREFIX = "Checks: ";
/** Where an admin refreshes cached data. */
const REFRESH_PLACE = "Settings, Data";
/** The answer when the question names a resource without checks: no check runs and no model is asked. */
export const CHECKS_UNSUPPORTED_RESOURCE = 'Checks cover sign-ins and devices only, so no check ran. Ask to run checks on sign-ins or devices, for example "Run checks on the sign-ins".';

function normalize(question: string): string {
  return question.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
}

/** The question asks for the checks: a phrase of the list, worded as a request. */
export function isChecksQuestion(question: string): boolean {
  const text = normalize(question);
  if (/^run (?:the )?device checks[.!?]?$/.test(text)) return true;
  return TRIGGER.test(text) && !NOT_A_REQUEST.some((pattern) => pattern.test(text));
}

/** Where a request's rows come from. */
export type ChecksSource =
  /** The resource's cached window; a re-read says why the earlier rows were not used. */
  | { kind: "cache"; reReadReason?: "over-cap" | "not-kept" | "expired" }
  /** The rows the earlier answer showed (A7 pin): cache rows by id, or its live rows when the context is live. */
  | { kind: "pinned"; context: ChatResultContext; ids: string[] }
  /** A live list over the pin cap: its read's filters over the answer's live rows. */
  | { kind: "live-list"; context: ChatResultContext & { live: NonNullable<ChatResultContext["live"]> } };

export interface ChecksRequest {
  resource: GraphCacheResourceKind;
  source: ChecksSource;
}

/**
 * The checks a question asks for, or undefined when it is not a Checks
 * question: a phrase of the list, worded as a request, on a resource that
 * has checks, named in the question or taken from the earlier answer. A
 * question that names another resource first ("compliance policies") is
 * not one and never falls back to the earlier answer's resource; an explicit
 * "run checks" on it gets no request (an empty list), and answerWithChecks
 * says what Checks cover. With "these" or "those" right before that noun the
 * earlier result is the subject ("run checks on these users" after a sign-in list).
 * "These" reads the earlier answer's pinned rows (cache or live); without
 * kept rows it re-reads the cached window and says so.
 */
export function checksRequests(input: {
  question: string;
  generatedAt: string;
  context?: ChatResultContext | undefined;
  previousQuestion?: string | undefined;
  earlierShowedRows: boolean;
  lastAnswer?: IntuneChatMessage | undefined;
}): ChecksRequest[] | undefined {
  if (!isChecksQuestion(input.question)) return undefined;
  const text = normalize(input.question);
  let named = RESOURCE_WORDS.filter(([, words]) => words.test(text)).map(([resource]) => resource);
  // Another resource named first is the subject: "app installs on these devices" asks about app installs.
  const other = otherResourceIndex(text);
  const first = Math.min(...RESOURCE_WORDS.map(([, words]) => words.exec(text)?.index ?? Number.POSITIVE_INFINITY));
  const fits = (resource: GraphCacheResourceKind) => checksForResource(resource).length > 0 && (named.length === 0 || named.includes(resource));
  // The current result: the stored context's resource, else what the earlier answer showed or reported rows of.
  const contextResource = [input.context?.resource, ...(input.lastAnswer?.cacheRows?.resources ?? []), ...(input.lastAnswer?.dataTables ?? []).map((table) => table.resource)]
    .find((resource): resource is GraphCacheResourceKind => resource !== undefined && checksForResource(resource).length > 0);
  if (other !== undefined && other < first) {
    const explicitRun = /\brun checks\b/.test(text);
    if (!explicitRun) return undefined;
    // "These" points at the earlier result only when it is the subject's own word ("these users"), not
    // elsewhere in the sentence ("users assigned to these devices" asks about users).
    if (!(/\b(?:these|those) $/.test(text.slice(0, other)) && contextResource)) return [];
    // The subject is the earlier result: a resource named in a later clause ("assigned to devices") does not change it.
    named = [];
  }
  const reference = input.previousQuestion
    ? followUpReference({ question: input.question, generatedAt: input.generatedAt, ...(input.context ? { previous: input.context } : {}), previousQuestion: input.previousQuestion, earlierShowedRows: input.earlierShowedRows })
    : undefined;
  if (reference?.kind === "pin" && fits(reference.context.resource)) {
    return [{ resource: reference.context.resource, source: { kind: "pinned", context: reference.context, ids: reference.ids } }];
  }
  if (reference?.kind === "re-read") {
    const live = input.context?.live;
    if (reference.reason === "over-cap" && live && input.context && fits(input.context.resource)) {
      return [{ resource: input.context.resource, source: { kind: "live-list", context: { ...input.context, live } } }];
    }
    const resource = contextResource && fits(contextResource) ? contextResource : named.length === 1 ? named[0] : undefined;
    if (resource) return [{ resource, source: { kind: "cache", reReadReason: reference.reason } }];
  }
  if (named.length) return named.map((resource) => ({ resource, source: { kind: "cache" } }));
  return contextResource ? [{ resource: contextResource, source: { kind: "cache" } }] : undefined;
}

export interface ChecksAnswer {
  /** Code-written text: titles, coverage and reasons. No row value. */
  content: string;
  /** Per resource: one "Checks" table per check with findings, then the evidence table its rows link to. */
  tables: ChatDataTable[];
  trace: IntuneChatToolTraceEntry[];
  results: CheckResult[];
  /** The step detail: what ran and over how many rows. */
  detail: string;
}

/**
 * Runs the requested checks and writes the answer. Main reads what the
 * coverage needs; `evaluate` projects the rows in SQL and runs the checks
 * (the host passes a worker thread, B8b; the default runs in process). A
 * check the organization's grants or licence do not allow reads nothing.
 * Requests run one after another. A failed evaluation, or rows refreshed
 * or removed while it ran, is said for that resource; an abort of the
 * evaluator rejects.
 */
export async function answerWithChecks(input: {
  store: IntelligenceSqliteStore;
  tenantId: string;
  conversationId: string;
  access: CheckAccess;
  requests: readonly ChecksRequest[];
  timestampLocale?: ChatDateTimeLocale | undefined;
  evaluate?: ChecksEvaluator | undefined;
  signal?: AbortSignal | undefined;
}): Promise<ChecksAnswer> {
  if (input.requests.length === 0) return { content: CHECKS_UNSUPPORTED_RESOURCE, tables: [], trace: [], results: [], detail: "No check ran: Checks cover sign-ins and devices only" };
  const parts: string[] = [];
  const tables: ChatDataTable[] = [];
  const trace: IntuneChatToolTraceEntry[] = [];
  const results: CheckResult[] = [];
  const details: string[] = [];
  const time = (iso: string) => formatChatDateTime(new Date(iso), { ...input.timestampLocale, year: "numeric" }) ?? iso;
  const evaluate = input.evaluate ?? inProcessChecks(input.store);
  for (const request of input.requests) {
    const checks = checksForResource(request.resource);
    const label = LABELS[request.resource] ?? definitionForResource(request.resource).label;
    const noun = NOUNS[request.resource] ?? "rows";
    let read = checks.some((check) => gateCheck(check, input.access).allowed) ? readRows(input, request, checks, time) : undefined;
    const lines: string[] = [];
    if (read?.unread) {
      parts.push(read.unread);
      continue;
    }
    let coverage: CheckCoverageInput = read?.coverage ?? { organization: input.tenantId, revision: "", capped: false };
    let outcome: ChecksJobResult | undefined;
    if (read?.projection) {
      try {
        outcome = await evaluate({ projection: read.projection, checks: checks.map((check) => check.id), coverage, access: input.access });
      } catch (error) {
        if (input.signal?.aborted) throw error;
        const reason = (error instanceof Error ? error.message : String(error)).trim().replace(/([^.])$/, "$1.");
        parts.push(`The checks on ${label} could not run: ${reason} Nothing was evaluated. Ask again; if it fails again, restart OpenAdminOS and ask again.`);
        continue;
      }
      // The rows were read away from this thread: a refresh, clear or expiry since this thread's look (including one
      // that made the evaluator find an answer's rows gone) would not match the coverage, so nothing is shown.
      if (read.stamp() !== read.stampAtRead) {
        parts.push(`${label} changed while the checks ran (refreshed, cleared or expired), so no result is shown. Ask again to run the checks on the rows as they are now.`);
        continue;
      }
      if (outcome.kind === "expired" && read.expired) {
        // Unchanged here yet gone for the evaluator (it read with a later clock): said as expired.
        read = read.expired;
        coverage = read.coverage;
      }
    }
    const evaluated = outcome?.kind === "evaluated" ? outcome.results : checks.map((check) => runCheck(check, { rows: [], coverage, access: input.access }));
    const rowCount = outcome?.kind === "evaluated" ? outcome.rowCount : 0;
    results.push(...evaluated);
    const ran = evaluated.filter((result) => result.state !== "not-evaluated");
    // "Checks ran on 44 devices" is said only when a check did run on them.
    if (read && ran.length) lines.push(leadLine(request, rowCount, noun));
    lines.push(...(read?.notes ?? []));
    for (const result of evaluated) lines.push(resultLine(result, label, noun, read?.refreshedAt, time));
    if (ran[0]) lines.push(coverageLine(ran[0], noun, read?.refreshedAt, time));
    if (read?.stopLine && ran.length) lines.push(read.stopLine);
    parts.push(lines.join("\n"));

    // Each finding links to its rows in one evidence table per resource.
    const evidenceId = `checks-evidence-${request.resource}`;
    const withFindings = evaluated.filter((result): result is Extract<CheckResult, { state: "findings" }> => result.state === "findings");
    for (const result of withFindings) {
      tables.push({
        id: `checks-${result.check.id}`,
        title: `${checkTitle(result.check.name)} · ${result.findings.length} ${result.findings.length === 1 ? "finding" : "findings"}`,
        resource: request.resource,
        filters: `${CHECKS_TABLE_PREFIX}${result.check.name}`,
        totalCount: result.findings.length,
        columns: ["Finding", "Key", "Bucket", "Measures", "Threshold", "Evidence"],
        rows: result.findings.map((finding) => [
          finding.title,
          Object.entries(finding.key).map(([field, value]) => `${FIELD_LABELS[field] ?? field}: ${String(value)}`).join(", "),
          finding.bucket ? `${time(finding.bucket.from)} to ${time(finding.bucket.to)}` : "",
          Object.entries(finding.measures).map(([name, value]) => `${value} ${MEASURE_LABELS[name] ?? name}`).join(", "),
          String(finding.threshold),
          evidenceCell(finding.evidence),
        ]),
        rowLinks: result.findings.map((finding) => (finding.evidence.ids.length ? { table: evidenceId, ids: [...finding.evidence.ids] } : null)),
        refreshedAt: read?.refreshedAt ?? new Date().toISOString(),
        ...(result.coverage.capped ? { partial: true } : {}),
        // Rows collected for an earlier answer read "collected", with what the collection covered.
        ...(read?.live ? { liveCoverage: coverageLine(result, noun, read.refreshedAt, time) } : {}),
      });
    }
    if (read && withFindings.length) {
      const ids = [...new Set(withFindings.flatMap((result) => result.findings.flatMap((finding) => finding.evidence.ids)))];
      const evidence = chatCacheTable(request.resource, `Checks evidence: the ${noun} behind the findings above`, read.refreshedAt ?? new Date().toISOString(), read.evidenceRows(ids));
      if (evidence) {
        tables.push({ ...evidence, id: evidenceId, title: `Evidence · ${evidence.totalCount} ${noun}`, ...(read.live ? { liveCoverage: read.live } : {}) });
      }
    }
    if (read && ran.length) {
      const now = new Date().toISOString();
      const findings = withFindings.reduce((sum, result) => sum + result.findings.length, 0);
      const summary = `Checks on ${rowCount.toLocaleString("en-US")} ${noun} · ${findings} ${findings === 1 ? "finding" : "findings"}`;
      details.push(summary);
      trace.push({
        id: `tool_${randomUUID()}`,
        tool: "count_cached",
        params: { resource: request.resource, checks: checks.map((check) => check.id), source: request.source.kind },
        resultSummary: summary,
        ...(!read.live && read.status ? { cacheSource: { resource: request.resource, rows: read.status.rows, ...(read.refreshedAt ? { refreshedAt: read.refreshedAt } : {}), ...(read.status.lastError ? { error: read.status.lastError } : {}) } } : {}),
        durationMs: 0,
        createdAt: now,
        completedAt: now,
      });
    }
  }
  return { content: parts.join("\n\n"), tables, trace, results, detail: details.join("; ") || "No check ran" };
}

interface RowsRead {
  /** What the evaluator reads; none when nothing can be read (an expired answer). */
  projection?: ProjectRowsInput;
  /** Identifies the rows read: compared with stampAtRead after the evaluation. */
  stamp: () => string | undefined;
  stampAtRead: string | undefined;
  coverage: CheckCoverageInput;
  refreshedAt?: string;
  status?: { rows: number; lastError?: string };
  /** Lines before the results: how the earlier list changed, that it was re-read, that the last refresh failed. */
  notes: string[];
  /** How a live collection stopped short of its asked interval, said with the coverage. */
  stopLine?: string;
  /** Set for an answer's live rows: their collection's coverage, for the tables. */
  live?: string;
  /** Nothing could be read; this says why and what to do. */
  unread?: string;
  /** The full rows behind evidence ids, for the evidence table. */
  evidenceRows: (ids: string[]) => unknown[];
  /** An answer's live rows as read when they are gone: used when the evaluator finds them expired. */
  expired?: RowsRead;
}

function readRows(
  input: { store: IntelligenceSqliteStore; tenantId: string; conversationId: string },
  request: ChecksRequest,
  checks: readonly CheckDefinition[],
  time: (iso: string) => string,
): RowsRead {
  const { store, tenantId } = input;
  const resource = request.resource;
  const fields = [...new Set(checks.flatMap((check) => [...check.requiredFields, ...(check.evidenceSplitField ? [check.evidenceSplitField] : [])]))];
  const source = request.source;
  const live = source.kind === "live-list" ? source.context.live : source.kind === "pinned" ? source.context.live : undefined;
  if (live) {
    const ref: ChatAnswerRowsRef = { conversationId: live.conversationId, messageId: live.messageId };
    const scope = { tenantId, ...ref };
    const collection = store.getChatAnswerCollection(scope);
    const pinnedIds = source.kind === "pinned" ? source.ids : undefined;
    const evidenceRows = (ids: string[]) => store.countGraphCache({ tenantId, resource, ids, listLimit: ids.length, answer: ref }).rows ?? [];
    const stamp = () => {
      const current = store.getChatAnswerCollection(scope);
      return current ? `${current.collectedAt}#${current.rowCount}` : undefined;
    };
    const expired: RowsRead = { stamp, stampAtRead: undefined, coverage: { organization: tenantId, revision: live.messageId, capped: false, expired: true }, notes: [], evidenceRows };
    if (!collection) return expired;
    const { coveredInterval: covered, stopReason } = collection;
    // The covered interval is exact: every entry in it was collected, so it is the window and nothing in it is cut.
    // How the collection stopped short of the asked interval is said with the coverage. Nothing covered: no window.
    return {
      projection: { source: { kind: "answer", ...scope }, fields, ...(pinnedIds ? { ids: pinnedIds } : source.kind === "live-list" ? { filters: source.context.filters } : {}) },
      stamp,
      stampAtRead: `${collection.collectedAt}#${collection.rowCount}`,
      expired,
      refreshedAt: collection.collectedAt,
      coverage: {
        organization: tenantId,
        revision: `${live.messageId}@${collection.collectedAt}`,
        ...(covered ? { window: { from: new Date(covered.start).toISOString(), to: new Date(covered.end).toISOString() } } : {}),
        capped: covered === null,
        interactiveOnly: collection.interactiveOnly,
      },
      notes: [],
      ...(stopReason !== null ? { stopLine: liveCoverageText({ record: collection, rowCount: collection.rowCount }, { exact: false }) } : {}),
      live: live.coverage,
      evidenceRows,
    };
  }

  const definition = definitionForResource(resource);
  const label = LABELS[resource] ?? definition.label;
  const status = store.getGraphCacheStatus(tenantId, [definition])[0];
  // What the rows and the coverage come from: the snapshot and the refresh's record. An empty refreshed cache and a
  // cleared one differ (refreshedAt), as do two refreshes with the same rows (snapshot id).
  const stampOf = (current: typeof status) => JSON.stringify([
    store.graphCacheRevision(tenantId, resource)?.snapshotId ?? null,
    current?.refreshedAt ?? null, current?.rows ?? null, current?.pageLimitReached ?? null, current?.tenantTotal ?? null,
  ]);
  const stamp = () => stampOf(store.getGraphCacheStatus(tenantId, [definition])[0]);
  if (!status?.refreshedAt) {
    const failed = status?.lastError ? ` The last refresh failed: ${status.lastError}` : "";
    return { stamp, stampAtRead: undefined, coverage: { organization: tenantId, revision: "", capped: false }, notes: [], evidenceRows: () => [], unread: `${label} are not in the cache yet, so no check ran.${failed} Refresh ${label} in ${REFRESH_PLACE}, then ask again.` };
  }
  const notes = status.lastError ? [`The last refresh of ${label} failed: ${status.lastError} The checks ran on the rows cached ${time(status.refreshedAt)}.`] : [];
  const log = checks.some((check) => check.timeField);
  const revision = store.graphCacheRevision(tenantId, resource);
  const base = {
    stamp,
    stampAtRead: stampOf(status),
    refreshedAt: status.refreshedAt,
    status: { rows: status.rows, ...(status.lastError ? { lastError: status.lastError } : {}) },
    evidenceRows: (ids: string[]) => store.countGraphCache({ tenantId, resource, ids, listLimit: ids.length }).rows ?? [],
  };
  if (source.kind === "pinned") {
    const projection: ProjectRowsInput = { source: { kind: "cache", tenantId, resource }, fields, ids: source.ids };
    const changes = pinnedRowChanges(store, tenantId, { context: source.context, ids: source.ids });
    const line = changes ? pinnedChangeLine({ resource, ...changes }) : undefined;
    // The pinned rows are the whole input: no cache window and no cap, so their own times are the coverage.
    return { ...base, projection, coverage: { organization: tenantId, revision: revision?.snapshotId ?? status.refreshedAt, capped: false }, notes: [...(line ? [line] : []), ...notes] };
  }
  const projection: ProjectRowsInput = { source: { kind: "cache", tenantId, resource }, fields };
  const coverage: CheckCoverageInput = {
    organization: tenantId,
    revision: revision?.snapshotId ?? status.refreshedAt,
    // The cached log window: the days before the refresh.
    ...(log ? { window: { from: new Date(Date.parse(status.refreshedAt) - GRAPH_CACHE_LOG_WINDOW_DAYS * DAY_MS).toISOString(), to: new Date(status.refreshedAt).toISOString() } } : {}),
    capped: status.pageLimitReached === true || (!log && status.tenantTotal !== undefined && status.rows < status.tenantTotal),
  };
  const reRead = source.kind === "cache" && source.reReadReason ? [reReadLine(source.reReadReason)] : [];
  return { ...base, projection, coverage, notes: [...reRead, ...notes] };
}

function leadLine(request: ChecksRequest, rows: number, noun: string): string {
  const count = `${rows.toLocaleString("en-US")} ${noun}`;
  switch (request.source.kind) {
    case "pinned": return request.source.context.live
      ? `Checks ran on the ${count} of the earlier list, collected for that answer.`
      : `Checks ran on the ${count} of the earlier list that are still cached.`;
    case "live-list": return `Checks ran on the ${count} of the earlier list, collected for that answer.`;
    default: return `Checks ran on ${count} in the cache.`;
  }
}

/** The check's name without its threshold, for a table heading. */
function checkTitle(name: string): string {
  return name.replace(/\s*\(threshold: [^)]*\)$/, "");
}

function resultLine(result: CheckResult, label: string, noun: string, refreshedAt: string | undefined, time: (iso: string) => string): string {
  const name = result.check.name;
  if (result.state === "not-evaluated") return `- ${name}: not evaluated. ${notEvaluatedText(result, label, noun, refreshedAt, time)}`;
  if (result.state === "none") return `- ${name}: none in the covered window.`;
  const titles = result.findings.slice(0, INLINE_TITLES).map((finding) => finding.title);
  const more = result.findings.length - titles.length;
  const count = `${result.findings.length} ${result.findings.length === 1 ? "finding" : "findings"}`;
  return `- ${name}: ${count}. ${titles.join("; ")}${more > 0 ? `; and ${more} more in the table` : ""}.`;
}

/**
 * Why a check did not run and what to do, in Chat's words: the service
 * registry's own copy for grants and licences, and copy written here for
 * the data, with no internal resource names.
 */
function notEvaluatedText(result: Extract<CheckResult, { state: "not-evaluated" }>, label: string, noun: string, refreshedAt: string | undefined, time: (iso: string) => string): string {
  switch (result.reason) {
    case "service-part-not-granted":
    case "licence-below-tier":
      return `${result.message} ${result.recovery}`;
    case "field-missing": {
      const fields = (result.fields ?? []).map((field) => FIELD_LABELS[field] ?? field).join(", ");
      return `The ${noun} read have no ${fields} values, so the check cannot group them. Refresh ${label} in ${REFRESH_PLACE}, then ask again.`;
    }
    case "expired":
      return "The sign-ins collected for the earlier answer are kept for 24 hours and have expired. Ask the earlier question again, then ask to run checks on these.";
    case "capped": {
      const read = result.coverage.rowsRead.toLocaleString("en-US");
      if (!result.coverage.askedWindow && !result.coverage.window && result.check.id.startsWith("devices.")) {
        return `The cache holds ${read} of the organization's ${noun}${refreshedAt ? ` (read ${time(refreshedAt)})` : ""}, not all of them, so counts per group would be too low. Refresh ${label} in ${REFRESH_PLACE} until it holds every device, then ask again.`;
      }
      return `The ${noun} read stopped at ${read} rows, so no part of the period is known to be complete. Ask about ${noun} in a shorter recent period, for example "Which sign-ins failed in the last 24 hours?", then ask to run checks on these.`;
    }
  }
}

/** What the evaluated rows cover: the window (asked and covered when a cap cut it) or the inventory read. */
function coverageLine(result: CheckResult, noun: string, refreshedAt: string | undefined, time: (iso: string) => string): string {
  const coverage = result.coverage;
  const rows = `${coverage.rows.toLocaleString("en-US")} ${noun}`;
  if (!coverage.window) {
    return `Covered: ${rows}${refreshedAt ? `, read ${time(refreshedAt)}` : ""}.`;
  }
  const window = `Covered window: ${time(coverage.window.from)} to ${time(coverage.window.to)}, ${rows} checked${coverage.interactiveOnly ? ", interactive sign-ins only" : ""}.`;
  if (!coverage.capped) return window;
  const asked = coverage.askedWindow;
  const read = coverage.rowsRead.toLocaleString("en-US");
  if (asked && asked.from === coverage.window.from) return `${window} The read stopped at ${read} rows; the cap cut only rows before the asked window.`;
  return asked
    ? `${window} The read stopped at ${read} rows, so the asked window (${time(asked.from)} to ${time(asked.to)}) is covered only from ${time(coverage.window.from)}; nothing before that was checked.`
    : `${window} The read stopped at ${read} rows, so older rows were not read.`;
}

function evidenceCell(evidence: { ids: readonly string[]; total: number; split?: { field: string; values: ReadonlyArray<{ value: unknown; rows: number }> } }): string {
  const rows = `${evidence.total.toLocaleString("en-US")} ${evidence.total === 1 ? "row" : "rows"}`;
  const linked = evidence.ids.length < evidence.total ? ` (${evidence.ids.length} linked)` : "";
  const split = evidence.split ? `; ${FIELD_LABELS[evidence.split.field] ?? evidence.split.field} ${evidence.split.values.map((entry) => `${String(entry.value)} (${entry.rows})`).join(", ")}` : "";
  return `${rows}${linked}${split}`;
}
